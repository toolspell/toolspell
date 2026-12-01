// The window's origin: a privileged custom scheme that serves the built web client from the app's
// files, or in development forwards to the dev runner's Vite. It never depends on the server's
// port. Adapted from T3 Code (MIT): apps/desktop/src/electron/ElectronProtocol.ts.
import {
  DESKTOP_APP_HOST,
  DESKTOP_APP_SCHEME,
  DESKTOP_DEV_APP_SCHEME,
} from "@toolspell/contracts/desktop";
import {
  cacheControl,
  contentSecurityPolicy,
  environmentConnectSources,
  inlineScriptSources,
} from "@toolspell/shared/webClientHeaders";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

export const getDesktopScheme = (isDevelopment: boolean) =>
  isDevelopment ? DESKTOP_DEV_APP_SCHEME : DESKTOP_APP_SCHEME;

export const getDesktopOrigin = (isDevelopment: boolean) =>
  `${getDesktopScheme(isDevelopment)}://${DESKTOP_APP_HOST}`;

export const getDesktopUrl = (isDevelopment: boolean) => `${getDesktopOrigin(isDevelopment)}/`;

/** Node gives a custom scheme's URL the origin "null", so the scheme and host are compared. */
export const isDesktopAppUrl = (url: string, isDevelopment: boolean) => {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return (
    parsed.protocol === `${getDesktopScheme(isDevelopment)}:` && parsed.host === DESKTOP_APP_HOST
  );
};

/** Where the window says why the app could not load; the scheme serves it in every mode. */
const LOAD_FAILED_PATH = "/__toolspell/load-failed";

export const loadFailedUrl = (isDevelopment: boolean, reason: string) =>
  `${getDesktopOrigin(isDevelopment)}${LOAD_FAILED_PATH}?${new URLSearchParams({ reason })}`;

export const isLoadFailedUrl = (url: string, isDevelopment: boolean) =>
  isDesktopAppUrl(url, isDevelopment) && new URL(url).pathname === LOAD_FAILED_PATH;

