// When to restart the server and reload a crashed window, and when to show that it keeps failing.
// Adapted from T3 Code's apps/desktop/src/backend/DesktopBackendManager.ts and
// apps/desktop/src/window/DesktopWindow.ts (MIT).
import { SERVER_EXIT_CODE_HOME_IN_USE } from "@toolspell/contracts/desktop";

const FIRST_RESTART_DELAY_MS = 500;
const MAX_RESTART_DELAY_MS = 10_000;
/** A run that answered this long was healthy, so its exit starts a new streak. */
const HEALTHY_RUN_MS = 60_000;
const FAILURES_BEFORE_REPORT = 3;

const RENDERER_RELOAD_DELAY_MS = 500;
const RENDERER_RELOADS = 3;
const RENDERER_RELOAD_WINDOW_MS = 60_000;

export interface ServerExit {
  readonly code: number | null;
  /** How long the run was ready before it exited; undefined when it never signalled ready. */
  readonly answeredForMs: number | undefined;
}

export type RestartDecision =
  | { readonly kind: "home-in-use" }
  | {
      readonly kind: "restart";
      /** Consecutive failures, this one included. */
      readonly failures: number;
      readonly delayMs: number;
      /** Show the failure (the startup recovery window), so a broken server does not retry unseen. */
      readonly reportFailure: boolean;
    };

export const decideRestart = (failures: number, exit: ServerExit): RestartDecision => {
  if (exit.code === SERVER_EXIT_CODE_HOME_IN_USE) return { kind: "home-in-use" };
  const healthy = exit.answeredForMs !== undefined && exit.answeredForMs >= HEALTHY_RUN_MS;
  const streak = healthy ? 1 : failures + 1;
  return {
    kind: "restart",
    failures: streak,
    delayMs: Math.min(FIRST_RESTART_DELAY_MS * 2 ** (streak - 1), MAX_RESTART_DELAY_MS),
    reportFailure: streak >= FAILURES_BEFORE_REPORT,
  };
};

/**
 * When to reload a crashed renderer, given the times earlier reloads were scheduled for. Past the
 * budget it waits for the oldest counted reload to leave the window instead of giving up, so a
 * crash loop backs off but never leaves the window blank.
 */
export const scheduleRendererReload = (reloads: ReadonlyArray<number>, now: number) => {
  const recent = reloads.filter((time) => now - time < RENDERER_RELOAD_WINDOW_MS);
  const oldest =
    recent.length >= RENDERER_RELOADS ? recent[recent.length - RENDERER_RELOADS] : undefined;
  const reloadInMs =
    oldest === undefined
      ? RENDERER_RELOAD_DELAY_MS
      : Math.max(RENDERER_RELOAD_DELAY_MS, oldest + RENDERER_RELOAD_WINDOW_MS - now);
  return { reloadInMs, reloads: [...recent, now + reloadInMs] };
};
