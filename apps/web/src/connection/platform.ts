// Adapted from T3 Code (MIT): apps/web/src/connection/platform.ts.
import * as Connectivity from "@toolspell/client-runtime/connection/connectivity";
import * as Wakeups from "@toolspell/client-runtime/connection/wakeups";
import { targetFromPageOrigin } from "@toolspell/client-runtime/environment/endpoint";
import * as PlatformConnectionSource from "@toolspell/client-runtime/platform/source";
import * as KeyValueStoreChanges from "@toolspell/client-runtime/platform/storageChanges";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Socket from "effect/socket/Socket";
import { FetchHttpClient } from "effect/http";

import { desktopBridge } from "../env.ts";
import { desktopPrimaryTarget } from "./desktopPrimary.ts";

const bridge = desktopBridge();

/**
 * Device preferences in `localStorage`. The browser raises `storage` in every other tab of this
 * origin that shares it, never in the one that wrote, so preferences follow across tabs.
 * Adapted from T3 Code (MIT): apps/web/src/hooks/useLocalStorage.ts (subscribeLocalStorageKey).
 */
export const storageLayer = Layer.merge(
  KeyValueStore.layerStorage(() => window.localStorage),
  KeyValueStoreChanges.layer({
    changes: Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
      Stream.filter((event) => event.storageArea === window.localStorage),
      Stream.map((event) => event.key),
    ),
  }),
);

/**
 * A DOM event as a stream, listened to while the stream runs. Adapted from T3 Code (MIT):
 * apps/web/src/connection/platform.ts.
 */
const domEvents = <A>(
  target: EventTarget,
  type: string,
  emit: (offer: (value: A) => void) => void,
): Stream.Stream<A> =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = () => emit((value) => Queue.offerUnsafe(queue, value));
        target.addEventListener(type, listener);
        return listener;
      }),
      (listener) => Effect.sync(() => target.removeEventListener(type, listener)),
    ).pipe(Effect.asVoid),
  );

type NetworkStatus = Effect.Success<Connectivity.Connectivity["Service"]["status"]>;

const networkStatus = (): NetworkStatus => (navigator.onLine ? "online" : "offline");

/** The browser's `online` and `offline` events; the desktop app's window has the same. */
const connectivityLayer = Connectivity.layer({
  status: Effect.sync(networkStatus),
  changes: Stream.merge(
    domEvents<NetworkStatus>(window, "online", (offer) => offer("online")),
    domEvents<NetworkStatus>(window, "offline", (offer) => offer("offline")),
  ),
});

interface NetworkInformationLike extends EventTarget {
  readonly type?: string;
}

// `change` also fires for bandwidth and latency estimates on the same network; only a new type
// (wifi, cellular, ethernet) is a new path. A hidden tab notes it, and coming into view wakes it.
const networkPathChanges = Stream.unwrap(
  Effect.sync(() => {
    const connection = (navigator as Navigator & { readonly connection?: NetworkInformationLike })
      .connection;
    if (connection?.type === undefined) return Stream.never;
    let previous = connection.type;
    return domEvents<"network-changed">(connection, "change", (offer) => {
      const type = connection.type;
      if (type === undefined || type === previous) return;
      previous = type;
      if (document.visibilityState === "visible") offer("network-changed");
    });
  }),
);

/**
 * A hidden tab says nothing: the supervisor keeps its backoff while nobody looks, and the tab
 * coming back into view probes the connection and starts the retry ladder over.
 */
export const wakeupsLayer = Wakeups.layer({
  changes: Stream.mergeAll(
    [
      domEvents(document, "visibilitychange", (offer) => {
        if (document.visibilityState === "visible") offer("application-active" as const);
      }),
      networkPathChanges,
    ],
    { concurrency: "unbounded" },
  ),
});

/** What the browser supplies the client runtime. Tests provide their own. */
export const layer = Layer.mergeAll(
  FetchHttpClient.layer,
  Socket.layerWebSocketConstructorGlobal,
  storageLayer,
  // A browser talks to the origin that served it, with its cookie; Vite proxies it in dev. The
  // desktop app's page has an origin of its own, so its bridge names the server.
  PlatformConnectionSource.layer({
    primary:
      bridge === undefined
        ? Effect.sync(() => targetFromPageOrigin(window.location.origin))
        : desktopPrimaryTarget(bridge),
  }),
  connectivityLayer,
  wakeupsLayer,
);
