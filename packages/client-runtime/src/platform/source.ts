// Adapted from T3 Code (MIT): packages/client-runtime/src/platform/source.ts.
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { EnvironmentTarget } from "../environment/endpoint.ts";

/**
 * The environments the platform manages: today the primary one, which served this client. A
 * browser reaches it at the page origin with its cookie; the desktop app at the address and with
 * the bearer token its bridge hands out.
 */
export class PlatformConnectionSource extends Context.Service<
  PlatformConnectionSource,
  { readonly primary: Effect.Effect<EnvironmentTarget> }
>()("@toolspell/client-runtime/platform/source/PlatformConnectionSource") {}

export const layer = (service: PlatformConnectionSource["Service"]) =>
  Layer.succeed(PlatformConnectionSource, PlatformConnectionSource.of(service));
