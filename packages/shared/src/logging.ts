// Adapted from T3 Code (MIT): packages/shared/src/logging.ts.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export interface RotatingFileSinkOptions {
  readonly filePath: string;
  /** A file rotates before it would grow past this. */
  readonly maxBytes: number;
  /** Rotated files kept beside the current one, `<file>.1` (newest) to `<file>.<maxFiles>`. */
  readonly maxFiles: number;
}

class RotatingFileSinkConfigurationError extends Schema.TaggedError<RotatingFileSinkConfigurationError>()(
  "RotatingFileSinkConfigurationError",
  {
    option: Schema.Literals(["maxBytes", "maxFiles"]),
    received: Schema.Number,
    minimum: Schema.Number,
  },
) {
  override get message() {
    return `${this.option} must be an integer >= ${this.minimum} (received ${this.received})`;
  }
}

export class RotatingFileSinkError extends Schema.TaggedError<RotatingFileSinkError>()(
  "RotatingFileSinkError",
  {
    operation: Schema.Literals(["initialize", "read", "write", "rotate", "prune"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to ${this.operation} rotating log file ${this.filePath}`;
  }
}

const RotationPlan = Schema.fromJsonString(
  Schema.Struct({ oldest: Schema.Finite, backups: Schema.Array(Schema.Finite) }),
);
const decodeRotationPlan = Schema.decodeUnknownEffect(RotationPlan);
const encodeRotationPlan = Schema.encodeEffect(RotationPlan);

const ROTATION_SUFFIX = ".rotating";

/**
 * Rotation as a journaled sequence of renames, so a crash at any step leaves either the old set
 * of files or the new one after `recover`, never a lost or duplicated backup.
 */
const makeRotation = (fs: FileSystem.FileSystem, filePath: string, maxFiles: number) => {
  const backup = (index: number) => `${filePath}.${index}`;
  const staged = filePath + ROTATION_SUFFIX;
  const journal = `${staged}.json`;
  const draft = `${journal}.tmp`;
  const parked = `${staged}.oldest`;
  const target = (index: number, oldest: number) => (index === oldest ? parked : backup(index + 1));
  const remove = (path: string) => fs.remove(path, { force: true });
  const isDirectory = (path: string) =>
    fs.lstat(path).pipe(Effect.map((info) => info.type === "Directory"));

  const settle = Effect.gen(function* () {
    if (!(yield* fs.exists(journal))) return true;
    if (!(yield* fs.exists(staged))) {
      // Publication committed. Cleanup may wait, but the parked slot cannot be reused yet.
      return yield* Effect.andThen(remove(parked), remove(journal)).pipe(Effect.isSuccess);
    }
    // Without a readable plan nothing is undone; publishing again shifts whatever moved.
    const { oldest, backups } = yield* decodeRotationPlan(yield* fs.readFileString(journal)).pipe(
      Effect.orElseSucceed(() => ({ oldest: 0, backups: [] })),
    );
    // Undo in reverse order. An occupied source means that move has not run or was already undone.
    for (const index of backups.toReversed()) {
      const moved = target(index, oldest);
      if (!(yield* fs.exists(backup(index))) && (yield* fs.exists(moved))) {
        yield* fs.rename(moved, backup(index));
      }
    }
    yield* remove(journal);
    return true;
  });

  const publish = Effect.gen(function* () {
    // The sink never writes a directory, so one in a backup slot is someone else's: keep it and
    // rotate through the slots below it. With none left, the rotated file is dropped.
    let oldest = maxFiles;
    for (let index = 1; index <= maxFiles; index++) {
      if ((yield* fs.exists(backup(index))) && (yield* isDirectory(backup(index)))) {
        yield* Effect.logWarning("Keeping a directory found in a log backup slot.", {
          path: backup(index),
        });
        oldest = index - 1;
        break;
      }
    }
    const backups: Array<number> = [];
    for (let index = oldest; index >= 1; index--) {
      if (yield* fs.exists(backup(index))) backups.push(index);
    }
    yield* fs.writeFileString(draft, yield* encodeRotationPlan({ oldest, backups }));
    yield* fs.rename(draft, journal);
    for (const index of backups) yield* fs.rename(backup(index), target(index, oldest));
    yield* fs.rename(staged, oldest === 0 ? parked : backup(1));
    return yield* settle;
  });

  const restoreActive = Effect.gen(function* () {
    if ((yield* fs.exists(staged)) && !(yield* fs.exists(filePath))) {
      yield* fs.rename(staged, filePath);
    }
  });

  const recover = Effect.gen(function* () {
    if (!(yield* settle)) return false;
    if (!(yield* fs.exists(staged))) return true;
    yield* remove(draft);
    if (yield* fs.exists(filePath)) return yield* publish;
    yield* restoreActive;
    return true;
  });

  const rotate = Effect.gen(function* () {
    if (!(yield* fs.exists(filePath))) return true;
    // A denied active-file rename must leave the backups untouched.
    yield* fs.rename(filePath, staged);
    return yield* publish.pipe(
      Effect.tapError(() =>
        Effect.andThen(settle, Effect.andThen(remove(draft), restoreActive)).pipe(Effect.ignore),
      ),
    );
  });

  return { recover, rotate };
};

/**
 * Appends to `filePath` and rotates by size. A write that fails leaves the sink usable: the next
 * write first finishes or undoes an interrupted rotation, and fails without appending while it
 * cannot. Besides bad options, only creating the directory fails construction.
 */
export const makeRotatingFileSink = Effect.fn("logging.makeRotatingFileSink")(function* (
  options: RotatingFileSinkOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1) {
    return yield* new RotatingFileSinkConfigurationError({
      option: "maxBytes",
      received: options.maxBytes,
      minimum: 1,
    });
  }
  if (!Number.isSafeInteger(options.maxFiles) || options.maxFiles < 1) {
    return yield* new RotatingFileSinkConfigurationError({
      option: "maxFiles",
      received: options.maxFiles,
      minimum: 1,
    });
  }
  const failure = (operation: RotatingFileSinkError["operation"]) => (cause: unknown) =>
    new RotatingFileSinkError({ operation, filePath: options.filePath, cause });
  const directory = path.dirname(options.filePath);
  const basename = path.basename(options.filePath);
  yield* fs
    .makeDirectory(directory, { recursive: true })
    .pipe(Effect.mapError(failure("initialize")));
  const rotation = makeRotation(fs, options.filePath, options.maxFiles);
  let needsRecovery = yield* rotation.recover.pipe(
    Effect.orElseSucceed(() => false),
    Effect.map((ready) => !ready),
  );
  const pruneOverflowBackups = Effect.gen(function* () {
    for (const entry of yield* fs.readDirectory(directory)) {
      if (!entry.startsWith(`${basename}.`)) continue;
      const suffixText = entry.slice(basename.length + 1);
      const suffix = Number(suffixText);
      if (!Number.isInteger(suffix) || String(suffix) !== suffixText || suffix <= options.maxFiles)
        continue;
      const overflow = path.join(directory, entry);
      // Not a file this sink wrote; its contents are someone else's.
      if ((yield* fs.lstat(overflow)).type === "Directory") continue;
      yield* fs.remove(overflow, { force: true });
    }
  }).pipe(
    Effect.mapError(failure("prune")),
    // Cleanup only: files past maxFiles must never stop the sink from starting or writing.
    Effect.catchTags({
      RotatingFileSinkError: (error) => Effect.logWarning("Could not prune old log files.", error),
    }),
  );
  if (!needsRecovery) yield* pruneOverflowBackups;
  const readSize = fs.stat(options.filePath).pipe(
    Effect.map((stat) => Number(stat.size)),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound" ? Effect.succeed(0) : Effect.fail(failure("read")(cause)),
    ),
  );
  let currentSize = yield* readSize.pipe(
    Effect.catchTags({
      RotatingFileSinkError: (error) =>
        Effect.as(Effect.logWarning("Could not read the log file size.", error), 0),
    }),
  );
  const semaphore = yield* Semaphore.make(1);
  const runRotation = (operation: typeof rotation.rotate) =>
    operation.pipe(
      Effect.mapError(failure("rotate")),
      Effect.tapError(() =>
        Effect.sync(() => {
          needsRecovery = true;
        }),
      ),
    );
  // Untraced: it runs per chunk, inside whatever operation writes.
  const write = Effect.fnUntraced(function* (bytes: Uint8Array) {
    if (bytes.byteLength === 0) return;
    if (needsRecovery) {
      const recovered = yield* runRotation(rotation.recover);
      if (recovered) yield* pruneOverflowBackups;
      currentSize = yield* readSize;
      needsRecovery = !recovered;
      // Appending without the rotation check would grow the file past maxBytes.
      if (!recovered) {
        return yield* new RotatingFileSinkError({
          operation: "rotate",
          filePath: options.filePath,
          cause: "An earlier rotation is still unfinished.",
        });
      }
    }
    if (!needsRecovery && currentSize > 0 && currentSize + bytes.byteLength > options.maxBytes) {
      needsRecovery = !(yield* runRotation(rotation.rotate));
      currentSize = 0;
    }
    yield* fs
      .writeFile(options.filePath, bytes, { flag: "a" })
      .pipe(Effect.mapError(failure("write")));
    currentSize += bytes.byteLength;
  });
  return {
    write: (bytes: Uint8Array) =>
      write(bytes).pipe(
        Effect.tapError(() =>
          readSize.pipe(
            Effect.tap((size) =>
              Effect.sync(() => {
                currentSize = size;
              }),
            ),
            Effect.ignore,
          ),
        ),
        semaphore.withPermits(1),
        // A cancelled OS write still lands; finish it before the next one.
        Effect.uninterruptible,
      ),
  };
});
