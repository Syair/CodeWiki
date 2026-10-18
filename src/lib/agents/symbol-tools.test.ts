import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_CITED_FILE_BYTES } from "@/lib/drift/read-source";
import { createFakeGit } from "@/test/fake-git";
import { normalizeRepositoryPath } from "@/lib/repository-path";
import { MAX_LINES, SCAN_LINE_CHARS } from "@/lib/source/window";

import {
  createRepositoryToolExecutor,
  observeRepositoryToolCall,
  repositoryToolsFor,
} from "./repository-tools";
import {
  findReferences,
  findSymbol,
  MAX_REFERENCE_RESULTS,
  MAX_SYMBOL_PARSE_FILES,
  MAX_SYMBOL_READ_FILES,
  SYMBOL_ERRORS,
  type SymbolToolContext,
} from "./symbol-tools";

// A file the analysis cannot finish. In practice that is a nesting deeper than
// the index's recursive walk can take (a generated `a + a + …` chain of ~10k
// terms overflows it well under the 1 MiB limit) or a grammar that failed to
// load. A sentinel stands in for it, so the test does not hang on the stack
// size of the machine running it.
const { UNANALYZABLE } = vi.hoisted(() => ({ UNANALYZABLE: "/* codewiki-test: unanalyzable */" }));
vi.mock("@/lib/drift/symbol-index", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/drift/symbol-index")>();
  const guard = (source: string) => {
    if (source.includes(UNANALYZABLE)) throw new RangeError("Maximum call stack size exceeded");
  };
  return {
    ...actual,
    indexSymbols: async (source: string, lang: Parameters<typeof actual.indexSymbols>[1]) => {
      guard(source);
      return actual.indexSymbols(source, lang);
    },
    resolveSymbol: async (source: string, lang: Parameters<typeof actual.resolveSymbol>[1], symbol: string) => {
      guard(source);
      return actual.resolveSymbol(source, lang, symbol);
    },
  };
});

// A tracked path the filesystem answers with an errno the source seam does not
// map (a symlink cycle's ELOOP), which the seam rethrows. Mocked, because a
// file symlink needs elevation on Windows.
const { LOOPING } = vi.hoisted(() => ({ LOOPING: "src/loop.ts" }));
vi.mock("@/lib/source/window", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/source/window")>();
  return {
    ...actual,
    readSourceText: async (path: string, opts: Parameters<typeof actual.readSourceText>[1]) => {
      if (path === LOOPING) throw Object.assign(new Error("ELOOP: too many symbolic links"), { code: "ELOOP" });
      return actual.readSourceText(path, opts);
    },
  };
});

const AUTH = [
  "export function login(user: string) {",
  "  return check(user);",
  "}",
  "",
  "export class Session {",
  "  login() {",
  "    return 'session';",
  "  }",
  "}",
  "",
  "// login is mentioned in a comment",
  "const banner = 'login';",
  "",
  "function check(user: string) {",
  "  return user.length > 0;",
  "}",
].join("\n");

const CALLER = ["import { login } from './auth';", "", "export const run = () => login('a');"].join("\n");

const RUBY = ["def login(user)", "  true", "end"].join("\n");

const FILES = ["src/auth.ts", "src/caller.ts", "lib/legacy.rb", "src/long.ts"];

const outcomeOf = (name: string, output: unknown) =>
  observeRepositoryToolCall(name, JSON.stringify(output)).outcome;

