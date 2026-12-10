import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceFingerprint } from "@/lib/code/hash";
import { MAX_CITED_FILE_BYTES } from "@/lib/code/read-source";
import { scratchDir } from "@/test/scratch-dir";
import { createSourceSealer } from "./sealed-source";

let root: string;
beforeEach(async () => { root = await realpath(await scratchDir("discovery-sealed-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const lines = (path: string, end = 1) => ({ kind: "lines" as const, path, lines: [1, end] as [number, number] });
const firstCharacter = { start: 0, end: 1 };
const sealer = (limit?: number) => createSourceSealer(new AbortController().signal, limit);

describe("source sealed for discovery", () => {
  it("preserves an exact CRLF fingerprint and clips only within the authorized span", async () => {
    const path = "MixedCase.ts";
    const body = "a".repeat(2_000) + "\r\nsecond\r\nthird\r\n";
    await writeFile(join(root, path), body);
    const reader = sealer();
    expect(await reader.seal(root, lines(path, 2), sourceFingerprint(body), { start: 2002, end: 2008 })).toEqual({
      ok: true, range: { code: "second", truncated: true }, observed: "second", rangeStart: 2002,
    });
    expect(await reader.seal(root, lines(path), sourceFingerprint(body.replaceAll("\r\n", "\n")), firstCharacter)).toEqual({
      ok: false, reason: "changed-source",
    });
  });

  it("rejects malformed UTF-8, per-file oversize, and the shared read limit", async () => {
    const bad = Buffer.from([0xc0, 0xaf]);
    const large = Buffer.alloc(MAX_CITED_FILE_BYTES + 1, 65);
    await writeFile(join(root, "bad.ts"), bad);
    await writeFile(join(root, "large.ts"), large);
    const reader = sealer();
    expect(await reader.seal(root, lines("bad.ts"), sourceFingerprint(bad), firstCharacter)).toEqual({ ok: false, reason: "unavailable-source" });
    expect(await reader.seal(root, lines("large.ts"), sourceFingerprint(large), firstCharacter)).toEqual({ ok: false, reason: "source-read-limit" });

    await writeFile(join(root, "one.ts"), "1234");
    await writeFile(join(root, "two.ts"), "5678");
    const tinyBudget = sealer(7);
    expect(await tinyBudget.seal(root, lines("one.ts"), sourceFingerprint("1234"), firstCharacter)).toHaveProperty("ok", true);
    expect(await tinyBudget.seal(root, lines("two.ts"), sourceFingerprint("5678"), firstCharacter)).toEqual({ ok: false, reason: "source-read-limit" });
  });

  it("rejects components that alias an allowed file or escape the checkout", async () => {
    const checkout = join(root, "checkout");
    const safe = join(checkout, "safe");
    const other = join(root, "other");
    await mkdir(safe, { recursive: true });
    await mkdir(other);
    const code = "content";
    await writeFile(join(safe, "Client.ts"), code);
    await writeFile(join(other, "Client.ts"), code);
    const type = process.platform === "win32" ? "junction" : "dir";
    await symlink(safe, join(checkout, "alias"), type);
    await symlink(other, join(checkout, "escape"), type);
    const reader = sealer();
    for (const path of ["alias/Client.ts", "escape/Client.ts", "../other/Client.ts", "./safe/Client.ts",
      "safe//Client.ts", "safe/Client.ts:stream", "safe/NUL.ts", "safe/client.ts", join(safe, "Client.ts")]) {
      const sealed = await reader.seal(checkout, lines(path), sourceFingerprint(code), firstCharacter);
      expect(sealed, path).toHaveProperty("ok", false);
    }
    expect(await reader.seal(checkout, lines("safe/Client.ts"), sourceFingerprint(code), firstCharacter)).toHaveProperty("ok", true);
  });

  it("seals a unique symbol without adding adjacent source", async () => {
    const code = "const before = 1;\nexport function allowed() { return 2; }\nconst after = 3;\n";
    await writeFile(join(root, "source.ts"), code);
    const reader = sealer();
    const anchor = { kind: "symbol", path: "source.ts", symbol: "allowed" } as const;
    const fingerprint = sourceFingerprint(code);
    const start = code.indexOf("return 2");
    expect(await reader.seal(root, anchor, fingerprint, { start, end: start + "return 2".length })).toEqual({
      ok: true, range: { code: "export function allowed() { return 2; }", truncated: false },
      observed: "return 2", rangeStart: code.indexOf("export"),
    });
    expect(await reader.seal(root, anchor, fingerprint, firstCharacter)).toEqual({
      ok: false, reason: "observation-outside-excerpt",
    });
  });
});
