import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_MAIN_WINDOW_SIZE } from "../settings/DesktopAppSettings.ts";
import { normalBoundsOnWindowDisplay, resolveInitialMainWindowBounds } from "./mainWindowBounds.ts";

const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
const displayTwo = { x: 1920, y: 0, width: 2560, height: 1440 };

describe("resolveInitialMainWindowBounds", () => {
  it.each([
    { name: "on the second display", bounds: { x: 2040, y: 80, width: 1320, height: 880 } },
    { name: "filling the first display", bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    {
      name: "snapped to a Windows edge, its invisible border past it",
      bounds: { x: -7, y: 0, width: 974, height: 1087 },
    },
    {
      name: "spanning both displays",
      bounds: { x: 1400, y: 100, width: 1200, height: 800 },
    },
    {
      name: "with exactly half on a display",
      bounds: { x: -600, y: 0, width: 1200, height: 800 },
    },
  ])("restores bounds $name", ({ bounds }) => {
    assert.strictEqual(resolveInitialMainWindowBounds(bounds, [displayOne, displayTwo]), bounds);
  });

  it.each([
    {
      name: "on a display that is gone",
      bounds: { x: 2040, y: 80, width: 1320, height: 880 },
      displays: [displayOne],
    },
    {
      name: "mostly past an edge",
      bounds: { x: -700, y: 0, width: 1200, height: 800 },
      displays: [displayOne, displayTwo],
    },
    {
      name: "split over two displays but mostly off both",
      bounds: { x: 1600, y: 900, width: 800, height: 1000 },
      displays: [displayOne, { x: 1920, y: 0, width: 1920, height: 1080 }],
    },
    {
      name: "with no display known",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      displays: [],
    },
  ])("opens at the default size for bounds $name", ({ bounds, displays }) => {
    assert.strictEqual(resolveInitialMainWindowBounds(bounds, displays), DEFAULT_MAIN_WINDOW_SIZE);
  });

  it("opens at the default size without saved bounds", () => {
    assert.strictEqual(
      resolveInitialMainWindowBounds(null, [displayOne]),
      DEFAULT_MAIN_WINDOW_SIZE,
    );
  });
});

describe("normalBoundsOnWindowDisplay", () => {
  const normal = { x: 220, y: 140, width: 1380, height: 920 };

  it.each([
    {
      name: "keeps normal bounds already on the window's display",
      window: displayOne,
      normal,
      saved: normal,
    },
    {
      name: "moves normal bounds onto the display the window was maximized on",
      window: displayTwo,
      normal,
      saved: { x: 2140, y: 140, width: 1380, height: 920 },
    },
    {
      name: "clamps normal bounds straddling into the window's display",
      window: displayTwo,
      normal: { ...normal, x: 1800 },
      saved: { x: 1920, y: 140, width: 1380, height: 920 },
    },
  ])("$name", ({ window, normal, saved }) => {
    const displays = [displayOne, displayTwo];
    assert.deepStrictEqual(normalBoundsOnWindowDisplay(normal, window, displays), saved);
  });

  it("shrinks normal bounds larger than the window's display", () => {
    const small = { x: 1920, y: 0, width: 1280, height: 720 };
    assert.deepStrictEqual(normalBoundsOnWindowDisplay(normal, small, [displayOne, small]), small);
  });

  it("keeps the normal bounds when no display is known", () => {
    assert.strictEqual(normalBoundsOnWindowDisplay(normal, displayTwo, []), normal);
  });
});
