// Adapted from T3 Code (MIT): packages/client-runtime/src/rpc/http.ts.
import { EnvironmentHttpApi } from "@toolspell/contracts";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { authorizeHttpClient, type EnvironmentCredential } from "../authorization/credential.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";

/**
 * A typed client for an environment's HTTP API at this base URL. With a credential, every call
 * carries it; without one, only a browser's cookie goes along.
 */
export const makeEnvironmentHttpApiClient = (
  httpBaseUrl: string,
  credential?: EnvironmentCredential,
) =>
  HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: environmentEndpointUrl(httpBaseUrl, "/"),
    transformClient: credential === undefined ? undefined : authorizeHttpClient(credential),
  });
