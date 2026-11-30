// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopState.ts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";

export interface DesktopOrigins {
  readonly server: string;
  /** Where the window loads the app: the server, or Vite in development. */
  readonly web: string;
}

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly quitting: Ref.Ref<boolean>;
    /** Fixed with the port, once it is chosen. */
    readonly origins: Ref.Ref<Option.Option<DesktopOrigins>>;
    /** The one-time pairing token of the run that signalled readiness, until it exits. */
    readonly pairingToken: Ref.Ref<Option.Option<Redacted.Redacted<string>>>;
  }
>()("@toolspell/desktop/app/DesktopState") {}

const make = Effect.all({
  quitting: Ref.make(false),
  origins: Ref.make(Option.none<DesktopOrigins>()),
  pairingToken: Ref.make(Option.none<Redacted.Redacted<string>>()),
});

export const layer = Layer.effect(DesktopState, make);
