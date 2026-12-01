// Adapted from T3 Code (MIT): apps/web/src/observability/clientTracing.ts and clientTracer.ts.
import { makeClientTracingAtom } from "@toolspell/client-runtime/observability/clientTracing";

import { APP_VERSION } from "../branding.ts";
import { atoms } from "../client.ts";
import { desktopBridge } from "../env.ts";
import { atomRuntime } from "../lib/runtime.ts";
import { randomUUID } from "../lib/randomUUID.ts";

interface NavigatorUserAgentData {
  readonly platform: string;
  readonly mobile: boolean;
  readonly brands: ReadonlyArray<{ readonly brand: string; readonly version: string }>;
}

/**
 * The `browser.*` and `user_agent.original` attributes the OpenTelemetry browser resource
 * detector reports. `userAgentData` exists only in Chromium, which includes the desktop app.
 */
const browserResourceAttributes = (): Record<string, unknown> => {
  const userAgentData = (navigator as Navigator & { userAgentData?: NavigatorUserAgentData })
    .userAgentData;
  return {
    "user_agent.original": navigator.userAgent,
    "browser.language": navigator.language,
    ...(userAgentData && {
      "browser.platform": userAgentData.platform,
      "browser.mobile": userAgentData.mobile,
      "browser.brands": userAgentData.brands.map(({ brand, version }) => `${brand} ${version}`),
    }),
  };
};

/** Exports this page's spans to its server once paired; mounted for the page's lifetime. */
export const clientTracingAtom = makeClientTracingAtom(atomRuntime, atoms.accessAtom, {
  resource: {
    serviceName: "toolspell-web",
    serviceVersion: APP_VERSION,
    attributes: {
      "service.namespace": "toolspell",
      // One per page load, so spans from two tabs stay apart.
      "service.instance.id": randomUUID(),
      "toolspell.client.surface": desktopBridge() === undefined ? "web" : "desktop",
      ...browserResourceAttributes(),
    },
  },
});
