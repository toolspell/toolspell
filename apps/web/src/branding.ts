// Adapted from T3 Code (MIT): apps/web/src/branding.ts and apps/web/src/vite-env.d.ts.
declare global {
  interface ImportMetaEnv {
    /** Set at build time from this package's manifest (`vite.config.ts`). */
    readonly APP_VERSION: string;
  }
}

export const APP_NAME = "Toolspell";

/** The version this client was built as, for error reports and chunk reloads. */
export const APP_VERSION = import.meta.env.APP_VERSION;
