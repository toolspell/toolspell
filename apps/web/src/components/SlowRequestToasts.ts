// Adapted from T3 Code (MIT): apps/web/src/components/SlowRpcRequestToastCoordinator.tsx.
import type { SlowRequest } from "@toolspell/client-runtime/state/requestLatency";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { atoms } from "~/client";

import { toastManager } from "./ui/toast";

const describe = (requests: ReadonlyArray<SlowRequest>) =>
  requests.length === 1
    ? "1 request is waiting longer than 15 seconds for the server."
    : `${requests.length} requests are waiting longer than 15 seconds for the server.`;

/** One warning toast while any request waits too long; it goes once every one has ended. */
export function startSlowRequestToasts(registry: AtomRegistry.AtomRegistry): () => void {
  let toastId: string | null = null;
  const unsubscribe = registry.subscribe(atoms.slowRequestsAtom, (requests) => {
    if (requests.length === 0) {
      if (toastId !== null) toastManager.close(toastId);
      toastId = null;
      return;
    }
    const toast = {
      type: "warning",
      title: "The server is slow to answer",
      description: describe(requests),
      timeout: 0,
      // Dismissed while requests still wait, the next change raises a new one.
      onClose: () => {
        toastId = null;
      },
    };
    if (toastId === null) toastId = toastManager.add(toast);
    else toastManager.update(toastId, toast);
  });
  return () => {
    unsubscribe();
    if (toastId !== null) toastManager.close(toastId);
  };
}
