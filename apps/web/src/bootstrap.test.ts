// Adapted from T3 Code (MIT): apps/web/src/bootstrap.test.ts.
import { describe, expect, it, vi } from "vite-plus/test";

const memoryStorage = (initial: Record<string, string> = {}) => {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  } as Storage;
};

// Mirrors Vite's preload helper when main's chunk fails to load: the event, then the rejection.
const failingChunk = () => {
  const error = new TypeError("Failed to fetch dynamically imported module: /assets/main.js");
  window.dispatchEvent(
    Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: error }),
  );
  throw error;
};

const failingStart = () => ({ startup: Promise.reject(new Error("The router failed to load")) });

/** Loads the entry over a `main` that fails as `loadMain` does, in a fake window. */
async function boot(loadMain: () => unknown, storage: Storage) {
  vi.resetModules();
  const showBootError = vi.fn();
  vi.doMock("./bootError.ts", () => ({ showBootError }));
  vi.doMock("./main.tsx", loadMain as never);
  const reload = vi.fn();
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { sessionStorage: storage, location: { reload } }),
  );
  try {
    await (
      await import("./bootstrap.ts")
    ).boot;
    return { reload, showBootError };
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("./main.tsx");
    vi.doUnmock("./bootError.ts");
  }
}

describe("bootstrap", () => {
  it("reloads once instead of showing the boot error when the app's chunk fails to load", async () => {
    const { reload, showBootError } = await boot(failingChunk, memoryStorage());

    expect(reload).toHaveBeenCalledOnce();
    expect(showBootError).not.toHaveBeenCalled();
  });

  it.each([
    { name: "the app's chunk fails again after the reload", loadMain: failingChunk },
    { name: "the app fails to start", loadMain: failingStart },
  ])("shows the boot error when $name", async ({ loadMain }) => {
    const storage = memoryStorage();
    await boot(failingChunk, storage);

    const { reload, showBootError } = await boot(loadMain, storage);

    expect(reload).not.toHaveBeenCalled();
    expect(showBootError).toHaveBeenCalledOnce();
  });
});
