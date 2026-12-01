// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/http.ts.
import { EnvironmentHttpApi } from "@toolspell/contracts";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

const apiBaseUrl = (httpBaseUrl: string) => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

/** A typed client for an environment's HTTP API at this origin. */
export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentHttpApi, { baseUrl: apiBaseUrl(httpBaseUrl) });
