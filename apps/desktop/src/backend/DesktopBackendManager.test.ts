// @effect-diagnostics nodeBuiltinImport:off - the ready signal arrives on a Node pipe.
import * as NodeStream from "node:stream";

import { assert, describe, it } from "@effect/vitest";

import { readFirstLine } from "./DesktopBackendManager.ts";

describe("readFirstLine", () => {
  it("joins a line split across chunks and ignores what follows it", async () => {
    const pipe = new NodeStream.PassThrough();
    const line = readFirstLine(pipe);
    pipe.write('{"origin":"http://127.');
    pipe.write('0.0.1:3884"}\nlater');
    assert.strictEqual(await line, '{"origin":"http://127.0.0.1:3884"}');
  });

  it("gives nothing when the pipe ends without a full line", async () => {
    const pipe = new NodeStream.PassThrough();
    const line = readFirstLine(pipe);
    pipe.end('{"origin":');
    assert.isUndefined(await line);
  });
});
