// Adapted from T3 Code (MIT): apps/web/test/fakeEnvironment.ts.
import type { FakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import * as Atom from "effect/reactivity/Atom";

import { appLayer, atomRuntime } from "~/lib/runtime";

/**
 * Runs the app's real atoms against `environment` for one rendered test:
 * `render(ui, { initialValues: connectTo(environment) })`.
 */
export const connectTo = (environment: FakeEnvironment) => [
  Atom.initialValue(atomRuntime.layer, appLayer(environment.layer)),
];
