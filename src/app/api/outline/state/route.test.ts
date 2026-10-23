import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getProjectByPath: vi.fn(),
  getCurrentProject: vi.fn(),
}));

const ops = vi.hoisted(() => ({ planningSnapshot: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getProjectByPath: registry.getProjectByPath,
  getCurrentProject: registry.getCurrentProject,
}));

vi.mock("@/lib/wiki/planning/planning-ops", () => ({ planningSnapshot: ops.planningSnapshot }));

const { GET } = await import("./route");

const get = (query = "", init?: RequestInit) =>
  new Request(`http://localhost/api/outline/state${query}`, init);

beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockImplementation(async (path: string) =>
    path === REGISTERED.path ? REGISTERED : null,
  );
  ops.planningSnapshot.mockReturnValue({ phase: "idle" });
});

describe("GET /api/outline/state", () => {
  it("409s an unregistered ?cwd rather than minting run state for it", async () => {
    // `getState` is a get-or-create over a process-global store that nothing
    // evicts, so every distinct key a caller invents used to stay for the life
    // of the process.
    const res = await GET(get("?cwd=/not/a/project"));

    expect(res.status).toBe(409);
    expect(ops.planningSnapshot).not.toHaveBeenCalled();
  });

  it("serves the current project's snapshot when no cwd is given", async () => {
    const res = await GET(get());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ phase: "idle" });
    expect(ops.planningSnapshot).toHaveBeenCalledWith(REGISTERED.path);
  });

  it("honours a ?cwd that names a registered project", async () => {
    const res = await GET(get(`?cwd=${encodeURIComponent(REGISTERED.path)}`));

    expect(res.status).toBe(200);
    expect(ops.planningSnapshot).toHaveBeenCalledWith(REGISTERED.path);
  });

  it("serves a phase-only representation with a distinct strong ETag", async () => {
    ops.planningSnapshot.mockReturnValue({
      phase: "outlining",
      updatedAt: "2026-08-14T00:00:00.000Z",
      draftPages: [{ id: "draft-1" }],
    });

    const full = await GET(get());
    const phase = await GET(get("?fields=phase"));

    expect(full.status).toBe(200);
    expect(await full.json()).toEqual({
      phase: "outlining",
      updatedAt: "2026-08-14T00:00:00.000Z",
      draftPages: [{ id: "draft-1" }],
    });
    expect(phase.status).toBe(200);
    expect(await phase.json()).toEqual({ phase: "outlining" });
    expect(full.headers.get("ETag")).toMatch(/^"[^"]+"$/);
    expect(phase.headers.get("ETag")).toMatch(/^"[^"]+"$/);
    expect(full.headers.get("ETag")).not.toBe(phase.headers.get("ETag"));
    expect(full.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps ETags stable for an unchanged representation and changes them with its payload", async () => {
    ops.planningSnapshot.mockReturnValue({ phase: "idle", detail: "first" });
    const first = await GET(get());
    const firstTag = first.headers.get("ETag");
    const unchanged = await GET(
      get("", { headers: { "If-None-Match": firstTag! } }),
    );
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("ETag")).toBe(firstTag);
    expect(await unchanged.text()).toBe("");

    ops.planningSnapshot.mockReturnValue({ phase: "idle", detail: "changed" });
    const changed = await GET(get());
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(firstTag);
  });

  it("does not change the phase ETag when only full-state fields change", async () => {
    ops.planningSnapshot.mockReturnValue({ phase: "idle", detail: "first" });
    const first = await GET(get("?fields=phase"));
    const firstTag = first.headers.get("ETag");

    ops.planningSnapshot.mockReturnValue({ phase: "idle", detail: "changed" });
    const unchanged = await GET(
      get("?fields=phase", { headers: { "If-None-Match": firstTag! } }),
    );
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("ETag")).toBe(firstTag);
  });
});
