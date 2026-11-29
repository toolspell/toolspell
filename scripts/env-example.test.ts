import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isSecretName, SETTING_NAMES } from "@toolspell/contracts/config";
import { expect, it } from "vite-plus/test";

const entries = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "..", ".env.example"),
  "utf8",
)
  .split("\n")
  .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"))
  .map((line) => {
    const separator = line.indexOf("=");
    return { name: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() };
  });

it(".env.example lists exactly the settings in @toolspell/contracts/config", () => {
  expect(
    entries.map((entry) => entry.name).sort(),
    "Add or remove the setting in both .env.example and @toolspell/contracts/config.",
  ).toEqual([...SETTING_NAMES].sort());
});

it(".env.example leaves every secret empty", () => {
  expect(
    entries.filter((entry) => isSecretName(entry.name) && entry.value !== ""),
    "Leave the value empty; real secrets go in the gitignored .env.",
  ).toEqual([]);
});