describe("symbol-aware repository tools (COD-211)", () => {
  let cwd: string;
  const tools = (
    scope?: readonly string[],
    toolSet: "baseline" | "symbols" = "symbols",
    files: readonly string[] = FILES,
  ) => createRepositoryToolExecutor(cwd, createFakeGit({ files: [...files] }), scope, toolSet);
  const call = async (executor: ReturnType<typeof tools>, name: string, args: object) =>
    JSON.parse(await executor.execute(name, JSON.stringify(args)));

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-symbol-tools-"));
    await mkdir(join(cwd, "src"));
    await mkdir(join(cwd, "lib"));
    await writeFile(join(cwd, "src", "auth.ts"), AUTH, "utf8");
    await writeFile(join(cwd, "src", "caller.ts"), CALLER, "utf8");
    await writeFile(join(cwd, "lib", "legacy.rb"), RUBY, "utf8");
    const body = Array.from({ length: MAX_LINES + 40 }, (_, i) => `  const v${i} = ${i};`);
    await writeFile(join(cwd, "src", "long.ts"), ["export function huge() {", ...body, "}"].join("\n"), "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("declares the symbol tools only in the symbols set", () => {
    const names = (set: "baseline" | "symbols") => repositoryToolsFor(set).map((t) => t.function.name);
    expect(names("baseline")).toEqual(["list_files", "search_text", "read_file"]);
    expect(names("symbols")).toEqual([
      "list_files",
      "search_text",
      "read_file",
      "find_symbol",
      "read_symbol",
      "find_references",
    ]);
  });

  it("answers the symbol tools as unknown under the baseline set", async () => {
    const output = await call(tools(undefined, "baseline"), "find_symbol", { symbol: "login" });
    expect(output.ok).toBe(false);
    expect(outcomeOf("find_symbol", output)).toBe("unknown-tool");
  });

  it("finds every declaration of a duplicated name, with stable identities", async () => {
    const output = await call(tools(), "find_symbol", { symbol: "login" });

    expect(output.ok).toBe(true);
    expect(output.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#login", "src/auth.ts#Session.login"]);
    expect(output.symbols[0]).toMatchObject({ path: "src/auth.ts", startLine: 1, endLine: 3 });
    expect(output.symbols[0]).not.toHaveProperty("ambiguous");
    expect(output.scanComplete).toBe(true);
    // The Ruby file has no grammar: a line match, marked as one, never a declaration.
    expect(output.lexicalMatches).toEqual([{ path: "lib/legacy.rb", line: 1, text: "def login(user)" }]);
  });

  it("narrows a dotted name to its container", async () => {
    const output = await call(tools(), "find_symbol", { symbol: "Session.login" });
    expect(output.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#Session.login"]);
    expect(output.symbols[0]).not.toHaveProperty("containerMatched");
  });

  it("reports a missing symbol as not found only after a complete scan, and a malformed one as invalid", async () => {
    const missing = await call(tools(), "find_symbol", { symbol: "logout" });
    expect(missing).toEqual({ ok: false, error: SYMBOL_ERRORS.notFound, scanComplete: true });
    expect(outcomeOf("find_symbol", missing)).toBe("not-found");

    const malformed = await call(tools(), "find_symbol", { symbol: "login; rm -rf" });
    expect(outcomeOf("find_symbol", malformed)).toBe("invalid-arguments");
  });

  it("reads one declaration in read_file's window shape, so it counts as a read", async () => {
    const output = await call(tools(), "read_symbol", { path: "src/auth.ts", symbol: "check" });

    expect(output.window).toMatchObject({ path: "src/auth.ts", startLine: 14, endLine: 16, truncated: false });
    expect(output.window.body).toContain("user.length > 0");
    expect(output.symbol.id).toBe("src/auth.ts#check");
    expect(observeRepositoryToolCall("read_symbol", JSON.stringify(output))).toEqual({
      outcome: "ok",
      read: [{ path: "src/auth.ts", lines: [14, 16] }],
    });
  });

  it("flags an ambiguous bare name instead of guessing", async () => {
    await writeFile(
      join(cwd, "src", "caller.ts"),
      ["class A { go() {} }", "class B { go() {} }"].join("\n"),
      "utf8",
    );
    const output = await call(tools(), "read_symbol", { path: "src/caller.ts", symbol: "go" });
    expect(output.symbol).toMatchObject({ ambiguous: true, ambiguousContainers: ["A", "B"] });
  });

  it("says where the rest of a declaration longer than one window is", async () => {
    const output = await call(tools(), "read_symbol", { path: "src/long.ts", symbol: "huge" });

    expect(output.window.truncated).toBe(true);
    expect(output.window.endLine).toBe(MAX_LINES);
    expect(output.window.remaining).toEqual([MAX_LINES + 1, MAX_LINES + 42]);
  });

  it("returns an explicit unsupported result for a language with no grammar", async () => {
    const output = await call(tools(), "read_symbol", { path: "lib/legacy.rb", symbol: "login" });
    expect(outcomeOf("read_symbol", output)).toBe("unsupported");
  });

  it("finds code occurrences only, marking declarations and lexical fallbacks", async () => {
    const output = await call(tools(), "find_references", { symbol: "login" });

    const syntax = output.references.filter((r: { support: string }) => r.support === "syntax");
    // auth.ts: the function and the method name; caller.ts: the import and the call.
    // Never the comment on line 11 or the string on line 12.
    expect(syntax.map((r: { path: string; line: number; kind: string }) => `${r.path}:${r.line}:${r.kind}`)).toEqual([
      "src/auth.ts:1:declaration",
      "src/auth.ts:6:declaration",
      "src/caller.ts:1:use",
      "src/caller.ts:3:use",
    ]);
    // Syntax answers come first, so a limit never trades them for line matches.
    expect(output.references.at(-1)).toMatchObject({ path: "lib/legacy.rb", line: 1, support: "lexical" });
    expect(observeRepositoryToolCall("find_references", JSON.stringify(output))).toMatchObject({
      outcome: "ok",
      items: output.references.length,
    });
  });

  it("calls only the declared name a declaration, not a same-spelled value or a local binding", async () => {
    await writeFile(
      join(cwd, "src", "caller.ts"),
      [
        "export const handler = () => 1;",
        "export class Box {",
        "  handler = handler;",
        "}",
        "function outer() {",
        "  const handler = 2;",
        "  return handler;",
        "}",
      ].join("\n"),
      "utf8",
    );
    const output = await call(tools(), "find_references", { symbol: "handler", path_prefix: "src/caller.ts" });
    expect(output.references.map((r: { line: number; kind: string }) => `${r.line}:${r.kind}`)).toEqual([
      "1:declaration",
      // The field's own name declares it; the value it is initialised from is a use.
      "3:declaration",
      "3:use",
      // A local binding is no citable declaration, so find_symbol never returns it.
      "6:use",
      "7:use",
    ]);
  });

  it("bounds references and says so", async () => {
    const output = await call(tools(), "find_references", { symbol: "login", limit: 2 });
    expect(output.references).toHaveLength(2);
    expect(output.total).toBeGreaterThan(2);
    expect(output.truncated).toBe(true);
  });

  it("keeps a scoped invocation inside its allowlist", async () => {
    const scoped = tools(["src/caller.ts"]);

    const found = await call(scoped, "find_references", { symbol: "login" });
    expect(new Set(found.references.map((r: { path: string }) => r.path))).toEqual(new Set(["src/caller.ts"]));

    const outside = await call(scoped, "read_symbol", { path: "src/auth.ts", symbol: "login" });
    expect(outcomeOf("read_symbol", outside)).toBe("rejected");

    const escape = await call(scoped, "read_symbol", { path: "../auth.ts", symbol: "login" });
    expect(escape.ok).toBe(false);

    // A prefix outside the scope is a path the invocation cannot see, never an absence.
    const prefixed = await call(scoped, "find_symbol", { symbol: "login", path_prefix: "src/auth.ts" });
    expect(outcomeOf("find_symbol", prefixed)).toBe("rejected");
  });

  it("treats a root spelling of path_prefix as no prefix, and an unknown one as a path error", async () => {
    const unprefixed = await call(tools(), "find_symbol", { symbol: "check" });
    for (const root of [".", "./", "/", " "]) {
      expect(await call(tools(), "find_symbol", { symbol: "check", path_prefix: root })).toEqual(unprefixed);
    }

    const narrowed = await call(tools(), "find_symbol", { symbol: "login", path_prefix: "src" });
    expect(narrowed.lexicalMatches).toEqual([]);

    for (const name of ["find_symbol", "find_references"]) {
      for (const prefix of ["../src", "src/nope", "C:/src"]) {
        const output = await call(tools(), name, { symbol: "check", path_prefix: prefix });
        expect(outcomeOf(name, output)).toBe("rejected");
      }
    }
  });

  it("says a scan with an unreadable file is incomplete, never that the symbol is absent", async () => {
    const executor = tools(undefined, "symbols", [...FILES, "src/missing.ts"]);

    for (const name of ["find_symbol", "find_references"]) {
      const missing = await call(executor, name, { symbol: "logout" });
      expect(missing).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });
      expect(outcomeOf(name, missing)).toBe("incomplete");
    }

    const found = await call(executor, "find_symbol", { symbol: "check" });
    expect(found).toMatchObject({ ok: true, scanComplete: false, truncated: true });
    expect(found.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#check"]);
  });

  it("leaves an oversized file unanalyzed and says so", async () => {
    const padding = "// padding\n".repeat(Math.ceil(MAX_CITED_FILE_BYTES / 10));
    await writeFile(join(cwd, "src", "huge.ts"), `export function hugeOnly() {}\n${padding}`, "utf8");
    const executor = tools(undefined, "symbols", [...FILES, "src/huge.ts"]);

    const found = await call(executor, "find_symbol", { symbol: "hugeOnly" });
    expect(found).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });

    const read = await call(executor, "read_symbol", { path: "src/huge.ts", symbol: "hugeOnly" });
    expect(read).toEqual({ ok: false, error: SYMBOL_ERRORS.oversized });
    expect(outcomeOf("read_symbol", read)).toBe("unsupported");
  });

  it("answers around a file the filesystem cannot read instead of failing the invocation", async () => {
    const executor = tools(undefined, "symbols", [...FILES, LOOPING]);

    for (const name of ["find_symbol", "find_references"]) {
      const output = await call(executor, name, { symbol: "check" });
      expect(output).toMatchObject({ ok: true, scanComplete: false, truncated: true });
    }
    const read = await call(executor, "read_symbol", { path: LOOPING, symbol: "check" });
    expect(outcomeOf("read_symbol", read)).toBe("rejected");
  });

  it("streams a tracked file too large to parse, through the same gates", async () => {
    const filler = "0123456789\n".repeat(Math.ceil(MAX_CITED_FILE_BYTES / 11) + 1);
    await writeFile(join(cwd, "lib", "lock.json"), `{\n"check": "1.0.0",\n${filler}}\n`, "utf8");
    const executor = tools(undefined, "symbols", [...FILES, "lib/lock.json"]);

    const found = await call(executor, "find_symbol", { symbol: "check" });
    expect(found).toMatchObject({ ok: true, scanComplete: true, truncated: false });
    expect(found.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#check"]);
    expect(found.lexicalMatches).toEqual([{ path: "lib/lock.json", line: 2, text: '"check": "1.0.0",' }]);

    const refs = await call(executor, "find_references", { symbol: "check" });
    expect(refs.references.at(-1)).toMatchObject({ path: "lib/lock.json", line: 2, support: "lexical" });
  });

  it("answers around a file the analysis cannot finish instead of failing the invocation", async () => {
    await writeFile(join(cwd, "src", "deep.ts"), `${UNANALYZABLE}\nexport function login() {}\n`, "utf8");
    const executor = tools(undefined, "symbols", [...FILES, "src/deep.ts"]);

    const found = await call(executor, "find_symbol", { symbol: "login" });
    expect(found).toMatchObject({ ok: true, scanComplete: false, truncated: true });
    expect(found.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#login", "src/auth.ts#Session.login"]);

    const read = await call(executor, "read_symbol", { path: "src/deep.ts", symbol: "login" });
    expect(read).toEqual({ ok: false, error: SYMBOL_ERRORS.unanalyzable });
    expect(outcomeOf("read_symbol", read)).toBe("unsupported");
  });

  it("marks a container the syntax cannot confirm, in both tools, instead of answering for another symbol", async () => {
    await mkdir(join(cwd, "go"));
    await writeFile(
      join(cwd, "go", "auth.go"),
      [
        "package auth",
        "",
        "type Session struct{}",
        "type User struct{}",
        "",
        "func (s *Session) Login() bool { return true }",
        "",
        "func (u *User) Login() bool { return false }",
      ].join("\n"),
      "utf8",
    );
    await mkdir(join(cwd, "rs"));
    await writeFile(
      join(cwd, "rs", "session.rs"),
      ["pub struct Session;", "", "impl Session {", "    pub fn refresh(&self) -> bool { true }", "}"].join("\n"),
      "utf8",
    );
    const executor = tools(undefined, "symbols", [...FILES, "go/auth.go", "rs/session.rs"]);

    // A Go receiver is no container in the drift index, so the qualifier
    // cannot be confirmed; both methods share one citation, which is ambiguous.
    const go = await call(executor, "find_symbol", { symbol: "Session.Login" });
    expect(go.symbols).toEqual([
      expect.objectContaining({ id: "go/auth.go#Login", startLine: 6, ambiguous: true, containerMatched: false }),
      expect.objectContaining({ id: "go/auth.go#Login", startLine: 8, ambiguous: true, containerMatched: false }),
    ]);
    const goRead = await call(executor, "read_symbol", { path: "go/auth.go", symbol: "Session.Login" });
    expect(goRead.symbol).toMatchObject({ ambiguous: true, containerMatched: false });

    // Nor is a Rust impl target: one method, found by both tools, still marked.
    const rust = await call(executor, "find_symbol", { symbol: "Session.refresh" });
    expect(rust.symbols).toEqual([
      expect.objectContaining({ id: "rs/session.rs#refresh", startLine: 4, containerMatched: false }),
    ]);
    expect(rust.symbols[0]).not.toHaveProperty("ambiguous");
    const rustRead = await call(executor, "read_symbol", { path: "rs/session.rs", symbol: "Session.refresh" });
    expect(rustRead.symbol).toMatchObject({ id: "rs/session.rs#refresh", containerMatched: false });

    // A qualifier naming nothing: the file's own `check` answers, marked.
    const ts = await call(executor, "find_symbol", { symbol: "Nope.check" });
    expect(ts.symbols).toEqual([expect.objectContaining({ id: "src/auth.ts#check", containerMatched: false })]);
    const tsRead = await call(executor, "read_symbol", { path: "src/auth.ts", symbol: "Nope.check" });
    expect(tsRead.symbol).toMatchObject({ id: "src/auth.ts#check", containerMatched: false });

    const confirmed = await call(executor, "read_symbol", { path: "src/auth.ts", symbol: "Session.login" });
    expect(confirmed.symbol).not.toHaveProperty("containerMatched");
  });

  it("never reads a tracked path that a link carries out of the root", async () => {
    const outside = await mkdtemp(join(tmpdir(), "codewiki-symbol-out-"));
    try {
      await writeFile(join(outside, "leak.ts"), "export function leaked() { return 'PRIVATE'; }\n", "utf8");
      // A junction needs no elevation on Windows and is a plain symlink
      // elsewhere: the same escape a cloned hostile repository could ship.
      await symlink(outside, join(cwd, "vendor"), "junction");
      const executor = tools(undefined, "symbols", ["vendor/leak.ts", "../leak.ts"]);

      const raws = {
        find_symbol: await executor.execute("find_symbol", JSON.stringify({ symbol: "leaked" })),
        find_references: await executor.execute("find_references", JSON.stringify({ symbol: "leaked" })),
        read_symbol: await executor.execute("read_symbol", JSON.stringify({ path: "vendor/leak.ts", symbol: "leaked" })),
      };
      expect(JSON.parse(raws.find_symbol)).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });
      expect(JSON.parse(raws.find_references)).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });
      expect(observeRepositoryToolCall("read_symbol", raws.read_symbol).outcome).toBe("rejected");
      for (const raw of Object.values(raws)) expect(raw).not.toContain("PRIVATE");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("symbol tool scan bounds (COD-211)", () => {
  /** An in-memory universe: the bounds are the subject, not the disk. */
  const context = (sources: Record<string, string | null>) => {
    const files = Object.keys(sources).sort();
    const reads: string[] = [];
    const streams: string[] = [];
    const ctx: SymbolToolContext = {
      files,
      allowed: new Set(files),
      pathError: "outside",
      async readSource(path, maxBytes) {
        reads.push(path);
        const text = sources[path] ?? null;
        return text !== null && Buffer.byteLength(text, "utf8") > maxBytes ? { oversized: true } : text;
      },
      // scanSourceFile's contract: literal, by line, each kept line cut short.
      async scanSource(path, query, maxMatches) {
        streams.push(path);
        const text = sources[path] ?? null;
        if (text === null) return null;
        const matches = text
          .split("\n")
          .flatMap((line, i) => (line.includes(query) ? [{ line: i + 1, text: line.slice(0, SCAN_LINE_CHARS) }] : []));
        return { matches: matches.slice(0, maxMatches), found: Math.min(matches.length, maxMatches + 1) };
      },
    };
    return { ctx, reads, streams };
  };
  const pad = (i: number) => String(i).padStart(5, "0");

  it("reaches code behind hundreds of docs and wiki pages that sort ahead of it", async () => {
    // This repository's shape: `.codewiki/` and `docs/` sort first, and at the
    // benchmark anchor the first `src/lib/` file was #502 of 857.
    const sources: Record<string, string> = { "src/lib/limits.ts": "export const DEFAULT_LIMIT = 5;\n" };
    for (let i = 0; i < 450; i++) sources[`.codewiki/page-${pad(i)}.mdx`] = "Mentions DEFAULT_LIMIT.\n";
    const { ctx } = context(sources);

    const found = (await findSymbol(ctx, { symbol: "DEFAULT_LIMIT" }, normalizeRepositoryPath)) as Record<string, unknown>;
    expect(found).toMatchObject({ ok: true, total: 1, scanComplete: true, filesScanned: 451 });
    expect(found.symbols).toEqual([expect.objectContaining({ id: "src/lib/limits.ts#DEFAULT_LIMIT" })]);

    const refs = (await findReferences(ctx, { symbol: "DEFAULT_LIMIT", limit: 5 }, normalizeRepositoryPath)) as {
      references: { path: string; kind: string }[];
      total: number;
    };
    expect(refs.references[0]).toMatchObject({ path: "src/lib/limits.ts", kind: "declaration" });
    expect(refs.total).toBe(451);
  });

  it("stops reading at the read budget and says the scan was incomplete", async () => {
    const sources: Record<string, string> = {};
    for (let i = 0; i <= MAX_SYMBOL_READ_FILES; i++) sources[`src/f${pad(i)}.ts`] = "export const other = 1;\n";
    const { ctx, reads } = context(sources);

    const found = await findSymbol(ctx, { symbol: "login" }, normalizeRepositoryPath);
    expect(found).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });
    expect(reads).toHaveLength(MAX_SYMBOL_READ_FILES);

    const refs = await findReferences(ctx, { symbol: "login" }, normalizeRepositoryPath);
    expect(refs).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });
  });

  it("spends the parse budget only on files that contain the name", async () => {
    const sources: Record<string, string> = {};
    // Files without the name cost a read, never a parse.
    for (let i = 0; i < 2 * MAX_SYMBOL_PARSE_FILES; i++) sources[`src/a${pad(i)}.ts`] = "export const other = 1;\n";
    // Comment-only mentions: each one is worth parsing, and none declares it.
    for (let i = 0; i <= MAX_SYMBOL_PARSE_FILES; i++) sources[`src/b${pad(i)}.ts`] = "// login is only mentioned here\n";
    const { ctx } = context(sources);

    // One mention past the parse budget: find_symbol cannot say it is absent.
    const found = await findSymbol(ctx, { symbol: "login" }, normalizeRepositoryPath);
    expect(found).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });

    // find_references answers that file by line instead, so it stays complete.
    const refs = await findReferences(ctx, { symbol: "login" }, normalizeRepositoryPath);
    expect(refs).toMatchObject({
      ok: true,
      total: 1,
      scanComplete: true,
      references: [{ path: `src/b${pad(MAX_SYMBOL_PARSE_FILES)}.ts`, line: 1, support: "lexical" }],
    });

    // Exactly at the budget, every mention is parsed and the absence is established.
    delete sources[`src/b${pad(MAX_SYMBOL_PARSE_FILES)}.ts`];
    const atBudget = await findSymbol(context(sources).ctx, { symbol: "login" }, normalizeRepositoryPath);
    expect(atBudget).toEqual({ ok: false, error: SYMBOL_ERRORS.notFound, scanComplete: true });
  });

  it("streams a file too large to parse instead of loading it, and never parses it", async () => {
    const filler = "0123456789\n".repeat(Math.ceil(MAX_CITED_FILE_BYTES / 11) + 1);
    const sources: Record<string, string> = {
      "src/lib/limits.ts": "export const DEFAULT_LIMIT = 5;\n",
      // A lockfile-sized data file: one line names the constant, one only a longer word.
      "data/huge.json": `{\n"DEFAULT_LIMITS": 1,\n"DEFAULT_LIMIT": 5,\n${filler}}\n`,
      // Generated code past the parse limit that declares the name too.
      "src/generated.ts": `export const DEFAULT_LIMIT = 9;\n${filler}`,
    };
    const { ctx, reads, streams } = context(sources);

    const found = (await findSymbol(ctx, { symbol: "DEFAULT_LIMIT" }, normalizeRepositoryPath)) as Record<string, unknown>;
    expect(found.symbols).toEqual([expect.objectContaining({ id: "src/lib/limits.ts#DEFAULT_LIMIT" })]);
    expect(found.lexicalMatches).toEqual([{ path: "data/huge.json", line: 3, text: '"DEFAULT_LIMIT": 5,' }]);
    // The generated file was never analyzed, so the answer cannot be the whole story.
    expect(found).toMatchObject({ scanComplete: false, truncated: true });
    expect(new Set(streams)).toEqual(new Set(["data/huge.json", "src/generated.ts"]));
    // Read once to size it, never again to parse it; the file that is parsed
    // is read again then, because the scan keeps no text.
    expect(reads.filter((path) => path === "src/generated.ts")).toHaveLength(1);
    expect(reads.filter((path) => path === "src/lib/limits.ts")).toHaveLength(2);

    // find_references answers both large files by line, so it stays complete.
    const refs = (await findReferences(ctx, { symbol: "DEFAULT_LIMIT" }, normalizeRepositoryPath)) as Record<string, unknown>;
    expect(refs).toMatchObject({ ok: true, scanComplete: true, truncated: false, total: 3 });
    expect(refs.references).toEqual([
      expect.objectContaining({ path: "src/generated.ts", line: 1, support: "lexical" }),
      expect.objectContaining({ path: "src/lib/limits.ts", line: 1, kind: "declaration", support: "syntax" }),
      expect.objectContaining({ path: "data/huge.json", line: 3, support: "lexical" }),
    ]);
  });

  it("counts a file gone before its parse against completeness, never as an absence", async () => {
    // The scan keeps no text, so a file is read again to be parsed.
    const { ctx } = context({ "src/gone.ts": "// login is only mentioned here\n" });
    let reads = 0;
    const vanishing: SymbolToolContext = {
      ...ctx,
      readSource: async (path, maxBytes) => (++reads > 1 ? null : ctx.readSource(path, maxBytes)),
    };
    for (const tool of [findSymbol, findReferences]) {
      reads = 0;
      expect(await tool(vanishing, { symbol: "login" }, normalizeRepositoryPath)).toEqual({
        ok: false,
        error: SYMBOL_ERRORS.incomplete,
        scanComplete: false,
      });
    }
  });

  it("keeps a line too long to check whole, since the name may lie past the part a stream keeps", async () => {
    const long = `${"DEFAULT_LIMITS ".repeat(Math.ceil(SCAN_LINE_CHARS / 15))}DEFAULT_LIMIT`;
    const filler = "0123456789\n".repeat(Math.ceil(MAX_CITED_FILE_BYTES / 11) + 1);
    const { ctx } = context({ "data/min.json": `${long}\n${filler}` });

    const refs = (await findReferences(ctx, { symbol: "DEFAULT_LIMIT" }, normalizeRepositoryPath)) as Record<string, unknown>;
    expect(refs).toMatchObject({ ok: true, total: 1, references: [{ path: "data/min.json", line: 1, support: "lexical" }] });
  });

  it("says when one file's lines were cut, and never calls an unexamined remainder an absence", async () => {
    const many = Array.from({ length: MAX_REFERENCE_RESULTS + 20 }, () => "login();").join("\n");
    const refs = (await findReferences(context({ "lib/many.rb": many }).ctx, { symbol: "login", limit: 5 }, normalizeRepositoryPath)) as Record<string, unknown>;
    expect(refs).toMatchObject({ ok: true, total: MAX_REFERENCE_RESULTS + 1, truncated: true });

    // Every line a stream kept names only a longer word; the word itself
    // comes later, past what was kept.
    const filler = "0123456789\n".repeat(Math.ceil(MAX_CITED_FILE_BYTES / 11) + 1);
    const longer = Array.from({ length: MAX_REFERENCE_RESULTS + 5 }, () => '"loginHint": 1,').join("\n");
    const { ctx } = context({ "data/big.json": `${longer}\n"login": 1\n${filler}` });
    const hidden = await findReferences(ctx, { symbol: "login" }, normalizeRepositoryPath);
    expect(hidden).toEqual({ ok: false, error: SYMBOL_ERRORS.incomplete, scanComplete: false });
  });
});
