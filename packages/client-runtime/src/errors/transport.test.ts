import { assert, describe, it } from "@effect/vitest";
import { AuthorizationError, CommandId, CommandRejectedError } from "@toolspell/contracts";
import { HttpClientError, HttpClientRequest } from "effect/http";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import { isProtocolDefect, isTransportError } from "./transport.ts";

const undecodable = new RpcClientError({
  reason: new RpcClientDefect({ message: "Error decoding message", cause: null }),
});

describe("isTransportError", () => {
  it.each([
    [
      "a dropped socket",
      new RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) }),
    ],
    [
      "an unanswered HTTP request",
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: HttpClientRequest.get("http://toolspell.test/health"),
          description: "Failed to fetch",
        }),
      }),
    ],
    ["socket text in a plain error", new Error("SocketCloseError: 1006")],
  ])("hides %s", (_, error) => {
    assert.isTrue(isTransportError(error));
  });

  it.each([
    ["a denial", new AuthorizationError({ message: "Not allowed", requiredScope: "admin" })],
    [
      "a refused command",
      new CommandRejectedError({
        commandId: CommandId.make("command-1"),
        message: "Workspace not found",
      }),
    ],
    ["a plain error", new Error("Something broke")],
    // Reconnecting cannot fix it, so it must not read as a lost connection.
    ["undecodable protocol data", undecodable],
  ])("keeps %s", (_, error) => {
    assert.isFalse(isTransportError(error));
  });

  it("tells undecodable protocol data from a dropped socket", () => {
    assert.isTrue(isProtocolDefect(undecodable));
    assert.isFalse(
      isProtocolDefect(new RpcClientError({ reason: new Socket.SocketCloseError({ code: 1006 }) })),
    );
  });
});
