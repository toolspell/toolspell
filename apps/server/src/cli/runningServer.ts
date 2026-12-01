// Adapted from T3 Code (MIT): apps/server/src/cli/runningServer.ts.
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  PROTOCOL_QUERY_PARAM,
  PROTOCOL_VERSION,
  ToolspellRpcs,
  WS_PATH,
  type AuthorizationError,
} from "@toolspell/contracts";
import type { RunningServer } from "@toolspell/shared/runtimeState";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { CliError } from "effect/cli";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";

export class NoHomeError extends Schema.TaggedError<NoHomeError>()("NoHomeError", {
  homeDir: Schema.String,
}) {
  override get message() {
    return `No Toolspell server has used ${this.homeDir}. Pass the server's --home-dir.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class RunningServerError extends Schema.TaggedError<RunningServerError>()(
  "RunningServerError",
  {
    origin: Schema.String,
    /** The command that shows whether the change happened. */
    check: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `The Toolspell server at ${this.origin} did not confirm the change. Check with \`${this.check}\` before you retry.`;
  }
}

// The scope revokes the CLI's own session; the TTL bounds it if that never runs.
const CLI_SESSION_TTL = Duration.minutes(2);
const REQUEST_TIMEOUT = Duration.seconds(30);

const makeClient = RpcClient.make(ToolspellRpcs, { flatten: true });
export type ServerClient = Effect.Success<typeof makeClient>;
export type ServerCall<A> = (
  call: ServerClient,
) => Effect.Effect<A, RpcClientError | AuthorizationError>;

/**
 * Calls the running server, which acts on its live state; a write beside it would not reach
 * open sockets or a waiting worker. The CLI signs in for it as a short-lived admin session.
 */
export const withServerClient = Effect.fn("cli.withServerClient")(
  function* <A>(
    auth: EnvironmentAuth.EnvironmentAuth["Service"],
    server: RunningServer,
    _check: string,
    use: ServerCall<A>,
  ) {
    const { token } = yield* Effect.acquireRelease(
      auth.issueSession({
        subject: EnvironmentAuth.AUTH_SUBJECTS.cli,
        scopes: ["admin"],
        label: "toolspell CLI",
        ttl: CLI_SESSION_TTL,
      }),
      ({ session }) => auth.revokeSession(session.id).pipe(Effect.ignore),
    );
    const url = `${server.origin.replace(/^http/, "ws")}${WS_PATH}?${PROTOCOL_QUERY_PARAM}=${PROTOCOL_VERSION}`;
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide([
          NodeSocket.layerWebSocket(url, {
            headers: { authorization: `Bearer ${Redacted.value(token)}` },
          }),
          RpcSerialization.layerJson,
        ]),
      ),
    );
    return yield* use(yield* makeClient.pipe(Effect.provide(protocol)));
  },
  Effect.timeout(REQUEST_TIMEOUT),
  Effect.scoped,
  (effect, _auth, server, check) =>
    effect.pipe(
      Effect.catchTags({
        RpcClientError: (cause) =>
          Effect.fail(new RunningServerError({ origin: server.origin, check, cause })),
        AuthorizationError: (cause) =>
          Effect.fail(new RunningServerError({ origin: server.origin, check, cause })),
        TimeoutError: (cause) =>
          Effect.fail(new RunningServerError({ origin: server.origin, check, cause })),
      }),
    ),
);
