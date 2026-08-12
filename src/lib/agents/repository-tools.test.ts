import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit } from "@/lib/git";
import { MAX_BYTES } from "@/lib/source/window";
import {
  createRepositoryToolExecutor,
  normalizeRepositoryPath,
} from "./repository-tools";

describe("DeepSeek repository tools", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-deepseek-tools-"));
    await writeFile(join(cwd, "a.ts"), "export const alpha = 1;\n", "utf8");
    await writeFile(
      join(cwd, "late.ts"),
      Array.from({ length: 700 }, (_, index) =>
        index === 649 ? "const uniqueNeedle = true;" : `// line ${index + 1}`,
      ).join("\n"),
      "utf8",
    );
    await writeFile(join(cwd, "secret.pem"), "PRIVATE", "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("lists only tracked files with allowed text/source extensions", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts", "secret.pem"] }),
    );
    const output = JSON.parse(await tools.execute("list_files", "{}"));
    expect(output.files).toEqual(["a.ts", "late.ts"]);
  });

  it("reads bounded tracked files and rejects anything outside the universe", async () => {
    const tools = createRepositoryToolExecutor(cwd, createFakeGit({ files: ["a.ts"] }));
    const opened = JSON.parse(
      await tools.execute("read_file", '{"path":"a.ts"}'),
    );
    expect(opened.window.body).toContain("alpha");

    const rejected = JSON.parse(
      await tools.execute("read_file", '{"path":"../secret.pem"}'),
    );
    expect(rejected).toMatchObject({ ok: false });
    expect(JSON.stringify(rejected)).not.toContain("PRIVATE");
  });

  it("normalizes path aliases and rejects anything that cannot name a tracked file", () => {
    expect(normalizeRepositoryPath("src\\auth\\login.ts")).toBe("src/auth/login.ts");
    expect(normalizeRepositoryPath("./a.ts")).toBe("a.ts");
    expect(normalizeRepositoryPath("src//./auth/login.ts")).toBe("src/auth/login.ts");
    expect(normalizeRepositoryPath("../secret.pem")).toBeNull();
    expect(normalizeRepositoryPath("src/../secret.pem")).toBeNull();
    expect(normalizeRepositoryPath("/etc/passwd")).toBeNull();
    expect(normalizeRepositoryPath("C:/secrets.json")).toBeNull();
    expect(normalizeRepositoryPath("a.ts\0")).toBeNull();
    expect(normalizeRepositoryPath("")).toBeNull();
  });

  it("restricts a scoped executor to its allowlist, including alias attempts", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
      ["a.ts"],
    );

    const listed = JSON.parse(await tools.execute("list_files", "{}"));
    expect(listed.files).toEqual(["a.ts"]);

    // A tracked file outside the scope is rejected like an untracked one.
    const outOfScope = JSON.parse(await tools.execute("read_file", '{"path":"late.ts"}'));
    expect(outOfScope).toMatchObject({ ok: false });

    // Aliases of the scoped file normalize and pass; traversal aliases do not.
    const aliased = JSON.parse(await tools.execute("read_file", '{"path":".\\\\a.ts"}'));
    expect(aliased.window.body).toContain("alpha");
    const traversal = JSON.parse(
      await tools.execute("read_file", '{"path":"sub/../a.ts"}'),
    );
    expect(traversal).toMatchObject({ ok: false });

    const scopedSearch = JSON.parse(
      await tools.execute("search_text", '{"query":"line","paths":["late.ts"]}'),
    );
    expect(scopedSearch).toMatchObject({ ok: false });
  });

  it("treats a scope entry as a directory prefix over the tracked universe", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({
        files: ["src/auth/login.ts", "src/auth/token.ts", "src/other.ts", "a.ts"],
      }),
      ["src/auth", "missing/dir"],
    );
    const listed = JSON.parse(await tools.execute("list_files", "{}"));
    expect(listed.files).toEqual(["src/auth/login.ts", "src/auth/token.ts"]);
  });

  it("fails closed when every scope entry is malformed", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
      ["../outside", "/absolute"],
    );
    const listed = JSON.parse(await tools.execute("list_files", "{}"));
    expect(listed.files).toEqual([]);
    const read = JSON.parse(await tools.execute("read_file", '{"path":"a.ts"}'));
    expect(read).toMatchObject({ ok: false });
  });

  it("searches beyond the first source window without exposing untracked files", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
    );
    const output = JSON.parse(
      await tools.execute("search_text", '{"query":"uniqueNeedle"}'),
    );
    expect(output.matches).toEqual([
      expect.objectContaining({ path: "late.ts", line: 650 }),
    ]);
  });

  it("returns every match with exact shape across a multi-thousand-line file", async () => {
    const needleLines = new Set([10, 1500, 2999]);
    await writeFile(
      join(cwd, "thousands.ts"),
      Array.from({ length: 3000 }, (_, index) =>
        needleLines.has(index + 1)
          ? `const bigNeedle${index + 1} = true;`
          : `// filler ${index + 1}`,
      ).join("\n"),
      "utf8",
    );
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["thousands.ts"] }),
    );
    const output = JSON.parse(await tools.execute("search_text", '{"query":"bigNeedle"}'));
    expect(output).toMatchObject({ ok: true, filesSearched: 1, truncated: false });
    expect(output.matches).toEqual([
      { path: "thousands.ts", line: 10, text: "const bigNeedle10 = true;" },
      { path: "thousands.ts", line: 1500, text: "const bigNeedle1500 = true;" },
      { path: "thousands.ts", line: 2999, text: "const bigNeedle2999 = true;" },
    ]);
  });

  it("scans matches beyond the old byte cap and reports a complete scan", async () => {
    // 100-byte ASCII lines put the old cap exactly at line MAX_BYTES / 100:
    // the tail needle is now reachable because search streams the file.
    const lineLength = 100;
    const total = Math.ceil((MAX_BYTES / lineLength) * 1.5);
    const beyond = total - 10;
    await writeFile(
      join(cwd, "capped.ts"),
      Array.from({ length: total }, (_, index) => {
        const marker = index + 1 === beyond ? "capNeedle" : "filler";
        return `// ${marker} ${index + 1}`.padEnd(lineLength - 1, "x");
      }).join("\n"),
      "utf8",
    );
    const tools = createRepositoryToolExecutor(cwd, createFakeGit({ files: ["capped.ts"] }));
    const output = JSON.parse(await tools.execute("search_text", '{"query":"capNeedle"}'));
    expect(output.matches).toEqual([
      expect.objectContaining({ path: "capped.ts", line: beyond }),
    ]);
    expect(output).toMatchObject({
      filesSearched: 1,
      filesFailed: 0,
      responseTruncated: false,
      scanComplete: true,
      truncated: false,
    });
  });

  it("finds a unique match in a single line beyond 200k across a UTF-8 chunk", async () => {
    const query = "😀跨ChunkNeedle";
    // The marker starts at the default 64 KiB stream boundary and its UTF-8
    // bytes are split across chunks; StringDecoder must reassemble it.
    await writeFile(
      join(cwd, "long-line.ts"),
      `${"x".repeat(262_143)}${query}${"y".repeat(10)}`,
      "utf8",
    );
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["long-line.ts"] }),
    );
    const output = JSON.parse(
      await tools.execute("search_text", JSON.stringify({ query, case_sensitive: true })),
    );
    expect(output.matches).toEqual([
      expect.objectContaining({ path: "long-line.ts", line: 1, text: "x".repeat(500) }),
    ]);
    expect(output).toMatchObject({ responseTruncated: false, scanComplete: true, truncated: false });
  });

  it("marks a no-hit scan complete when every candidate was read", async () => {
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["a.ts", "late.ts"] }),
    );
    const output = JSON.parse(await tools.execute("search_text", '{"query":"not-present"}'));
    expect(output).toMatchObject({
      matches: [],
      filesSearched: 2,
      filesFailed: 0,
      responseTruncated: false,
      scanComplete: true,
      truncated: false,
    });
  });

  it("preserves CRLF text, Unicode, and the final line without a newline", async () => {
    await writeFile(join(cwd, "line-endings.ts"), "prefix Needle\r\nΩneedle", "utf8");
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["line-endings.ts"] }),
    );
    const output = JSON.parse(
      await tools.execute("search_text", '{"query":"needle"}'),
    );
    expect(output.matches).toEqual([
      { path: "line-endings.ts", line: 1, text: "prefix Needle\r" },
      { path: "line-endings.ts", line: 2, text: "Ωneedle" },
    ]);
    expect(output).toMatchObject({ scanComplete: true, truncated: false });
  });

  it("keeps search literal: regex metacharacters are not patterns", async () => {
    await writeFile(join(cwd, "literal.ts"), "anything\n[", "utf8");
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["literal.ts"] }),
    );
    const regexLooking = JSON.parse(
      await tools.execute("search_text", '{"query":".*"}'),
    );
    expect(regexLooking.matches).toEqual([]);
    const bracket = JSON.parse(await tools.execute("search_text", '{"query":"["}'));
    expect(bracket.matches).toEqual([
      { path: "literal.ts", line: 2, text: "[" },
    ]);
    const empty = JSON.parse(await tools.execute("search_text", '{"query":""}'));
    expect(empty).toMatchObject({ ok: false });
  });

  it("keeps matches in candidate order, line order within each file", async () => {
    await writeFile(join(cwd, "order-a.ts"), "orderNeedle 1\n// pad\norderNeedle 2", "utf8");
    await writeFile(join(cwd, "order-b.ts"), "// pad\norderNeedle 3", "utf8");
    await writeFile(join(cwd, "order-c.ts"), "orderNeedle 4", "utf8");
    const tools = createRepositoryToolExecutor(
      cwd,
      // Deliberately unsorted: the universe sorts at construction, and the
      // concurrent scan must reproduce that order, not completion order.
      createFakeGit({ files: ["order-c.ts", "order-a.ts", "order-b.ts"] }),
    );
    const output = JSON.parse(await tools.execute("search_text", '{"query":"orderNeedle"}'));
    expect(output.matches).toEqual([
      { path: "order-a.ts", line: 1, text: "orderNeedle 1" },
      { path: "order-a.ts", line: 3, text: "orderNeedle 2" },
      { path: "order-b.ts", line: 2, text: "orderNeedle 3" },
      { path: "order-c.ts", line: 1, text: "orderNeedle 4" },
    ]);
  });

  it("caps matches at the requested limit with the earliest candidates winning", async () => {
    for (const name of ["cap-a.ts", "cap-b.ts"]) {
      await writeFile(
        join(cwd, name),
        Array.from({ length: 10 }, (_, index) => `limitNeedle ${name} ${index + 1}`).join(
          "\n",
        ),
        "utf8",
      );
    }
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["cap-a.ts", "cap-b.ts"] }),
    );
    const output = JSON.parse(
      await tools.execute("search_text", '{"query":"limitNeedle","limit":12}'),
    );
    expect(output).toMatchObject({
      truncated: true,
      responseTruncated: true,
      scanComplete: true,
      filesSearched: 2,
      filesFailed: 0,
    });
    expect(output.matches).toHaveLength(12);
    // Serial semantics: all ten of cap-a's matches, then the first two of cap-b's.
    expect(
      output.matches
        .slice(0, 10)
        .every((match: { path: string }) => match.path === "cap-a.ts"),
    ).toBe(true);
    expect(output.matches.slice(10)).toEqual([
      { path: "cap-b.ts", line: 1, text: "limitNeedle cap-b.ts 1" },
      { path: "cap-b.ts", line: 2, text: "limitNeedle cap-b.ts 2" },
    ]);
  });

  it("does not call an exact response-limit result truncated", async () => {
    await writeFile(join(cwd, "exact-limit.ts"), "exactNeedle\nexactNeedle", "utf8");
    const tools = createRepositoryToolExecutor(
      cwd,
      createFakeGit({ files: ["exact-limit.ts"] }),
    );
    const output = JSON.parse(
      await tools.execute("search_text", '{"query":"exactNeedle","limit":2}'),
    );
    expect(output.matches).toHaveLength(2);
    expect(output).toMatchObject({
      responseTruncated: false,
      scanComplete: true,
      truncated: false,
    });
  });

  it("rejects candidates escaping the root via link or traversal, without leaking content", async () => {
    const outside = await mkdtemp(join(tmpdir(), "codewiki-deepseek-out-"));
    try {
      await writeFile(join(outside, "leak.ts"), "const escapeNeedle = 'PRIVATE';", "utf8");
      // A junction needs no elevation on Windows and is a plain symlink
      // elsewhere — the same escape a cloned hostile repo could ship.
      await symlink(outside, join(cwd, "vendor"), "junction");
      const tools = createRepositoryToolExecutor(
        cwd,
        // A hostile listing: a linked dir inside the root plus a lexical escape.
        createFakeGit({ files: ["vendor/leak.ts", "../leak.ts"] }),
      );
      const raw = await tools.execute("search_text", '{"query":"escapeNeedle"}');
      expect(JSON.parse(raw)).toMatchObject({
        ok: true,
        matches: [],
        filesSearched: 0,
        filesFailed: 2,
        scanComplete: false,
        truncated: true,
      });
      expect(raw).not.toContain("PRIVATE");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("marks an intentionally capped candidate universe incomplete", async () => {
    const files = Array.from({ length: 501 }, (_, index) => `missing-${index}.ts`);
    const tools = createRepositoryToolExecutor(cwd, createFakeGit({ files }));
    const output = JSON.parse(await tools.execute("search_text", '{"query":"needle"}'));
    expect(output).toMatchObject({
      ok: true,
      filesAvailable: 501,
      filesSearched: 0,
      filesFailed: 500,
      responseTruncated: false,
      scanComplete: false,
      truncated: true,
    });
  });
});
