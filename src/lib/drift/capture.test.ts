import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureReferenceHashes, captureReferenceHashesStrict } from "./capture";
import { splitPage } from "./frontmatter";
import { contentHash } from "./hash";
import { resolveSymbol } from "./symbol-index";

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}
`;

const AMBIGUOUS_HANDLE = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;

const TS_GROUPED = `export const first = 1, second = 2;
`;

const GO_GROUPED = `package grouped

const (
\tFirst = 1
\tSecond = 2
)
`;

function pageWith(referencesYaml: string): string {
  return `---
title: Test page
type: flow
generated_at_sha: abc123
custom_key: kept
references:
${referencesYaml}
---

Body.
`;
}

describe("captureReferenceHashes", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-cap-")));
    await writeFile(join(dir, "login.ts"), TS_FILE, "utf8");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("stamps body and signature hashes on resolvable symbol references", async () => {
    const source = pageWith(
      "  - kind: symbol\n    path: login.ts\n    symbol: login",
    );
    const out = await captureReferenceHashes(source, dir);
    const ref = splitPage(out)!.frontmatter.references[0];
    expect(ref.kind).toBe("symbol");
    if (ref.kind === "symbol") {
      expect(ref.body_hash).toMatch(/^[0-9a-f]{16}$/);
      expect(ref.signature_hash).toMatch(/^[0-9a-f]{16}$/);
      expect(ref.body_hash).toBe(contentHash(TS_FILE.trim()));
    }
  });

  it("captures the individual TS declarator and Go spec, not their siblings", async () => {
    await writeFile(join(dir, "grouped.ts"), TS_GROUPED, "utf8");
    await writeFile(join(dir, "grouped.go"), GO_GROUPED, "utf8");
    const source = pageWith(
      [
        "  - kind: symbol",
        "    path: grouped.ts",
        "    symbol: first",
        "  - kind: symbol",
        "    path: grouped.go",
        "    symbol: First",
      ].join("\n"),
    );
    const out = splitPage(await captureReferenceHashes(source, dir))!;
    const ts = (await resolveSymbol(TS_GROUPED, "typescript", "first"))!;
    const go = (await resolveSymbol(GO_GROUPED, "go", "First"))!;
    const [tsRef, goRef] = out.frontmatter.references;
    if (tsRef.kind !== "symbol" || goRef.kind !== "symbol") {
      throw new Error("expected grouped symbol references");
    }

    expect(tsRef.body_hash).toBe(contentHash(ts.text));
    expect(tsRef.signature_hash).toBe(contentHash(ts.signature));
    expect(goRef.body_hash).toBe(contentHash(go.text));
    expect(goRef.signature_hash).toBe(contentHash(go.signature));
    expect(ts.text).not.toContain("second");
    expect(go.text).not.toContain("Second");
  });

  it("stamps a body hash on lines references", async () => {
    const source = pageWith(
      "  - kind: lines\n    path: login.ts\n    lines: [1, 2]",
    );
    const out = await captureReferenceHashes(source, dir);
    const ref = splitPage(out)!.frontmatter.references[0];
    if (ref.kind === "lines") {
      expect(ref.body_hash).toBe(
        contentHash(TS_FILE.split("\n").slice(0, 2).join("\n")),
      );
    } else {
      throw new Error("expected lines ref");
    }
  });

  it("leaves file references and unresolvable references hashless", async () => {
    const source = pageWith(
      [
        "  - kind: file",
        "    path: login.ts",
        "  - kind: symbol",
        "    path: login.ts",
        "    symbol: doesNotExist",
        "  - kind: symbol",
        "    path: missing.ts",
        "    symbol: login",
        "  - kind: lines",
        "    path: login.ts",
        "    lines: [50, 60]",
      ].join("\n"),
    );
    const out = await captureReferenceHashes(source, dir);
    const refs = splitPage(out)!.frontmatter.references;
    expect(refs[0].body_hash).toMatch(/^[0-9a-f]{16}$/);
    for (const ref of refs.slice(1)) {
      expect("body_hash" in ref && ref.body_hash).toBeFalsy();
    }
  });

  it("leaves an ambiguous symbol hashless in best-effort capture", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    const source = pageWith(
      [
        "  - kind: symbol",
        "    path: ambiguous.ts",
        "    symbol: handle",
        '    body_hash: "untrusted"',
        '    signature_hash: "untrusted"',
      ].join("\n"),
    );
    const out = await captureReferenceHashes(source, dir);
    const ref = splitPage(out)!.frontmatter.references[0];
    expect(ref.kind).toBe("symbol");
    if (ref.kind === "symbol") {
      expect(ref.body_hash).toBeUndefined();
      expect(ref.signature_hash).toBeUndefined();
    }
  });

  it("rejects ambiguous strict capture with container-qualified guidance", async () => {
    await writeFile(join(dir, "ambiguous.ts"), AMBIGUOUS_HANDLE, "utf8");
    const ambiguous = await captureReferenceHashesStrict(
      pageWith(
        "  - kind: symbol\n    path: ambiguous.ts\n    symbol: handle",
      ),
      dir,
    );
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.errors.join("\n")).toContain("api.handle");
      expect(ambiguous.errors.join("\n")).toContain("legacy.handle");
    }

    const qualified = await captureReferenceHashesStrict(
      pageWith(
        "  - kind: symbol\n    path: ambiguous.ts\n    symbol: api.handle",
      ),
      dir,
    );
    expect(qualified.ok).toBe(true);
    if (qualified.ok) {
      expect(splitPage(qualified.source)!.frontmatter.references[0].body_hash).toMatch(
        /^[0-9a-f]{16}$/,
      );
    }
  });

  it("preserves frontmatter keys outside the schema", async () => {
    const source = pageWith(
      "  - kind: symbol\n    path: login.ts\n    symbol: login",
    );
    const out = await captureReferenceHashes(source, dir);
    expect(splitPage(out)!.data.custom_key).toBe("kept");
  });

  it("returns sources without valid frontmatter unchanged", async () => {
    expect(await captureReferenceHashes("# no frontmatter", dir)).toBe(
      "# no frontmatter",
    );
    const invalid = "---\ntitle: only\n---\n\nbody";
    expect(await captureReferenceHashes(invalid, dir)).toBe(invalid);
  });

  it("returns pages with no references unchanged", async () => {
    const source = `---\ntitle: t\ntype: flow\ngenerated_at_sha: a\n---\n\nbody`;
    expect(await captureReferenceHashes(source, dir)).toBe(source);
  });

  it("stamps hashes on capabilities (ADR-0025), even with no references", async () => {
    const source = [
      "---",
      "title: Cart module",
      "type: module",
      "generated_at_sha: abc123",
      "capabilities:",
      "  - path: login.ts",
      "    symbol: login",
      "    purpose: check whether a user name is valid for login",
      "    status: exported",
      "  - path: login.ts",
      "    symbol: doesNotExist",
      "    purpose: something the code no longer has",
      "    status: internal",
      "---",
      "",
      "Body.",
      "",
    ].join("\n");
    const out = await captureReferenceHashes(source, dir);
    const caps = splitPage(out)!.frontmatter.capabilities;
    // Resolvable capability: stamped exactly like a symbol Reference.
    expect(caps[0].body_hash).toBe(contentHash(TS_FILE.trim()));
    expect(caps[0].signature_hash).toMatch(/^[0-9a-f]{16}$/);
    // Unresolvable capability: left hashless; search reports it honestly.
    expect(caps[1].body_hash).toBeUndefined();
    // Purpose/status survive the round-trip untouched.
    expect(caps[0].purpose).toBe("check whether a user name is valid for login");
    expect(caps[1].status).toBe("internal");
  });
});
