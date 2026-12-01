// Adapted from T3 Code (MIT): apps/web/src/observability/clientTracer.ts and clientTracing.ts.
import { CLIENT_TRACES_PATH } from "@toolspell/contracts";
import { redactCauseCredentials, redactCredentials } from "@toolspell/shared/redaction";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import { HttpClient } from "effect/http";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { authorizeHttpClient } from "../authorization/credential.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import type { Access } from "../state/atoms.ts";

const DEFAULT_EXPORT_INTERVAL = "1 second";

/** Where spans go once tracing is on; until then, and after a rejection, they stay local. */
export class ClientTraceDelegate extends Context.Service<
  ClientTraceDelegate,
  { readonly set: (tracer: Tracer.Tracer | null) => void }
>()("@toolspell/client-runtime/observability/clientTracing/ClientTraceDelegate") {}

/**
 * The runtime's tracer, installed before any exporter exists, so every span reaches whichever
 * exporter is configured later.
 */
export const layer = Layer.effectContext(
  Effect.sync(() => {
    let delegate: Tracer.Tracer | null = null;
    const tracer = Tracer.make({
      span: (options) => delegate?.span(options) ?? new Tracer.NativeSpan(options),
    });
    return Context.make(Tracer.Tracer, tracer).pipe(
      Context.add(ClientTraceDelegate, {
        set: (next) => {
          delegate = next;
        },
      }),
    );
  }),
);

const withoutQuery = (url: string) => {
  if (!URL.canParse(url)) return redactCredentials(url);
  const parsed = new URL(url);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
};

// Like the server's logs: no credential leaves the client in a span, and no query string, which
// is where socket tickets travel.
const redactAttribute = (key: string, value: unknown) => {
  if (typeof value !== "string") return value;
  return key === "url.full" ? withoutQuery(value) : redactCredentials(value);
};

const redactAttributes = (attributes: Record<string, unknown> | undefined) =>
  attributes === undefined
    ? undefined
    : Object.fromEntries(
        Object.entries(attributes)
          .filter(([key]) => key !== "url.query")
          .map(([key, value]) => [key, redactAttribute(key, value)]),
      );

class RedactingSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly #span: Tracer.Span;
  constructor(span: Tracer.Span) {
    this.#span = span;
  }
  get name() {
    return this.#span.name;
  }
  get spanId() {
    return this.#span.spanId;
  }
  get traceId() {
    return this.#span.traceId;
  }
  get parent() {
    return this.#span.parent;
  }
  get annotations() {
    return this.#span.annotations;
  }
  get status() {
    return this.#span.status;
  }
  get attributes() {
    return this.#span.attributes;
  }
  get links() {
    return this.#span.links;
  }
  get sampled() {
    return this.#span.sampled;
  }
  get kind() {
    return this.#span.kind;
  }
  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    this.#span.end(
      endTime,
      Exit.isSuccess(exit) ? exit : Exit.failCause(redactCauseCredentials(exit.cause)),
    );
  }
  attribute(key: string, value: unknown) {
    if (key === "url.query") return;
    this.#span.attribute(key, redactAttribute(key, value));
  }
  event(name: string, startTime: bigint, attributes?: Record<string, unknown>) {
    this.#span.event(redactCredentials(name), startTime, redactAttributes(attributes));
  }
  addLinks(links: ReadonlyArray<Tracer.SpanLink>) {
    this.#span.addLinks(links);
  }
}

const redacting = (tracer: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({ span: (options) => new RedactingSpan(tracer.span(options)) });

export interface ClientTracingOptions {
  readonly resource: {
    readonly serviceName: string;
    readonly serviceVersion: string;
    readonly attributes: Record<string, unknown>;
  };
  readonly exportInterval?: Duration.Input;
}

/**
 * Exports this client's spans to the primary environment, batched, as OTLP/HTTP JSON with the
 * target's credential, while its session may operate. HTTP calls carry `traceparent` and `b3`, so
 * the server's spans join the client's traces. A refusal (401, 403) turns export off until access
 * or the session changes, instead of asking again. True while on.
 */
export const makeClientTracingAtom = <ER>(
  runtime: Atom.AtomRuntime<
    ClientTraceDelegate | PlatformConnectionSource.PlatformConnectionSource | HttpClient.HttpClient,
    ER
  >,
  atoms: {
    readonly accessAtom: Atom.Atom<Access>;
    readonly connectedSessionAtom: Atom.Atom<AsyncResult.AsyncResult<string, unknown>>;
  },
  options: ClientTracingOptions,
) =>
  runtime
    .atom((get) => {
      const access = get(atoms.accessAtom);
      const enabled = access.status === "paired" && access.scopes.includes("operate");
      // Built ahead, so a refusal knows which session it came from.
      get.mount(atoms.connectedSessionAtom);
      return Effect.gen(function* () {
        if (!enabled) return false;
        const delegate = yield* ClientTraceDelegate;
        const sessionOf = (result: AsyncResult.AsyncResult<string, unknown>) =>
          Option.getOrUndefined(AsyncResult.value(result));
        let refused = false;
        const refuse = () => {
          delegate.set(null);
          get.setSelf(AsyncResult.success(false));
          if (refused) return;
          refused = true;
          // Another tab can replace the shared cookie's session with one of the same scopes.
          const refusedIn = sessionOf(get.once(atoms.connectedSessionAtom));
          get.subscribe(atoms.connectedSessionAtom, (next) => {
            if (sessionOf(next) !== refusedIn) get.refreshSelf();
          });
        };
        const source = yield* PlatformConnectionSource.PlatformConnectionSource;
        const target = yield* source.primary;
        const authorize = authorizeHttpClient(target.credential);
        const http = yield* HttpClient.HttpClient;
        const client = (authorize === undefined ? http : authorize(http)).pipe(
          HttpClient.tap((response) =>
            response.status === 401 || response.status === 403 ? Effect.sync(refuse) : Effect.void,
          ),
        );
        const tracer = yield* OtlpTracer.make({
          url: environmentEndpointUrl(target.httpBaseUrl, CLIENT_TRACES_PATH),
          exportInterval: options.exportInterval ?? DEFAULT_EXPORT_INTERVAL,
          resource: options.resource,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provide(Layer.merge(OtlpSerialization.layerJson, OtlpExporter.layerFlusher)),
        );
        delegate.set(redacting(tracer));
        yield* Effect.addFinalizer(() => Effect.sync(() => delegate.set(null)));
        return true;
      }).pipe(Effect.orElseSucceed(() => false));
    })
    .pipe(Atom.withLabel("toolspell:client-tracing"));
