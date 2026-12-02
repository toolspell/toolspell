// Adapted from T3 Code (MIT): apps/web/test/fakeEnvironment.ts and apps/web/test/environmentHttpTest.ts.
// An in-process environment at the wire level: the typed HTTP API through a fake `fetch`, and RPC
// over fake sockets in JSON frames, so everything above the wire is the client's own code.
import {
  ALL_AUTH_SCOPES,
  applyJobEvent,
  applyWorkspaceEvent,
  AuthAccessTokenType,
  AuthorizationError,
  AuthSessionId,
  CLIENT_TRACES_PATH,
  CommandRejectedError,
  EnvironmentAuthenticatedAuth,
  isJobSettled,
  LiveStreamBufferError,
  PairingLinksDisabledError,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentHttpUnauthorizedError,
  EnvironmentId,
  EnvironmentSameOrigin,
  EventSequence,
  isWorkspaceEvent,
  JobId,
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  RPC_REQUIRED_SCOPES,
  RpcAuthorization,
  ToolspellRpcs,
  WorkspaceId,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
  type AuthScope,
  type ClientCommand,
  type DomainEvent,
  type EventEnvelope,
  type Job,
  type JobProgressFrame,
  type JobProgressUpdate,
  type JobsStreamItem,
  type RpcMethod,
  type ServerAuthDescriptor,
  type ServerAuthPolicy,
  type ServerAuthSessionMethod,
  type SessionStatus,
  type Workspace,
  type WorkspacesStreamItem,
} from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
} from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Socket from "effect/socket/Socket";

import {
  BearerCredential,
  CookieCredential,
  type BearerTokenProvider,
} from "../authorization/credential.ts";
import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import type { EnvironmentTarget } from "../environment/endpoint.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import * as KeyValueStoreChanges from "../platform/storageChanges.ts";
import { FakeWebSocket, serveRpcSocket } from "./fakeSocket.ts";

const FAKE_ENVIRONMENT_ID = EnvironmentId.make("environment-fake");
const DEFECT = new Error("The projection read failed.");
export const DOCS_WORKSPACE_ID = WorkspaceId.make("workspace-docs");
export const BILLING_WORKSPACE_ID = WorkspaceId.make("workspace-billing");
/** The docs workspace's job that is still running. */
export const RUNNING_JOB_ID = JobId.make("job-search-index");

const SEEDED_AT = Date.UTC(2026, 10, 30, 9);

/** Two workspaces with jobs in every state, as a server that has been in use would hold. */
const defaultSeed: ReadonlyArray<DomainEvent> = [
  { type: "workspace.created", workspaceId: DOCS_WORKSPACE_ID, name: "Docs site" },
  { type: "workspace.created", workspaceId: BILLING_WORKSPACE_ID, name: "Billing service" },
  {
    type: "job.queued",
    jobId: JobId.make("job-api-reference"),
    workspaceId: DOCS_WORKSPACE_ID,
    input: "Index the API reference",
  },
  { type: "job.started", jobId: JobId.make("job-api-reference"), workspaceId: DOCS_WORKSPACE_ID },
  {
    type: "job.succeeded",
    jobId: JobId.make("job-api-reference"),
    workspaceId: DOCS_WORKSPACE_ID,
    output: "Indexed 412 pages",
  },
  {
    type: "job.queued",
    jobId: RUNNING_JOB_ID,
    workspaceId: DOCS_WORKSPACE_ID,
    input: "Build the search index",
  },
  { type: "job.started", jobId: RUNNING_JOB_ID, workspaceId: DOCS_WORKSPACE_ID },
  {
    type: "job.queued",
    jobId: JobId.make("job-link-check"),
    workspaceId: DOCS_WORKSPACE_ID,
    input: "Check external links",
  },
  {
    type: "job.failed",
    jobId: JobId.make("job-link-check"),
    workspaceId: DOCS_WORKSPACE_ID,
    error: "3 links answered 404",
  },
  {
    type: "job.queued",
    jobId: JobId.make("job-reconcile"),
    workspaceId: BILLING_WORKSPACE_ID,
    input: "Reconcile invoices for November",
  },
];

const descriptorFor = (policy: ServerAuthPolicy): ServerAuthDescriptor => ({
  policy,
  bootstrapMethods: policy === "desktop-managed-local" ? ["desktop-bootstrap"] : ["one-time-token"],
  sessionMethods: ["browser-session-cookie", "bearer-access-token"],
});

