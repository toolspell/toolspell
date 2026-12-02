import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  JobId,
  WorkspaceId,
  WS_TICKET_QUERY_PARAM,
  type EventSequence,
} from "@toolspell/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Connection from "../connection/layer.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import {
  BILLING_WORKSPACE_ID,
  DOCS_WORKSPACE_ID,
  makeFakeEnvironment,
  RUNNING_JOB_ID,
  type FakeEnvironment,
} from "../testing/fakeEnvironment.ts";
import { makeToolspellAtoms, type ConnectionStatus } from "./atoms.ts";
import type { WorkspacesView } from "./views.ts";

/**
 * The client's atoms against a fake environment over its fake wire, on the test's clock. Each
 * `until` waits for the atom's first value that matches, which marks the milestone.
 */
const connect = Effect.fn("test.connect")(function* (
  environment: FakeEnvironment,
  /** Replaces the fake's own target, as a platform whose server starts later would. */
  primary?: PlatformConnectionSource.PlatformConnectionSource["Service"]["primary"],
) {
  const clock = yield* Clock.Clock;
  const platform = Layer.mergeAll(
    environment.layer,
    Layer.succeed(Clock.Clock, clock),
    primary === undefined ? Layer.empty : PlatformConnectionSource.layer({ primary }),
  );
  const runtime = Atom.runtime(Connection.layer.pipe(Layer.provideMerge(platform)));
  const atoms = makeToolspellAtoms(runtime);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const until = <A>(atom: Atom.Atom<A>, matches: (value: A) => boolean) =>
    AtomRegistry.toStream(registry, atom).pipe(
      Stream.filter(matches),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const view = <A, E>(
    atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
    matches: (value: A) => boolean,
  ) =>
    until(atom, (result) => AsyncResult.isSuccess(result) && matches(result.value)).pipe(
      Effect.map((result) => (result as AsyncResult.Success<A, E>).value),
    );
  // Mounted for the whole test, so a view keeps its subscription and cursor between waits.
  const mount = (atom: Atom.Atom<unknown>) => AtomRegistry.mount(registry, atom);
  const connection = (status: ConnectionStatus) =>
    until(atoms.connectionAtom, (current) => current === status);
  /** Drops every socket and waits out the reconnect's backoff. */
  const dropAndReconnect = Effect.gen(function* () {
    environment.dropConnections();
    yield* connection("reconnecting");
    yield* TestClock.adjust("1 second");
    yield* connection("connected");
  });
  return { atoms, registry, until, view, mount, connection, dropAndReconnect };
});

const FRESH_WORKSPACE_ID = WorkspaceId.make("workspace-fresh");

const jobProgress =
  (progress: number) =>
  (view: { readonly jobs: ReadonlyArray<{ readonly id: string; readonly progress: number }> }) =>
    view.jobs.find((job) => job.id === RUNNING_JOB_ID)?.progress === progress;

describe("live views over the wire", () => {
  it.effect("a view shows the snapshot, then live events", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.workspacesAtom);
      const first = yield* client.view(
        client.atoms.workspacesAtom,
        (view) => view.workspaces.length > 0,
      );
      assert.deepStrictEqual(first.workspaces.map((workspace) => workspace.name).toSorted(), [
        "Billing service",
        "Docs site",
      ]);

      const renamed = environment.emit({
        type: "workspace.renamed",
        workspaceId: BILLING_WORKSPACE_ID,
        name: "Billing and invoicing",
      });
      const next = yield* client.view(
        client.atoms.workspacesAtom,
        (view) => view.sequence === renamed.sequence,
      );
      assert.isTrue(
        next.workspaces.some((workspace) => workspace.name === "Billing and invoicing"),
      );
      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "workspaces.subscribe" },
      ]);
    }),
  );

  it.effect("a reconnect resumes from the cursor and applies what it missed once", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      yield* client.mount(client.atoms.connectionAtom);
      yield* client.view(jobs, (view) => view.jobs.length > 0);
      const seen = environment.emit({
        type: "job.queued",
        jobId: JobId.make("job-glossary"),
        workspaceId: DOCS_WORKSPACE_ID,
        input: "Build the glossary",
      });
      yield* client.view(jobs, (view) => view.sequence === seen.sequence);

      environment.dropConnections();
      yield* client.connection("reconnecting");
      // Committed while the client is away; only the resume can deliver it.
      environment.emit({
        type: "job.queued",
        jobId: JobId.make("job-sitemap"),
        workspaceId: DOCS_WORKSPACE_ID,
        input: "Generate the sitemap",
      });
      yield* TestClock.adjust("1 second");
      const resumed = yield* client.view(jobs, (view) =>
        view.jobs.some((job) => job.id === "job-sitemap"),
      );

      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "jobs.subscribe" },
        { method: "jobs.subscribe", afterSequence: seen.sequence },
      ]);
      assert.strictEqual(resumed.jobs.filter((job) => job.id === "job-sitemap").length, 1);
      assert.strictEqual(resumed.jobs.length, 5);
    }),
  );

  it.effect("a cursor older than the server's kept history starts over from a snapshot", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      yield* client.mount(client.atoms.connectionAtom);
      const seen = yield* client.view(jobs, (view) => view.jobs.length > 0);

      environment.dropConnections();
      yield* client.connection("reconnecting");
      environment.emit({
        type: "job.queued",
        jobId: JobId.make("job-sitemap"),
        workspaceId: DOCS_WORKSPACE_ID,
        input: "Generate the sitemap",
      });
      // The newest event, the only one retention keeps, belongs to another workspace.
      const head = environment.emit({
        type: "workspace.renamed",
        workspaceId: BILLING_WORKSPACE_ID,
        name: "Billing and invoicing",
      });
      environment.pruneHistory();
      yield* TestClock.adjust("1 second");
      const reset = yield* client.view(jobs, (view) => view.sequence === head.sequence);

      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "jobs.subscribe" },
        { method: "jobs.subscribe", afterSequence: seen.sequence as EventSequence },
      ]);
      assert.strictEqual(reset.jobs.filter((job) => job.id === "job-sitemap").length, 1);
      assert.strictEqual(reset.jobs.length, seen.jobs.length + 1);
    }),
  );

  it.effect("every dropped stream subscribes again on the one new socket", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(client.atoms.workspacesAtom);
      yield* client.mount(jobs);
      yield* client.mount(client.atoms.connectionAtom);
      const workspaces = yield* client.view(
        client.atoms.workspacesAtom,
        (view) => view.workspaces.length > 0,
      );
      const docsJobs = yield* client.view(jobs, (view) => view.jobs.length > 0);

      yield* client.dropAndReconnect;
      const queued = environment.emit({
        type: "job.queued",
        jobId: JobId.make("job-changelog"),
        workspaceId: DOCS_WORKSPACE_ID,
        input: "Write the changelog",
      });
      yield* client.view(jobs, (view) => view.sequence === queued.sequence);

      const resumes = environment.record.subscriptions.slice(2);
      assert.deepStrictEqual(
        resumes.toSorted((a, b) => a.method.localeCompare(b.method)),
        [
          { method: "jobs.subscribe", afterSequence: docsJobs.sequence as EventSequence },
          { method: "workspaces.subscribe", afterSequence: workspaces.sequence as EventSequence },
        ],
      );
      assert.strictEqual(environment.record.socketUrls.length, 2);
    }),
  );

  it.effect("progress streams beside the view, without moving its cursor", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      const first = yield* client.view(jobs, jobProgress(40));
      environment.reportProgress({
        jobId: RUNNING_JOB_ID,
        progress: 50,
        message: "Tokenized 200 of 400 pages",
      });
      const next = yield* client.view(jobs, jobProgress(50));
      assert.strictEqual(next.sequence, first.sequence);
      assert.strictEqual(
        next.jobs.find((job) => job.id === RUNNING_JOB_ID)?.message,
        "Tokenized 200 of 400 pages",
      );
    }),
  );

  it.effect("a defect on the progress stream fails the jobs view", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      environment.breakMethod("jobs.subscribeProgress");
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      yield* client.until(jobs, (result) => AsyncResult.isFailure(result));
    }),
  );

  it.effect("a stream the server ended for reading too slowly resumes from its cursor", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      const loaded = yield* client.view(jobs, (view) => view.jobs.length > 0);

      environment.overflowSubscriptions();
      // Committed after the stream ended; only the resume can deliver it.
      environment.emit({
        type: "job.queued",
        jobId: JobId.make("job-sitemap"),
        workspaceId: DOCS_WORKSPACE_ID,
        input: "Generate the sitemap",
      });
      yield* TestClock.adjust("1 second");
      yield* client.view(jobs, (view) => view.jobs.some((job) => job.id === "job-sitemap"));

      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "jobs.subscribe" },
        { method: "jobs.subscribe", afterSequence: loaded.sequence as EventSequence },
      ]);
      // The socket stayed up; only the stream started over.
      assert.strictEqual(environment.record.socketUrls.length, 1);
    }),
  );

  it.effect("coming back into view resumes each view and reloads the sessions", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      yield* client.mount(client.atoms.sessionsAtom);
      yield* client.view(jobs, (view) => view.jobs.length > 0);
      const listed = yield* client.view(client.atoms.sessionsAtom, (list) => list.length > 0);
      // The supervisor, the jobs view and the sessions.
      yield* Effect.promise(() => environment.wakeupListens(3));
      environment.issueBearerToken();

      environment.wake("network-changed");
      const queued = environment.emit({
        type: "job.queued",
        jobId: JobId.make("job-sitemap"),
        workspaceId: DOCS_WORKSPACE_ID,
        input: "Generate the sitemap",
      });
      yield* client.view(jobs, (view) => view.sequence === queued.sequence);
      assert.strictEqual(environment.record.subscriptions.length, 1);

      environment.wake("network-changed");
      environment.wake("application-active");
      yield* client.view(client.atoms.sessionsAtom, (list) => list.length === listed.length + 1);
      yield* Effect.promise(() => environment.subscriptionsOpened(2));
      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "jobs.subscribe" },
        { method: "jobs.subscribe", afterSequence: queued.sequence },
      ]);
      assert.strictEqual(environment.record.socketUrls.length, 1);
    }),
  );

  it.effect("the resubscribe delay starts over on a new session and on coming back into view", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      const jobs = client.atoms.jobsAtom(DOCS_WORKSPACE_ID);
      yield* client.mount(jobs);
      yield* client.mount(client.atoms.connectionAtom);
      yield* client.view(jobs, (view) => view.jobs.length > 0);
      const opened = (count: number) =>
        Effect.promise(() => environment.subscriptionsOpened(count));
      const overflowAndResume = Effect.fn("test.overflowAndResume")(function* (
        delay: number,
        count: number,
      ) {
        environment.overflowSubscriptions();
        yield* TestClock.adjust(delay);
        yield* opened(count);
      });

      yield* overflowAndResume(250, 2);
      yield* overflowAndResume(500, 3);

      yield* client.dropAndReconnect;
      yield* opened(4);
      yield* overflowAndResume(250, 5);

      // The supervisor once, the jobs view once per session.
      yield* Effect.promise(() => environment.wakeupListens(3));
      environment.wake("application-active");
      yield* opened(6);
      yield* overflowAndResume(250, 7);
    }),
  );

  it.effect("a command goes over the socket, and a retried one gets its first answer", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.connectionAtom);
      yield* client.connection("connected");
      const command = {
        type: "workspace.rename",
        commandId: CommandId.make("command-rename-docs"),
        workspaceId: DOCS_WORKSPACE_ID,
        name: "Documentation",
      } as const;
      const dispatch = () => client.atoms.dispatch.run(client.registry, command);
      const first = yield* dispatch();
      const retried = yield* dispatch();
      assert.deepStrictEqual(retried, first);
      assert.strictEqual(environment.record.commands.length, 1);
    }),
  );

  it.effect("a pairing link grants only the scopes it was created with", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.connectionAtom);
      yield* client.connection("connected");

      const grant = yield* client.atoms.createPairingGrant.run(client.registry, ["read"]);
      const session = yield* client.atoms.pair.run(client.registry, grant.token);
      assert.deepStrictEqual(session.scopes, ["read"]);
    }),
  );

  it.effect("a command fails at once while the server has not answered who it is", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      environment.goOffline();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.accessAtom);
      yield* client.until(client.atoms.accessAtom, (access) => access.status === "unreachable");

      const error = yield* client.atoms.dispatch
        .run(client.registry, {
          type: "workspace.rename",
          commandId: CommandId.make("command-offline"),
          workspaceId: DOCS_WORKSPACE_ID,
          name: "Documentation",
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "EnvironmentRpcUnavailableError");

      // Reconnecting never replays it.
      environment.comeBack();
      yield* TestClock.adjust("5 seconds");
      yield* client.until(client.atoms.accessAtom, (access) => access.status === "paired");
      assert.deepStrictEqual(environment.record.commands, []);
    }),
  );

  const readySignOut = Effect.fn("test.readySignOut")(function* (
    interrupt?: Parameters<ReturnType<typeof makeFakeEnvironment>["interruptNextSignOut"]>[0],
  ) {
    const environment = makeFakeEnvironment();
    const client = yield* connect(environment);
    yield* client.mount(client.atoms.workspacesAtom);
    yield* client.mount(client.atoms.accessAtom);
    yield* client.view(client.atoms.workspacesAtom, (view) => view.workspaces.length > 0);
    const accessStatuses: Array<string> = [];
    const cancel = client.registry.subscribe(client.atoms.accessAtom, (access) =>
      accessStatuses.push(access.status),
    );
    yield* Effect.addFinalizer(() => Effect.sync(cancel));
    if (interrupt !== undefined) environment.interruptNextSignOut(interrupt);
    const signOut = client.atoms.signOut.run(client.registry, undefined);
    return { environment, client, accessStatuses, signOut };
  });

  it.effect("an answered sign-out leaves the app even when the server cannot be reached", () =>
    Effect.gen(function* () {
      const { environment, client, signOut } = yield* readySignOut();

      yield* signOut;
      environment.goOffline();
      yield* TestClock.adjust("1 second");
      yield* client.until(client.atoms.accessAtom, (access) => access.status === "unreachable");
    }),
  );

  // The server may end the session and then the socket before the answer goes out.
  it.effect("a sign-out cut off after the session ended leaves the app", () =>
    Effect.gen(function* () {
      const { client, signOut } = yield* readySignOut("revoked");

      yield* signOut;
      yield* client.until(client.atoms.accessAtom, (access) => access.status === "unpaired");
    }),
  );

  it.effect.each([
    { reason: "the server never handled it", interrupt: "unhandled", sessionLive: true },
    { reason: "the server went down", interrupt: "crashed", sessionLive: false },
  ] as const)(
    "a sign-out cut off is reported as uncertain and the app stays when $reason",
    ({ interrupt, sessionLive }) =>
      Effect.gen(function* () {
        const { client, accessStatuses, signOut } = yield* readySignOut(interrupt);

        const error = yield* Effect.flip(signOut);
        assert.deepInclude(error, { _tag: "SignOutUncertainError", sessionLive });
        yield* TestClock.adjust("1 second");
        assert.notInclude(accessStatuses, "unpaired");
        assert.notInclude(accessStatuses, "connecting");
        yield* client.until(client.atoms.connectionAtom, (connection) =>
          sessionLive ? connection === "connected" : connection === "reconnecting",
        );
      }),
  );
});

