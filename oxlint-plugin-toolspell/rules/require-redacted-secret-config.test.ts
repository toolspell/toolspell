import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("toolspell/require-redacted-secret-config");

describe("toolspell/require-redacted-secret-config", () => {
  rule.valid(
    "allows redacted secrets, non-string reads, and names that only refer to a secret",
    `
      import * as Config from "effect/Config";
      import * as Schema from "effect/Schema";

      const RedactedString = Schema.Redacted(Schema.String);

      export const reads = [
        Config.schema(RedactedString, "GH_TOKEN"),
        Config.schema(Schema.Number, "TOKEN_LIMIT"),
        Config.String("TLS_KEY_FILE"),
        Config.String("AWS_ACCESS_KEY_ID"),
        Config.Redacted("TOOLSPELL_API_KEY"),
        Config.schema(Schema.Redacted(Schema.String), "GITHUB_TOKEN"),
        Config.String("TOOLSPELL_HOME"),
        Config.String("MONKEY"),
        Config.String("KEYBOARD_LAYOUT"),
        Config.String("TOKENIZER"),
        Config.Int("TOOLSPELL_BOOTSTRAP_FD"),
        Config.schema(Schema.URL, "TOOLSPELL_WEB_URL"),
      ];
    `,
  );

  rule.invalid(
    "reports plain string reads of secret-like names",
    `
      import * as Config from "effect/Config";
      import * as Schema from "effect/Schema";

      export const reads = [
        Config.String("TOOLSPELL_DEV_WEB_SECRET"),
        Config.NonEmptyString("OPENAI_API_KEY"),
        Config.String(\`DB_PASSWORD\`),
        Config.schema(Schema.String, "GITHUB_TOKEN"),
        Config.schema(Schema.NonEmptyString, ["GITHUB", "TOKEN"]),
        Config.String("ssh_private_key").pipe(Config.withDefault("")),
      ];
    `,
    (output) => {
      assert.strictEqual(output.match(/looks like a secret/g)?.length, 6);
      assert.match(output, /Config\.Redacted\("OPENAI_API_KEY"\)/);
      assert.include(
        output,
        'Config.schema(Schema.Redacted(Schema.NonEmptyString), ["GITHUB", "TOKEN"])',
      );
    },
  );
});
