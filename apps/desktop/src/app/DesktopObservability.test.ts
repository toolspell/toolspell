// @effect-diagnostics nodeBuiltinImport:off - a plain emitter stands in for the process's exit event.
import * as NodeEvents from "node:events";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@toolspell/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { layerFileTracer, makeBackendOutputLog, makeFileLogger } from "./DesktopObservability.ts";

const encoder = new TextEncoder();

const tempLog = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "toolspell-log-" });
    return path.join(directory, "logs", name);
  });

const logTo = (filePath: string, maxBytes: number, message: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const logger = yield* makeFileLogger({ filePath, maxBytes, maxFiles: 2 });
      yield* Effect.logInfo(message).pipe(
        Effect.annotateLogs({ component: "desktop-test", runId: "run123" }),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
    }),
  );

it.layer(NodeServices.layer)("desktop log", (it) => {
  it.effect("writes each line with its annotations once the scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* tempLog("desktop.log");
      yield* logTo(filePath, 1024 * 1024, "Launch mode.");
      const line = yield* fs.readFileString(filePath);
      assert.match(
        line,
        /level=INFO .*message="Launch mode\." component=desktop-test runId=run123\n$/,
      );
    }),
  );

  it.effect(
    "writes what is buffered at once when the process exits without closing the scope",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const filePath = yield* tempLog("desktop.log");
        const processEvents = new NodeEvents.EventEmitter();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const logger = yield* makeFileLogger({ filePath, maxBytes: 1024 * 1024, maxFiles: 2 });
            yield* Effect.logError("Exiting.").pipe(
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
            );
            processEvents.emit("exit", 0);
            assert.include(yield* fs.readFileString(filePath), "message=Exiting.");
          }),
        ).pipe(Effect.provideService(HostProcess.Events, processEvents));
        // The scope's own flush finds nothing left to write twice.
        assert.lengthOf((yield* fs.readFileString(filePath)).trim().split("\n"), 1);
      }),
  );

  it.effect("an exit during a write still writes the lines that write took", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* tempLog("desktop.log");
      const processEvents = new NodeEvents.EventEmitter();
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // The batch's write starts and does not finish before the process exits.
      const stalledFs = FileSystem.FileSystem.of({
        ...fs,
        writeFile: (path, data, options) =>
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(fs.writeFile(path, data, options)),
          ),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const logger = yield* makeFileLogger({ filePath, maxBytes: 1024 * 1024, maxFiles: 2 });
          yield* Effect.logInfo("In flight.").pipe(
            Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          );
          yield* TestClock.adjust("100 millis");
          yield* Deferred.await(writing);
          processEvents.emit("exit", 0);
          assert.include(yield* fs.readFileString(filePath), 'message="In flight."');
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, stalledFs),
        Effect.provideService(HostProcess.Events, processEvents),
      );
    }),
  );

  it.effect("an exit while closing the scope still writes the lines its drain took", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* tempLog("desktop.log");
      const processEvents = new NodeEvents.EventEmitter();
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const stalledFs = FileSystem.FileSystem.of({
        ...fs,
        writeFile: (path, data, options) =>
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(fs.writeFile(path, data, options)),
          ),
      });
      const scope = yield* Scope.make();
      const logger = yield* makeFileLogger({ filePath, maxBytes: 1024 * 1024, maxFiles: 2 }).pipe(
        Scope.provide(scope),
        Effect.provideService(FileSystem.FileSystem, stalledFs),
        Effect.provideService(HostProcess.Events, processEvents),
      );
      yield* Effect.logInfo("Quitting.").pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      yield* Effect.gen(function* () {
        yield* Deferred.await(writing);
        processEvents.emit("exit", 0);
        assert.include(yield* fs.readFileString(filePath), "message=Quitting.");
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(closing);
    }),
  );

  it.effect("rotates by size", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* tempLog("desktop.log");
      yield* logTo(filePath, 10, "first");
      yield* logTo(filePath, 10, "second");
      assert.include(yield* fs.readFileString(`${filePath}.1`), "message=first");
      assert.include(yield* fs.readFileString(filePath), "message=second");
    }),
  );
});

it.layer(NodeServices.layer)("desktop trace", (it) => {
  it.effect("keeps the current tracer when the trace file cannot be opened", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* tempLog("desktop.trace.ndjson");
      const path = yield* Path.Path;
      // A regular file where the logs directory belongs.
      yield* fs.writeFileString(path.dirname(filePath), "");
      const current = yield* Effect.tracer;
      const tracer = yield* Effect.tracer.pipe(
        Effect.provide(
          layerFileTracer({ filePath, maxBytes: 1024, maxFiles: 1, batchWindow: "1 second" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      assert.strictEqual(tracer, current);
    }),
  );
});

it.layer(NodeServices.layer)("backend output log", (it) => {
  it.effect("writes the output in batches and rotates it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filePath = yield* tempLog("server.log");
      const batch = (chunks: ReadonlyArray<string>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const log = yield* makeBackendOutputLog({
              filePath,
              maxBytes: 10,
              maxFiles: 1,
              echo: false,
            });
            const onDisk = fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
            const before = yield* onDisk;
            for (const chunk of chunks) yield* log.write("stdout", encoder.encode(chunk));
            // Nothing reaches the disk until the batch window ends or the scope closes.
            assert.strictEqual(yield* onDisk, before);
          }),
        );
      yield* batch(["12345", "67890"]);
      assert.strictEqual(yield* fs.readFileString(filePath), "1234567890");
      yield* batch(["abc"]);
      yield* batch(["defghijklmn"]);
      assert.strictEqual(yield* fs.readFileString(`${filePath}.1`), "abc");
      assert.strictEqual(yield* fs.readFileString(filePath), "defghijklmn");
    }),
  );

  it.effect("keeps the last 4000 characters without a split surrogate pair", () =>
    Effect.gen(function* () {
      const make = Effect.flatMap(tempLog("server.log"), (filePath) =>
        makeBackendOutputLog({ filePath, maxBytes: 1024 * 1024, maxFiles: 1, echo: false }),
      );
      const log = yield* make;
      yield* log.write("stdout", encoder.encode(`start ${"x".repeat(5_000)}`));
      yield* log.write("stdout", encoder.encode("😀end"));
      const tail = yield* log.tail;
      assert.strictEqual(tail.length, 4_000);
      assert.isTrue(tail.endsWith("x😀end"));

      const split = yield* make;
      yield* split.write("stderr", encoder.encode(`😀${"y".repeat(3_999)}`));
      assert.strictEqual(yield* split.tail, `�${"y".repeat(3_999)}`);
    }),
  );
});
