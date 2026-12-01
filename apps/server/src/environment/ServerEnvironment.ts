// Adapted from T3 Code (MIT): apps/server/src/environment/ServerEnvironment.ts.
import { EnvironmentId, type EnvironmentDescriptor } from "@toolspell/contracts";
import * as HostProcess from "@toolspell/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as SqlError from "effect/sql/SqlError";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import { ServerConfig } from "../config.ts";

class EnvironmentIdPersistenceError extends Schema.TaggedError<EnvironmentIdPersistenceError>()(
  "EnvironmentIdPersistenceError",
  {
    operation: Schema.Literals(["read", "write", "initialize"]),
    environmentIdPath: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.operation === "initialize"
      ? `The environment id file at ${this.environmentIdPath} is still empty after it was written.`
      : `Could not ${this.operation} the environment id file at ${this.environmentIdPath}.`;
  }
}

export class ServerEnvironment extends Context.Service<
  ServerEnvironment,
  {
    readonly environmentId: EnvironmentId;
    /** What a client learns before it pairs; the host's name only when it may know it. */
    readonly getDescriptor: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<EnvironmentDescriptor, SqlError.SqlError>;
  }
>()("toolspell/environment/ServerEnvironment") {}

const ENVIRONMENT_ID_FILE = "environment-id";

/** The home's environment id, created by whichever process gets there first and never replaced. */
const loadEnvironmentId = Effect.fn("ServerEnvironment.loadEnvironmentId")(function* () {
  const config = yield* ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  // An in-memory home keeps nothing on disk, so each start is a new environment.
  if (config.databasePath === ":memory:") return yield* random.uuidV4();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(config.stateDir, ENVIRONMENT_ID_FILE);

  const read = fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
    Effect.map((raw) => Option.liftPredicate(raw.trim(), (id) => id.length > 0)),
    Effect.mapError(
      (cause) =>
        new EnvironmentIdPersistenceError({ operation: "read", environmentIdPath: file, cause }),
    ),
  );

  const publish = Effect.fn("ServerEnvironment.publishEnvironmentId")(
    function* (id: string, mode: "create" | "recover") {
      const target = mode === "recover" ? `${file}.recovery` : file;
      yield* fs.makeDirectory(config.stateDir, { recursive: true });
      const temp = yield* fs.makeTempFileScoped({
        directory: config.stateDir,
        prefix: ".environment-id-",
      });
      yield* fs.writeFileString(temp, `${id}\n`);
      // A link publishes the finished file and fails instead of replacing another process's id.
      yield* fs
        .link(temp, target)
        .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
      if (mode === "recover") {
        // The recovery file keeps the first recoverer's id, so a later one publishes the same.
        yield* fs.remove(temp);
        yield* fs.copyFile(target, temp);
        yield* fs.rename(temp, file);
      }
    },
    Effect.scoped,
    Effect.mapError(
      (cause) =>
        new EnvironmentIdPersistenceError({ operation: "write", environmentIdPath: file, cause }),
    ),
  );

  const persisted = yield* read;
  if (Option.isSome(persisted)) return persisted.value;
  const generated = yield* random.uuidV4();
  yield* publish(generated, "create");
  const created = yield* read;
  if (Option.isSome(created)) return created.value;
  // An empty file, such as one a crash left before its contents reached the disk.
  yield* publish(generated, "recover");
  const recovered = yield* read;
  if (Option.isSome(recovered)) return recovered.value;
  return yield* new EnvironmentIdPersistenceError({
    operation: "initialize",
    environmentIdPath: file,
  });
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const environmentId = EnvironmentId.make(yield* loadEnvironmentId());
  const hostname = (yield* HostProcess.Hostname).trim();
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const policy = yield* EnvironmentAuthPolicy.EnvironmentAuthPolicy;
  const authDescriptor = yield* policy.getDescriptor;
  const label = hostname.length > 0 ? hostname : "Toolspell";

  const getDescriptor = Effect.fn("ServerEnvironment.getDescriptor")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    // Any website may read this route, and a host name often names its owner. Clients of a
    // server other devices reach show it before they pair, to tell environments apart.
    const showLabel =
      authDescriptor.policy === "remote-reachable" ||
      (yield* auth.authenticateRequest(request).pipe(
        Effect.as(true),
        Effect.catchTags({
          MissingSessionCredentialError: () => Effect.succeed(false),
          SessionCredentialInvalidError: () => Effect.succeed(false),
        }),
      ));
    return {
      environmentId,
      ...(showLabel ? { label } : {}),
      serverVersion: config.version,
      auth: authDescriptor,
    } satisfies EnvironmentDescriptor;
  });

  return ServerEnvironment.of({ environmentId, getDescriptor });
});

export const layer = Layer.effect(ServerEnvironment, make);
