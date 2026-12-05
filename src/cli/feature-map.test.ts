import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { scratchDir } from "@/test/scratch-dir";

const ops = vi.hoisted(() => ({ featureMapOp: vi.fn(), editFeatureMapOp: vi.fn() }));
vi.mock("@/lib/wiki/operations/feature-map-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/feature-map-ops")>()),
  featureMapOp: ops.featureMapOp,
  editFeatureMapOp: ops.editFeatureMapOp,
}));

import { featureMapCommand } from "./feature-map";
import { EXIT, type CliIo } from "./io";

/**
 * The command's own decisions: what it reads, who may edit, and what it
 * prints. The ops are scripted; feature-map-ops.test.ts covers the map itself.
 */
describe("codewiki feature-map", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await scratchDir("codewiki-feature-map-cli-");
    await mkdir(join(dir, ".codewiki"));
    await writeFile(join(dir, ".codewiki", "alpha.mdx"), "---\nid: A\ntitle: Alpha\n---\n", "utf8");
    await writeFile(join(dir, "edit.json"), JSON.stringify({ baseRevision: "r1", remove: ["x"] }), "utf8");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function cli(argv: string[], opts: { interactive?: boolean; stdin?: string } = {}) {
    let stdout = "";
    let stderr = "";
    const io: CliIo = {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      cwd: dir,
      env: {},
      interactive: opts.interactive ?? false,
    };
    const code = await featureMapCommand(argv, io, { readStdin: async () => opts.stdin ?? "" });
    return { code, stdout, stderr };
  }

  it("lists the map at a glance, to a script as well as a person", async () => {
    ops.featureMapOp.mockResolvedValue({
      status: "ok",
      revision: "r1",
      appScope: "An app.",
      domains: [],
      features: [{ featureId: "x", name: "Sign in", domain: "Using", userGoal: "Get in.", handsOver: 1 }],
      unknowns: [],
    });

    const run = await cli([]);

    expect(run).toEqual({ code: EXIT.ok, stdout: "1 Features at map revision r1\nx  Sign in  [Using]\n", stderr: "" });
    expect(ops.featureMapOp).toHaveBeenCalledWith(expect.objectContaining({ cwd: expect.any(String) }), { workspace: expect.any(Function) });
  });

  it("shows one Feature with its hand-overs, and prints JSON on --json", async () => {
    const answer = {
      status: "ok",
      revision: "r1",
      feature: {
        featureId: "x",
        name: "Sign in",
        domain: null,
        userGoal: "Get in.",
        actor: "A reader",
        expectedOutcome: "In.",
        boundary: "Only signing in.",
        nonGoals: [],
        evidence: [{ reference: "src/auth.ts#login", captured: true }],
        pages: { linked: [], toWrite: [] },
        stateChart: { applicability: "not-applicable", reason: "One step.", linked: [], toWrite: [] },
        handsOverTo: [{ projectId: "P", featureId: "z", unverified: true }],
        reachedFrom: [{ featureId: "w", name: "Open a codebase" }],
        related: [],
      },
    };
    ops.featureMapOp.mockResolvedValue(answer);

    const text = await cli(["Sign in"]);
    expect(text.stdout).toContain("  Hands over to: z of project P (unverified)\n  Reached from: Open a codebase\n");
    expect(ops.featureMapOp).toHaveBeenCalledWith(expect.anything(), { feature: "Sign in", workspace: expect.any(Function) });

    expect(JSON.parse((await cli(["Sign in", "--json"])).stdout)).toEqual(answer);
  });

  it("names a Feature the map does not hold as a usage error", async () => {
    ops.featureMapOp.mockResolvedValue({ status: "no-such-feature", message: "No such Feature." });

    expect(await cli(["Nothing"])).toEqual({
      code: EXIT.usage,
      stdout: "",
      stderr: "codewiki feature-map: No such Feature.\n",
    });
  });

  it("refuses an edit from a script, and points an Agent at the Live endpoint", async () => {
    const run = await cli(["edit", "edit.json"]);

    expect(run.code).toBe(EXIT.refused);
    expect(run.stderr).toContain("edit_feature_map");
    expect(ops.editFeatureMapOp).not.toHaveBeenCalled();
  });

  it("applies a person's edit from a file or stdin, and says a dry run wrote nothing", async () => {
    ops.editFeatureMapOp.mockResolvedValue({
      status: "preview",
      revision: "r1",
      diff: {
        features: [{ kind: "removed", item: "feature:x", featureId: "x", name: "Sign in", how: "removed", successors: [] }],
        featureDomains: [],
        appScope: null,
        checkedScope: { added: [], removed: [] },
        unknowns: { added: [], removed: [] },
      },
    });

    const fromFile = await cli(["edit", "edit.json", "--dry-run"], { interactive: true });
    expect(fromFile).toEqual({
      code: EXIT.ok,
      stdout: "Dry run: nothing was written. The edit would make these changes:\n- Sign in (removed)\n",
      stderr: "",
    });
    expect(ops.editFeatureMapOp).toHaveBeenCalledWith(
      expect.anything(),
      { baseRevision: "r1", remove: ["x"] },
      { authority: "human", workspace: expect.any(Function), dryRun: true },
    );

    await cli(["edit", "-"], { interactive: true, stdin: '{"baseRevision":"r2"}' });
    expect(ops.editFeatureMapOp).toHaveBeenLastCalledWith(expect.anything(), { baseRevision: "r2" }, { authority: "human", workspace: expect.any(Function) });
  });

  it("prints every problem of a refused edit", async () => {
    ops.editFeatureMapOp.mockResolvedValue({
      status: "refused",
      code: "invalid",
      message: "The edit does not fit the map.",
      problems: ["remove[0]: no Feature x.", "add[0].key: ill-formed."],
    });

    expect(await cli(["edit", "edit.json"], { interactive: true })).toEqual({
      code: EXIT.refused,
      stdout: "",
      stderr:
        "codewiki feature-map edit: The edit does not fit the map.\n  - remove[0]: no Feature x.\n  - add[0].key: ill-formed.\n",
    });
  });

  it("says an edit that is not JSON is a usage error", async () => {
    await expect(cli(["edit", "-"], { interactive: true, stdin: "{nope" })).rejects.toMatchObject({
      exitCode: EXIT.usage,
      message: expect.stringContaining("the edit is not JSON"),
    });
  });
});
