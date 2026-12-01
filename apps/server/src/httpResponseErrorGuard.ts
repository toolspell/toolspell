// Adapted from T3 Code (MIT): apps/server/src/httpResponseErrorGuard.ts.
// @effect-diagnostics nodeBuiltinImport:off - this is the raw Node server Effect wraps.
import type { DatabaseMigrationProgress, ServerStartupStatus } from "@toolspell/contracts";
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

/**
 * A Node HTTP server whose failed responses, such as a write after the end, cannot crash it.
 * Effect already guards each upgraded socket.
 */
export const createGuardedServer = (onError: (error: unknown) => void = () => {}) =>
  NodeHttp.createServer({
    ServerResponse: class extends NodeHttp.ServerResponse {
      constructor(request: NodeHttp.IncomingMessage) {
        super(request);
        this.on("error", onError);
      }
    },
  });

// Tunnels and reverse proxies (cloudflared, Tailscale serve) keep an idle connection open for 90
// seconds. Node's 5 second default closes it first, so they can send a request into a closed
// connection, and a slow client reconnects in the middle of a connect.
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 95_000;

export const keepIdleConnections = <T extends NodeHttp.Server>(server: T): T => {
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  // `close` drops only the connections idle at that moment. One that finishes its responses later
  // would hold shutdown for the whole keep-alive time. `closeIdleConnections` cannot do this: it
  // destroys a socket whose next pipelined response is ended but still has output to send.
  const responsesInFlight = new WeakMap<object, number>();
  server.on("request", (request, response) => {
    const socket = request.socket;
    responsesInFlight.set(socket, (responsesInFlight.get(socket) ?? 0) + 1);
    response.once("close", () => {
      const left = (responsesInFlight.get(socket) ?? 1) - 1;
      responsesInFlight.set(socket, left);
      // Pipelined requests share the socket, so the last response ends it.
      if (left === 0 && !server.listening) socket.end();
    });
  });
  return server;
};

const startingPage = (title: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="1"><title>Starting Toolspell</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;font:16px system-ui}h1{font-size:20px}p{opacity:.7}</style></head><body><h1>${title}</h1><p>The app opens when startup finishes.</p></body></html>`;

/**
 * The server listens before Effect attaches its handlers, so requests in between would hang, and
 * Effect's own fallback stays silent while another `request` listener (`keepIdleConnections`)
 * exists. Until a handler is added after listening, requests and upgrades get a 503 that asks to
 * retry in a second, with the database migration's progress while one runs.
 */
export const rejectRequestsUntilServing = <T extends NodeHttp.Server>(
  server: T,
  migrationProgress: () => DatabaseMigrationProgress | null = () => null,
): T => {
  const rejectRequest = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const migration = migrationProgress();
    const html = request.headers.accept?.includes("text/html") === true;
    const status: ServerStartupStatus = { status: "starting", migration };
    const title = migration
      ? `Upgrading database (${migration.current} of ${migration.total})`
      : "Starting Toolspell";
    response
      .writeHead(503, {
        "retry-after": "1",
        connection: "close",
        "cache-control": "no-store",
        "content-type": html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      })
      .end(html ? startingPage(title) : JSON.stringify(status));
  };
  const rejectUpgrade = (_request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex) => {
    socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  };
  server.on("request", rejectRequest);
  server.on("upgrade", rejectUpgrade);
  // Node emits `newListener` before adding the handler, so the handoff leaves no gap.
  server.on("newListener", function onNewListener(event) {
    if (!server.listening) return;
    if (event === "request") server.off("request", rejectRequest);
    if (event === "upgrade") server.off("upgrade", rejectUpgrade);
    if (
      !server.listeners("request").includes(rejectRequest) &&
      !server.listeners("upgrade").includes(rejectUpgrade)
    ) {
      server.off("newListener", onNewListener);
    }
  });
  return server;
};
