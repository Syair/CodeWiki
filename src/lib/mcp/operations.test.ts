import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentWikiTarget, McpUserError } from "./operations";
import { WIKI_DIR } from "@/lib/wiki/read";

describe("resolveAgentWikiTarget", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "agent-target-"));
    delete process.env.CODEWIKI_TARGET;
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    if (prevTarget === undefined) delete process.env.CODEWIKI_TARGET;
    else process.env.CODEWIKI_TARGET = prevTarget;
  });

  it("resolves cwd + the in-repo wikiDir when .codewiki exists", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    const t = await resolveAgentWikiTarget(cwd);
    expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
  });

  it("throws McpUserError when .codewiki is missing", async () => {
    await expect(resolveAgentWikiTarget(cwd)).rejects.toBeInstanceOf(McpUserError);
  });

  it("falls back to CODEWIKI_TARGET when no callCwd is given", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    process.env.CODEWIKI_TARGET = cwd;
    const t = await resolveAgentWikiTarget();
    expect(t).toEqual({ cwd, wikiDir: join(cwd, WIKI_DIR) });
  });

  it("bypasses the registry — wikiDir is always the in-repo .codewiki", async () => {
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    const t = await resolveAgentWikiTarget(cwd);
    expect(t.wikiDir).toBe(join(cwd, WIKI_DIR));
  });
});
