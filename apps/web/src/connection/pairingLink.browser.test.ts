import { runAtomCommand } from "@toolspell/client-runtime/state/command";
import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { clientTracingAtom } from "~/observability/clientTracing";

import { connectTo } from "../../test/fakeEnvironment";
import { createPairingLink } from "./pairingLink";

it("traces a pairing link as one trace the server receives whole", async () => {
  const environment = makeFakeEnvironment();
  const registry = AtomRegistry.make({ initialValues: connectTo(environment) });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.mount(clientTracingAtom);
  await vi.waitFor(() => {
    const tracing = registry.get(clientTracingAtom);
    expect(AsyncResult.isSuccess(tracing) && tracing.value).toBe(true);
  });
  const link = environment.exportedSpan((span) => span.name === "Toolspell.createPairingLink");
  const grant = environment.exportedSpan((span) => span.name === "Toolspell.createPairingGrant");

  const result = await runAtomCommand(registry, createPairingLink, undefined);
  expect(AsyncResult.isSuccess(result)).toBe(true);

  const [linkSpan, grantSpan] = await Promise.all([link, grant]);
  expect(grantSpan.traceId).toBe(linkSpan.traceId);
  expect(grantSpan.parentSpanId).toBe(linkSpan.spanId);
});
