// Adapted from T3 Code (MIT): apps/web/src/AppRoot.tsx.
import { RegistryContext } from "@effect/atom-react";
import { RouterProvider } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { AppRouter } from "./router.ts";

/** The providers every screen runs inside. */
export function AppRoot({
  router,
  registry,
}: {
  readonly router: AppRouter;
  readonly registry: AtomRegistry.AtomRegistry;
}) {
  return (
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  );
}
