import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIKI_DIR } from "./read";
import { createFakeAgent } from "@/lib/agents";
import type { GenerateResult } from "./generate-page";
import { expandConcept } from "./expand-service";
import { tryAcquireExpandLock, releaseExpandLock } from "./expand-lock";
import { chargeGenerationBudget } from "./expand-budget";

// expandConcept only forwards the agent to `generate` (injected here), so a
// bare fake — never invoked — is enough.
const FAKE_AGENT = createFakeAgent({ id: "claude", version: "1.0", respond: "" });

async function page(dir: string, slug: string, title: string) {
  const src = ["---", `id: ${slug.toUpperCase()}`, `title: ${title}`, "type: flow", "generated_at_sha: abc1234", "---", "", "Body.", ""].join("\n");
  await writeFile(join(dir, WIKI_DIR, `${slug}.mdx`), src, "utf8");
}

describe("expandConcept", () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "expand-service-"));
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns exists on a dedup hit without generating or locking", async () => {
    await page(cwd, "retry-logic", "Retry logic");
    const generate = vi.fn();
    const out = await expandConcept({ cwd, wikiDir: join(cwd, WIKI_DIR), concept: "retry logic", agent: FAKE_AGENT, generate });
    expect(out.status).toBe("exists");
    if (out.status === "exists") expect(out.page.slug).toBe("retry-logic");
    expect(generate).not.toHaveBeenCalled();
  });

  it("generates and returns created on a dedup miss", async () => {
    const generate = vi.fn(
      async (): Promise<GenerateResult> => ({
        ok: true,
        slug: "new-page",
        path: join(cwd, WIKI_DIR, "new-page.mdx"),
        url: "/wiki/new-page",
        attempts: 1,
      }),
    );
    const out = await expandConcept({ cwd, wikiDir: join(cwd, WIKI_DIR), concept: "brand new topic", agent: FAKE_AGENT, generate });
    expect(out.status).toBe("created");
    if (out.status === "created") expect(out.page.url).toBe("/wiki/new-page");
    expect(generate).toHaveBeenCalledOnce();
  });

  it("surfaces a failed generation as generation-failed", async () => {
    const generate = vi.fn(
      async (): Promise<GenerateResult> => ({
        ok: false,
        phase: "validation",
        errors: ["bad MDX"],
        attempts: 2,
      }),
    );
    const out = await expandConcept({ cwd, wikiDir: join(cwd, WIKI_DIR), concept: "unique thing", agent: FAKE_AGENT, generate });
    expect(out).toMatchObject({ status: "generation-failed", phase: "validation", errors: ["bad MDX"] });
  });

  it("returns busy when the global lock is already held", async () => {
    await tryAcquireExpandLock(join(cwd, WIKI_DIR));
    const generate = vi.fn();
    const out = await expandConcept({
      cwd,
      wikiDir: join(cwd, WIKI_DIR),
      concept: "something uncovered",
      agent: FAKE_AGENT,
      generate,
      lockWaitMs: 100,
    });
    expect(out.status).toBe("busy");
    expect(generate).not.toHaveBeenCalled();
    await releaseExpandLock(join(cwd, WIKI_DIR));
  });

  it("returns rate-limited (without generating) when the budget is spent", async () => {
    // Pre-spend the single slot, then expand with the same cap.
    await chargeGenerationBudget(join(cwd, WIKI_DIR), { limit: 1, windowMs: 10_000, now: 5000 });
    const generate = vi.fn();
    const out = await expandConcept({
      cwd,
      wikiDir: join(cwd, WIKI_DIR),
      concept: "yet another topic",
      agent: FAKE_AGENT,
      generate,
      limit: 1,
      windowMs: 10_000,
      now: 5000,
    });
    expect(out.status).toBe("rate-limited");
    expect(generate).not.toHaveBeenCalled();
  });
});