interface FakeConnection {
  readonly session: FakeSession;
  readonly socket: FakeWebSocket;
  readonly scope: Scope.Closeable;
}

interface FakeSession {
  readonly id: AuthSessionId;
  readonly token: string;
  readonly method: ServerAuthSessionMethod;
  readonly scopes: ReadonlyArray<AuthScope>;
  revoked: boolean;
}

export interface FakeEnvironmentOptions {
  /** How the client proves its session: a browser's cookie, or a bearer token provider. */
  readonly credential?: "cookie" | "bearer";
  /** Whether the browser already holds a session cookie. Defaults to true. */
  readonly paired?: boolean;
  readonly policy?: ServerAuthPolicy;
  /** The protocol the server speaks; another one than the client's makes it incompatible. */
  readonly protocolVersion?: number;
  /** The version the server reports. */
  readonly serverVersion?: string;
  /** Answers `server.getInfo` as a server older than its environment id, without one. */
  readonly withoutEnvironmentIdInInfo?: boolean;
  /** The scopes of the client's sessions. Defaults to all of them. */
  readonly scopes?: ReadonlyArray<AuthScope>;
  /** Replaces the default workspaces and jobs. */
  readonly seed?: ReadonlyArray<DomainEvent>;
  /**
   * Answers on the client's protocol in a way it cannot decode, as a newer server whose replies
   * changed shape: a `value` that does not match its schema, or a `frame` that is no JSON.
   */
  readonly unreadableReplies?: "value" | "frame";
  /** Running jobs' progress, which is not in the event log. Defaults to the seeded running job's. */
  readonly progress?: ReadonlyArray<JobProgressUpdate>;
}

/** A span a client exported, with the credential its export carried. */
export interface ExportedSpan {
  readonly authorization: string | undefined;
  readonly resource: Readonly<Record<string, unknown>>;
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly attributes: Readonly<Record<string, unknown>>;
}

interface OtlpAttribute {
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;
}

const otlpAttributes = (attributes: ReadonlyArray<OtlpAttribute> = []) =>
  Object.fromEntries(attributes.map(({ key, value }) => [key, Object.values(value)[0]]));

const defaultProgress: ReadonlyArray<JobProgressUpdate> = [
  { jobId: RUNNING_JOB_ID, progress: 40, message: "Tokenized 160 of 400 pages" },
];

/** A running total a test can wait on, without polling. */
const makeTally = () => {
  let total = 0;
  const waiters = new Set<{ readonly count: number; readonly resolve: () => void }>();
  return {
    add: () => {
      total += 1;
      for (const waiter of waiters) {
        if (total < waiter.count) continue;
        waiters.delete(waiter);
        waiter.resolve();
      }
    },
    reached: (count: number) =>
      new Promise<void>((resolve) => {
        if (total >= count) resolve();
        else waiters.add({ count, resolve });
      }),
  };
};

export type FakeEnvironment = ReturnType<typeof makeFakeEnvironment>;

/**
 * A fake environment, and `layer`, the platform services a client runtime needs to reach it. Its
 * controls are synchronous, so browser tests drive it without running effects.
 */
