import type { DatabaseMigrationProgress } from "./environmentHttp.ts";

/**
 * What the Electron preload exposes as `window.toolspellDesktop`. Keep it small:
 * anything the server can do belongs in the RPC contract, so remote clients get it too.
 */
export interface DesktopBridge {
  readonly platform: "darwin" | "win32" | "linux";
  readonly appVersion: string;
  /** Opens an http(s) URL in the system browser. Rejects when the URL or the system refuses. */
  readonly openExternal: (url: string) => Promise<void>;
  /** The window background and its error pages follow this from now on. */
  readonly setTheme: (source: DesktopThemeSource) => Promise<void>;
  /**
   * Where the app's own server answers, or null while it is not ready. Synchronous; the address
   * stays the same for as long as the app runs.
   */
  readonly getLocalBackend: () => DesktopLocalBackend | null;
  /**
   * The app's session token for its own server, once that server is ready. Pass a token the
   * server refused to get a fresh one; a token already replaced gets the current one back.
   */
  readonly getBearerToken: (refused?: string) => Promise<string>;
  /** While the app's server upgrades its database at startup, the step it is on; else null. */
  readonly getDatabaseMigrationProgress: () => Promise<DatabaseMigrationProgress | null>;
}

/** `system` follows the OS appearance. */
export type DesktopThemeSource = "system" | "light" | "dark";

export interface DesktopLocalBackend {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  /** Where a browser opens the app, when not the server itself: dev:desktop's Vite. */
  readonly webBaseUrl?: string;
}

export const DESKTOP_BRIDGE_KEY = "toolspellDesktop";

/** The packaged app's custom scheme, which serves the web client from the app's files. */
export const DESKTOP_APP_SCHEME = "toolspell";
/** The development build's custom scheme, which serves the dev runner's Vite. */
export const DESKTOP_DEV_APP_SCHEME = "toolspell-dev";
export const DESKTOP_APP_HOST = "app";

/**
 * The desktop window's origins, the same whatever port its server runs on. Only the desktop app
 * can send them, so the server trusts them like its own origin.
 */
export const DESKTOP_APP_ORIGINS = [
  `${DESKTOP_APP_SCHEME}://${DESKTOP_APP_HOST}`,
  `${DESKTOP_DEV_APP_SCHEME}://${DESKTOP_APP_HOST}`,
] as const;

/** Where dev:desktop's Vite proves it is the dev runner's, so the window never loads another. */
export const DEV_WEB_PROOF_PATH = "/__toolspell/dev-proof";

/** The server's exit code when another server holds its home. A launcher must not retry it. */
export const SERVER_EXIT_CODE_HOME_IN_USE = 78;
