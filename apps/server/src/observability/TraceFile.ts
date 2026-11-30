import { makeLocalFileTracer } from "@toolspell/shared/observability";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";

import { ServerConfig } from "../config.ts";

/** The server's spans, in `<home>/userdata/logs/server.trace.ndjson`. */
export const layer = Layer.effect(
  Tracer.Tracer,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const path = yield* Path.Path;
    return yield* makeLocalFileTracer({
      filePath: path.join(config.stateDir, "logs", "server.trace.ndjson"),
      maxBytes: 10 * 1024 * 1024,
      maxFiles: 9,
      batchWindow: Duration.seconds(1),
    });
  }),
);
