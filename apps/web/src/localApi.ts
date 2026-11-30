// Adapted from T3 Code (MIT): apps/web/src/localApi.ts.
import type { DesktopThemeSource } from "@toolspell/contracts/desktop";

const WEB_PROTOCOLS = new Set(["http:", "https:"]);

/** What the app asks of the device it runs on. In desktop the bridge answers. */
export const localApi = {
  shell: {
    /** Opens an http(s) link outside the app: the system browser in desktop, a new tab otherwise. */
    openExternal: async (url: string) => {
      const bridge = window.toolspellDesktop;
      if (bridge !== undefined) return bridge.openExternal(url);
      if (!URL.canParse(url) || !WEB_PROTOCOLS.has(new URL(url).protocol)) {
        throw new Error("Only http and https links open in the browser.");
      }
      window.open(url, "_blank", "noopener,noreferrer");
    },
  },
  window: {
    /** Colors the desktop window and its pre-load pages; a browser tab has neither. */
    setTheme: async (source: DesktopThemeSource) => {
      await window.toolspellDesktop?.setTheme(source);
    },
  },
};
