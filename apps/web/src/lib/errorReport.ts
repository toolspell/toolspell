// Adapted from T3 Code (MIT): apps/web/src/lib/bootError.ts (buildErrorReport) and
// apps/web/src/routes/__root.tsx (errorReport).
import { APP_NAME, APP_VERSION } from "../branding.ts";
import { desktopBridge } from "../env.ts";

const MAX_CAUSES = 5;
const MAX_REPORT_CHARS = 6_000;

const safeString = (value: unknown) => {
  try {
    return String(value);
  } catch {
    return "";
  }
};

const describe = (value: unknown) => {
  if (value instanceof Error) {
    const header = value.message ? `${value.name}: ${value.message}` : value.name;
    // V8 stacks start with the header; Safari and Firefox stacks do not.
    const stack = typeof value.stack === "string" ? value.stack : "";
    return stack === header || stack.startsWith(`${header}\n`)
      ? stack
      : [header, stack].filter(Boolean).join("\n");
  }
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? safeString(value);
  } catch {
    return safeString(value);
  }
};

/**
 * Hosts can name private machines, and pairing tokens and tickets live in queries and hashes. A
 * query or hash goes when it follows a URL or path, or holds a key=value; prose like "#3" stays.
 */
const redact = (text: string) =>
  text
    .replace(
      /(?:(?<=[^\s'"()])[?#](?=[^\s'"()])|[?#](?=[^\s'"()]*=))[^\s'"()]*?((?::\d+){1,2})?(?=[\s'"()]|$)/g,
      "$1",
    )
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s/?#'"()]+/gi, "")
    .replace(/\b(Bearer)\s+[\w.~+/=-]+/gi, "$1 [redacted]");

/**
 * Plain text for a bug report, shown and copied as-is so users see exactly what they share:
 * the version, the page's path (never its query or hash), the error and the errors that caused it.
 */
export function buildErrorReport(
  error: unknown,
  context: { readonly path: string; readonly time: string },
): string {
  const parts: Array<string> = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current != null && !seen.has(current) && parts.length <= MAX_CAUSES) {
    seen.add(current);
    const text = describe(current);
    parts.push(parts.length === 0 ? text : `Caused by: ${text}`);
    current = current instanceof Error ? current.cause : undefined;
  }
  let details = redact(parts.join("\n") || "(no error message)");
  if (details.length > MAX_REPORT_CHARS) {
    let end = MAX_REPORT_CHARS;
    const last = details.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    details = `${details.slice(0, end)}\n[truncated]`;
  }
  return [
    details,
    "",
    `Version: ${APP_NAME} ${APP_VERSION}`,
    `Surface: ${desktopBridge() === undefined ? "web" : "desktop"}`,
    `Path: ${context.path}`,
    `User agent: ${navigator.userAgent}`,
    `Time: ${context.time}`,
  ].join("\n");
}

const copyBySelection = (text: string) => {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.className = "fixed -left-full";
  document.body.append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
};

/** Plain http has no Clipboard API, but the legacy copy command still works on a selection. */
export const copyText = async (text: string): Promise<boolean> => {
  const clipboard = window.isSecureContext ? navigator.clipboard : undefined;
  if (typeof clipboard?.writeText === "function") {
    const copied = await clipboard.writeText(text).then(
      () => true,
      () => false,
    );
    if (copied) return true;
  }
  return copyBySelection(text);
};
