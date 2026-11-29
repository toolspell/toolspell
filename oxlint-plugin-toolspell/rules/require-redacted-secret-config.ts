import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const PLAIN_STRING_READS = new Set(["String", "NonEmptyString"]);

const SECRET_SEGMENTS = new Set([
  "SECRET",
  "SECRETS",
  "TOKEN",
  "TOKENS",
  "PASSWORD",
  "PASSWD",
  "PASSPHRASE",
  "CREDENTIAL",
  "CREDENTIALS",
  "APIKEY",
  "KEY",
]);

const PLAIN_STRING_SCHEMAS = new Set(["String", "NonEmptyString", "Trimmed"]);

// Names that point at a secret rather than hold one, such as TLS_KEY_FILE or AWS_ACCESS_KEY_ID.
const REFERENCE_SUFFIXES = new Set(["FILE", "PATH", "DIR", "URL", "ID", "TTL", "FD"]);

const isSecretName = (name: string) => {
  const segments = name.toUpperCase().split(/[_.-]/u);
  return (
    !REFERENCE_SUFFIXES.has(segments.at(-1) ?? "") &&
    segments.some((segment) => SECRET_SEGMENTS.has(segment))
  );
};

const staticString = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal" && typeof expression.value === "string") {
      return Option.some(expression.value);
    }
    if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
      return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
    }
    return Option.none();
  });

const staticPath = (node: unknown): Option.Option<string> =>
  Option.orElse(staticString(node), () =>
    Option.flatMap(unwrapExpression(node), (expression) => {
      if (expression.type !== "ArrayExpression") return Option.none();
      const parts = expression.elements.map((element) => staticString(element));
      return parts.every(Option.isSome)
        ? Option.some(parts.map((part) => part.value).join("_"))
        : Option.none();
    }),
  );

const configMethod = (callee: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(callee), (expression) =>
    expression.type === "MemberExpression" &&
    isIdentifier(unwrapExpression(expression.object), "Config")
      ? getPropertyName(expression.property)
      : Option.none(),
  );

const isPlainStringSchema = (node: unknown) =>
  Option.exists(unwrapExpression(node), (expression) =>
    expression.type === "MemberExpression" &&
    isIdentifier(unwrapExpression(expression.object), "Schema")
      ? Option.exists(getPropertyName(expression.property), (name) =>
          PLAIN_STRING_SCHEMAS.has(name),
        )
      : false,
  );

const secretRead = (
  node: ESTree.CallExpression,
  text: (node: ESTree.Node) => string,
): Option.Option<{ readonly name: string; readonly replacement: string }> =>
  Option.flatMap(configMethod(node.callee), (method) => {
    const [first, second] = node.arguments;
    if (PLAIN_STRING_READS.has(method)) {
      return Option.map(staticString(first), (name) => ({
        name,
        replacement: `Config.Redacted(${text(first!)})`,
      }));
    }
    if (method === "schema" && isPlainStringSchema(first)) {
      return Option.map(staticPath(second), (name) => ({
        name,
        replacement: `Config.schema(Schema.Redacted(${text(first!)}), ${text(second!)})`,
      }));
    }
    return Option.none();
  }).pipe(Option.filter(({ name }) => isSecretName(name)));

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Config.Redacted for config names that look like secrets, so they never print.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const read = secretRead(node, (argument) => context.sourceCode.getText(argument));
        if (Option.isNone(read)) return;
        context.report({
          node,
          message: `${read.value.name} looks like a secret. Read it with ${read.value.replacement} so logs and errors print <redacted>, and unwrap it with Redacted.value only where it is used.`,
        });
      },
    };
  },
});
