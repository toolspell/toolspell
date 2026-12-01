import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
} from "@toolspell/client-runtime/state/command";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { errorMessage } from "~/client";

import { useAtomCommand } from "./useAtomCommand";
import { useDelayedStatus } from "./useDelayedStatus";

/**
 * Runs a command from a button. `pending` is true while it runs (disable the control), `slow`
 * once it has run long enough to show a spinner, and a failure becomes a toast titled
 * `failureTitle`; an aborted run ends quietly. Errors that belong next to a field stay inline
 * instead.
 */
export function useAction<W, A, E>(command: AtomCommand<W, A, E>, failureTitle: string) {
  const [pending, setPending] = useState(false);
  const slow = useDelayedStatus(pending);
  const start = useAtomCommand(command);

  const run = async (
    input: W,
    call?: Pick<AtomCommandOptions, "signal">,
  ): Promise<AtomCommandResult<A, E>> => {
    setPending(true);
    const result = await start(input, call);
    setPending(false);
    if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: errorMessage(squashAtomCommandFailure(result)),
      });
    }
    return result;
  };

  return { run, pending, slow };
}
