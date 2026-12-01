// Adapted from T3 Code (MIT): apps/web/src/lib/bootError.ts.
import { desktopBridge } from "./env.ts";
import { buildErrorReport, copyText } from "./lib/errorReport.ts";

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: ReadonlyArray<Node | string> = [],
) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

/**
 * Replaces the page with the startup error, a reload button, and a report to copy. Plain DOM,
 * because React may be what failed; `scripts/verify-built-boot.ts` looks for the reload button to
 * tell a failed boot.
 */
export function showBootError(error: unknown) {
  console.error("Toolspell could not start.", error);
  const offline = desktopBridge() === undefined && navigator.onLine === false;

  let report = "(no error message)";
  try {
    report = buildErrorReport(error, {
      path: window.location.pathname,
      time: new Date().toISOString(),
    });
  } catch (reportError) {
    console.warn("Could not describe the startup error.", reportError);
  }

  const button = (text: string) =>
    element("button", {
      type: "button",
      className: "rounded-md border px-3 py-1.5 text-sm",
      textContent: text,
    });
  const reload = button("Reload");
  reload.id = "boot-error-reload";
  reload.addEventListener("click", () => window.location.reload());
  const copy = button("Copy error report");
  copy.addEventListener("click", () => {
    void copyText(report).then((copied) => {
      copy.textContent = copied ? "Copied" : "Copy blocked. Select the report to copy it.";
    });
  });

  const message = element("div", { className: "flex flex-col items-center gap-1" }, [
    element("h1", { className: "text-lg font-semibold", textContent: "Toolspell could not start" }),
    element("p", {
      className: "max-w-md text-center text-sm text-muted-foreground",
      textContent: offline
        ? "This browser appears to be offline. Check the connection, then reload."
        : "Try a reload first. If it keeps failing, copy the error report into a bug report.",
    }),
  ]);
  message.setAttribute("role", "alert");

  const panel = element(
    "div",
    {
      id: "boot-error",
      className: "flex min-h-screen flex-col items-center justify-center gap-4 p-6",
    },
    [
      message,
      element("div", { className: "flex gap-2" }, [reload, copy]),
      element("pre", {
        id: "boot-error-report",
        tabIndex: 0,
        className:
          "max-h-64 w-full max-w-2xl overflow-auto rounded-md border p-3 text-xs whitespace-pre-wrap",
        textContent: report,
      }),
    ],
  );
  (document.getElementById("root") ?? document.body).replaceChildren(panel);
}