describe("bearer credentials over the wire", () => {
  it.effect("each socket opens with a fresh ticket the server has not seen", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment({ credential: "bearer" });
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.workspacesAtom);
      yield* client.mount(client.atoms.connectionAtom);
      yield* client.connection("connected");
      yield* client.dropAndReconnect;

      const used = environment.record.socketUrls.map(
        (url) => new URL(url).searchParams.get(WS_TICKET_QUERY_PARAM) ?? "",
      );
      assert.strictEqual(used.length, 2);
      assert.notStrictEqual(used[0], used[1]);
      assert.deepStrictEqual(
        environment.tickets(),
        used.map((ticket) => ({ ticket, spent: true })),
      );
      assert.deepStrictEqual(environment.record.reusedTickets, []);
      assert.strictEqual(environment.record.tokenRenewals, 1);
    }),
  );

  it.effect("a refused token is replaced through the provider, never by pairing", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment({ credential: "bearer" });
      const client = yield* connect(environment);
      const accessStatuses: Array<string> = [];
      const cancel = client.registry.subscribe(
        client.atoms.accessAtom,
        (access) => accessStatuses.push(access.status),
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(cancel));
      yield* client.mount(client.atoms.workspacesAtom);
      yield* client.view(client.atoms.workspacesAtom, (view) => view.workspaces.length > 0);

      environment.revokeClientSession();
      yield* client.connection("reconnecting");
      yield* TestClock.adjust("1 second");
      yield* client.connection("connected");

      assert.strictEqual(environment.record.tokenRenewals, 2);
      assert.notInclude(accessStatuses, "unpaired");
      assert.strictEqual(environment.record.socketUrls.length, 2);
    }),
  );
});

