import { CommandRejectedError, CommandId, type DispatchResult } from "@toolspell/contracts";
import * as KeyedLock from "@toolspell/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as SqlError from "effect/sql/SqlError";

import { commandEntity, decide, type Command } from "./Decider.ts";
import { EventSink, type CommandReceipt, type ReceiptInput } from "./EventSink.ts";
import { ProjectionStore } from "./ProjectionStore.ts";

export interface OrchestratorShape {
  /**
   * Decides and commits one command. Success means the intent is durable, not that
   * its side effects ran; those follow through the effect worker. A command id answers
   * the same way every time: a retry returns the recorded result, a rejection included.
   */
  readonly dispatch: (
    command: Command,
  ) => Effect.Effect<DispatchResult, CommandRejectedError | SqlError.SqlError>;
}

export class Orchestrator extends Context.Service<Orchestrator, OrchestratorShape>()(
  "toolspell/core/Orchestrator",
) {}

const INTERNAL_COMMAND_ID = CommandId.make("internal");

const make = Effect.gen(function* () {
  const sink = yield* EventSink;
  const projections = yield* ProjectionStore;
  // Commands on one entity are decided one at a time, so each decision sees the result of the
  // previous one. A decision reads other records only for facts that never revert, such as a
  // workspace existing.
  const entities = yield* KeyedLock.make<string>();

  const loadState = (command: Command) =>
    Effect.all({
      workspace:
        "workspaceId" in command
          ? projections.getWorkspace(command.workspaceId).pipe(Effect.map(Option.getOrUndefined))
          : Effect.undefined,
      job:
        "jobId" in command
          ? projections.getJob(command.jobId).pipe(Effect.map(Option.getOrUndefined))
          : Effect.undefined,
    });

  const replay = (input: ReceiptInput, receipt: CommandReceipt) => {
    if (receipt.status === "rejected") {
      return Effect.fail(
        new CommandRejectedError({ commandId: input.commandId, message: receipt.error }),
      );
    }
    // A receipt proves the result only for the record it was recorded against.
    if (receipt.entity !== input.entity) {
      return Effect.fail(
        new CommandRejectedError({
          commandId: input.commandId,
          message: "This command id was already used for another record.",
        }),
      );
    }
    return Effect.succeed({ sequence: receipt.sequence });
  };

  const replayRecorded = (input: ReceiptInput) =>
    sink.receipt(input.commandId).pipe(
      Effect.map(Option.getOrThrow),
      Effect.flatMap((receipt) => replay(input, receipt)),
    );

  const decideAndCommit = Effect.fnUntraced(function* (command: Command, entity: string) {
    const receiptInput: Option.Option<ReceiptInput> =
      "commandId" in command
        ? Option.some({ commandId: command.commandId, entity, commandType: command.type })
        : Option.none();
    if (Option.isSome(receiptInput)) {
      const recorded = yield* sink.receipt(receiptInput.value.commandId);
      if (Option.isSome(recorded)) return yield* replay(receiptInput.value, recorded.value);
    }
    const decision = decide(command, yield* loadState(command));
    if (Result.isFailure(decision)) {
      if (Option.isSome(receiptInput)) {
        const recorded = yield* sink.recordRejection({
          ...receiptInput.value,
          error: decision.failure,
        });
        if (!recorded) return yield* replayRecorded(receiptInput.value);
      }
      return yield* new CommandRejectedError({
        commandId: Option.match(receiptInput, {
          onNone: () => INTERNAL_COMMAND_ID,
          onSome: ({ commandId }) => commandId,
        }),
        message: decision.failure,
      });
    }
    return yield* sink.commit({ receipt: receiptInput, ...decision.success }).pipe(
      Effect.map((sequence): DispatchResult => ({ sequence })),
      Effect.catchTags({
        ReceiptTakenError: () => replayRecorded(Option.getOrThrow(receiptInput)),
      }),
    );
  });

  const dispatch = Effect.fn("Orchestrator.dispatch")(function* (command: Command) {
    const entity = commandEntity(command);
    yield* Effect.annotateCurrentSpan({ "command.type": command.type, "command.entity": entity });
    return yield* entities.withLock(entity, decideAndCommit(command, entity));
  });

  return Orchestrator.of({ dispatch });
});

export const layer = Layer.effect(Orchestrator, make);
