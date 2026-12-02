import { makeToolspellAtoms } from "@toolspell/client-runtime/state/atoms";
import * as Connection from "@toolspell/client-runtime/connection/layer";
import { runAtomCommand } from "@toolspell/client-runtime/state/command";
import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { pairingErrorAtom, startPairingErrorReset } from "./pairingError.ts";

it("forgets a failed pairing link once the browser is paired, so a later sign-out shows none", async () => {
  const environment = makeFakeEnvironment({ paired: false });
  const atoms = makeToolspellAtoms(
    Atom.runtime(Connection.layer.pipe(Layer.provideMerge(environment.layer))),
  );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using _reset = { [Symbol.dispose]: startPairingErrorReset(registry, atoms.accessAtom) };
  registry.mount(atoms.accessAtom);
  await vi.waitFor(() => expect(registry.get(atoms.accessAtom).status).toBe("unpaired"));
  registry.set(pairingErrorAtom, "That pairing link is not valid.");

  await runAtomCommand(registry, atoms.pair, environment.issuePairingToken());
  await vi.waitFor(() => expect(registry.get(atoms.accessAtom).status).toBe("paired"));
  expect(registry.get(pairingErrorAtom)).toBeNull();

  await runAtomCommand(registry, atoms.signOut, undefined);
  await vi.waitFor(() => expect(registry.get(atoms.accessAtom).status).toBe("unpaired"));
  expect(registry.get(pairingErrorAtom)).toBeNull();
});
