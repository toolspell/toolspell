// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopState.ts.
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import type { DesktopLocalBackend } from "@toolspell/contracts/desktop";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

/** Whether the server starts, read by the startup recovery window. */
export type PrimaryBackendStartup =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Failing" } & BackendStartupFailure);

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly quitting: Ref.Ref<boolean>;
    /**
     * Where the app's own server answers, while a run that signalled readiness lives. Nothing is
     * sent there otherwise: between runs another process may hold the port.
     */
    readonly readyBackend: SubscriptionRef.SubscriptionRef<Option.Option<DesktopLocalBackend>>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
    /** While a starting server upgrades its database, the step it is in. */
    readonly databaseMigrationProgress: SubscriptionRef.SubscriptionRef<DatabaseMigrationProgress | null>;
  }
>()("@toolspell/desktop/app/DesktopState") {}

const make = Effect.all({
  quitting: Ref.make(false),
  readyBackend: SubscriptionRef.make(Option.none<DesktopLocalBackend>()),
  primaryBackendStartup: SubscriptionRef.make<PrimaryBackendStartup>({ _tag: "Starting" }),
  databaseMigrationProgress: SubscriptionRef.make<DatabaseMigrationProgress | null>(null),
});

export const layer = Layer.effect(DesktopState, make);
