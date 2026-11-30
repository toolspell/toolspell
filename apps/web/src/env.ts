// Adapted from T3 Code (MIT): apps/web/src/env.ts.
import type { DesktopBridge } from "@toolspell/contracts/desktop";

declare global {
  interface Window {
    readonly toolspellDesktop?: DesktopBridge;
  }
}

// The preload installs the bridge before web code runs, so detecting it at module load is reliable.
export const isDesktop = typeof window !== "undefined" && window.toolspellDesktop !== undefined;
