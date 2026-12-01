// Adapted from T3 Code (MIT): apps/web/src/appInit.tsx (startDocumentTitle) and
// apps/web/src/branding.logic.ts (resolveWindowTitle).
import { WorkspaceId } from "@toolspell/contracts";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { APP_NAME } from "./branding.ts";
import { atoms } from "./client.ts";
import { desktopBridge } from "./env.ts";
import type { AppRouter } from "./router.ts";

// The desktop window's frame already says which app it is, so its title names only the page.
const titleFor = (page: string | null) =>
  page === null ? APP_NAME : desktopBridge() === undefined ? `${page} - ${APP_NAME}` : page;

/**
 * Names the open page in the document title, which tabs, the window list and screen readers on
 * Alt+Tab show: a workspace by its current name, or the app on pages without a name.
 */
export function startDocumentTitle(
  router: AppRouter,
  registry: AtomRegistry.AtomRegistry,
): () => void {
  const write = (page: string | null) => {
    const title = titleFor(page);
    if (document.title !== title) document.title = title;
  };
  let openWorkspace: WorkspaceId | null = null;
  let unsubscribeWorkspace = () => {};
  const update = () => {
    const match = router.state.matches.at(-1);
    const workspaceId =
      match?.routeId === "/workspaces/$workspaceId"
        ? WorkspaceId.make(match.params.workspaceId)
        : null;
    if (workspaceId !== null && workspaceId === openWorkspace) return;
    openWorkspace = workspaceId;
    unsubscribeWorkspace();
    unsubscribeWorkspace = () => {};
    if (workspaceId === null) {
      write(match?.routeId === "/settings" ? "Settings" : null);
      return;
    }
    // The page reads the same list, so this opens no subscription of its own.
    unsubscribeWorkspace = registry.subscribe(
      atoms.workspacesAtom,
      (result) =>
        write(
          Option.getOrNull(
            Option.flatMapNullishOr(
              AsyncResult.value(result),
              ({ workspaces }) =>
                workspaces.find((workspace) => workspace.id === workspaceId)?.name,
            ),
          ),
        ),
      { immediate: true },
    );
  };
  update();
  const unsubscribeRouter = router.subscribe("onResolved", update);
  return () => {
    unsubscribeRouter();
    unsubscribeWorkspace();
  };
}