export class ElectronProtocolRegistrationError extends Schema.TaggedError<ElectronProtocolRegistrationError>()(
  "ElectronProtocolRegistrationError",
  { scheme: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not serve the app on the ${this.scheme} scheme.`;
  }
}

class ElectronProtocolFetchError extends Schema.TaggedError<ElectronProtocolFetchError>()(
  "ElectronProtocolFetchError",
  { cause: Schema.Defect() },
) {}

export type DesktopProtocolSource =
  | { readonly _tag: "Assets"; readonly directory: string }
  | {
      readonly _tag: "DevServer";
      readonly origin: string;
      /** Proves the origin is the dev runner's Vite. Nothing is forwarded before it succeeds. */
      readonly prove: Effect.Effect<void, { readonly message: string }>;
    };

export interface DesktopProtocolRegistrationInput {
  readonly scheme: string;
  readonly source: DesktopProtocolSource;
  /**
   * The environments the page connects to, such as the app's own server. The policy is built
   * once, so each origin must stay the same while the app runs.
   */
  readonly environmentOrigins: ReadonlyArray<string>;
  /** The log the error pages point to. */
  readonly logPath: string;
}

export class ElectronProtocol extends Context.Service<
  ElectronProtocol,
  {
    /** Serves the scheme until the scope closes. */
    readonly registerDesktopProtocol: (
      input: DesktopProtocolRegistrationInput,
    ) => Effect.Effect<void, ElectronProtocolRegistrationError, Scope.Scope>;
  }
>()("@toolspell/desktop/electron/ElectronProtocol") {}

// Must run synchronously before Electron emits ready.
const registerSchemePrivileges = Effect.sync(() =>
  Electron.protocol.registerSchemesAsPrivileged([
    {
      scheme: DESKTOP_APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        // Custom schemes must opt into V8 caching; dev URLs serve changing code.
        codeCache: true,
      },
    },
    {
      scheme: DESKTOP_DEV_APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]),
).pipe(Effect.withSpan("desktop.electron.protocol.registerSchemePrivileges"));

export const layerSchemePrivileges = Layer.effectDiscard(registerSchemePrivileges);

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A page in the web app's colours that runs no script; its link loads the app again. */
const errorResponse = (
  status: number,
  input: { readonly detail: string; readonly logPath: string },
) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Toolspell</title><style>
html,body{margin:0;height:100%;background:#ffffff;color:#737373}
@media (prefers-color-scheme:dark){html,body{background:#0a0a0a;color:#a1a1a1}}
body{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;font:14px system-ui,sans-serif;text-align:center}
a{color:inherit;border:1px solid currentColor;border-radius:6px;padding:6px 14px;text-decoration:none}
</style></head><body><div>Toolspell could not load.</div><div>${escapeHtml(input.detail)}</div><div>${escapeHtml(`The full log is in ${input.logPath}.`)}</div><a href="/">Try again</a></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "cache-control": "no-store",
      },
    },
  );

const notFound = () => new Response(null, { status: 404 });

const isTextType = (type: string) =>
  /^(?:text\/|application\/(?:json|manifest\+json)|image\/svg\+xml)/.test(type);

const contentType = (filePath: string) => {
  const type = Option.getOrElse(Mime.getType(filePath), () =>
    filePath.toLowerCase().endsWith(".ico") ? "image/x-icon" : "application/octet-stream",
  );
  return isTextType(type) ? `${type}; charset=utf-8` : type;
};

const isHtml = (headers: Headers) => headers.get("content-type")?.startsWith("text/html") ?? false;

// A null body status cannot carry a body, so such a response passes through as it is.
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const netFetch = (url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: () => Electron.net.fetch(url, init),
    catch: (cause) => new ElectronProtocolFetchError({ cause }),
  });

const TRANSIENT_RETRY = { schedule: Schedule.exponential("50 millis", 3), times: 2 } as const;

// Host, origin and fetch metadata name this scheme, which Vite would read as a foreign page.
const isStrippedRequestHeader = (name: string) =>
  name === "host" ||
  name === "origin" ||
  name === "referer" ||
  name === "connection" ||
  name === "content-length" ||
  name === "accept-encoding" ||
  name === "upgrade-insecure-requests" ||
  name.startsWith("sec-fetch-");

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);

  const isInside = (root: string, candidate: string) =>
    candidate === root || candidate.startsWith(root + path.sep);

  const registerDesktopProtocol = Effect.fn("ElectronProtocol.registerDesktopProtocol")(function* (
    input: DesktopProtocolRegistrationInput,
  ) {
    const { source, logPath } = input;
    const connectSources = environmentConnectSources([
      ...input.environmentOrigins,
      // Vite's HMR client talks to Vite directly.
      ...(source._tag === "DevServer" ? [source.origin] : []),
    ]);

    // Untraced, as the server's static files are: a page load fetches dozens of them.
    /** Every response carries the policy; a page's names the inline scripts it ships. */
    const withPolicy = Effect.fnUntraced(function* (
      body: ConstructorParameters<typeof Response>[0],
      init: { readonly status: number; readonly statusText?: string; readonly headers: Headers },
    ) {
      const headers = new Headers(init.headers);
      const scriptSources =
        typeof body === "string" && isHtml(headers)
          ? yield* inlineScriptSources(body).pipe(Effect.provide(Digest.layerWebCrypto))
          : [];
      headers.set(
        "content-security-policy",
        contentSecurityPolicy({ scriptSources, connectSources }),
      );
      return new Response(body, {
        status: init.status,
        statusText: init.statusText ?? "",
        headers,
      });
    });

    // Resolved once, so a symlink in the app's own path still lets the files under it be served.
    const assetRoot =
      source._tag === "Assets"
        ? yield* fs.realPath(path.resolve(source.directory)).pipe(Effect.option)
        : Option.none<string>();

    const serveAsset = Effect.fnUntraced(function* (request: Request, url: URL) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405 });
      }
      const pathname = Option.getOrNull(Option.liftThrowable(decodeURIComponent)(url.pathname));
      if (pathname === null || pathname.includes("\0")) return new Response(null, { status: 400 });
      // An install without its files is broken; a reinstall fixes it, a retry does not.
      if (Option.isNone(assetRoot)) {
        return errorResponse(500, { detail: "Its files are missing.", logPath });
      }
      const root = assetRoot.value;
      const resolved = path.resolve(root, `.${pathname}`);
      if (!isInside(root, resolved)) return notFound();
      // A symlink must not lead out of the directory either.
      const real = yield* fs.realPath(resolved).pipe(Effect.option);
      if (Option.isSome(real) && !isInside(root, real.value)) return notFound();
      const isFile = Option.isSome(real)
        ? (yield* fs.stat(real.value).pipe(Effect.option)).pipe(
            Option.exists((info) => info.type === "File"),
          )
        : false;
      let filePath = Option.isSome(real) && isFile ? real.value : resolved;
      if (!isFile) {
        // A client route, which may contain dots; a missing file stays missing.
        const wantsHtml = request.headers.get("accept")?.includes("text/html") ?? false;
        if (path.extname(resolved) !== "" && !wantsHtml) return notFound();
        filePath = path.join(root, "index.html");
      }
      const contents = yield* fs.readFile(filePath).pipe(Effect.option);
      if (Option.isNone(contents)) {
        return filePath === path.join(root, "index.html")
          ? errorResponse(500, { detail: "Its files are missing.", logPath })
          : notFound();
      }
      const headers = new Headers({
        "content-type": contentType(filePath),
        "cache-control": isFile ? cacheControl(url.pathname) : "no-cache",
      });
      const body = isHtml(headers)
        ? new TextDecoder().decode(contents.value)
        : new Uint8Array(contents.value);
      const response = yield* withPolicy(body, { status: 200, headers });
      return request.method === "HEAD"
        ? new Response(null, { status: 200, headers: response.headers })
        : response;
    });

    // Until a forward attempt finds the dev server gone: whatever answers on its port next proves
    // itself.
    const proven = yield* Ref.make(false);
    const proofLock = yield* Semaphore.make(1);
    const proveDevServer =
      source._tag === "DevServer"
        ? proofLock.withPermits(1)(
            Effect.gen(function* () {
              if (yield* Ref.get(proven)) return;
              yield* source.prove;
              yield* Ref.set(proven, true);
            }),
          )
        : Effect.void;

    const forward = Effect.fnUntraced(function* (
      request: Request,
      url: URL,
      server: Extract<DesktopProtocolSource, { readonly _tag: "DevServer" }>,
    ) {
      // Assigned, so a path with leading slashes cannot replace the configured host.
      const target = new URL(server.origin);
      target.pathname = url.pathname;
      target.search = url.search;
      const headers = new Headers();
      for (const [name, value] of request.headers) {
        if (!isStrippedRequestHeader(name)) headers.set(name, value);
      }
      const init: RequestInit & { duplex?: "half" } = { method: request.method, headers };
      const idempotent = request.method === "GET" || request.method === "HEAD";
      if (!idempotent) {
        init.body = request.body;
        init.duplex = "half";
      }
      // A failed attempt drops the proof, so a retry hears only a listener that proved itself.
      const attempt = Effect.gen(function* () {
        const proof = yield* proveDevServer.pipe(Effect.result);
        if (proof._tag === "Failure")
          return { _tag: "Unproven", message: proof.failure.message } as const;
        const response = yield* netFetch(target.toString(), init).pipe(
          Effect.tapError(() => Ref.set(proven, false)),
        );
        return { _tag: "Answered", response } as const;
      });
      const outcome = idempotent
        ? yield* attempt.pipe(Effect.retry(TRANSIENT_RETRY))
        : yield* attempt;
      if (outcome._tag === "Unproven")
        return errorResponse(502, { detail: outcome.message, logPath });
      const response = outcome.response;
      if (NULL_BODY_STATUSES.has(response.status)) return response;
      const responseHeaders = new Headers(response.headers);
      if (!isHtml(responseHeaders)) {
        return yield* withPolicy(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      }
      // The policy names the page's inline scripts, such as the refresh preamble, so it reads them.
      const html = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => new ElectronProtocolFetchError({ cause }),
      });
      responseHeaders.delete("content-length");
      responseHeaders.delete("content-encoding");
      return yield* withPolicy(html, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    });

    const handle = Effect.fnUntraced(
      function* (request: Request) {
        const url = new URL(request.url);
        if (url.host !== DESKTOP_APP_HOST) return notFound();
        if (url.pathname === LOAD_FAILED_PATH) {
          const reason = url.searchParams.get("reason") ?? "It did not load.";
          return errorResponse(200, { detail: reason, logPath });
        }
        return source._tag === "Assets"
          ? yield* serveAsset(request, url)
          : yield* forward(request, url, source);
      },
      // Electron reports an error response as ERR_FAILED, which the window retries in development.
      Effect.catchTags({
        ElectronProtocolFetchError: () => Ref.set(proven, false).pipe(Effect.as(Response.error())),
      }),
    );

    yield* Effect.acquireRelease(
      Effect.try({
        try: () => Electron.protocol.handle(input.scheme, (request) => runPromise(handle(request))),
        catch: (cause) => new ElectronProtocolRegistrationError({ scheme: input.scheme, cause }),
      }),
      () => Effect.sync(() => Electron.protocol.unhandle(input.scheme)),
    );
  });

  return ElectronProtocol.of({ registerDesktopProtocol });
});

export const layer = Layer.effect(ElectronProtocol, make);
