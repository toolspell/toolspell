// Adapted from T3 Code (MIT): apps/web/src/lib/runtime.ts.
import * as Connection from "@toolspell/client-runtime/connection/layer";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";

import * as ConnectionPlatform from "../connection/platform.ts";

/** The app's services on a platform's: the browser's in the app, a fake environment's in tests. */
export const appLayer = <ROut, E>(platform: Layer.Layer<ROut, E>) =>
  Connection.layer.pipe(Layer.provideMerge(platform));

/** Composed once: every atom runs on this runtime and shares its services. */
// Kept alive so the connections outlive any one screen; they close with the atom registry.
export const atomRuntime = Atom.runtime(appLayer(ConnectionPlatform.layer)).pipe(Atom.keepAlive);
