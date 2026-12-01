import { THEME_PREFERENCE_KEY } from "@toolspell/client-runtime/state/preferences";
import { makeFakeEnvironment } from "@toolspell/client-runtime/testing/fakeEnvironment";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";

import { storageLayer } from "~/connection/platform";
import { appLayer, atomRuntime } from "~/lib/runtime";
import { createAppRouter } from "~/router";
import { act, render } from "../test/render";

/** Another tab of this origin storing `value`, as the browser reports it to this one. */
const storeInAnotherTab = (value: string) => {
  window.localStorage.setItem(THEME_PREFERENCE_KEY, value);
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: THEME_PREFERENCE_KEY,
      newValue: value,
      storageArea: window.localStorage,
    }),
  );
};

it("follows the theme another tab picked", async () => {
  using _stored = {
    [Symbol.dispose]: () => window.localStorage.removeItem(THEME_PREFERENCE_KEY),
  };
  const environment = makeFakeEnvironment();
  const router = createAppRouter(createMemoryHistory({ initialEntries: ["/settings"] }));
  await act(() => router.load());
  // The app brings its own router; the helper's test router would replace the route tree.
  await using screen = await render(<RouterProvider router={router} />, {
    router: false,
    initialValues: [
      Atom.initialValue(atomRuntime.layer, appLayer(Layer.merge(environment.layer, storageLayer))),
    ],
  });
  const theme = (label: string) =>
    screen.getByRole("group", { name: "Theme" }).getByRole("button", { name: label });
  await expect.element(theme("System")).toHaveAttribute("aria-pressed", "true");

  storeInAnotherTab('"dark"');
  await expect.element(theme("Dark")).toHaveAttribute("aria-pressed", "true");
});
