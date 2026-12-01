// Adapted from T3 Code (MIT): packages/client-runtime/src/connection/model.ts.
import { AuthScope, EnvironmentId } from "@toolspell/contracts";
import * as Schema from "effect/Schema";

import { EnvironmentCredential } from "../authorization/credential.ts";

/** The environment that serves this client: the page origin in a browser. */
export class PrimaryConnectionTarget extends Schema.TaggedClass<PrimaryConnectionTarget>()(
  "PrimaryConnectionTarget",
  {
    environmentId: EnvironmentId,
    label: Schema.String,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
    credential: EnvironmentCredential,
  },
) {}

export type ConnectionTarget = PrimaryConnectionTarget;

/**
 * A failure the next attempt may not repeat: the server is down, slow, or dropped the socket, or
 * refused a bearer token the provider is asked to replace on the next attempt.
 */
export class ConnectionTransientError extends Schema.TaggedError<ConnectionTransientError>()(
  "ConnectionTransientError",
  {
    environmentId: EnvironmentId,
    reason: Schema.Literals(["endpoint-unavailable", "timeout", "transport", "unauthorized"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return "Could not connect to the Toolspell server.";
  }
}

/**
 * The server has no session for this browser. `pairable` is false when the server accepts no
 * pairing link, only the desktop app that started it.
 */
export class ConnectionUnpairedError extends Schema.TaggedError<ConnectionUnpairedError>()(
  "ConnectionUnpairedError",
  { environmentId: EnvironmentId, pairable: Schema.Boolean },
) {
  override get message() {
    return "This device is not paired with the Toolspell server.";
  }
}

/**
 * The server speaks another protocol version, or answered on this one in a shape this client
 * cannot decode (`serverProtocolVersion` absent); the client needs an update.
 */
export class ConnectionIncompatibleError extends Schema.TaggedError<ConnectionIncompatibleError>()(
  "ConnectionIncompatibleError",
  { environmentId: EnvironmentId, serverProtocolVersion: Schema.optional(Schema.Int) },
) {
  override get message() {
    return this.serverProtocolVersion === undefined
      ? "The Toolspell server sent an answer this client cannot read."
      : `The Toolspell server speaks protocol ${this.serverProtocolVersion}.`;
  }
}

/**
 * Another environment answers at this target, such as a server started on a new database. Its
 * events and cursors are not this one's, so the client registers it anew instead of resuming.
 */
export class ConnectionEnvironmentChangedError extends Schema.TaggedError<ConnectionEnvironmentChangedError>()(
  "ConnectionEnvironmentChangedError",
  { environmentId: EnvironmentId, currentEnvironmentId: EnvironmentId },
) {
  override get message() {
    return "Another Toolspell server answers at this address.";
  }
}

/** Retrying cannot help until something changes, so the supervisor waits for a signal. */
export type ConnectionBlockedError =
  | ConnectionUnpairedError
  | ConnectionIncompatibleError
  | ConnectionEnvironmentChangedError;
export type ConnectionAttemptError = ConnectionTransientError | ConnectionBlockedError;

/** What a connection attempt learned before it opened the socket. */
export interface PreparedConnection {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  /** The scopes of this client's session, read with the access check. */
  readonly scopes: ReadonlyArray<AuthScope>;
  /** Whether the server takes pairing links, from its auth policy. */
  readonly pairable: boolean;
  /** The version the server reported with its protocol, for the client's version-skew notice. */
  readonly serverVersion: string;
  readonly target: ConnectionTarget;
}

/** What the device reports about its network; `unknown` where it cannot tell. */
export type NetworkStatus = "unknown" | "online" | "offline";

/**
 * - `connecting`: an attempt runs. `lastFailure` is set when an earlier one failed.
 * - `connected`: a session is live.
 * - `backoff`: waiting until `retryAt` after a transient failure.
 * - `blocked`: waiting for a retry or wakeup after a failure that would repeat.
 */
export type SupervisorConnectionPhase = "connecting" | "connected" | "backoff" | "blocked";

export interface SupervisorConnectionState {
  readonly phase: SupervisorConnectionPhase;
  readonly attempt: number;
  /** Advances with each session that goes live. */
  readonly generation: number;
  readonly lastFailure: ConnectionAttemptError | null;
  readonly retryAt: number | null;
}
