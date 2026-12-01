// Adapted from T3 Code (MIT): apps/web/index.html (the boot shell's database upgrade line).
import type { DatabaseMigrationProgress } from "@toolspell/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import { desktopBridge } from "~/env";

/**
 * While the desktop app's server upgrades its database, the step it is on, asked again each second
 * while something reads it. A browser cannot ask, so it reads null.
 */
export const databaseMigrationProgressAtom = Atom.make(
  (): Stream.Stream<DatabaseMigrationProgress | null> => {
    const bridge = desktopBridge();
    if (bridge === undefined) return Stream.make(null);
    // An answer that fails shows nothing, as T3 Code's boot shell does.
    const read = Effect.promise(() => bridge.getDatabaseMigrationProgress().catch(() => null));
    return Stream.fromEffectSchedule(read, Schedule.spaced("1 second"));
  },
).pipe(Atom.withLabel("toolspell:database-migration-progress"));
