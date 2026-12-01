// Where the main window opens and which bounds it saves. Adapted from T3 Code (MIT):
// apps/desktop/src/window/DesktopWindow.ts.
import {
  DEFAULT_MAIN_WINDOW_SIZE,
  type DesktopWindowBounds,
} from "../settings/DesktopAppSettings.ts";

export interface Rectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

// A window snapped to a display edge can be reported 1px past that edge.
const EDGE_TOLERANCE_PX = 1;

const fitsWithin = (bounds: Rectangle, display: Rectangle) =>
  bounds.x >= display.x - EDGE_TOLERANCE_PX &&
  bounds.y >= display.y - EDGE_TOLERANCE_PX &&
  bounds.x + bounds.width <= display.x + display.width + EDGE_TOLERANCE_PX &&
  bounds.y + bounds.height <= display.y + display.height + EDGE_TOLERANCE_PX;

const overlapArea = (left: Rectangle, right: Rectangle) => {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
};

/** The display `bounds` overlaps most, if any. */
const displayMatching = (bounds: Rectangle, displays: ReadonlyArray<Rectangle>) => {
  let match: Rectangle | undefined;
  let matchArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > matchArea) {
      match = display;
      matchArea = area;
    }
  }
  return match;
};

/**
 * Saved bounds only when at least half the window shows on one connected display, so a window
 * snapped past an edge (Windows' invisible borders put it at x=-7) or spanning two displays
 * comes back; otherwise the default size, which Electron centers, so a window saved on a display
 * that is gone never opens out of reach.
 */
export const resolveInitialMainWindowBounds = (
  saved: DesktopWindowBounds | null,
  displays: ReadonlyArray<Rectangle>,
): DesktopWindowBounds | typeof DEFAULT_MAIN_WINDOW_SIZE => {
  if (saved === null) return DEFAULT_MAIN_WINDOW_SIZE;
  const best = displayMatching(saved, displays);
  const visible = best === undefined ? 0 : overlapArea(saved, best);
  return visible * 2 >= saved.width * saved.height ? saved : DEFAULT_MAIN_WINDOW_SIZE;
};

/**
 * A maximized window's normal bounds can sit on, or straddle into, another display than the
 * window; moved onto the window's display, a restore reopens it where it was maximized.
 */
export const normalBoundsOnWindowDisplay = (
  normal: Rectangle,
  window: Rectangle,
  displays: ReadonlyArray<Rectangle>,
): Rectangle => {
  const target = displayMatching(window, displays);
  if (target === undefined || fitsWithin(normal, target)) return normal;
  const source = displayMatching(normal, displays) ?? target;
  const width = Math.min(normal.width, target.width);
  const height = Math.min(normal.height, target.height);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return {
    x: clamp(target.x + normal.x - source.x, target.x, target.x + target.width - width),
    y: clamp(target.y + normal.y - source.y, target.y, target.y + target.height - height),
    width,
    height,
  };
};
