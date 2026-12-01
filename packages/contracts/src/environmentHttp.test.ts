import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { AuthAccessTokenResult, SessionStatus } from "./auth.ts";
import { EnvironmentDescriptor } from "./environmentHttp.ts";

const DescriptorJson = Schema.toCodecJson(EnvironmentDescriptor);
const decodeDescriptor = Schema.decodeUnknownSync(DescriptorJson);
const encodeDescriptor = Schema.encodeSync(DescriptorJson);
const decodeSessionStatus = Schema.decodeUnknownSync(Schema.toCodecJson(SessionStatus));
const decodeAccessToken = Schema.decodeUnknownSync(Schema.toCodecJson(AuthAccessTokenResult));

const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
};

describe("environment descriptor", () => {
  it("decodes what a newer server added, and rejects a descriptor without a usable id", () => {
    const sent = { environmentId: "env-1", label: "Studio", serverVersion: "1.2.3", auth };
    const descriptor = decodeDescriptor({ ...sent, capabilities: { fromANewerServer: true } });
    assert.deepStrictEqual(encodeDescriptor(descriptor), sent);
    assert.throws(() => decodeDescriptor({ ...sent, environmentId: " " }));

    // An auth descriptor with a policy this client does not know reads as absent, in both
    // responses that carry one; a method it does not know is dropped.
    const newer = { ...auth, policy: "from-a-newer-server" };
    assert.isUndefined(decodeDescriptor({ ...sent, auth: newer }).auth);
    assert.isUndefined(decodeSessionStatus({ authenticated: false, scopes: [], auth: newer }).auth);
    const methods = decodeSessionStatus({
      authenticated: false,
      scopes: [],
      auth: { ...auth, sessionMethods: ["browser-session-cookie", "from-a-newer-server"] },
    });
    assert.deepStrictEqual(methods.auth?.sessionMethods, ["browser-session-cookie"]);

    // So does the method and token type of a session a newer server issued.
    const status = decodeSessionStatus({
      authenticated: true,
      scopes: ["read"],
      sessionMethod: "from-a-newer-server",
    });
    assert.deepStrictEqual(status, { authenticated: true, scopes: ["read"] });
    const token = {
      access_token: "token",
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "From-A-Newer-Server",
      expires_in: 60,
      scope: "read",
    };
    assert.deepStrictEqual(decodeAccessToken(token), token);
  });
});
