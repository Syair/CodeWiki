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

vi.mock("@/lib/wiki/planning-ops", () => ({ planningSnapshot: ops.planningSnapshot }));

const { GET } = await import("./route");

const get = (query = "") => new Request(`http://localhost/api/outline/state${query}`);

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
});
