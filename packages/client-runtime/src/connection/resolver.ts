// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/resolver.ts,
// packages/client-runtime/src/authorization/remote.ts, the descriptor hand-off from
// packages/client-runtime/src/authorization/service.ts, and `checkHost` from
// packages/client-runtime/src/connection/driver.ts.
import {
  type EnvironmentDescriptor,
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
  type SessionStatus,
} from "@toolspell/contracts";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@toolspell/shared/socketFrameParts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient, HttpClient } from "effect/http";

import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { makeEnvironmentHttpApiClient } from "../rpc/http.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import {
  ConnectionEnvironmentChangedError,
  ConnectionIncompatibleError,
  ConnectionTransientError,
  ConnectionUnpairedError,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "./model.ts";

/**
 * Prepares one connection attempt over HTTP, before any socket opens: whether the same environment
 * still answers and speaks this client's protocol, then whether this client has a session, and
 * for a bearer client a fresh socket ticket. An outdated or unpaired client gets a clear answer
 * instead of a socket the server refuses forever.
 */
export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      entry: ConnectionCatalogEntry,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
    /**
     * Asks the host of a prepared connection afresh, over HTTP and without the live socket:
     * "answered" only when the same environment replies in time.
     */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<"answered" | "silent">;
  }
>()("@toolspell/client-runtime/connection/resolver/ConnectionResolver") {}

export const socketUrl = (wsBaseUrl: string, ticket?: Redacted.Redacted<string>) => {
  const url = new URL(environmentEndpointUrl(wsBaseUrl, WS_PATH));
  url.searchParams.set(PROTOCOL_QUERY_PARAM, String(PROTOCOL_VERSION));
  url.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
  if (ticket !== undefined) url.searchParams.set(WS_TICKET_QUERY_PARAM, Redacted.value(ticket));
  return url.toString();
};

const HOST_CHECK_TIMEOUT = "2500 millis";
const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;

// A server too old to describe its auth takes pairing links, as every server did then.
const acceptsPairingLinks = (session: SessionStatus) =>
  session.auth?.bootstrapMethods.includes("one-time-token") ?? true;

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  // A host check hands its descriptor to the next prepare for that address, once, so the
  // replacement of a silent socket skips a round trip.
  const checkedDescriptors = new Map<
    string,
    { readonly descriptor: EnvironmentDescriptor; readonly at: bigint }
  >();

  const prepare = Effect.fn("ConnectionResolver.prepare")(
    function* (entry: ConnectionCatalogEntry) {
      const { target } = entry;
      const { environmentId, credential } = target;
      const unavailable = (cause: unknown) =>
        new ConnectionTransientError({ environmentId, reason: "endpoint-unavailable", cause });
      const unauthorized = (cause: unknown) =>
        new ConnectionTransientError({ environmentId, reason: "unauthorized", cause });
      // A browser's cookie goes along by itself; a bearer token is named per call below.
      const client = yield* makeEnvironmentHttpApiClient(target.httpBaseUrl);
      const checked = checkedDescriptors.get(target.httpBaseUrl);
      checkedDescriptors.delete(target.httpBaseUrl);
      // A remembered mismatch still reads again, so a host back on the right environment a moment
      // later is not blocked.
      const descriptor =
        checked !== undefined &&
        checked.descriptor.environmentId === environmentId &&
        (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
          ? checked.descriptor
          : yield* client.metadata.descriptor().pipe(Effect.mapError(unavailable));
      if (descriptor.environmentId !== environmentId) {
        return yield* new ConnectionEnvironmentChangedError({
          environmentId,
          currentEnvironmentId: descriptor.environmentId,
        });
      }
      const health = yield* client.metadata.health().pipe(Effect.mapError(unavailable));
      if (health.protocolVersion !== PROTOCOL_VERSION) {
        return yield* new ConnectionIncompatibleError({
          environmentId,
          serverProtocolVersion: health.protocolVersion,
        });
      }
      const checkSession = (token?: Redacted.Redacted<string>) =>
        client.auth
          .session({
            headers:
              token === undefined ? {} : { authorization: `Bearer ${Redacted.value(token)}` },
          })
          .pipe(Effect.mapError(unavailable));

      if (credential._tag === "CookieCredential") {
        const session = yield* checkSession();
        if (!session.authenticated) {
          return yield* new ConnectionUnpairedError({
            environmentId,
            pairable: acceptsPairingLinks(session),
          });
        }
        return {
          environmentId,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: socketUrl(target.wsBaseUrl),
          scopes: session.scopes,
          pairable: acceptsPairingLinks(session),
          serverVersion: health.version,
          target,
        } satisfies PreparedConnection;
      }

      // A refused token is the provider's to replace, never a reason to show a pairing screen. The
      // renewal names the token this check sent, so one that was replaced meanwhile stays.
      const { provider } = credential;
      const token = yield* provider.current.pipe(Effect.mapError(unauthorized));
      let session = yield* checkSession(token);
      if (!session.authenticated) {
        session = yield* checkSession(
          yield* provider.renew(token).pipe(Effect.mapError(unauthorized)),
        );
        if (!session.authenticated) return yield* unauthorized(undefined);
      }
      const authorized = yield* makeEnvironmentHttpApiClient(target.httpBaseUrl, credential);
      // A ticket opens one socket within minutes, so each attempt mints its own.
      const issued = yield* authorized.auth
        .webSocketTicketFor({ headers: {}, params: { use: "rpc" } })
        .pipe(
          Effect.catchTags({
            EnvironmentHttpUnauthorizedError: (error) => Effect.fail(unauthorized(error)),
            HttpClientError: (error) => Effect.fail(unavailable(error)),
            SchemaError: (error) => Effect.fail(unavailable(error)),
          }),
        );
      return {
        environmentId,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: socketUrl(target.wsBaseUrl, issued.ticket),
        scopes: session.scopes,
        pairable: acceptsPairingLinks(session),
        serverVersion: health.version,
        target,
      } satisfies PreparedConnection;
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  // The descriptor is public, so this sends no bearer token to whatever answers at the address.
  const checkHost = Effect.fn("ConnectionResolver.checkHost")(
    function* (connection: PreparedConnection) {
      const client = yield* makeEnvironmentHttpApiClient(connection.httpBaseUrl);
      const descriptor = yield* client.metadata
        .descriptor()
        .pipe(Effect.timeout(HOST_CHECK_TIMEOUT), Effect.option);
      // Every answer, even a failure, replaces what an older check remembered.
      // Only for a bearer client over HTTPS, as T3: a plain http address can belong to another
      // machine after a network change, and a cookie client must see a swapped environment's
      // descriptor to switch to it instead of reading the refused cookie as unpaired.
      if (
        Option.isSome(descriptor) &&
        connection.httpBaseUrl.startsWith("https:") &&
        connection.target.credential._tag === "BearerCredential"
      ) {
        checkedDescriptors.set(connection.httpBaseUrl, {
          descriptor: descriptor.value,
          at: yield* Clock.monotonicTimeNanos,
        });
      } else {
        checkedDescriptors.delete(connection.httpBaseUrl);
      }
      return Option.exists(descriptor, (value) => value.environmentId === connection.environmentId)
        ? ("answered" as const)
        : ("silent" as const);
    },
    // A cached descriptor would answer for a host that cannot be reached.
    Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  return ConnectionResolver.of({ prepare, checkHost });
});

export const layer = Layer.effect(ConnectionResolver, make);
