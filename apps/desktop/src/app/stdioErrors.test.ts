// Adapted from T3 Code (MIT): apps/desktop/src/app/stdioErrors.test.ts.
// @effect-diagnostics nodeBuiltinImport:off - the test writes through a real Node stream.
import * as NodeStream from "node:stream";

import { assert, it } from "@effect/vitest";

import { ignoreStdioErrors } from "./stdioErrors.ts";

it.each(["EPIPE", "ENOSPC", "EIO", "EBADF", "UNKNOWN"])(
  "a console write failing with %s does not throw",
  (code) => {
    const stream = new NodeStream.PassThrough();
    ignoreStdioErrors([stream]);
    assert.doesNotThrow(() => stream.emit("error", Object.assign(new Error(code), { code })));
  },
);
