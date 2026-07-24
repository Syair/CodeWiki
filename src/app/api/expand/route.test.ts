import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import type { ExpandConceptOptions, ExpandOutcome } from "@/lib/wiki/expand-service";
import type { GenerateOptions, GenerateResult } from "@/lib/wiki/generate-page";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getProjectByPath: vi.fn(),
  getCurrentProject: vi.fn(),
}));

const expandService = vi.hoisted(() => ({ expandConcept: vi.fn() }));
const generator = vi.hoisted(() => ({ generatePage: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getProjectByPath: registry.getProjectByPath,
  getCurrentProject: registry.getCurrentProject,
}));

vi.mock("@/lib/wiki/expand-service", () => ({ expandConcept: expandService.expandConcept }));
vi.mock("@/lib/wiki/generate-page", () => ({ generatePage: generator.generatePage }));
vi.mock("@/lib/agents", () => ({
  resolveAgent: () => ({ ok: true, agent: { id: "claude", invoke: vi.fn() } }),
}));

const { POST } = await import("./route");

function post(body: unknown, signal?: AbortSignal): Request {
  return new Request("http://localhost/api/expand", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

const created: ExpandOutcome = {
  status: "created",
  page: { id: "p1", slug: "s", title: "t", url: "/wiki/s" },
};

beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockImplementation(async (path: string) =>
    path === REGISTERED.path ? REGISTERED : null,
  );
  expandService.expandConcept.mockResolvedValue(created);
});

describe("POST /api/expand", () => {
  it("409s a cwd that names no registered project instead of writing there", async () => {
    const res = await POST(post({ concept: "auth", cwd: "C:\\Users\\Yang" }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "No current project" });
    expect(expandService.expandConcept).not.toHaveBeenCalled();
  });

  it("accepts a registered cwd and targets that project", async () => {
    const res = await POST(post({ concept: "auth", cwd: REGISTERED.path }));

    expect(res.status).toBe(200);
    const opts = expandService.expandConcept.mock.calls[0][0] as ExpandConceptOptions;
    expect(opts.cwd).toBe(REGISTERED.path);
  });

  it("hands the critical section a generator tied to the request's signal", async () => {
    const abort = new AbortController();
    const res = await POST(post({ concept: "auth" }, abort.signal));
    expect(res.status).toBe(200);

    const opts = expandService.expandConcept.mock.calls[0][0] as ExpandConceptOptions;
    expect(opts.generate).toBeTypeOf("function");

    generator.generatePage.mockResolvedValue({
      ok: true,
      slug: "s",
      path: "p",
      url: "/wiki/s",
      attempts: 1,
    } satisfies GenerateResult);
    await opts.generate!({ topic: "auth" } as unknown as GenerateOptions);

    const forwarded = generator.generatePage.mock.calls[0][0] as GenerateOptions;
    expect(forwarded.abortSignal).toBeInstanceOf(AbortSignal);
    expect(forwarded.abortSignal!.aborted).toBe(false);
    abort.abort();
    expect(forwarded.abortSignal!.aborted).toBe(true);
  });

  it("reports a cancelled generation as 504, not a server fault", async () => {
    expandService.expandConcept.mockResolvedValue({
      status: "generation-failed",
      phase: "cancelled",
      errors: [],
    } satisfies ExpandOutcome);

    const res = await POST(post({ concept: "auth" }));
    expect(res.status).toBe(504);
  });

  it("still reports a real generation failure as 500", async () => {
    expandService.expandConcept.mockResolvedValue({
      status: "generation-failed",
      phase: "validate",
      errors: ["bad citation"],
    } satisfies ExpandOutcome);

    const res = await POST(post({ concept: "auth" }));
    expect(res.status).toBe(500);
  });
});
