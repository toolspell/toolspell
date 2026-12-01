// Adapted from T3 Code (MIT): packages/client-runtime/src/environment/endpoint.ts.
import { CookieCredential, type EnvironmentCredential } from "../authorization/credential.ts";

/** Where an environment answers: HTTP for its API, WebSocket for RPC. */
export interface EnvironmentEndpoint {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

/** An endpoint and how this client proves its session there. */
export interface EnvironmentTarget extends EnvironmentEndpoint {
  readonly credential: EnvironmentCredential;
}

/** The server that served this page, reached with the browser's session cookie. */
export const targetFromPageOrigin = (origin: string): EnvironmentTarget => {
  const httpBaseUrl = environmentEndpointUrl(origin, "/");
  const ws = new URL(httpBaseUrl);
  ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
  return { httpBaseUrl, wsBaseUrl: ws.toString(), credential: new CookieCredential() };
};

export const environmentEndpointUrl = (baseUrl: string, pathname: string): string => {
  const url = new URL(baseUrl);
  url.pathname = pathname;
  url.search = "";
  url.hash = "";
  return url.toString();
};
