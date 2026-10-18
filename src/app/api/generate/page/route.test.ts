import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import type { GenerateOptions } from "@/lib/wiki/generate/generate-page";
import type { RegenerateOptions } from "@/lib/wiki/generate/regenerate-page";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getProjectByPath: vi.fn(),
  getCurrentProject: vi.fn(),
}));

const generator = vi.hoisted(() => ({ generatePage: vi.fn(), regeneratePage: vi.fn() }));
const reader = vi.hoisted(() => ({ readPage: vi.fn() }));
const renderer = vi.hoisted(() => ({ compilePage: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getProjectByPath: registry.getProjectByPath,
  getCurrentProject: registry.getCurrentProject,
}));

vi.mock("@/lib/wiki/generate/generate-page", () => ({ generatePage: generator.generatePage }));
vi.mock("@/lib/wiki/generate/regenerate-page", () => ({ regeneratePage: generator.regeneratePage }));

vi.mock("@/lib/wiki/page/read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/page/read")>()),
  readPage: reader.readPage,
}));

vi.mock("@/lib/wiki/render/render", () => ({ compilePage: renderer.compilePage }));

vi.mock("@/lib/agents/resolve", () => ({
  resolveAgent: () => ({ ok: true, agent: { id: "claude", invoke: vi.fn() } }),
}));

const { POST } = await import("./route");

function post(body: unknown, signal?: AbortSignal): Request {
  return new Request("http://localhost/api/generate/page", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockImplementation(async (path: string) =>
    path === REGISTERED.path ? REGISTERED : null,
  );
  generator.generatePage.mockResolvedValue({
    ok: true,
    slug: "s",
    path: "p",
    url: "/wiki/s",
    attempts: 1,
  });
  reader.readPage.mockResolvedValue({ source: "---\ntitle: T\n---\n" });
  renderer.compilePage.mockResolvedValue({ frontmatter: { title: "T", type: "flow" } });
});

describe("POST /api/generate/page — cancellation", () => {
  it("spawns no agent when the request was already gone", async () => {
    const abort = new AbortController();
    const req = post({ agentId: "claude", topic: "auth" }, abort.signal);
    abort.abort();

    const res = await POST(req);
    await res.text();

    expect(generator.generatePage).not.toHaveBeenCalled();
  });

  it("spawns no agent when the client disconnects during the pre-stream reads", async () => {
    // The window the listener used to miss entirely: the abort fires while the
    // handler is still inside readPage/compilePage, before the ReadableStream
    // (and the listener that lived in its `start`) exists. `addEventListener`
    // never fires on an already-aborted signal, so the agent used to run to
    // completion and write the page for a request nobody was listening to.
    const abort = new AbortController();
    reader.readPage.mockImplementation(async () => {
      abort.abort();
      return { source: "---\ntitle: T\n---\n" };
    });

    const req = post({ agentId: "claude", overwriteSlug: "existing-page" }, abort.signal);
    const res = await POST(req);
    await res.text();

    expect(reader.readPage).toHaveBeenCalled();
    expect(generator.generatePage).not.toHaveBeenCalled();
  });

  it("runs the generation, cancellable, when the request is live", async () => {
    const abort = new AbortController();
    const res = await POST(post({ agentId: "claude", topic: "auth" }, abort.signal));
    await res.text();

    expect(generator.generatePage).toHaveBeenCalledTimes(1);
    const opts = generator.generatePage.mock.calls[0][0] as GenerateOptions;
    expect(opts.abortSignal!.aborted).toBe(false);
    // A person in the app, whose accepted write may persist detected policy.
    expect(opts.authority).toBe("human");
  });

  it("forwards an explicit parent, including an explicit root", async () => {
    const child = await POST(post({ agentId: "claude", topic: "auth", parent: "PARENT" }));
    await child.text();
    expect(generator.generatePage).toHaveBeenCalledTimes(1);
    expect((generator.generatePage.mock.calls[0][0] as GenerateOptions).parent).toBe("PARENT");

    vi.clearAllMocks();
    generator.generatePage.mockResolvedValue({
      ok: true,
      slug: "s",
      path: "p",
      url: "/wiki/s",
      attempts: 1,
    });
    const root = await POST(post({ agentId: "claude", topic: "auth", parent: null }));
    await root.text();
    expect(generator.generatePage).toHaveBeenCalledTimes(1);
    expect((generator.generatePage.mock.calls[0][0] as GenerateOptions).parent).toBeNull();
  });

  it("rejects a malformed parent before opening the generation stream", async () => {
    const res = await POST(post({ agentId: "claude", topic: "auth", parent: 42 }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Parent must be a Page id or null" });
    expect(generator.generatePage).not.toHaveBeenCalled();
  });
});

describe("POST /api/generate/page — Missing-evidence confirmation (ADR-0059)", () => {
  const confirmation = { shas: ["F00DFEED0000"], readAt: 1_790_000_000_000 };

  it("forwards a regeneration's confirmation, normalised, under human authority", async () => {
    const res = await POST(post({ agentId: "claude", overwriteSlug: "existing-page", confirmation }));
    await res.text();

    expect(generator.generatePage).not.toHaveBeenCalled();
    expect(generator.regeneratePage).toHaveBeenCalledTimes(1);
    const opts = generator.regeneratePage.mock.calls[0][0] as RegenerateOptions;
    expect(opts.slug).toBe("existing-page");
    expect(opts.authority).toBe("human");
    expect(opts.confirmation).toEqual({ shas: ["f00dfeed0000"], readAt: 1_790_000_000_000 });
  });

  it("forwards none on a regeneration that sent none", async () => {
    const res = await POST(post({ agentId: "claude", overwriteSlug: "existing-page" }));
    await res.text();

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

describe("POST /api/generate/page — target", () => {
  it("409s a cwd that names no registered project", async () => {
    const res = await POST(post({ agentId: "claude", topic: "auth", cwd: "C:\\Users\\Yang" }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "No current project" });
    expect(generator.generatePage).not.toHaveBeenCalled();
  });
});
