// Adapted from T3 Code (MIT): apps/web/src/environments/primary/httpLayer.ts and
// packages/client-runtime/src/authorization/remote.ts.
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";

/** The provider has no token to hand out, such as a desktop app whose server is not up yet. */
export class BearerTokenUnavailableError extends Schema.TaggedError<BearerTokenUnavailableError>()(
  "BearerTokenUnavailableError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return "Could not get a session token for the Toolspell server.";
  }
}

/**
 * Hands out the session token of a client that is not a browser on the server's origin, such as
 * the desktop app, which trades its bootstrap credential for one.
 */
export interface BearerTokenProvider {
  /** The token to send; the provider's cached one when it has one. */
  readonly current: Effect.Effect<Redacted.Redacted<string>, BearerTokenUnavailableError>;
  /** Drops a token the server refused and gets a fresh one, which `current` returns from then on. */
  readonly renew: Effect.Effect<Redacted.Redacted<string>, BearerTokenUnavailableError>;
}

/** A browser on the server's origin. Its session is an HttpOnly cookie its scripts never read. */
export class CookieCredential extends Schema.TaggedClass<CookieCredential>()(
  "CookieCredential",
  {},
) {}

/** Any other client: a bearer token on each request, and a fresh single-use ticket per socket. */
export class BearerCredential extends Schema.TaggedClass<BearerCredential>()("BearerCredential", {
  provider: Schema.declare(
    (input): input is BearerTokenProvider =>
      Predicate.hasProperty(input, "current") && Predicate.hasProperty(input, "renew"),
  ),
}) {}

// A DPoP credential (a proof key plus its token) joins these with remote environments.
export const EnvironmentCredential = Schema.Union([CookieCredential, BearerCredential]);
export type EnvironmentCredential = typeof EnvironmentCredential.Type;

const tokenUnavailable =
  (request: HttpClientRequest.HttpClientRequest) => (cause: BearerTokenUnavailableError) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, cause }),
    });

/**
 * Sends the provider's token with every request. A 401 asks the provider once for a fresh token
 * and repeats the request; a second refusal is the server's answer.
 */
const withBearerToken =
  (provider: BearerTokenProvider) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    HttpClient.transform(client, (_, request) => {
      const send = (token: BearerTokenProvider["current"]) =>
        token.pipe(
          Effect.mapError(tokenUnavailable(request)),
          Effect.flatMap((value) =>
            client.postprocess(Effect.succeed(HttpClientRequest.bearerToken(request, value))),
          ),
        );
      return send(provider.current).pipe(
        Effect.filterOrElse(
          (response) => response.status !== 401,
          () => send(provider.renew),
        ),
      );
    });

/** How requests to an environment carry this credential; a browser sends its cookie by itself. */
export const authorizeHttpClient = (credential: EnvironmentCredential) =>
  credential._tag === "BearerCredential" ? withBearerToken(credential.provider) : undefined;
