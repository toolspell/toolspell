// Adapted from T3 Code (MIT): apps/server/src/auth/ServerSecretStore.test.ts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const NAME = "server-signing-key";

/** A secret store on a fresh home, with the file system the test hands it. */
const storeIn = Effect.fn("test.storeIn")(function* (fs: FileSystem.FileSystem) {
  const path = yield* Path.Path;
  const homeDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "toolspell-secrets-",
  });
  const stateDir = path.join(homeDir, "userdata");
  const secretsDir = path.join(stateDir, "secrets");
  const store = yield* ServerSecretStore.ServerSecretStore.pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest({
            homeDir,
            stateDir,
            databasePath: path.join(stateDir, "state.sqlite"),
            secretsDir,
          }),
        ),
      ),
    ),
    Effect.provideService(FileSystem.FileSystem, fs),
  );
  return { store, secretsDir, file: path.join(secretsDir, `${NAME}.bin`) };
});

describe("server secrets", () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("live in a private directory, one private file each, kept across calls", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { store, secretsDir, file } = yield* storeIn(fs);
        const first = yield* store.getOrCreateRandom(NAME, 32);
        assert.strictEqual(first.byteLength, 32);
        assert.deepStrictEqual(yield* store.getOrCreateRandom(NAME, 32), first);
        assert.deepStrictEqual(yield* fs.readFile(file), first);
        assert.strictEqual((yield* fs.stat(secretsDir)).mode & 0o777, 0o700);
        assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600);
        // The temp file it was written to is gone.
        assert.deepStrictEqual(yield* fs.readDirectory(secretsDir), [`${NAME}.bin`]);
      }).pipe(Effect.scoped),
    );

    it.effect("is the same for two processes that both found it missing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // Both callers read before either creates, so one link fails and that caller reads back.
        const bothRead = yield* Deferred.make<void>();
        let reads = 0;
        const { store, file } = yield* storeIn({
          ...fs,
          readFile: (path) =>
            fs
              .readFile(path)
              .pipe(
                Effect.ensuring(
                  path.endsWith(`${NAME}.bin`) && ++reads <= 2
                    ? (reads === 2 ? Deferred.succeed(bothRead, undefined) : Effect.void).pipe(
                        Effect.andThen(Deferred.await(bothRead)),
                      )
                    : Effect.void,
                ),
              ),
        });
        const [first, second] = yield* Effect.all(
          [store.getOrCreateRandom(NAME, 32), store.getOrCreateRandom(NAME, 32)],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(first, second);
        assert.deepStrictEqual(yield* fs.readFile(file), first);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a damaged secret instead of signing with it", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { store, file } = yield* storeIn(fs);
        yield* fs.writeFile(file, new Uint8Array());
        const error = yield* Effect.flip(store.getOrCreateRandom(NAME, 32));
        assert.deepInclude(error, { _tag: "ServerSecretStoreError", operation: "read" });
      }).pipe(Effect.scoped),
    );
  });
});
