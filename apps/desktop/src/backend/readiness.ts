// How the shell knows that what it loads is its own server, and in development its own Vite. An
// HTTP answer on a port proves nothing: another process, even another OS user's, can take a port
// the shell released.
import { DEV_WEB_PROOF_PATH } from "@toolspell/contracts/desktop";
import { ServerReady } from "@toolspell/contracts/desktopBootstrap";
import * as DevWebProof from "@toolspell/shared/devWebProof";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const RETRY_INTERVAL = Duration.millis(100);
const ATTEMPT_TIMEOUT = Duration.seconds(1);
/**
 * How long a run may take to signal ready before the app reports it as slow, and keeps waiting;
 * one that is still upgrading its database gets another budget once the upgrade ends. Also how
 * long dev Vite may take to prove itself.
 */
export const READY_TIMEOUT = Duration.minutes(3);

export class DesktopBackendReadySignalError extends Schema.TaggedError<DesktopBackendReadySignalError>()(
  "DesktopBackendReadySignalError",
  {
    expectedOrigin: Schema.String,
    /** None when the signal did not parse. */
    reportedOrigin: Schema.Option(Schema.String),
  },
) {
  override get message(): string {
    return Option.match(this.reportedOrigin, {
      onNone: () => "Its ready signal was malformed.",
      onSome: (origin) => `It reported ${origin} instead of ${this.expectedOrigin}.`,
    });
  }
}

const decodeReadySignal = Schema.decodeUnknownOption(Schema.fromJsonString(ServerReady));

/** The server must report the origin this shell told it to listen on, or the shell loads nothing. */
export const checkReadySignal = (line: string, expectedOrigin: string) => {
  const reported = Option.map(decodeReadySignal(line), (signal) => signal.origin);
  return Option.contains(reported, expectedOrigin)
    ? ({ ok: true, origin: expectedOrigin } as const)
    : ({
        ok: false,
        error: new DesktopBackendReadySignalError({ expectedOrigin, reportedOrigin: reported }),
      } as const);
};

export class DesktopDevWebSecretMissingError extends Schema.TaggedError<DesktopDevWebSecretMissingError>()(
  "DesktopDevWebSecretMissingError",
  {},
) {
  override get message(): string {
    return "TOOLSPELL_DEV_WEB_SECRET is missing; start the app with vp run dev:desktop.";
  }
}

export class DesktopDevWebForeignError extends Schema.TaggedError<DesktopDevWebForeignError>()(
  "DesktopDevWebForeignError",
  { origin: Schema.String },
) {
  override get message(): string {
    return `${this.origin} is not this checkout's Vite.`;
  }
}

export class DesktopDevWebUnansweredError extends Schema.TaggedError<DesktopDevWebUnansweredError>()(
  "DesktopDevWebUnansweredError",
  { origin: Schema.String },
) {
  override get message(): string {
    return `${this.origin} did not answer.`;
  }
}

/**
 * Waits for the dev runner's Vite to answer a fresh challenge with the secret only it and this
 * shell share. A fresh challenge each time means an answer seen earlier cannot be replayed.
 */
export const proveDevWeb = Effect.fn("readiness.proveDevWeb")(function* (
  origin: string,
  secret: Option.Option<Redacted.Redacted<string>>,
) {
  if (Option.isNone(secret)) return yield* new DesktopDevWebSecretMissingError();
  const client = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const attempt = Effect.gen(function* () {
    const challenge = Hex.encode(yield* random.randomBytes(16));
    const answer = yield* client
      .get(`${origin}${DEV_WEB_PROOF_PATH}`, {
        urlParams: { [DevWebProof.DEV_WEB_CHALLENGE_PARAM]: challenge },
      })
      .pipe(
        Effect.flatMap((response) => response.text),
        Effect.timeout(ATTEMPT_TIMEOUT),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
    return yield* DevWebProof.isValid(Redacted.value(secret.value), challenge, answer);
  });
  // Not listening yet: try again until it answers or the wait runs out.
  const valid = yield* attempt.pipe(
    Effect.retry(Schedule.spaced(RETRY_INTERVAL)),
    Effect.timeoutOption(READY_TIMEOUT),
    Effect.orElseSucceed(() => Option.none<boolean>()),
  );
  if (Option.isNone(valid)) return yield* new DesktopDevWebUnansweredError({ origin });
  if (!valid.value) return yield* new DesktopDevWebForeignError({ origin });
});
