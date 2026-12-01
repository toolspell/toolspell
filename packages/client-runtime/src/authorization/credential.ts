// Adapted from T3 Code (MIT): apps/web/src/environments/primary/httpLayer.ts and desktopAuth.ts,
// and packages/client-runtime/src/authorization/remote.ts.
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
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
  /**
   * Replaces `refused`, the token a request sent and the server turned down, with a fresh one,
   * which `current` returns from then on. A token already replaced gets the current one back, so
   * refusals that overlap end in one new session.
   */
  readonly renew: (
    refused: Redacted.Redacted<string>,
  ) => Effect.Effect<Redacted.Redacted<string>, BearerTokenUnavailableError>;
}

/**
 * A provider over a token source such as the desktop app's bridge, which hands out its current
 * token, and a fresh one for the token named as refused.
 */
export const makeBearerTokenProvider = (
  fetchToken: (refused?: string) => Promise<string>,
): BearerTokenProvider => {
  let token: Promise<string> | undefined;
  const request = (refused?: string) => {
    const next = fetchToken(refused);
    token = next;
    next.catch(() => {
      if (token === next) token = undefined;
    });
    return next;
  };
  const toEffect = (read: () => Promise<string>) =>
    Effect.tryPromise({
      try: read,
      catch: (cause) => new BearerTokenUnavailableError({ cause }),
    }).pipe(Effect.map(Redacted.make));
  return {
    current: toEffect(() => token ?? request()),
    renew: (refused) =>
      toEffect(async () => {
        // A renewal still running, or done, replaced it already.
        const latest = await token?.catch(() => undefined);
        return latest !== undefined && latest !== Redacted.value(refused)
          ? latest
          : request(Redacted.value(refused));
      }),
  };
};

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
      const sendWith = (
        token: Effect.Effect<Redacted.Redacted<string>, BearerTokenUnavailableError>,
      ) =>
        token.pipe(
          Effect.mapError(tokenUnavailable(request)),
          Effect.flatMap((value) =>
            client
              .postprocess(Effect.succeed(HttpClientRequest.bearerToken(request, value)))
              .pipe(Effect.map((response) => ({ response, sent: value }))),
          ),
        );
      // The renewal names the token this request sent, which may be older than the current one.
      return sendWith(provider.current).pipe(
        Effect.flatMap(({ response, sent }) =>
          response.status === 401
            ? sendWith(provider.renew(sent)).pipe(Effect.map((retried) => retried.response))
            : Effect.succeed(response),
        ),
      );
    });

/** How requests to an environment carry this credential; a browser sends its cookie by itself. */
export const authorizeHttpClient = (credential: EnvironmentCredential) =>
  credential._tag === "BearerCredential" ? withBearerToken(credential.provider) : undefined;
