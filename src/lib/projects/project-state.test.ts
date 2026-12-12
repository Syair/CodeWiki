import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import type { ProjectStateSlot } from "./project-state";

/**
 * Per-project state keyed on the registry's project identity. Each case points
 * `HOME`/`USERPROFILE` at a throwaway directory and re-imports the modules, so
 * the user's real `~/.codewiki` is never read or written.
 */
describe("project state", () => {
  let home: string;
  let projectDir: string;
  const env = { ...process.env };

  beforeEach(async () => {
    home = await scratchDir("codewiki-home-");
    projectDir = join(await scratchDir("codewiki-work-"), "repo");
    await mkdir(projectDir, { recursive: true });
  });

  afterEach(async () => {
    process.env.HOME = env.HOME;
    process.env.USERPROFILE = env.USERPROFILE;
    process.env.CODEWIKI_TARGET = env.CODEWIKI_TARGET;
    await rm(home, { recursive: true, force: true });
    await rm(dirname(projectDir), { recursive: true, force: true });
  });

  async function fresh(): Promise<typeof import("./project-state")> {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEWIKI_TARGET = projectDir;
    vi.resetModules();
    return import("./project-state");
  }

  const configPath = (): string => join(home, ".codewiki", "config.json");
  const statePath = (): string => join(home, ".codewiki", "project-state.json");

  /** A slot holding a list of strings, migrated from the legacy `planningDecisions` field. */
  const LIST: ProjectStateSlot<string[]> = {
    name: "list",
    parse: (raw) =>
      Array.isArray(raw) && raw.every((item) => typeof item === "string") ? raw : undefined,
    legacy: {
      fields: ["planningDecisions"],
      read: (fields) => LIST.parse(fields.planningDecisions),
    },
  };

  async function writeOldRegistry(extra: Record<string, unknown>): Promise<void> {
    await mkdir(dirname(configPath()), { recursive: true });
    await writeFile(
      configPath(),
      JSON.stringify({
        projects: [{ path: projectDir, name: "repo", addedAt: "2026-01-01T00:00:00.000Z", ...extra }],
        currentPath: projectDir,
      }),
      "utf8",
    );
  }

  it("composes concurrent updates instead of silently dropping one", async () => {
    const state = await fresh();
    await Promise.all([
      state.updateProjectState(projectDir, LIST, (current = []) => [...current, "a"]),
      state.updateProjectState(projectDir, LIST, (current = []) => [...current, "b"]),
    ]);
    expect((await state.readProjectState(projectDir, LIST))?.sort()).toEqual(["a", "b"]);
  });

  it("refuses a group change when project slots are unreadable, preserving the original bytes", async () => {
    const state = await fresh();
    const slot = { name: "choice", parse: (value: unknown) => typeof value === "string" ? value : undefined };
    await state.updateProjectState(projectDir, slot, () => "one");
    const bytes = JSON.stringify({ version: 1, projects: [] });
    await writeFile(statePath(), bytes);
    const update = vi.fn(async () => ({ changes: new Map(), result: "unchanged" }));
    await expect(state.updateProjectStateGroup(slot, update))
      .rejects.toThrow(/cannot be read/i);
    expect(update).not.toHaveBeenCalled();
    expect(await readFile(statePath(), "utf8")).toBe(bytes);
  });

  it("reads back state written under a different spelling of the project", async () => {
    const state = await fresh();
    await state.updateProjectState(projectDir + sep, LIST, () => ["a"]);
    expect(await state.readProjectState(join(projectDir, "sub", ".."), LIST)).toEqual(["a"]);
  });

  it("refuses to keep state for an unregistered project", async () => {
    const state = await fresh();
    const elsewhere = join(dirname(projectDir), "elsewhere");
    await expect(state.updateProjectState(elsewhere, LIST, () => ["a"])).rejects.toThrow(
      /not registered/,
    );
    expect(await state.readProjectState(elsewhere, LIST)).toBeUndefined();
  });

  it("migrates a value an old-format registry kept on the project record", async () => {
    await writeOldRegistry({ planningDecisions: ["kept"], lastReviewedSha: "abc1234" });
    const state = await fresh();

    expect(await state.readProjectState(projectDir, LIST)).toEqual(["kept"]);

    const record = JSON.parse(await readFile(configPath(), "utf8")).projects[0];
    expect(record).not.toHaveProperty("planningDecisions");
    // Fields no store has claimed stay on the record untouched.
    expect(record.lastReviewedSha).toBe("abc1234");
    const stored = JSON.parse(await readFile(statePath(), "utf8"));
    expect(Object.values(stored.projects)).toEqual([{ list: ["kept"] }]);
  });

  it("never lets a legacy value come back after the slot was cleared", async () => {
    await writeOldRegistry({ planningDecisions: ["kept"] });
    const state = await fresh();
    await state.updateProjectState(projectDir, LIST, () => []);

    // Even with the legacy copy restored by hand, the stored slot wins.
    await writeOldRegistry({ planningDecisions: ["kept"] });
    expect(await state.readProjectState(projectDir, LIST)).toEqual([]);
  });
});
