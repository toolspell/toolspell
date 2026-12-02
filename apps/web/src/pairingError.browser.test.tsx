import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { runAtomCommand } from "@toolspell/client-runtime/state/command";
import { expect, it, vi } from "vite-plus/test";

import { atoms, pairingErrorAtom, startPairingErrorReset } from "~/client";
import { connectTo } from "../test/fakeEnvironment";
import { render } from "../test/render";

it("forgets a failed pairing link once the browser is paired, so a later sign-out shows none", async () => {
  const environment = makeFakeEnvironment({ paired: false });
  await using screen = await render(<div />, { initialValues: connectTo(environment) });
  using _reset = { [Symbol.dispose]: startPairingErrorReset(screen.registry) };
  screen.registry.mount(atoms.accessAtom);
  await vi.waitFor(() => expect(screen.registry.get(atoms.accessAtom).status).toBe("unpaired"));
  screen.registry.set(pairingErrorAtom, "That pairing link is not valid.");

  await runAtomCommand(screen.registry, atoms.pair, environment.issuePairingToken());
  await vi.waitFor(() => expect(screen.registry.get(atoms.accessAtom).status).toBe("paired"));
  expect(screen.registry.get(pairingErrorAtom)).toBeNull();

  await runAtomCommand(screen.registry, atoms.signOut, undefined);
  await vi.waitFor(() => expect(screen.registry.get(atoms.accessAtom).status).toBe("unpaired"));
  expect(screen.registry.get(pairingErrorAtom)).toBeNull();
});
