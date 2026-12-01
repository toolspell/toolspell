// Adapted from T3 Code (MIT): apps/web/src/lib/runtime.ts.
import * as Connection from "@toolspell/client-runtime/connection/layer";
import * as ClientTracing from "@toolspell/client-runtime/observability/clientTracing";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";

import * as ConnectionPlatform from "../connection/platform.ts";

/**
 * The app's services on a platform's: the browser's in the app, a fake environment's in tests.
 * The client tracer is in place before anything runs, so every span can reach the server.
 */
export const appLayer = <ROut, E>(platform: Layer.Layer<ROut, E>) =>
  Connection.layer.pipe(Layer.provideMerge(Layer.merge(platform, ClientTracing.layer)));

/** Composed once: every atom runs on this runtime and shares its services. */
// Kept alive so the connections outlive any one screen; they close with the atom registry.
export const atomRuntime = Atom.runtime(appLayer(ConnectionPlatform.layer)).pipe(Atom.keepAlive);
