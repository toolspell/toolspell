// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/resolver.ts and
// packages/client-runtime/src/authorization/remote.ts.
import {
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  WS_PATH,
  WS_TICKET_QUERY_PARAM,
  type SessionStatus,
} from "@toolspell/contracts";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@toolspell/shared/socketFrameParts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient } from "effect/http";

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
  }
>()("@toolspell/client-runtime/connection/resolver/ConnectionResolver") {}

export const socketUrl = (wsBaseUrl: string, ticket?: Redacted.Redacted<string>) => {
  const url = new URL(environmentEndpointUrl(wsBaseUrl, WS_PATH));
  url.searchParams.set(PROTOCOL_QUERY_PARAM, String(PROTOCOL_VERSION));
  url.searchParams.set(SOCKET_FRAME_PARTS_QUERY_PARAM, "1");
  if (ticket !== undefined) url.searchParams.set(WS_TICKET_QUERY_PARAM, Redacted.value(ticket));
  return url.toString();
};

// A server too old to describe its auth takes pairing links, as every server did then.
const acceptsPairingLinks = (session: SessionStatus) =>
  session.auth?.bootstrapMethods.includes("one-time-token") ?? true;

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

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
      const descriptor = yield* client.metadata.descriptor().pipe(Effect.mapError(unavailable));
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

  return ConnectionResolver.of({ prepare });
});

export const layer = Layer.effect(ConnectionResolver, make);
