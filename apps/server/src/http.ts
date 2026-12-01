// Browser API CORS adapted from T3 Code (MIT): apps/server/src/http.ts and httpCors.ts.
import {
  CLIENT_TRACES_PATH,
  DESKTOP_APP_ORIGINS,
  EnvironmentHttpApi,
  PROTOCOL_VERSION,
  WS_PATH,
} from "@toolspell/contracts";
import { OtlpTraceData } from "@toolspell/shared/observability";
import * as ByteSize from "effect/ByteSize";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  HttpEffect,
  HttpMiddleware,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as AuthHttp from "./auth/http.ts";
import { ServerConfig } from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ClientTraces from "./observability/ClientTraces.ts";

// Every body and socket message this server reads is a small JSON request; nothing uploads.
export const MAX_REQUEST_BYTES = 64 * 1024;
// A client's span batch, which its exporter sends about once a few seconds.
export const CLIENT_TRACES_MAX_BYTES = 1024 * 1024;

const pathOf = (url: string) => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

const maxBodyBytes = (url: string) =>
  pathOf(url) === CLIENT_TRACES_PATH ? CLIENT_TRACES_MAX_BYTES : MAX_REQUEST_BYTES;

const bodyTooLarge = HttpServerResponse.jsonUnsafe(
  { message: "Request body is too large." },
  { status: 413 },
);

/**
 * Caps every HTTP request body, on every route. A declared length over the cap gets 413 before
 * any byte is read; a chunked body gets it as soon as the bytes read pass the cap. WebSocket
 * messages are capped by the server's `websocket.maxPayload`, not here.
 */
const bodySizeLimit = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const maxBytes = maxBodyBytes(request.url);
      if (Number(request.headers["content-length"] ?? 0) > maxBytes) return bodyTooLarge;
      return yield* httpEffect.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(maxBytes)),
      );
    }),
  { global: true },
);

const CORS_ALLOWED_METHODS = ["GET", "POST", "OPTIONS"];
const CORS_ALLOWED_HEADERS = ["authorization", "b3", "traceparent", "content-type", "dpop"];
const CORS_MAX_AGE_SECONDS = 600;

const withVaryOrigin = (response: HttpServerResponse.HttpServerResponse) => {
  const vary = response.headers.vary;
  if (vary?.split(",").some((token) => token.trim().toLowerCase() === "origin")) return response;
  return HttpServerResponse.setHeader(response, "vary", vary ? `${vary}, Origin` : "Origin");
};

/**
 * Any origin reads the API without credentials, so bearer clients elsewhere work. In dev, Vite's
 * and the desktop window's origins get a credentialed answer instead. A cookie never authenticates
 * a page on another origin either way (`EnvironmentAuth.authenticateRequest`).
 */
const browserApiCors = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const wildcardCors = HttpMiddleware.cors({
      allowedMethods: CORS_ALLOWED_METHODS,
      allowedHeaders: CORS_ALLOWED_HEADERS,
      maxAge: CORS_MAX_AGE_SECONDS,
    });
    if (Option.isNone(config.devWebOrigin)) {
      return HttpRouter.middleware(wildcardCors, { global: true });
    }
    const devOrigins: ReadonlySet<string> = new Set([
      config.devWebOrigin.value,
      ...DESKTOP_APP_ORIGINS,
      ...config.devAllowedOrigins,
    ]);
    const devCors = HttpMiddleware.cors({
      allowedOrigins: [...devOrigins],
      credentials: true,
      allowedMethods: CORS_ALLOWED_METHODS,
      allowedHeaders: CORS_ALLOWED_HEADERS,
      maxAge: CORS_MAX_AGE_SECONDS,
    });
    // The answer depends on Origin, so a cache must not hand one origin's answer to another.
    return HttpRouter.middleware(
      (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          const origin = request.headers.origin;
          if (origin !== undefined && devOrigins.has(origin)) return devCors(httpEffect);
          if (request.method === "OPTIONS") {
            return Effect.map(wildcardCors(httpEffect), withVaryOrigin);
          }
          return HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(withVaryOrigin(response)),
          ).pipe(Effect.andThen(wildcardCors(httpEffect)));
        }),
      { global: true },
    );
  }),
);

const layerMetadata = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  // Untraced: builds the handlers once, at startup.
  Effect.fnUntraced(function* (handlers) {
    const config = yield* ServerConfig;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    return handlers
      .handle("health", () =>
        Effect.succeed({ ok: true, version: config.version, protocolVersion: PROTOCOL_VERSION }),
      )
      .handle(
        "descriptor",
        Effect.fn("environment.metadata.descriptor")(
          function* ({ request }) {
            return yield* environment.getDescriptor(request);
          },
          Effect.catchTags({ SqlError: Effect.die }),
        ),
      );
  }),
);

/** The typed API's routes: health, the environment descriptor, and auth. */
const apiRoutes = HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
  Layer.provide(Layer.mergeAll(layerMetadata, AuthHttp.layer)),
  Layer.provide(Layer.mergeAll(AuthHttp.layerSameOrigin, AuthHttp.layerAuthenticated)),
);

const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;

/** Hash sources for index.html's attribute-less inline scripts, such as the theme boot script. */
const inlineScriptSources = Effect.fn("http.inlineScriptSources")(function* (html: string) {
  const digest = yield* Digest.Digest;
  return yield* Effect.forEach(html.matchAll(INLINE_SCRIPT), ([, script = ""]) =>
    // Browsers hash the text after the HTML parser turned CRLF into LF.
    digest
      .digest(Digest.sha256, new TextEncoder().encode(script.replace(/\r\n?/g, "\n")))
      .pipe(Effect.map((hash) => `'sha256-${Base64.encode(hash)}'`)),
  );
});

