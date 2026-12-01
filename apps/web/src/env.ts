// Adapted from T3 Code (MIT): apps/web/src/env.ts.
import type { DesktopBridge } from "@toolspell/contracts/desktop";

declare global {
  interface Window {
    readonly toolspellDesktop?: DesktopBridge;
  }
}

/** The desktop app's bridge, which its preload installs before web code runs; a browser has none. */
export const desktopBridge = (): DesktopBridge | undefined =>
  typeof window === "undefined" ? undefined : window.toolspellDesktop;
