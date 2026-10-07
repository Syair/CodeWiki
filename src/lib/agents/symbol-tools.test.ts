import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeGit } from "@/lib/git";
import { MAX_LINES } from "@/lib/source/window";

import {
  createRepositoryToolExecutor,
  observeRepositoryToolCall,
  repositoryToolsFor,
} from "./repository-tools";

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

describe("symbol-aware repository tools (COD-211)", () => {
  let cwd: string;
  const tools = (scope?: readonly string[], toolSet: "baseline" | "symbols" = "symbols") =>
    createRepositoryToolExecutor(cwd, createFakeGit({ files: FILES }), scope, toolSet);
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
    expect(observeRepositoryToolCall("find_symbol", JSON.stringify(output)).outcome).toBe("unknown-tool");
  });

  it("finds every declaration of a duplicated name, with stable identities", async () => {
    const output = await call(tools(), "find_symbol", { symbol: "login" });

    expect(output.ok).toBe(true);
    expect(output.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#login", "src/auth.ts#Session.login"]);
    expect(output.symbols[0]).toMatchObject({ path: "src/auth.ts", startLine: 1, endLine: 3 });
    // The Ruby file has no grammar: a line match, marked as one, never a declaration.
    expect(output.lexicalMatches).toEqual([{ path: "lib/legacy.rb", line: 1, text: "def login(user)" }]);
  });

  it("narrows a dotted name to its container", async () => {
    const output = await call(tools(), "find_symbol", { symbol: "Session.login" });
    expect(output.symbols.map((s: { id: string }) => s.id)).toEqual(["src/auth.ts#Session.login"]);
  });

  it("reports a missing symbol as not found, and a malformed one as invalid", async () => {
    const missing = await call(tools(), "find_symbol", { symbol: "logout" });
    expect(observeRepositoryToolCall("find_symbol", JSON.stringify(missing)).outcome).toBe("not-found");

    const malformed = await call(tools(), "find_symbol", { symbol: "login; rm -rf" });
    expect(observeRepositoryToolCall("find_symbol", JSON.stringify(malformed)).outcome).toBe("invalid-arguments");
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
    expect(observeRepositoryToolCall("read_symbol", JSON.stringify(output)).outcome).toBe("unsupported");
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
    expect(output.references).toContainEqual(
      expect.objectContaining({ path: "lib/legacy.rb", line: 1, support: "lexical" }),
    );
    expect(observeRepositoryToolCall("find_references", JSON.stringify(output))).toMatchObject({
      outcome: "ok",
      items: output.references.length,
    });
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
    expect(observeRepositoryToolCall("read_symbol", JSON.stringify(outside)).outcome).toBe("rejected");

    const escape = await call(scoped, "read_symbol", { path: "../auth.ts", symbol: "login" });
    expect(escape.ok).toBe(false);
  });
});