// Inline style attributes come from React and Base UI, so styles allow them. An inline script
// runs only when index.html shipped it, by hash.
// 'self' covers same-origin WebSockets in current browsers; the explicit sources cover older ones.
const contentSecurityPolicy = (host: string | undefined, scripts: ReadonlyArray<string>) =>
  [
    "default-src 'self'",
    ["script-src 'self'", ...scripts].join(" "),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    host !== undefined && /^[\w.:[\]-]+$/.test(host)
      ? `connect-src 'self' ws://${host} wss://${host}`
      : "connect-src 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");

// Vite names each file it emits under assets/ by its content, so a new build means new URLs.
// A file copied from the web app's public/ keeps its name; never put one in public/assets/.
const HASHED_ASSET_PATH = /^\/assets\/.+-[\w-]{8}\.[^/]+$/;

const withClientHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  response: HttpServerResponse.HttpServerResponse,
  scripts: ReadonlyArray<string>,
) => {
  if (response.headers["content-type"]?.startsWith("text/html")) {
    // Pages name the current bundle, so they are always fetched again. Size and mtime can stay
    // the same across builds, so they are not offered as validators either.
    return response.pipe(
      HttpServerResponse.removeHeader("etag"),
      HttpServerResponse.removeHeader("last-modified"),
      HttpServerResponse.setHeaders({
        "Cache-Control": "no-cache",
        "Content-Security-Policy": contentSecurityPolicy(request.headers.host, scripts),
      }),
    );
  }
  const hashed = HASHED_ASSET_PATH.test(new URL(request.url, "http://localhost").pathname);
  return HttpServerResponse.setHeader(
    response,
    "Cache-Control",
    hashed ? "public, max-age=31536000, immutable" : "no-cache",
  );
};

/** The built web client, when this server serves one. In dev, Vite serves it with its own headers. */
export const staticRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    if (Option.isNone(config.staticDir)) return Layer.empty;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const html = yield* fs
      .readFileString(path.join(config.staticDir.value, "index.html"))
      .pipe(Effect.orElseSucceed(() => ""));
    const scripts = yield* inlineScriptSources(html).pipe(Effect.provide(Digest.layerWebCrypto));
    const serve = yield* HttpStaticServer.make({ root: config.staticDir.value, spa: true });
    return HttpRouter.add("GET", "/*", (request) =>
      serve.pipe(
        Effect.map((response) => withClientHeaders(request, response, scripts)),
        Effect.catch(HttpServerRespondable.toResponse),
      ),
    );
  }),
);

const decodeTraceData = Schema.decodeUnknownEffect(OtlpTraceData);

const jsonResponse = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ message }, { status });

/** A client's spans, from the OTLP/HTTP JSON exporter of a paired session that may operate. */
const clientTracesRoute = HttpRouter.add(
  "POST",
  CLIENT_TRACES_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* auth.authenticateRequest(request).pipe(
      Effect.asSome,
      Effect.catchTags({
        MissingSessionCredentialError: () => Effect.succeedNone,
        SessionCredentialInvalidError: () => Effect.succeedNone,
        SqlError: Effect.die,
      }),
    );
    if (Option.isNone(session)) return jsonResponse(401, "Pair this device first.");
    if (!session.value.scopes.includes("operate")) {
      return jsonResponse(403, "This session may not send traces.");
    }
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      return jsonResponse(415, "Send OTLP/HTTP JSON.");
    }
    const data = yield* request.json.pipe(Effect.flatMap(decodeTraceData), Effect.result);
    if (Result.isFailure(data)) {
      // A chunked body has no declared length to refuse it by up front.
      const { failure } = data;
      return failure._tag === "HttpServerError" &&
        failure.reason._tag === "RequestParseError" &&
        failure.reason.reason === "BodyTooLarge"
        ? bodyTooLarge
        : jsonResponse(400, "Expected an OTLP trace export request.");
    }
    const traces = yield* ClientTraces.ClientTraces;
    return yield* traces.ingest(data.success).pipe(
      Effect.as(HttpServerResponse.jsonUnsafe({})),
      Effect.catchTags({
        ClientTraceExportError: (error) =>
          Effect.as(
            Effect.logWarning("Could not forward client spans.", error),
            jsonResponse(502, "Trace export failed."),
          ),
      }),
    );
  }).pipe(
    // A span per export would add more to the trace file than the export brings.
    Effect.withTracerEnabled(false),
  ),
);

// Health checks poll, and a page load fetches a dozen files; their spans would bury the rest.
const TRACED_PREFIXES = ["/api/", "/.well-known/", "/oauth/"];

/** Health, client spans, and the web client's files go untraced. */
const isUntracedRequest = (request: HttpServerRequest.HttpServerRequest) => {
  const path = pathOf(request.url);
  if (path === "/health" || path === CLIENT_TRACES_PATH) return true;
  return (
    request.method === "GET" &&
    path !== WS_PATH &&
    !TRACED_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
};

export const layerUntracedRequests = Layer.succeed(HttpMiddleware.TracerDisabledWhen)(
  isUntracedRequest,
);

export const routes = Layer.mergeAll(
  bodySizeLimit,
  browserApiCors,
  apiRoutes,
  clientTracesRoute,
  staticRoutes,
);