export const makeFakeEnvironment = (options: FakeEnvironmentOptions = {}) => {
  const httpBaseUrl = "http://toolspell.test/";
  const wsBaseUrl = "ws://toolspell.test/";
  const auth = descriptorFor(options.policy ?? "loopback-browser");
  const protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
  const serverVersion = options.serverVersion ?? "0.0.0-fake";

  const sessions: Array<FakeSession> = [];
  const pairingTokens = new Map<string, ReadonlyArray<AuthScope>>();
  const tickets = new Map<string, { readonly session: FakeSession; spent: boolean }>();
  const connections = new Set<FakeConnection>();
  const listeners = new Set<(envelope: EventEnvelope) => void>();
  /** Ends each open subscription, as the server does when its buffer for a client fills up. */
  const overflowHandlers = new Set<() => void>();
  const subscriptionsOpened = makeTally();
  const wakeupListeners = new Set<(reason: ConnectionWakeups.ConnectionWakeup) => void>();
  const wakeupListens = makeTally();
  const progress = new Map<string, JobProgressUpdate>();
  const progressListeners = new Set<(update: JobProgressUpdate) => void>();
  const log: Array<EventEnvelope> = [];
  const workspaces = new Map<string, Workspace>();
  const jobs = new Map<string, Job>();
  const receipts = new Map<string, EventSequence>();
  const brokenMethods = new Set<RpcMethod>();
  let environmentId = FAKE_ENVIRONMENT_ID;
  /** Events at or below it may be gone from the log, as after the server's retention pass. */
  let prunedThrough = 0;
  let stalled: { readonly started: () => void } | undefined;
  let browserCookie: string | undefined;
  let reachable = true;
  let interruptedSignOut: "revoked" | "unhandled" | "crashed" | undefined;
  let tracesRefused: { readonly session: FakeSession; readonly status: 401 | 403 } | undefined;
  const exportedSpans: Array<ExportedSpan> = [];
  const spanWaiters = new Set<{
    readonly matches: (span: ExportedSpan) => boolean;
    readonly resolve: (span: ExportedSpan) => void;
  }>();
  let counter = 0;
  let runContext: ((effect: Effect.Effect<void>) => void) | undefined;

  /** What tests assert on: every socket URL the client opened, and the views' resume cursors. */
  const record = {
    socketUrls: [] as Array<string>,
    subscriptions: [] as Array<{ readonly method: RpcMethod; readonly afterSequence?: number }>,
    reusedTickets: [] as Array<string>,
    tokenRenewals: 0,
    pairingGrants: 0,
    commands: [] as Array<ClientCommand>,
    /** The `traceparent` header of each API request, as the client's tracer propagated it. */
    traceparents: [] as Array<string>,
    /** Every span export the client sent, refused or not. */
    traceExports: 0,
  };

  const nextId = (prefix: string) => `${prefix}-${++counter}`;
  const head = () => log.at(-1)?.sequence ?? EventSequence.make(0);

  const emit = (event: DomainEvent): EventEnvelope => {
    const sequence = EventSequence.make(head() + 1);
    const envelope: EventEnvelope = { sequence, occurredAt: SEEDED_AT + sequence * 1_000, event };
    log.push(envelope);
    if (isWorkspaceEvent(event)) {
      const next = applyWorkspaceEvent(workspaces.get(event.workspaceId), envelope);
      if (next !== undefined) workspaces.set(next.id, next);
    } else if ("jobId" in event) {
      const next = applyJobEvent(jobs.get(event.jobId), envelope);
      if (next !== undefined) jobs.set(next.id, next);
      if (next !== undefined && isJobSettled(next.status)) progress.delete(next.id);
    }
    for (const listener of listeners) listener(envelope);
    return envelope;
  };
  for (const event of options.seed ?? defaultSeed) emit(event);
  for (const update of options.progress ?? (options.seed ? [] : defaultProgress)) {
    progress.set(update.jobId, update);
  }

  /** A running job's runner reports progress; it reaches progress subscribers, not the log. */
  const reportProgress = (update: JobProgressUpdate) => {
    progress.set(update.jobId, update);
    for (const listener of progressListeners) listener(update);
  };

  const openSession = (
    method: ServerAuthSessionMethod,
    scopes: ReadonlyArray<AuthScope> = options.scopes ?? ALL_AUTH_SCOPES,
  ) => {
    const session: FakeSession = {
      id: AuthSessionId.make(nextId("session")),
      token: nextId("token"),
      method,
      scopes,
      revoked: false,
    };
    sessions.push(session);
    return session;
  };
  if ((options.credential ?? "cookie") === "cookie" && options.paired !== false) {
    browserCookie = openSession("browser-session-cookie").token;
  }

  const live = (token: string | undefined) =>
    sessions.find((session) => session.token === token && !session.revoked);

  /** A bearer header wins; a request without one carries the browser's cookie, as a browser's would. */
  const sessionOf = (authorization: string | undefined) =>
    authorization === undefined
      ? live(browserCookie)
      : live(/^Bearer (.+)$/.exec(authorization)?.[1]);

  /** The session the client holds now: the browser's cookie, or its bearer token. */
  const clientSession = () =>
    live(target.credential._tag === "BearerCredential" ? bearerToken : browserCookie);

  const revoke = (session: FakeSession) => {
    session.revoked = true;
    for (const connection of connections) {
      if (connection.session === session) closeConnection(connection, 1000);
    }
  };

  const closeConnection = (connection: FakeConnection, code: number) => {
    connections.delete(connection);
    connection.socket.closeFromServer(code);
    runContext?.(Scope.close(connection.scope, Exit.void));
  };

  // A stand-in for the desktop app's bridge: each renewal trades its bootstrap for a new session.
  let bearerToken: string | undefined;
  const renewBearer = Effect.sync(() => {
    record.tokenRenewals += 1;
    bearerToken = openSession("bearer-access-token").token;
    return Redacted.make(bearerToken);
  });
  const provider: BearerTokenProvider = {
    current: Effect.suspend(() =>
      bearerToken === undefined ? renewBearer : Effect.succeed(Redacted.make(bearerToken)),
    ),
    renew: (refused) =>
      Effect.suspend(() =>
        bearerToken === undefined || Redacted.value(refused) === bearerToken
          ? renewBearer
          : Effect.succeed(Redacted.make(bearerToken)),
      ),
  };

  const target: EnvironmentTarget = {
    httpBaseUrl,
    wsBaseUrl,
    credential:
      options.credential === "bearer" ? new BearerCredential({ provider }) : new CookieCredential(),
  };

  const sessionStatus = (session: FakeSession | undefined): SessionStatus =>
    session === undefined
      ? { authenticated: false, scopes: [], auth }
      : { authenticated: true, scopes: session.scopes, auth, sessionMethod: session.method };

  const authorization = () =>
    HttpServerRequest.HttpServerRequest.pipe(
      Effect.map((request) => request.headers.authorization),
    );

  const issueTicket = (session: FakeSession) => {
    const ticket = nextId("ticket");
    tickets.set(ticket, { session, spent: false });
    return { ticket: Redacted.make(ticket), expiresAt: SEEDED_AT + 300_000 };
  };

  const httpApi = HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
    Layer.provide([
      HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) =>
        handlers
          .handle("health", () =>
            Effect.succeed({ ok: true, version: serverVersion, protocolVersion }),
          )
          .handle("descriptor", () =>
            Effect.succeed({
              environmentId,
              label: "Fake environment",
              serverVersion,
              auth,
            }),
          ),
      ),
      HttpApiBuilder.group(EnvironmentHttpApi, "auth", (handlers) =>
        handlers
          .handle("pair", ({ payload }) => {
            const scopes = pairingTokens.get(payload.token);
            if (scopes === undefined || !pairingTokens.delete(payload.token)) {
              return Effect.fail(
                new EnvironmentHttpUnauthorizedError({
                  message: "This pairing link is invalid, expired or already used.",
                }),
              );
            }
            const session = openSession("browser-session-cookie", scopes);
            browserCookie = session.token;
            return Effect.succeed(sessionStatus(session));
          })
          .handle("session", () =>
            authorization().pipe(Effect.map((header) => sessionStatus(sessionOf(header)))),
          )
          .handle("token", ({ payload }) => {
            const scopes = pairingTokens.get(payload.subject_token);
            if (scopes === undefined || !pairingTokens.delete(payload.subject_token)) {
              return Effect.fail(
                new EnvironmentHttpUnauthorizedError({ message: "Unknown bootstrap credential." }),
              );
            }
            const session = openSession("bearer-access-token", scopes);
            return Effect.succeed({
              access_token: session.token,
              issued_token_type: AuthAccessTokenType,
              token_type: "Bearer",
              expires_in: 3_600,
              scope: session.scopes.join(" "),
            });
          })
          .handle("webSocketTicket", () =>
            EnvironmentAuthenticatedPrincipal.pipe(
              Effect.map((principal) =>
                issueTicket(sessions.find((s) => s.id === principal.sessionId)!),
              ),
            ),
          )
          .handle("webSocketTicketFor", () =>
            EnvironmentAuthenticatedPrincipal.pipe(
              Effect.map((principal) =>
                issueTicket(sessions.find((s) => s.id === principal.sessionId)!),
              ),
            ),
          ),
      ).pipe(
        Layer.provide([
          Layer.succeed(EnvironmentSameOrigin, (httpEffect) => httpEffect),
          Layer.succeed(EnvironmentAuthenticatedAuth, (httpEffect) =>
            Effect.gen(function* () {
              const session = sessionOf(yield* authorization());
              if (session === undefined) {
                return yield* new EnvironmentHttpUnauthorizedError({
                  message: "Pair this device first.",
                });
              }
              return yield* httpEffect.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId: session.id,
                  subject: "fake-client",
                  method: session.method,
                  scopes: session.scopes,
                  expiresAt: SEEDED_AT + 86_400_000,
                }),
              );
            }),
          ),
        ]),
      ),
    ]),
    Layer.provide(HttpServer.layerServices),
  );

  // The server's span endpoint: a session that may operate posts OTLP/HTTP JSON.
  const receiveTraces = async (request: Request) => {
    record.traceExports += 1;
    const authorization = request.headers.get("authorization") ?? undefined;
    const session = sessionOf(authorization);
    const refused = tracesRefused?.session === session ? tracesRefused?.status : undefined;
    if (session === undefined || refused === 401) return new Response(null, { status: 401 });
    if (!session.scopes.includes("operate") || refused === 403) {
      return new Response(null, { status: 403 });
    }
    const body = (await request.json()) as {
      readonly resourceSpans: ReadonlyArray<{
        readonly resource: { readonly attributes?: ReadonlyArray<OtlpAttribute> };
        readonly scopeSpans: ReadonlyArray<{
          readonly spans: ReadonlyArray<{
            readonly name: string;
            readonly traceId: string;
            readonly spanId: string;
            readonly parentSpanId?: string;
            readonly attributes?: ReadonlyArray<OtlpAttribute>;
          }>;
        }>;
      }>;
    };
    for (const { resource, scopeSpans } of body.resourceSpans) {
      for (const { spans } of scopeSpans) {
        for (const span of spans) {
          const exported: ExportedSpan = {
            authorization,
            resource: otlpAttributes(resource.attributes),
            name: span.name,
            traceId: span.traceId,
            spanId: span.spanId,
            parentSpanId: span.parentSpanId || undefined,
            attributes: otlpAttributes(span.attributes),
          };
          exportedSpans.push(exported);
          for (const waiter of spanWaiters) {
            if (!waiter.matches(exported)) continue;
            spanWaiters.delete(waiter);
            waiter.resolve(exported);
          }
        }
      }
    }
    return Response.json({});
  };

  const fetchLayer = Layer.effect(
    FetchHttpClient.Fetch,
    Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(httpApi);
      const web = HttpEffect.toWebHandler(handler);
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        // As a browser would report a host it cannot reach.
        if (!reachable || new URL(request.url).origin !== new URL(httpBaseUrl).origin) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        const traceparent = request.headers.get("traceparent");
        if (traceparent !== null) record.traceparents.push(traceparent);
        if (new URL(request.url).pathname === CLIENT_TRACES_PATH) return receiveTraces(request);
        if (stalled !== undefined) {
          stalled.started();
          // Unanswered until the client gives up, as a server that hangs.
          return new Promise((_, reject) =>
            request.signal.addEventListener("abort", () => reject(request.signal.reason)),
          );
        }
        return web(request);
      };
      return fetch;
    }),
  );

  const subscription = <Item>(
    method: RpcMethod,
    afterSequence: EventSequence | undefined,
    snapshot: () => Item,
    matches: (envelope: EventEnvelope) => boolean,
    events: (envelopes: ReadonlyArray<EventEnvelope>) => Item,
  ) => {
    record.subscriptions.push(afterSequence === undefined ? { method } : { method, afterSequence });
    subscriptionsOpened.add();
    if (brokenMethods.has(method)) return Stream.die(DEFECT);
    return Stream.callback<Item, LiveStreamBufferError>((queue) =>
      Effect.gen(function* () {
        const listener = (envelope: EventEnvelope) => {
          if (matches(envelope)) Queue.offerUnsafe(queue, events([envelope]));
        };
        const overflow = () =>
          Queue.failCauseUnsafe(
            queue,
            Cause.fail(new LiveStreamBufferError({ message: "The live event buffer is full." })),
          );
        overflowHandlers.add(overflow);
        yield* Effect.addFinalizer(() => Effect.sync(() => overflowHandlers.delete(overflow)));
        // Like the server, a cursor past the head means another database, and one below the
        // pruned history may have missed events; both start over.
        Queue.offerUnsafe(
          queue,
          afterSequence === undefined ||
            afterSequence > head() ||
            (afterSequence < head() && afterSequence < prunedThrough)
            ? snapshot()
            : events(
                log.filter((envelope) => envelope.sequence > afterSequence && matches(envelope)),
              ),
        );
        listeners.add(listener);
        yield* Effect.addFinalizer(() => Effect.sync(() => listeners.delete(listener)));
      }),
    );
  };

  const commandEvent = (command: ClientCommand): DomainEvent | undefined => {
    switch (command.type) {
      case "workspace.create":
        return { type: "workspace.created", workspaceId: command.workspaceId, name: command.name };
      case "workspace.rename":
        return { type: "workspace.renamed", workspaceId: command.workspaceId, name: command.name };
      case "job.start":
        return {
          type: "job.queued",
          jobId: command.jobId,
          workspaceId: command.workspaceId,
          input: command.input,
        };
      case "job.cancel": {
        const job = jobs.get(command.jobId);
        return job && { type: "job.cancelled", jobId: job.id, workspaceId: job.workspaceId };
      }
    }
  };

  const rpcHandlers = (session: FakeSession) =>
    Layer.mergeAll(
      ToolspellRpcs.toLayer({
        "server.getInfo": () =>
          Effect.sync(() => ({
            ...(options.withoutEnvironmentIdInInfo ? {} : { environmentId }),
            version: serverVersion,
            protocolVersion,
            scopes: session.scopes,
          })),
        "commands.dispatch": (command) =>
          Effect.suspend(() => {
            const known = receipts.get(command.commandId);
            if (known !== undefined) return Effect.succeed({ sequence: known });
            record.commands.push(command);
            const event = commandEvent(command);
            if (event === undefined) {
              return Effect.fail(
                new CommandRejectedError({ commandId: command.commandId, message: "Unknown job." }),
              );
            }
            const { sequence } = emit(event);
            receipts.set(command.commandId, sequence);
            return Effect.succeed({ sequence });
          }),
        "workspaces.subscribe": ({ afterSequence }) =>
          subscription<WorkspacesStreamItem>(
            "workspaces.subscribe",
            afterSequence,
            () => ({
              type: "snapshot" as const,
              sequence: head(),
              workspaces: [...workspaces.values()],
            }),
            ({ event }) => isWorkspaceEvent(event),
            (events) => ({ type: "events" as const, events }),
          ),
        "jobs.subscribe": ({ workspaceId, afterSequence }) =>
          subscription<JobsStreamItem>(
            "jobs.subscribe",
            afterSequence,
            () => ({
              type: "snapshot" as const,
              sequence: head(),
              workspaceId,
              jobs: [...jobs.values()].filter((job) => job.workspaceId === workspaceId),
            }),
            ({ event }) => !isWorkspaceEvent(event) && event.workspaceId === workspaceId,
            (events) => ({ type: "events" as const, events }),
          ),
        "jobs.subscribeProgress": ({ workspaceId }) =>
          brokenMethods.has("jobs.subscribeProgress")
            ? Stream.die(DEFECT)
            : Stream.callback<JobProgressFrame>((queue) =>
                Effect.gen(function* () {
                  const inWorkspace = (update: JobProgressUpdate) =>
                    jobs.get(update.jobId)?.workspaceId === workspaceId;
                  const current = [...progress.values()].filter(inWorkspace);
                  if (current.length > 0) {
                    Queue.offerUnsafe(queue, { type: "progress", updates: current });
                  }
                  const listener = (update: JobProgressUpdate) => {
                    if (inWorkspace(update)) {
                      Queue.offerUnsafe(queue, { type: "progress", updates: [update] });
                    }
                  };
                  progressListeners.add(listener);
                  yield* Effect.addFinalizer(() =>
                    Effect.sync(() => progressListeners.delete(listener)),
                  );
                }),
              ),
        "outbox.listFailed": () => Effect.succeed([]),
        "outbox.retry": () => Effect.succeed(false),
        "auth.createPairingGrant": ({ scopes }) =>
          auth.bootstrapMethods.includes("one-time-token")
            ? Effect.sync(() => {
                const token = nextId("pairing");
                pairingTokens.set(token, scopes);
                record.pairingGrants += 1;
                return { token, scopes, expiresAt: SEEDED_AT + 600_000 };
              })
            : Effect.fail(new PairingLinksDisabledError()),
        "auth.listSessions": () =>
          (brokenMethods.has("auth.listSessions") ? Effect.die(DEFECT) : Effect.void).pipe(
            Effect.as(
              sessions
                .filter((candidate) => !candidate.revoked)
                .map((candidate) => ({
                  id: candidate.id,
                  label:
                    candidate.method === "bearer-access-token" ? "Desktop app" : "Chrome on macOS",
                  scopes: candidate.scopes,
                  createdAt: SEEDED_AT,
                  lastSeenAt: SEEDED_AT,
                  current: candidate === session,
                })),
            ),
          ),
        "auth.revokeSession": ({ sessionId }) =>
          Effect.sync(() => {
            const revoked = sessions.find((candidate) => candidate.id === sessionId);
            if (revoked !== undefined) revoke(revoked);
          }),
        "auth.signOut": () =>
          Effect.sync(() => {
            const interrupted = interruptedSignOut;
            interruptedSignOut = undefined;
            if (interrupted === "unhandled" || interrupted === "crashed") {
              if (interrupted === "crashed") reachable = false;
              for (const connection of connections) closeConnection(connection, 1006);
            } else if (interrupted === "revoked") {
              revoke(session);
            } else {
              session.revoked = true;
              // The socket closes after the answer has gone out.
              runContext?.(
                Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => revoke(session)))),
              );
            }
          }),
      }),
      Layer.succeed(RpcAuthorization)((effect, { rpc }) => {
        const requiredScope = RPC_REQUIRED_SCOPES[rpc._tag as RpcMethod];
        return session.scopes.includes(requiredScope)
          ? effect
          : Effect.fail(new AuthorizationError({ message: "Not allowed.", requiredScope }));
      }),
    );

  const outbound = (frame: string | Uint8Array) => {
    if (options.unreadableReplies === undefined || typeof frame !== "string") return frame;
    const message = JSON.parse(frame);
    if (message._tag !== "Exit" || message.exit._tag !== "Success") return frame;
    return options.unreadableReplies === "frame"
      ? "{not json"
      : JSON.stringify({ ...message, exit: { ...message.exit, value: { unreadable: true } } });
  };

  const accept = Effect.fnUntraced(function* (socket: FakeWebSocket, layerScope: Scope.Scope) {
    record.socketUrls.push(socket.url);
    const url = new URL(socket.url);
    if (!reachable || url.searchParams.get(PROTOCOL_QUERY_PARAM) !== String(protocolVersion)) {
      return socket.closeFromServer(1006);
    }
    const ticket = url.searchParams.get(WS_TICKET_QUERY_PARAM);
    const issued = ticket === null ? undefined : tickets.get(ticket);
    if (ticket !== null && issued?.spent === true) record.reusedTickets.push(ticket);
    const session =
      ticket === null ? live(browserCookie) : issued?.spent === false ? issued.session : undefined;
    if (issued !== undefined) issued.spent = true;
    if (url.pathname !== WS_PATH || session === undefined || session.revoked) {
      return socket.closeFromServer(1006);
    }
    const scope = yield* Scope.fork(layerScope);
    const connection: FakeConnection = { session, socket, scope };
    connections.add(connection);
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => connections.delete(connection)),
    );
    yield* serveRpcSocket(
      socket,
      (protocol) =>
        RpcServer.make(ToolspellRpcs, { disableFatalDefects: true }).pipe(
          Effect.provideService(RpcServer.Protocol, protocol),
          Effect.provide(rpcHandlers(session)),
        ),
      scope,
      outbound,
    );
  });

  const webSocketLayer = Layer.effect(
    Socket.WebSocketConstructor,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const context = yield* Effect.context<never>();
      runContext = (effect) => void Effect.runForkWith(context)(effect);
      yield* Effect.addFinalizer(() => Effect.sync(() => (runContext = undefined)));
      return (url: string) => {
        const socket = new FakeWebSocket(url);
        Effect.runForkWith(context)(accept(socket, scope));
        return socket;
      };
    }),
  );

  const layer = Layer.mergeAll(
    FetchHttpClient.layer.pipe(Layer.provide(fetchLayer)),
    webSocketLayer,
    KeyValueStore.layerMemory,
    KeyValueStoreChanges.layer({ changes: Stream.never }),
    PlatformConnectionSource.layer({ primary: Effect.succeed(target) }),
    Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
    ConnectionWakeups.layer({
      changes: Stream.callback<ConnectionWakeups.ConnectionWakeup>((queue) =>
        Effect.gen(function* () {
          const listener = (reason: ConnectionWakeups.ConnectionWakeup) =>
            void Queue.offerUnsafe(queue, reason);
          wakeupListeners.add(listener);
          wakeupListens.add();
          yield* Effect.addFinalizer(() => Effect.sync(() => wakeupListeners.delete(listener)));
        }),
      ),
    }),
  );

  return {
    layer,
    target,
    record,
    emit,
    reportProgress,
    /** Ends every open subscription with a full buffer, as for a client that read too slowly. */
    overflowSubscriptions: () => {
      for (const overflow of overflowHandlers) overflow();
    },
    /** Ends every open socket, as a network drop or a server restart would. */
    dropConnections: () => {
      for (const connection of connections) closeConnection(connection, 1006);
    },
    /**
     * Signals a wakeup, as the platform does when the app comes back into view. Like a DOM event,
     * it reaches only readers listening now: await `wakeupListens` first.
     */
    wake: (reason: ConnectionWakeups.ConnectionWakeup) => {
      for (const listener of wakeupListeners) listener(reason);
    },
    /**
     * Resolves once readers started listening for wakeups `count` times in all: the supervisor
     * once, and each followed read once per session.
     */
    wakeupListens: wakeupListens.reached,
    /** Resolves once the server has opened `count` subscriptions in all. */
    subscriptionsOpened: subscriptionsOpened.reached,
    /** Stops answering, as a server that went down. */
    goOffline: () => {
      reachable = false;
      for (const connection of connections) closeConnection(connection, 1006);
    },
    /** Revokes the client's session: the browser's cookie, or the bearer token it holds now. */
    revokeClientSession: () => {
      const session = clientSession();
      if (session !== undefined) revoke(session);
    },
    /**
     * Cuts the next sign-out off before its answer: the server ended the session first
     * (`revoked`), never handled it (`unhandled`), or went down without handling it (`crashed`).
     */
    interruptNextSignOut: (kind: "revoked" | "unhandled" | "crashed") =>
      void (interruptedSignOut = kind),
    /** A pairing link's token, as `toolspell pair` prints one. */
    issuePairingToken: () => {
      const token = nextId("pairing");
      pairingTokens.set(token, options.scopes ?? ALL_AUTH_SCOPES);
      return token;
    },
    /** Opens an admin bearer session and returns its token, as the desktop app's sign-in does. */
    issueBearerToken: () => openSession("bearer-access-token").token,
    /** Answers again after `goOffline`, as a server that came back up. */
    comeBack: () => void (reachable = true),
    /**
     * Leaves HTTP requests unanswered, as a hung server, until the client aborts them. Requests
     * after `answerRequests` get answers. Resolves once the first one hangs.
     */
    stallRequests: () =>
      new Promise<void>((resolve) => {
        stalled = { started: resolve };
      }),
    answerRequests: () => void (stalled = undefined),
    /**
     * Comes back as another environment on a new database, as a reinstalled server would: a new
     * id, `seed` as its only events, and every socket dropped. Sessions carry over.
     */
    restartAs: (nextId: string, nextSeed: ReadonlyArray<DomainEvent>) => {
      environmentId = EnvironmentId.make(nextId);
      log.length = 0;
      prunedThrough = 0;
      workspaces.clear();
      jobs.clear();
      progress.clear();
      receipts.clear();
      for (const connection of connections) closeConnection(connection, 1006);
      for (const event of nextSeed) emit(event);
    },
    /** Prunes the event log through its head, keeping the newest event, as retention does. */
    pruneHistory: () => {
      prunedThrough = head();
      log.splice(0, log.length - 1);
    },
    /** Signs this browser in from another tab: the session cookie the browser shares appears. */
    pairInAnotherTab: () => {
      browserCookie = openSession("browser-session-cookie").token;
    },
    /** Makes every later call of `method` end with a server defect. */
    breakMethod: (method: RpcMethod) => void brokenMethods.add(method),
    /** Makes later calls of `method` work again. */
    repairMethod: (method: RpcMethod) => void brokenMethods.delete(method),
    /** The first span the client exported, or exports later, that matches. */
    exportedSpan: (matches: (span: ExportedSpan) => boolean) =>
      new Promise<ExportedSpan>((resolve) => {
        const exported = exportedSpans.find(matches);
        if (exported !== undefined) resolve(exported);
        else spanWaiters.add({ matches, resolve });
      }),
    /** Refuses the client's current session's span exports, as for one that may not send them. */
    refuseTraces: (status: 401 | 403) => {
      const session = clientSession();
      if (session !== undefined) tracesRefused = { session, status };
    },
    /** Each ticket the server issued, and whether a socket spent it. */
    tickets: () => [...tickets].map(([ticket, { spent }]) => ({ ticket, spent })),
  };
};