describe("finding the environment over the wire", () => {
  const paired = (access: { readonly status: string }) => access.status === "paired";
  const unreachable = (access: { readonly status: string }) => access.status === "unreachable";

  it.effect("connects once a pairing link pairs a browser it already found unpaired", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment({ paired: false });
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.accessAtom);
      yield* client.until(client.atoms.accessAtom, (access) => access.status === "unpaired");

      const paired = yield* client.atoms.pair.run(client.registry, environment.issuePairingToken());
      assert.isTrue(paired.authenticated);
      yield* client.until(client.atoms.accessAtom, (access) => access.status === "paired");
    }),
  );

  it.effect("finds a server that was down at page load without a click", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      environment.goOffline();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.accessAtom);
      yield* client.until(client.atoms.accessAtom, unreachable);

      environment.comeBack();
      yield* TestClock.adjust("5 seconds");
      yield* client.until(client.atoms.accessAtom, paired);
    }),
  );

  it.effect("waits for a target whose server is still starting, however long it takes", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment({ credential: "bearer" });
      const started = yield* Deferred.make<void>();
      const client = yield* connect(
        environment,
        Deferred.await(started).pipe(Effect.as(environment.target)),
      );
      const statuses: Array<string> = [];
      const cancel = client.registry.subscribe(
        client.atoms.accessAtom,
        (access) => statuses.push(access.status),
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(cancel));
      // Longer than any descriptor request may take, as a database upgrade can be.
      yield* TestClock.adjust("2 minutes");
      assert.deepStrictEqual(statuses, ["connecting"]);

      yield* Deferred.succeed(started, undefined);
      yield* client.until(client.atoms.accessAtom, paired);
    }),
  );

  it.effect("gives up on a descriptor request that hangs, and asks again", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const stalled = environment.stallRequests();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.accessAtom);
      yield* Effect.promise(() => stalled);
      yield* TestClock.adjust("15 seconds");
      yield* client.until(client.atoms.accessAtom, unreachable);

      environment.answerRequests();
      yield* TestClock.adjust("5 seconds");
      yield* client.until(client.atoms.accessAtom, paired);
    }),
  );

  it.effect.each(["value", "frame"] as const)(
    "asks for an update instead of retrying when the server's %s cannot be decoded",
    (unreadableReplies) =>
      Effect.gen(function* () {
        const environment = makeFakeEnvironment({ unreadableReplies });
        const client = yield* connect(environment);
        yield* client.mount(client.atoms.accessAtom);
        yield* client.until(client.atoms.accessAtom, (access) => access.status === "incompatible");

        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(environment.record.socketUrls.length, 1);
      }),
  );

  it.effect("starts views over from a snapshot when another environment answers", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      yield* client.mount(client.atoms.workspacesAtom);
      yield* client.mount(client.atoms.connectionAtom);
      yield* client.view(client.atoms.workspacesAtom, (view) => view.workspaces.length === 2);

      environment.restartAs("environment-reinstalled", [
        { type: "workspace.created", workspaceId: FRESH_WORKSPACE_ID, name: "Fresh start" },
      ]);
      yield* client.connection("reconnecting");
      yield* TestClock.adjust("1 second");
      const fresh = yield* client.view(client.atoms.workspacesAtom, (view) =>
        view.workspaces.some((workspace) => workspace.id === FRESH_WORKSPACE_ID),
      );

      assert.deepStrictEqual(
        fresh.workspaces.map((workspace) => workspace.name),
        ["Fresh start"],
      );
      // A cursor from the old environment would mean nothing to the new one.
      assert.deepStrictEqual(environment.record.subscriptions.at(-1), {
        method: "workspaces.subscribe",
      });
    }),
  );
});

