// Adapted from T3 Code (MIT): packages/client-runtime/src/environment/descriptor.ts.
import * as Effect from "effect/Effect";

import { makeEnvironmentHttpApiClient } from "../rpc/http.ts";

/** What the environment at this base URL says about itself; public, so it carries no credential. */
export const fetchEnvironmentDescriptor = Effect.fn("EnvironmentDescriptor.fetch")(function* (
  httpBaseUrl: string,
) {
  const client = yield* makeEnvironmentHttpApiClient(httpBaseUrl);
  return yield* client.metadata.descriptor();
});
