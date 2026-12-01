import { defineConfig } from "vite-plus";

// Electron loads CommonJS main and preload scripts. Workspace packages and Effect are
// bundled in, so the app needs no node_modules; electron and Node built-ins stay external.
const electronBundle = (entry: string, clean: boolean) => ({
  entry: [entry],
  format: "cjs" as const,
  platform: "node" as const,
  outDir: "dist-electron",
  outExtensions: () => ({ js: ".cjs" }),
  dts: false,
  sourcemap: true,
  clean,
  deps: {
    neverBundle: ["electron"],
    alwaysBundle: [/^@toolspell\//, /^@effect\//, /^effect(\/|$)/],
  },
});

export default defineConfig({
  pack: [electronBundle("src/main.ts", true), electronBundle("src/preload.ts", false)],
  test: {
    // `require("electron")` downloads a missing binary, so concurrent workers race to extract it
    // into the same dist/. Install it once before any worker starts.
    globalSetup: ["./scripts/ensure-electron-runtime.ts"],
  },
});
