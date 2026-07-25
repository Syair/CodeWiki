import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const target = vi.hoisted(() => ({ resolveAppWikiTarget: vi.fn() }));
const registry = vi.hoisted(() => ({ getCurrentProject: vi.fn() }));

vi.mock("@/lib/wiki/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/target")>()),
  resolveAppWikiTarget: target.resolveAppWikiTarget,
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getCurrentProject: registry.getCurrentProject,
}));

const { GET } = await import("./route");

let root: string;
let wikiDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "codewiki-consolidate-"));
  wikiDir = join(root, ".codewiki");
  target.resolveAppWikiTarget.mockResolvedValue({ cwd: root, wikiDir });
  registry.getCurrentProject.mockResolvedValue(null);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("GET /api/consolidate", () => {
  it("does not materialise a wiki directory in a repo that has none", async () => {
    // A registered-but-never-generated project: the accumulation status used to
    // be computed through the load-or-build routing map, whose rebuild branch
    // mkdirs `.codewiki/` and writes index.json — a filesystem side effect from
    // a safe method, in the user's source tree.
    const res = await GET();

    expect(res.status).toBe(200);
    expect(existsSync(wikiDir)).toBe(false);
  });

  it("still answers with a status and a proposal over the empty corpus", async () => {
    const res = await GET();
    const body = (await res.json()) as { status: unknown; proposal: unknown };

    expect(body.status).toBeDefined();
    expect(body.proposal).toBeDefined();
  });
});
