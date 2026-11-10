import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { addProject, getProjectByPath, removeProject } from "./registry";
import {
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  listWorkspaces,
  MAX_WORKSPACE_MEMBERS,
  resolveWorkspaceMembers,
  updateWorkspace,
} from "./workspaces";

/**
 * Every case points the home dir at a throwaway directory, so the user's real
 * `~/.codewiki` is never read or written.
 */
let home = "";
let work = "";

async function project(name: string): Promise<string> {
  const path = join(work, name);
  await mkdir(path, { recursive: true });
  await addProject({ path });
  return path;
}

const identityOf = async (path: string): Promise<string> => {
  const found = await getProjectByPath(path);
  if (!found?.canonicalPath) throw new Error(`not registered: ${path}`);
  return found.canonicalPath;
};

const workspacesPath = (): string => join(home, ".codewiki", "workspaces.json");

beforeEach(async () => {
  home = await scratchDir("workspaces-home-");
  work = await scratchDir("workspaces-work-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", work);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

describe("workspaces store", () => {
  it("stores members as canonical project identities, in order and once each", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");

    const created = await createWorkspace({
      name: "  Checkout  ",
      // The same directory spelled twice is one member.
      members: [frontend, backend, `${frontend}${sep}`],
    });

    expect(created.name).toBe("Checkout");
    expect(created.members).toEqual([await identityOf(frontend), await identityOf(backend)]);
    expect(await listWorkspaces()).toEqual([created]);
  });

  it("keeps the registry file free of workspaces", async () => {
    await createWorkspace({ name: "One", members: [await project("frontend")] });
    const registry = JSON.parse(await readFile(join(home, ".codewiki", "config.json"), "utf8"));
    expect(Object.keys(registry).sort()).toEqual(["currentPath", "projects"]);
  });

  it("refuses a blank name, an empty group, an unregistered path and too many members", async () => {
    const frontend = await project("frontend");
    await expect(createWorkspace({ name: "  ", members: [frontend] })).rejects.toThrow(/name required/);
    await expect(createWorkspace({ name: "One", members: [] })).rejects.toThrow(/at least one project/);
    await expect(
      createWorkspace({ name: "One", members: [join(work, "never-added")] }),
    ).rejects.toThrow(/not registered/);

    const many: string[] = [];
    for (let i = 0; i <= MAX_WORKSPACE_MEMBERS; i++) many.push(await project(`repo-${i}`));
    await expect(createWorkspace({ name: "Many", members: many })).rejects.toThrow(/at most/);
    expect(await listWorkspaces()).toEqual([]);
  });

  it("renames and replaces members, leaving what was not named as it was", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");
    const created = await createWorkspace({ name: "One", members: [frontend] });

    const renamed = await updateWorkspace(created.id, { name: "Two" });
    expect(renamed).toMatchObject({ id: created.id, name: "Two", members: created.members });

    const remembered = await updateWorkspace(created.id, { members: [backend] });
    expect(remembered).toMatchObject({ name: "Two", members: [await identityOf(backend)] });
    expect(await getWorkspace(created.id)).toEqual(remembered);

    await expect(updateWorkspace("no-such-id", { name: "x" })).rejects.toThrow(/not found/);
  });

  it("deletes one workspace and leaves the others and the projects alone", async () => {
    const frontend = await project("frontend");
    const one = await createWorkspace({ name: "One", members: [frontend] });
    const two = await createWorkspace({ name: "Two", members: [frontend] });

    await deleteWorkspace(one.id);

    expect(await listWorkspaces()).toEqual([two]);
    expect(await getProjectByPath(frontend)).not.toBeNull();
  });

  it("keeps a member whose project left the registry, resolved to no project", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");
    const created = await createWorkspace({ name: "One", members: [frontend, backend] });
    const backendIdentity = await identityOf(backend);

    await removeProject(backend);

    // Removing a project does not edit any workspace (ADR-0071).
    expect((await getWorkspace(created.id))?.members).toEqual(created.members);
    const resolved = await resolveWorkspaceMembers(created);
    expect(resolved.map((member) => member.project?.path ?? null)).toEqual([frontend, null]);
    expect(resolved[1].identity).toBe(backendIdentity);
  });

  it("recovers from an unreadable file and keeps its bytes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mkdir(join(home, ".codewiki"), { recursive: true });
    await writeFile(workspacesPath(), "{ \"workspaces\": [ trunc", "utf8");

    expect(await listWorkspaces()).toEqual([]);
    const backups = (await readdir(join(home, ".codewiki"))).filter((name) =>
      name.startsWith("workspaces.json.corrupt-"),
    );
    expect(backups).toHaveLength(1);
  });

  it("drops a malformed entry without losing the valid ones", async () => {
    const created = await createWorkspace({ name: "One", members: [await project("frontend")] });
    const stored = JSON.parse(await readFile(workspacesPath(), "utf8"));
    stored.workspaces.push({ id: 7, name: "broken" });
    await writeFile(workspacesPath(), JSON.stringify(stored), "utf8");

    expect(await listWorkspaces()).toEqual([created]);
  });
});
