// Adapted from T3 Code (MIT): apps/web/src/connection/platform.ts.
import * as Wakeups from "@toolspell/client-runtime/connection/wakeups";
import { targetFromPageOrigin } from "@toolspell/client-runtime/environment/endpoint";
import * as PlatformConnectionSource from "@toolspell/client-runtime/platform/source";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Socket from "effect/socket/Socket";
import { FetchHttpClient } from "effect/http";

import { desktopBridge } from "../env.ts";
import { desktopPrimaryTarget } from "./desktopPrimary.ts";

const bridge = desktopBridge();

/** What the browser supplies the client runtime. Tests provide their own. */
export const layer = Layer.mergeAll(
  FetchHttpClient.layer,
  Socket.layerWebSocketConstructorGlobal,
  KeyValueStore.layerStorage(() => window.localStorage),
  // A browser talks to the origin that served it, with its cookie; Vite proxies it in dev. The
  // desktop app's page has an origin of its own, so its bridge names the server.
  PlatformConnectionSource.layer({
    primary:
      bridge === undefined
        ? Effect.sync(() => targetFromPageOrigin(window.location.origin))
        : desktopPrimaryTarget(bridge),
  }),
  // No wakeups yet: the supervisor reacts only to its own failures and explicit retries.
  Wakeups.layer({ changes: Stream.never }),
);
