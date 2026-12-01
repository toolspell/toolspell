// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopState.ts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

export interface DesktopOrigins {
  readonly server: string;
  /** Where the window loads the app: the server, or Vite in development. */
  readonly web: string;
}

/** Whether the server starts, read by the startup recovery window. */
export type PrimaryBackendStartup =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Failing" } & BackendStartupFailure);

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly quitting: Ref.Ref<boolean>;
    /** Fixed with the port, once it is chosen. */
    readonly origins: Ref.Ref<Option.Option<DesktopOrigins>>;
    /** The one-time pairing token of the run that signalled readiness, until it exits. */
    readonly pairingToken: Ref.Ref<Option.Option<Redacted.Redacted<string>>>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
  }
>()("@toolspell/desktop/app/DesktopState") {}

const make = Effect.all({
  quitting: Ref.make(false),
  origins: Ref.make(Option.none<DesktopOrigins>()),
  pairingToken: Ref.make(Option.none<Redacted.Redacted<string>>()),
  primaryBackendStartup: SubscriptionRef.make<PrimaryBackendStartup>({ _tag: "Starting" }),
});

export const layer = Layer.effect(DesktopState, make);
