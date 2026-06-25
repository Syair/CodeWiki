import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIKI_DIR } from "./read";
import { chargeGenerationBudget } from "./expand-budget";

const BUDGET_PATH = join(WIKI_DIR, ".locks", "expand-budget.json");

describe("chargeGenerationBudget", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "expand-budget-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("charges up to the limit, then rejects with a retry hint", async () => {
    const opts = { limit: 2, windowMs: 1000, now: 1000 };
    expect(await chargeGenerationBudget(join(cwd, WIKI_DIR), opts)).toEqual({ ok: true });
    expect(await chargeGenerationBudget(join(cwd, WIKI_DIR), opts)).toEqual({ ok: true });
    const denied = await chargeGenerationBudget(join(cwd, WIKI_DIR), opts);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.retryAfterMs).toBe(1000); // first hit ages out at now+window
  });

  it("frees a slot once the oldest hit ages out of the window", async () => {
    const opts = { limit: 1, windowMs: 1000 };
    expect(await chargeGenerationBudget(join(cwd, WIKI_DIR), { ...opts, now: 1000 })).toEqual({ ok: true });
    // Still inside the window ⇒ denied.
    expect((await chargeGenerationBudget(join(cwd, WIKI_DIR), { ...opts, now: 1500 })).ok).toBe(false);
    // Past the window ⇒ the old hit is pruned and a new one is allowed.
    expect(await chargeGenerationBudget(join(cwd, WIKI_DIR), { ...opts, now: 2001 })).toEqual({ ok: true });
  });

  it("persists the window across calls (cross-process budget)", async () => {
    await chargeGenerationBudget(join(cwd, WIKI_DIR), { limit: 5, windowMs: 1000, now: 1000 });
    const raw = JSON.parse(await readFile(join(cwd, BUDGET_PATH), "utf8"));
    expect(raw.hits).toEqual([1000]);
  });

  it("recovers from a corrupt budget file", async () => {
    await mkdir(join(cwd, WIKI_DIR, ".locks"), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(cwd, BUDGET_PATH), "not json", "utf8");
    expect(await chargeGenerationBudget(join(cwd, WIKI_DIR), { limit: 1, windowMs: 1000, now: 1 })).toEqual({
      ok: true,
    });
  });
});
