import { assert, describe, it } from "@effect/vitest";
import type * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import {
  joinSocketFrameParts,
  splitLargeSocketFrames,
  splitSocketFrame,
} from "./socketFrameParts.ts";

type Chunk = string | Uint8Array;

const PART_BYTES = 48 * 1024;
const PART_PREFIX = "\u001e";
const PART_RECEIVED = '{"_tag":"Pong"}';
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** What a client that joins sees: the parts without their prefixes, back to back. */
const rejoin = (parts: ReadonlyArray<string>) =>
  parts.map((part) => (part.startsWith(PART_PREFIX) ? part.slice(1) : part)).join("");

/** A socket whose writer records every call, and whose reader serves the given batches in order. */
const recordingSocket = (batches: Array<ReadonlyArray<Chunk>> = []) => {
  const calls: Array<["write", Chunk | Socket.CloseEvent] | ["writeAll", ReadonlyArray<Chunk>]> =
    [];
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.sync(() => batches.shift() as Arr.NonEmptyReadonlyArray<Chunk>),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk) => Effect.sync(() => void calls.push(["write", chunk])),
      writeAll: (chunks) => Effect.sync(() => void calls.push(["writeAll", chunks])),
    }),
  });
  return { socket, calls };
};

describe("splitSocketFrame", () => {
  it("sizes parts in UTF-8 bytes, never splits surrogate pairs, and joins back to the frame", () => {
    const frame = JSON.stringify({ text: "é€😀x".repeat(32 * 1024) });
    const parts = splitSocketFrame(frame);
    assert.isAbove(parts.length, 1);
    for (const [index, part] of parts.entries()) {
      assert.isAtMost(utf8Bytes(part), PART_BYTES);
      assert.strictEqual(part.startsWith(PART_PREFIX), index < parts.length - 1);
      // A lone surrogate would come back from UTF-8 as U+FFFD.
      assert.strictEqual(new TextDecoder().decode(new TextEncoder().encode(part)), part);
    }
    assert.strictEqual(rejoin(parts), frame);
  });

  it.each([
    { name: "a frame that fits beside the prefix", frame: "abcdefg", parts: ["abcdefg"] },
    { name: "one byte more", frame: "abcdefgh", parts: ["\u001eabcdefg", "h"] },
    { name: "a surrogate pair at the boundary", frame: "abcd😀x", parts: ["\u001eabcd", "😀x"] },
    { name: "a 2-byte character at the boundary", frame: "abcdefé", parts: ["\u001eabcdef", "é"] },
  ])("with 8-byte parts, $name", ({ frame, parts }) => {
    assert.deepStrictEqual([...splitSocketFrame(frame, 8)], parts);
  });
});

describe("splitLargeSocketFrames", () => {
  it.effect("writes every part of one frame in a single writeAll, so nothing lands between", () =>
    Effect.gen(function* () {
      const { socket, calls } = recordingSocket();
      const writer = yield* splitLargeSocketFrames(socket).writer;
      const large = "x".repeat(PART_BYTES * 2);
      const bytes = new Uint8Array([1, 2]);
      const close = new Socket.CloseEvent(1000);
      yield* writer.write(large);
      yield* writer.write(PART_RECEIVED);
      yield* writer.write(bytes);
      yield* writer.write(close);
      yield* writer.writeAll([large, bytes, "small"]);
      assert.deepStrictEqual(calls, [
        ["writeAll", splitSocketFrame(large)],
        ["writeAll", [PART_RECEIVED]],
        ["write", bytes],
        ["write", close],
        ["writeAll", [...splitSocketFrame(large), bytes, "small"]],
      ]);
      assert.strictEqual(splitSocketFrame(large).length, 3);
    }).pipe(Effect.scoped),
  );

  // The server's socket is `Socket.fromWebSocket`; a keepalive glued onto pending parts would
  // break the frame for the client.
  it.effect("on a WebSocket, keepalives written at the same time stay between whole frames", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const webSocket: Socket.WebSocketLike = {
        readyState: 1,
        addEventListener: () => {},
        removeEventListener: () => {},
        close: () => {},
        send: (data) => void sent.push(String(data)),
      };
      const socket = splitLargeSocketFrames(
        yield* Socket.fromWebSocket(Effect.succeed(webSocket), { disableReconnects: true }),
      );
      yield* socket.reader;
      const writer = yield* socket.writer;
      const frames = ["a", "b", "c"].map((fill) =>
        JSON.stringify({ text: fill.repeat(PART_BYTES * 2) }),
      );
      const keepalives = Array.from({ length: 8 }, () => PART_RECEIVED);
      yield* Effect.forEach([...frames, ...keepalives], (frame) => writer.write(frame), {
        concurrency: "unbounded",
        discard: true,
      });
      const joined: Array<string> = [];
      let pending = "";
      for (const message of sent) {
        if (message.startsWith(PART_PREFIX)) {
          pending += message.slice(1);
        } else {
          joined.push(pending + message);
          pending = "";
        }
      }
      assert.isAbove(sent.length, joined.length);
      assert.deepStrictEqual(joined.toSorted(), [...frames, ...keepalives].toSorted());
    }).pipe(Effect.scoped),
  );
});

describe("joinSocketFrameParts", () => {
  it.effect("joins parts across pulls, holding each one as a pong, and passes the rest", () =>
    Effect.gen(function* () {
      const large = JSON.stringify({ text: "é€😀x".repeat(32 * 1024) });
      const [first, ...rest] = splitSocketFrame(large);
      const bytes = new Uint8Array([1, 2]);
      const { socket } = recordingSocket([
        ["whole", bytes, first],
        [...rest, "after"],
      ]);
      const reader = yield* joinSocketFrameParts(socket).reader;
      assert.deepStrictEqual([...(yield* reader.pull)], ["whole", bytes, PART_RECEIVED]);
      assert.deepStrictEqual(
        [...(yield* reader.pull)],
        [...rest.slice(0, -1).map(() => PART_RECEIVED), large, "after"],
      );
    }).pipe(Effect.scoped),
  );
});
