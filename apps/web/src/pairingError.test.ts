import * as Connection from "@toolspell/client-runtime/connection/layer";
import { makeToolspellAtoms } from "@toolspell/client-runtime/state/atoms";
import { runAtomCommand } from "@toolspell/client-runtime/state/command";
import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { pairingErrorAtom, startPairingErrorReset } from "./pairingError.ts";

it("forgets a failed pairing link once the browser is paired, so a later sign-out shows none", async () => {
  const environment = makeFakeEnvironment({ paired: false });
  const atoms = makeToolspellAtoms(
    Atom.runtime(Connection.layer.pipe(Layer.provideMerge(environment.layer))),
  );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _reset = { [Symbol.dispose]: startPairingErrorReset(registry, atoms.accessAtom) };
  // Resolves on the first access state with this status, which marks the milestone.
  // An immediate subscription calls back before it returns its disposer, so stop after the wait.
  const accessBecomes = async (status: string) => {
    let stop = () => {};
    await new Promise<void>((resolve) => {
      stop = registry.subscribe(
        atoms.accessAtom,
        (access) => {
          if (access.status === status) resolve();
        },
        { immediate: true },
      );
    });
    stop();
  };

  await accessBecomes("unpaired");
  registry.set(pairingErrorAtom, "That pairing link is not valid.");

  await runAtomCommand(registry, atoms.pair, environment.issuePairingToken());
  await accessBecomes("paired");
  expect(registry.get(pairingErrorAtom)).toBeNull();

  await runAtomCommand(registry, atoms.signOut, undefined);
  await accessBecomes("unpaired");
  expect(registry.get(pairingErrorAtom)).toBeNull();

  await runAtomCommand(registry, atoms.pair, environment.issuePairingToken());
  await accessBecomes("paired");
  registry.set(pairingErrorAtom, "That pairing link is not valid.");
  using _late = { [Symbol.dispose]: startPairingErrorReset(registry, atoms.accessAtom) };
  expect(registry.get(pairingErrorAtom)).toBeNull();
});
