import { describe, expect, it } from "vite-plus/test";

import { answersQuickly } from "./hostKind.ts";

describe("answersQuickly", () => {
  it.each([
    { url: "http://localhost:3883/", quick: true },
    { url: "http://127.0.0.1:3883/", quick: true },
    { url: "http://[::1]:3883/", quick: true },
    { url: "http://10.0.0.5:3883/", quick: true },
    { url: "http://172.16.4.2:3883/", quick: true },
    { url: "http://192.168.1.20:3883/", quick: true },
    { url: "http://[::ffff:192.168.1.20]:3883/", quick: true },
    { url: "http://[::ffff:8.8.8.8]:3883/", quick: false },
    { url: "http://169.254.10.1:3883/", quick: true },
    { url: "http://[fe80::1]:3883/", quick: true },
    { url: "http://[fd12:3456::1]:3883/", quick: true },
    { url: "http://studio.local:3883/", quick: true },
    { url: "http://studio:3883/", quick: true },
    { url: "http://100.101.102.103:3883/", quick: false },
    { url: "http://studio.tail1234.ts.net:3883/", quick: false },
    { url: "http://[fd7a:115c:a1e0::1]:3883/", quick: false },
    { url: "http://172.32.0.1:3883/", quick: false },
    { url: "https://toolspell.example.com/", quick: false },
    { url: "not a url", quick: false },
  ])("$url answers quickly: $quick", ({ url, quick }) => {
    expect(answersQuickly(url)).toBe(quick);
  });
});
