// Adapted from T3 Code (MIT): scripts/lib/sharded-tests.ts
// @effect-diagnostics nodeBuiltinImport:off - Vitest discovery runs outside the application runtime.
import * as NodePath from "node:path";
import { createVitest } from "vite-plus/test/node";

/** Every test file the project configuration under `root` includes, or one shard of them. */
export async function configuredTestFiles(root: string, shard?: string) {
  if (shard !== undefined) {
    const match = /^(\d+)\/(\d+)$/.exec(shard);
    const index = Number(match?.[1]);
    const count = Number(match?.[2]);
    if (
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(count) ||
      index < 1 ||
      index > count
    ) {
      throw new Error("Shard must be index/count with 1 <= index <= count");
    }
  }
  const context = await createVitest("test", { root, watch: false, ...(shard ? { shard } : {}) });
  try {
    const files = await context.globTestSpecifications();
    const selected = shard
      ? await new context.config.sequence.sequencer(context).shard(files)
      : files;
    return [...new Set(selected.map((file) => NodePath.resolve(file.moduleId)))];
  } finally {
    await context.close();
  }
}
