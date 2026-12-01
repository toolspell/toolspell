// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/catalog.ts.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { fetchEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import { PrimaryConnectionTarget, type ConnectionTarget } from "./model.ts";

export interface ConnectionCatalogEntry {
  readonly target: ConnectionTarget;
}

/** An environment the platform manages, as opposed to one a user saved. */
export class PrimaryConnectionRegistration extends Schema.TaggedClass<PrimaryConnectionRegistration>()(
  "PrimaryConnectionRegistration",
  { target: PrimaryConnectionTarget },
) {}

/** Asks the platform's primary target who it is, so its connection is keyed by environment id. */
export const loadPrimaryConnectionRegistration = Effect.fn(
  "ConnectionCatalog.loadPrimaryRegistration",
)(function* () {
  const source = yield* PlatformConnectionSource.PlatformConnectionSource;
  const primary = yield* source.primary;
  const descriptor = yield* fetchEnvironmentDescriptor(primary.httpBaseUrl);
  return new PrimaryConnectionRegistration({
    target: new PrimaryConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label ?? "Toolspell",
      httpBaseUrl: primary.httpBaseUrl,
      wsBaseUrl: primary.wsBaseUrl,
      credential: primary.credential,
    }),
  });
});
