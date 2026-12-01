// Adapted from T3 Code (MIT): apps/web/src/state/use-atom-command.ts.
import { RegistryContext } from "@effect/atom-react";
import {
  runAtomCommand,
  type AtomCommand,
  type AtomCommandOptions,
  type AtomCommandResult,
} from "@toolspell/client-runtime/state/command";
import { useContext } from "react";

/**
 * Starts `command` in this tree's atom registry. The promise settles into a result and never
 * rejects; a failure is logged as a warning and a defect as an error.
 */
export function useAtomCommand<W, A, E>(
  command: AtomCommand<W, A, E>,
  options: Omit<AtomCommandOptions, "signal"> = {},
): (input: W, call?: Pick<AtomCommandOptions, "signal">) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  return (input, call) => runAtomCommand(registry, command, input, { ...options, ...call });
}
