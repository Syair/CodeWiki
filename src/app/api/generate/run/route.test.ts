import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import type { GenerateOptions } from "@/lib/wiki/generation/generate-page";
import type { RegenerateOptions } from "@/lib/wiki/generation/regenerate-page";

/**
 * `POST /api/generate/run` is the one way the app starts a generation
 * (COD-195), so these pin what its body may ask for: the target it resolves,
 * the parent and Missing-evidence confirmation it forwards (ADR-0059), and the
 * requests it refuses before any Agent runs.
 */

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

/** A Page whose frontmatter validates, so a regeneration can seed its topic. */
const PAGE = [
  "---",
  "title: Existing Page",
  "type: module",
  "references: []",
  "id: 01M0K7WKFG9NGJF5B9FQ4SJX3G",
  "provenance: outline",
  "generated_by:",
  "  agent_id: codex",
  "  version: null",
  "generated_at_sha: 16ed6a2",
  "generated_at: 2026-09-23T01:39:52.613Z",
  "---",
  "",
  "Body.",
  "",
].join("\n");

const registry = vi.hoisted(() => ({
  getCurrentProject: vi.fn(),
}));

const generator = vi.hoisted(() => ({ generatePage: vi.fn(), regeneratePage: vi.fn() }));
const reader = vi.hoisted(() => ({ readPage: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
}));

vi.mock("@/lib/wiki/generation/generate-page", () => ({ generatePage: generator.generatePage }));
vi.mock("@/lib/wiki/generation/regenerate-page", () => ({ regeneratePage: generator.regeneratePage }));

vi.mock("@/lib/wiki/store/read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/read")>()),
  readPage: reader.readPage,
}));

vi.mock("@/lib/agents/resolve", () => ({
  resolveAgent: () => ({ ok: true, agent: { id: "claude", invoke: vi.fn() } }),
}));

const { POST } = await import("./route");
const { clearGenRuns } = await import("@/lib/wiki/generation/gen-run");

function post(body: unknown): Request {
  return new Request("http://localhost/api/generate/run", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const ok = { ok: true, slug: "s", path: "p", url: "/wiki/s", attempts: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  clearGenRuns();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  generator.generatePage.mockResolvedValue(ok);
  generator.regeneratePage.mockResolvedValue(ok);
  reader.readPage.mockResolvedValue({ source: PAGE });
});

afterEach(() => {
  clearGenRuns();
});

describe("POST /api/generate/run — target", () => {
  it("starts a create under human authority and answers with the run", async () => {
    const res = await POST(post({ agentId: "claude", topic: "auth" }));

    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      phase: "running",
      target: { topic: "auth", overwriteSlug: null, reformat: false },
    });
    await vi.waitFor(() => expect(generator.generatePage).toHaveBeenCalledTimes(1));
    const opts = generator.generatePage.mock.calls[0][0] as GenerateOptions;
    expect(opts.authority).toBe("human");
    expect(opts.abortSignal!.aborted).toBe(false);
  });

  it("seeds a regeneration's topic and type from the Page's frontmatter", async () => {
    const res = await POST(post({ agentId: "claude", overwriteSlug: "existing-page" }));

    expect(await res.json()).toMatchObject({
      target: { topic: "Existing Page", type: "module", overwriteSlug: "existing-page" },
    });
    await vi.waitFor(() => expect(generator.regeneratePage).toHaveBeenCalledTimes(1));
    expect(generator.generatePage).not.toHaveBeenCalled();
  });

  it("refuses to regenerate a Page whose frontmatter does not validate", async () => {
    reader.readPage.mockResolvedValue({ source: "---\ntitle: T\n---\n" });
    const res = await POST(post({ agentId: "claude", overwriteSlug: "existing-page" }));

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/reformat it instead/);
    expect(generator.regeneratePage).not.toHaveBeenCalled();
  });

  it("forwards an explicit parent, including an explicit root", async () => {
    await POST(post({ agentId: "claude", topic: "auth", parent: "PARENT" }));
    await vi.waitFor(() => expect(generator.generatePage).toHaveBeenCalledTimes(1));
    expect((generator.generatePage.mock.calls[0][0] as GenerateOptions).parent).toBe("PARENT");

    clearGenRuns();
    await POST(post({ agentId: "claude", topic: "auth", parent: null }));
    await vi.waitFor(() => expect(generator.generatePage).toHaveBeenCalledTimes(2));
    expect((generator.generatePage.mock.calls[1][0] as GenerateOptions).parent).toBeNull();
  });

  it("rejects a malformed parent before starting a run", async () => {
    const res = await POST(post({ agentId: "claude", topic: "auth", parent: 42 }));
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toContain("parent: Parent must be a Page id or null");
    expect(generator.generatePage).not.toHaveBeenCalled();
  });

  it("generates into the current project, whatever project the body names", async () => {
    const res = await POST(post({ agentId: "claude", topic: "auth", cwd: "C:\\Users\\Yang" }));

    expect(res.status).toBe(202);
    await vi.waitFor(() => expect(generator.generatePage).toHaveBeenCalledTimes(1));
    expect(generator.generatePage.mock.calls[0][0]).toMatchObject({ cwd: REGISTERED.path });
  });

  it("refuses an empty Agent choice, which the client never sends for a default", async () => {
    const res = await POST(post({ agentId: "claude", model: "", topic: "auth" }));

    expect(res.status).toBe(400);
    expect(generator.generatePage).not.toHaveBeenCalled();
  });
});

describe("POST /api/generate/run — Missing-evidence confirmation (ADR-0059)", () => {
  const confirmation = { shas: ["F00DFEED0000"], readAt: 1_790_000_000_000 };

  it("forwards a regeneration's confirmation, normalised, under human authority", async () => {
    await POST(post({ agentId: "claude", overwriteSlug: "existing-page", confirmation }));

    await vi.waitFor(() => expect(generator.regeneratePage).toHaveBeenCalledTimes(1));
    const opts = generator.regeneratePage.mock.calls[0][0] as RegenerateOptions;
    expect(opts.slug).toBe("existing-page");
    expect(opts.authority).toBe("human");
    expect(opts.confirmation).toEqual({ shas: ["f00dfeed0000"], readAt: 1_790_000_000_000 });
  });

  it("forwards none on a regeneration that sent none", async () => {
    await POST(post({ agentId: "claude", overwriteSlug: "existing-page" }));

    await vi.waitFor(() => expect(generator.regeneratePage).toHaveBeenCalledTimes(1));
    expect(generator.regeneratePage.mock.calls[0][0]).not.toHaveProperty("confirmation");
  });

  it("400s a confirmation on a create, which replaces no evidence, before any Agent runs", async () => {
    const res = await POST(post({ agentId: "claude", topic: "auth", confirmation }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "A Missing-evidence confirmation requires overwriteSlug",
    });
    expect(generator.generatePage).not.toHaveBeenCalled();
    expect(reader.readPage).not.toHaveBeenCalled();
  });

  it("400s a malformed confirmation on a regeneration before reading the Page", async () => {
    const res = await POST(
      post({
        agentId: "claude",
        overwriteSlug: "existing-page",
        confirmation: { shas: ["not-hex"], readAt: 0 },
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/^Invalid Missing-evidence confirmation: /);
    expect(reader.readPage).not.toHaveBeenCalled();
    expect(generator.regeneratePage).not.toHaveBeenCalled();
  });
});