describe("a view after its last reader leaves", () => {
  const hasWorkspaces = (view: WorkspacesView) => view.workspaces.length > 0;
  // The registry lets go of an unread atom in a task of its own, on the next scheduler turn.
  const registryTurn = Effect.promise(
    () =>
      new Promise<void>((resolve) =>
        (globalThis as unknown as { setImmediate: (task: () => void) => void }).setImmediate(
          resolve,
        ),
      ),
  );
  /** Reads the view while mounted, then leaves, as a page that closes does. */
  const visit = <A>(client: Effect.Success<ReturnType<typeof connect>>, read: Effect.Effect<A>) =>
    Effect.scoped(client.mount(client.atoms.workspacesAtom).pipe(Effect.andThen(read))).pipe(
      Effect.tap(() => registryTurn),
    );

  it.effect("keeps its data and subscription for a reader that comes back", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      yield* visit(client, client.view(client.atoms.workspacesAtom, hasWorkspaces));

      const again = yield* visit(
        client,
        Effect.sync(() => client.registry.get(client.atoms.workspacesAtom)),
      );
      assert.isTrue(AsyncResult.isSuccess(again));
      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "workspaces.subscribe" },
      ]);
    }),
  );

  it.effect("lets go once nobody read it for the idle time, and starts over", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      const client = yield* connect(environment);
      // The registry sweeps idle atoms on wall-clock timers.
      vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      yield* visit(client, client.view(client.atoms.workspacesAtom, hasWorkspaces));

      vi.advanceTimersByTime(6 * 60_000);
      yield* visit(client, client.view(client.atoms.workspacesAtom, hasWorkspaces));
      assert.deepStrictEqual(environment.record.subscriptions, [
        { method: "workspaces.subscribe" },
        { method: "workspaces.subscribe" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("subscribes again for a reader that comes back to a failed view", () =>
    Effect.gen(function* () {
      const environment = makeFakeEnvironment();
      environment.breakMethod("workspaces.subscribe");
      const client = yield* connect(environment);
      yield* visit(
        client,
        client.until(client.atoms.workspacesAtom, (result) => AsyncResult.isFailure(result)),
      );

      environment.repairMethod("workspaces.subscribe");
      yield* visit(client, client.view(client.atoms.workspacesAtom, hasWorkspaces));
      assert.strictEqual(environment.record.subscriptions.length, 2);
    }),
  );
});
