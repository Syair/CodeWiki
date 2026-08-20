import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import type { PlanningResidueReport } from "@/lib/wiki/planning-residue";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getProjectByPath: vi.fn(),
  getCurrentProject: vi.fn(),
}));
const residue = vi.hoisted(() => ({ inspectPlanningResidue: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getProjectByPath: registry.getProjectByPath,
  getCurrentProject: registry.getCurrentProject,
}));
vi.mock("@/lib/wiki/planning-residue", () => ({
  inspectPlanningResidue: residue.inspectPlanningResidue,
}));

const { GET } = await import("./route");

const get = (query = "") => new Request(`http://localhost/api/outline/residue${query}`);

const REPORT: PlanningResidueReport = {
  coverage: { files: 2, documented: 0, mapped: 2, unmapped: 0, nonDocumented: 2 },
  counts: { "hidden-by-decision": 1, exhausted: 1, "awaiting-planning": 0 },
  items: [
    { path: "src/a.ts", reason: "hidden-by-decision" },
    { path: "src/b.ts", reason: "exhausted" },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockImplementation(async (path: string) =>
    path === REGISTERED.path ? REGISTERED : null,
  );
  residue.inspectPlanningResidue.mockResolvedValue(REPORT);
});

describe("GET /api/outline/residue", () => {
  it("rejects an unregistered project without computing residue", async () => {
    const response = await GET(get("?cwd=/not-a-project"));

    expect(response.status).toBe(409);
    expect(residue.inspectPlanningResidue).not.toHaveBeenCalled();
  });

  it("resolves the current project and returns a live no-store report", async () => {
    const response = await GET(get());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(REPORT);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(residue.inspectPlanningResidue).toHaveBeenCalledWith({
      cwd: "/repo",
      wikiDir: expect.stringContaining(".codewiki"),
    });
  });
});
