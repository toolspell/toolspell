// Adapted from T3 Code (MIT): apps/server/src/auth/ServerSecretStore.ts.
import { syncDirectory } from "@toolspell/shared/atomicWrite";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";

export class ServerSecretStoreError extends Schema.TaggedError<ServerSecretStoreError>()(
  "ServerSecretStoreError",
  {
    operation: Schema.Literals(["secure", "read", "write", "missing"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.operation) {
      case "secure":
        return `Could not make the secrets directory ${this.path} private to this user.`;
      case "read":
        return `Could not read the secret ${this.path}. If it is damaged, delete it: signed-in devices then pair again.`;
      case "write":
        return `Could not write the secret ${this.path}.`;
      case "missing":
        return `The secret ${this.path} is missing, but the running server still uses the one it read when it started. Restart the server to create a new one; signed-in devices then pair again.`;
    }
  }
}

/**
 * Secrets the server keeps out of its database, so a copy of the database alone cannot sign in.
 * Each is a file in the home's secrets directory, readable only by the server's OS user.
 */
export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    /** The named secret, created at random by whichever process asks first, never replaced. */
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, ServerSecretStoreError>;
  }
>()("toolspell/auth/ServerSecretStore") {}

/** `create: false` is for a process beside a running server, which holds its secrets in memory. */
const make = Effect.fn("ServerSecretStore.make")(function* (options: { readonly create: boolean }) {
  const config = yield* ServerConfig;
  const random = yield* SecureRandom.SecureRandom;

  // An in-memory home keeps nothing on disk, so each start signs with a new key.
  if (config.databasePath === ":memory:") {
    const secrets = new Map<string, Uint8Array>();
    return ServerSecretStore.of({
      getOrCreateRandom: Effect.fn("ServerSecretStore.getOrCreateRandom")(function* (name, bytes) {
        const existing = secrets.get(name);
        if (existing !== undefined) return existing;
        const created = yield* random.randomBytes(bytes);
        secrets.set(name, created);
        return created;
      }),
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = config.secretsDir;
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(
    Effect.andThen(fs.chmod(directory, 0o700)),
    Effect.mapError(
      (cause) => new ServerSecretStoreError({ operation: "secure", path: directory, cause }),
    ),
  );

  const read = (file: string, bytes: number) =>
    fs.readFile(file).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      Effect.mapError(
        (cause) => new ServerSecretStoreError({ operation: "read", path: file, cause }),
      ),
      Effect.filterOrFail(
        // A shorter key, such as an empty file, would sign weakly; refuse it instead.
        (secret) => Option.isNone(secret) || secret.value.byteLength === bytes,
        (secret) =>
          new ServerSecretStoreError({
            operation: "read",
            path: file,
            cause: `It holds ${Option.getOrThrow(secret).byteLength} bytes, not ${bytes}.`,
          }),
      ),
    );

  /**
   * Publishes the fully written secret under its name with a hard link, which fails instead of
   * replacing a secret another process created first. Readers never see a partial file. The
   * directory syncs keep the name, and the secrets directory's own, through a crash: a lost key
   * would sign every device out.
   */
  const create = Effect.fn("ServerSecretStore.create")(function* (file: string, value: Uint8Array) {
    const temp = `${file}.${yield* random.uuidV4()}.tmp`;
    return yield* Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fs.open(temp, { flag: "wx", mode: 0o600 });
          yield* handle.writeAll(value);
          yield* handle.sync;
        }),
      );
      const published = yield* fs.link(temp, file).pipe(
        Effect.as(true),
        Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
      );
      if (published) {
        yield* Effect.forEach([directory, path.dirname(directory)], syncDirectory).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
      }
      return published;
    }).pipe(
      Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
      Effect.mapError(
        (cause) => new ServerSecretStoreError({ operation: "write", path: file, cause }),
      ),
    );
  });

  const getOrCreateRandom = Effect.fn("ServerSecretStore.getOrCreateRandom")(function* (
    name: string,
    bytes: number,
  ) {
    const file = path.join(directory, `${name}.bin`);
    const existing = yield* read(file, bytes);
    if (Option.isSome(existing)) return existing.value;
    // A new one would sign with a key the running server does not know.
    if (!options.create) {
      return yield* new ServerSecretStoreError({ operation: "missing", path: file });
    }
    const generated = yield* random.randomBytes(bytes);
    if (yield* create(file, generated)) return generated;
    // Another process created it first; its secret is the one every process uses.
    const created = yield* read(file, bytes);
    if (Option.isSome(created)) return created.value;
    return yield* new ServerSecretStoreError({
      operation: "read",
      path: file,
      cause: "It was removed right after another process created it.",
    });
  });

  return ServerSecretStore.of({ getOrCreateRandom });
});

export const layer = Layer.effect(ServerSecretStore, make({ create: true }));

/** Secrets that exist already, for CLI commands beside the running server that created them. */
export const layerExisting = Layer.effect(ServerSecretStore, make({ create: false }));
