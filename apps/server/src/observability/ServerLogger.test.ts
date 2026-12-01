import { assert, describe, it } from "@effect/vitest";
import { WS_TICKET_QUERY_PARAM } from "@toolspell/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as TestConsole from "effect/testing/TestConsole";

import * as ServerLogger from "./ServerLogger.ts";

const printed = Effect.map(TestConsole.logLines, (lines) => lines.map(String).join("\n"));

describe("ServerLogger", () => {
  it.effect("prints only the configured level and above", () =>
    Effect.gen(function* () {
      yield* Effect.logDebug("debug detail");
      yield* Effect.logInfo("routine info");
      yield* Effect.logWarning("worth a look");
      const output = yield* printed;
      assert.notInclude(output, "debug detail");
      assert.notInclude(output, "routine info");
      assert.include(output, "worth a look");
    }).pipe(Effect.provide(ServerLogger.layer({ logLevel: "Warn" }))),
  );

  it.effect("prints causes readably, without the credentials they carry", () =>
    Effect.gen(function* () {
      const url = `/ws?${WS_TICKET_QUERY_PARAM}=ticket-secret`;
      const failure = new Error(`upgrade of ${url} failed`);
      yield* Effect.logError("as the log's cause", Cause.fail(failure));
      yield* Effect.logWarning("as a field", { cause: Cause.die(failure) });
      yield* Effect.logWarning("as an error", new Error("authorization: Bearer bearer-secret"));
      const output = yield* printed;
      assert.notInclude(output, "ticket-secret");
      assert.notInclude(output, "bearer-secret");
      assert.include(output, `${WS_TICKET_QUERY_PARAM}=<redacted>`);
      assert.include(output, "Bearer <redacted>");
      // A field holding a Cause prints its rendering, not `{ _id: 'Cause', ... }`.
      assert.include(output, "Error: upgrade of /ws?");
      assert.notInclude(output, "_id");
    }).pipe(Effect.provide(ServerLogger.layer({ logLevel: "Info" }))),
  );
});
