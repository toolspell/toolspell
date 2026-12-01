import * as Wakeups from "@toolspell/client-runtime/connection/wakeups";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { wakeupsLayer } from "./platform.ts";

/** Overrides `document.visibilityState` until disposed, as a tab in the background reports it. */
const visibility = (initial: DocumentVisibilityState) => {
  let state = initial;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  return {
    set: (next: DocumentVisibilityState) => void (state = next),
    [Symbol.dispose]: () => Reflect.deleteProperty(document, "visibilityState"),
  };
};

it("wakes the connection when the tab comes back into view, never while it is hidden", async () => {
  const runtime = Atom.runtime(wakeupsLayer);
  const wakeupAtom = runtime.atom(
    Stream.unwrap(Effect.map(Wakeups.ConnectionWakeups, (wakeups) => wakeups.changes)),
  );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const seen: Array<Wakeups.ConnectionWakeup> = [];
  registry.subscribe(wakeupAtom, (result) => {
    if (AsyncResult.isSuccess(result)) seen.push(result.value);
  });
  using tab = visibility("visible");
  // Marks the listeners as attached.
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(seen).toEqual(["application-active"]));

  tab.set("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  tab.set("visible");
  document.dispatchEvent(new Event("visibilitychange"));

  await vi.waitFor(() => expect(seen).toEqual(["application-active", "application-active"]));
});

it("wakes the connection on a new network path only while the tab is in view", async () => {
  const connection = Object.assign(new EventTarget(), { type: "wifi" });
  Object.defineProperty(navigator, "connection", { configurable: true, value: connection });
  using _connection = {
    [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "connection"),
  };
  const runtime = Atom.runtime(wakeupsLayer);
  const wakeupAtom = runtime.atom(
    Stream.unwrap(Effect.map(Wakeups.ConnectionWakeups, (wakeups) => wakeups.changes)),
  );
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const seen: Array<Wakeups.ConnectionWakeup> = [];
  registry.subscribe(wakeupAtom, (result) => {
    if (AsyncResult.isSuccess(result)) seen.push(result.value);
  });
  using tab = visibility("visible");
  const switchTo = (type: string) => {
    connection.type = type;
    connection.dispatchEvent(new Event("change"));
  };

  // Marks the listeners as attached.
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(seen).toEqual(["application-active"]));

  switchTo("cellular");
  await vi.waitFor(() => expect(seen).toEqual(["application-active", "network-changed"]));

  tab.set("hidden");
  switchTo("wifi");
  tab.set("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  // Back on wifi in view, which the tab already knew while hidden, is no new path.
  switchTo("wifi");
  await vi.waitFor(() =>
    expect(seen).toEqual(["application-active", "network-changed", "application-active"]),
  );
});
