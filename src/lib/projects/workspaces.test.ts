import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import * as locks from "@/lib/fs/cross-process-lock";
import { pathIdentity } from "@/lib/util/path";
import { userStateLockDir } from "@/lib/util/user-state";
import { scratchDir } from "@/test/scratch-dir";
import { addProject, getProjectByPath, removeProject } from "./registry";
import {
  createWorkspace,
  deleteWorkspace,
  getWorkspace,
  listWorkspaces,
  MAX_WORKSPACE_MEMBERS,
  moveWorkspace,
  readableWorkspaces,
  readWorkspace,
  resolveWorkspaceMembers,
  updateWorkspace,
  type Workspace,
} from "./workspaces";

/**
 * Every case points the home dir at a throwaway directory, so the user's real
 * `~/.codewiki` is never read or written. Save locations live under `work`.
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
const saveAt = (name: string): string => join(work, "workspaces", name);
const readJson = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;

async function create(name: string, members: string[], location = saveAt(name)): Promise<Workspace> {
  return createWorkspace({ name, members, location });
}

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
  const linkType = process.platform === "win32" ? "junction" : "dir";

  async function collidingLocations() {
    // NTFS accepts these as distinct directory names even when JS folds them to one lock key.
    const first = join(work, "SaveK");
    const second = join(work, "Save\u212A");
    const alias = join(work, "alias");
    await mkdir(first);
    await mkdir(second, { recursive: true });
    if (await realpath(first) === await realpath(second)) return null;
    try {
      await symlink(first, alias, linkType);
    } catch (err) {
      return { problem: (err as Error).message };
    }
    return { first, second, alias };
  }

  it("refuses a rename when its junction or symlink is retargeted while waiting on the save-location lease", async ({ skip }) => {
    const paths = await collidingLocations();
    if (!paths) return skip("The filesystem treats SaveK and SaveK as one directory.");
    if ("problem" in paths) return skip(`Cannot create the Workspace ${linkType}: ${paths.problem}`);
    const { first, second, alias } = paths;
    const created = await create("Original", [await project("shop")], alias);
    const definition = join(first, "workspace.json");
    const before = await readFile(definition);
    const key = createHash("sha256").update(pathIdentity(await realpath(first))).digest("hex");
    const lockDir = join(userStateLockDir("workspace"), key);
    const token = await locks.acquireCrossProcessLock(lockDir);
    if (!token) throw new Error("Could not acquire the test lease");

    const waiting = Promise.withResolvers<readonly string[]>();
    const withLocks = locks.withCrossProcessLocks;
    const observe = vi.spyOn(locks, "withCrossProcessLocks").mockImplementationOnce((dirs, callback, options) => {
      waiting.resolve(dirs);
      return withLocks(dirs, callback, options);
    });
    const rename = updateWorkspace(created.id, { name: "Changed" });
    try {
      expect(await Promise.race([waiting.promise, rename])).toEqual([lockDir]);
      await unlink(alias);
      await symlink(second, alias, linkType);
    } finally {
      observe.mockRestore();
      await locks.releaseCrossProcessLock(lockDir, token);
      await rename.catch(() => {});
    }
    await expect(rename).rejects.toMatchObject({ outcome: "conflict", message: expect.stringContaining("save location changed meanwhile") });
    expect(await readFile(definition)).toEqual(before);
    await expect(stat(join(second, "workspace.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("moves between distinct physical folders even when their lock keys fold together", async ({ skip }) => {
    const paths = await collidingLocations();
    if (!paths) return skip("The filesystem treats SaveK and SaveK as one directory.");
    if ("problem" in paths) return skip(`Cannot create the Workspace ${linkType}: ${paths.problem}`);
    const { first, second, alias } = paths;
    const created = await create("Shop", [await project("shop")], alias);
    const before = await readFile(join(first, "workspace.json"));
    expect(await moveWorkspace(created.id, second)).toMatchObject({ location: second });
    expect(await readFile(join(second, "workspace.json"))).toEqual(before);
    await expect(stat(join(first, "workspace.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a claim on the same physical folder even when its definition is missing", async ({ skip }) => {
    const paths = await collidingLocations();
    if (!paths) return skip("The filesystem treats SaveK and SaveK as one directory.");
    if ("problem" in paths) return skip(`Cannot create the Workspace ${linkType}: ${paths.problem}`);
    const { first, second, alias } = paths;
    const shop = await project("shop");
    await create("First", [shop], alias);
    await unlink(join(first, "workspace.json"));
    await expect(create("Duplicate", [shop], first)).rejects.toThrow("Another Workspace already saves to");
    expect(await create("Second", [shop], second)).toMatchObject({ location: second });
  });
  it("stores members as canonical project identities, in order and once each", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");

    const created = await createWorkspace({
      name: "  Checkout  ",
      // The same directory spelled twice is one member.
      members: [frontend, backend, `${frontend}${sep}`],
      location: saveAt("checkout"),
    });

    expect(created.name).toBe("Checkout");
    expect(created.members).toEqual([await identityOf(frontend), await identityOf(backend)]);
    expect(await listWorkspaces()).toEqual([{ id: created.id, workspace: created, gap: null }]);
  });

  it("writes the definition into the save location, and keeps only the id and its exact path at home", async () => {
    const frontend = await project("frontend");
    // A missing folder is created; a trailing separator is not part of the stored path.
    const created = await create("Checkout", [frontend], `${saveAt("checkout")}${sep}`);

    expect(created.location).toBe(saveAt("checkout"));
    expect(await readJson(join(saveAt("checkout"), "workspace.json"))).toEqual({
      version: 1,
      id: created.id,
      name: "Checkout",
      members: [await identityOf(frontend)],
      createdAt: created.createdAt,
    });
    expect(await readJson(workspacesPath())).toEqual({
      version: 2,
      workspaces: [{ id: created.id, location: saveAt("checkout") }],
    });
  });

  it("creates, moves and updates a Workspace with a 180-character profile path", async ({ skip }) => {
    if (home.length + 1 >= 180) return skip("The scratch parent is too long for the 180-character profile fixture.");
    const profile = join(home, "p".repeat(180 - home.length - 1));
    await mkdir(profile);
    vi.stubEnv("HOME", profile);
    vi.stubEnv("USERPROFILE", profile);
    expect(homedir()).toHaveLength(180);

    const original = saveAt("long-profile");
    const destination = saveAt("moved");
    const created = await create("Checkout", [await project("shop")], original);
    expect((await readWorkspace(created.id)).location).toBe(original);

    await expect(moveWorkspace(created.id, destination)).resolves.toMatchObject({ location: destination });
    await expect(stat(join(original, "workspace.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(updateWorkspace(created.id, { name: "Updated" })).resolves.toMatchObject({ name: "Updated" });
    expect(await readJson(join(destination, "workspace.json"))).toMatchObject({ id: created.id, name: "Updated" });
    expect(await readdir(userStateLockDir("workspace"))).toEqual([]);
  });

  it("keeps the registry file free of workspaces", async () => {
    await create("One", [await project("frontend")]);
    const registry = await readJson(join(home, ".codewiki", "config.json"));
    expect(Object.keys(registry).sort()).toEqual(["currentPath", "projects"]);
  });

  it("refuses a blank name, an empty group, an unregistered path and too many members", async () => {
    const frontend = await project("frontend");
    await expect(create("  ", [frontend])).rejects.toThrow(/name required/);
    await expect(create("One", [])).rejects.toThrow(/at least one project/);
    await expect(create("One", [join(work, "never-added")])).rejects.toThrow(/not registered/);

    const many: string[] = [];
    for (let i = 0; i <= MAX_WORKSPACE_MEMBERS; i++) many.push(await project(`repo-${i}`));
    await expect(create("Many", many)).rejects.toThrow(/at most/);
    expect(await listWorkspaces()).toEqual([]);
  });

  it("refuses a save location that is relative, a file, a member's wiki dir or a folder already holding a workspace.json", async () => {
    const frontend = await project("frontend");
    await expect(create("One", [frontend], join("relative", "folder"))).rejects.toThrow(/absolute path/);
    await expect(create("One", [frontend], "")).rejects.toThrow(/Save location required/);
    await expect(create("One", [frontend], join(home, ".codewiki", "mine"))).rejects.toThrow(/must not be inside/);
    await expect(create("One", [frontend], join(frontend, ".codewiki", "workspace"))).rejects.toThrow(/wiki dir/);

    await writeFile(join(work, "a-file"), "x", "utf8");
    await expect(create("One", [frontend], join(work, "a-file"))).rejects.toThrow(/not a folder|cannot be created/);

    const taken = saveAt("taken");
    await mkdir(taken, { recursive: true });
    await writeFile(join(taken, "workspace.json"), "someone's bytes", "utf8");
    await expect(create("One", [frontend], taken)).rejects.toThrow(/already exists/);
    expect(await readFile(join(taken, "workspace.json"), "utf8")).toBe("someone's bytes");
    expect(await listWorkspaces()).toEqual([]);
  });

  it("renames and replaces members in the save location, leaving what was not named as it was", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");
    const created = await create("One", [frontend]);
    const index = await readFile(workspacesPath(), "utf8");

    const renamed = await updateWorkspace(created.id, { name: "Two" });
    expect(renamed).toMatchObject({ id: created.id, name: "Two", members: created.members });

    const remembered = await updateWorkspace(created.id, { members: [backend] });
    expect(remembered).toMatchObject({ name: "Two", members: [await identityOf(backend)] });
    expect(await readWorkspace(created.id)).toEqual(remembered);
    expect(await readJson(join(saveAt("One"), "workspace.json"))).toMatchObject({ name: "Two" });
    // An edit changes the definition only: the home file still names the id and the path.
    expect(await readFile(workspacesPath(), "utf8")).toBe(index);

    await expect(updateWorkspace("no-such-id", { name: "x" })).rejects.toThrow(/not found/);
  });

  it("deletes one workspace from the list and leaves the others, the projects and its save location alone", async () => {
    const frontend = await project("frontend");
    const one = await create("One", [frontend]);
    const two = await create("Two", [frontend]);

    await deleteWorkspace(one.id);

    expect((await listWorkspaces()).map((entry) => entry.id)).toEqual([two.id]);
    expect(await getProjectByPath(frontend)).not.toBeNull();
    expect(await readJson(join(saveAt("One"), "workspace.json"))).toMatchObject({ id: one.id });
  });

  it("keeps what crosses members and each member's wiki when a member is dropped, renamed or the workspace deleted (COD-302)", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");
    const created = await create("One", [frontend, backend]);
    // What the Workspace stores about its members, and a member's own wiki file: no edit here may touch either.
    const crossing = join(saveAt("One"), "workspace-map.json");
    const crossingBytes = '{ "schemaVersion": 4, "externals": [], "connections": [], "handOvers": [] }\n';
    await writeFile(crossing, crossingBytes, "utf8");
    const memberMap = join(backend, ".codewiki", "feature-map.json");
    await mkdir(join(backend, ".codewiki"), { recursive: true });
    await writeFile(memberMap, "{}", "utf8");

    await updateWorkspace(created.id, { members: [frontend] });
    await updateWorkspace(created.id, { name: "Two" });
    expect(await readFile(crossing, "utf8")).toBe(crossingBytes);
    expect(await readFile(memberMap, "utf8")).toBe("{}");

    await removeProject(backend);
    await deleteWorkspace(created.id);
    expect(await readFile(crossing, "utf8")).toBe(crossingBytes);
    expect(await readFile(memberMap, "utf8")).toBe("{}");
  });

  it("keeps a member whose project left the registry, resolved to no project", async () => {
    const frontend = await project("frontend");
    const backend = await project("backend");
    const created = await create("One", [frontend, backend]);
    const backendIdentity = await identityOf(backend);

    await removeProject(backend);

    // Removing a project does not edit any workspace.
    expect((await readWorkspace(created.id)).members).toEqual(created.members);
    const resolved = await resolveWorkspaceMembers(created);
    expect(resolved.map((member) => member.project?.path ?? null)).toEqual([frontend, null]);
    expect(resolved[1].identity).toBe(backendIdentity);
  });

  it("recovers from an unreadable workspaces.json and keeps its bytes", async () => {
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
    const created = await create("One", [await project("frontend")]);
    const stored = await readJson(workspacesPath());
    (stored.workspaces as unknown[]).push({ id: 7, location: null });
    await writeFile(workspacesPath(), JSON.stringify(stored), "utf8");

    expect(await readableWorkspaces()).toEqual([created]);
  });
});

describe("a save location that cannot be read", () => {
  it("is a named gap when the folder is gone, and never fails the other Workspaces", async () => {
    const frontend = await project("frontend");
    const gone = await create("Gone", [frontend]);
    const kept = await create("Kept", [frontend]);
    await rm(saveAt("Gone"), { recursive: true, force: true });

    const listed = await listWorkspaces();
    expect(listed.find((entry) => entry.id === gone.id)).toEqual({
      id: gone.id,
      workspace: null,
      gap: { kind: "folder-missing", location: saveAt("Gone"), message: expect.stringContaining(saveAt("Gone")) },
    });
    expect(listed.find((entry) => entry.id === kept.id)?.workspace).toEqual(kept);
    expect(await readableWorkspaces()).toEqual([kept]);
    await expect(readWorkspace(gone.id)).rejects.toThrow(/is gone/);
    // Nothing recreates it, and no edit writes into it.
    await expect(updateWorkspace(gone.id, { name: "x" })).rejects.toThrow(/is gone/);
    await expect(stat(saveAt("Gone"))).rejects.toThrow();
  });

  it("is a named gap when the folder holds no workspace.json, or one that cannot be read", async () => {
    const frontend = await project("frontend");
    const empty = await create("Empty", [frontend]);
    await rm(join(saveAt("Empty"), "workspace.json"));
    const blocked = await create("Blocked", [frontend]);
    // A directory where the file should be cannot be read as one, on every platform.
    await rm(join(saveAt("Blocked"), "workspace.json"));
    await mkdir(join(saveAt("Blocked"), "workspace.json"));

    expect((await getWorkspace(empty.id))?.gap?.kind).toBe("file-missing");
    expect((await getWorkspace(blocked.id))?.gap?.kind).toBe("unreadable");
  });

  it("is a named gap when its workspace.json is corrupt, whose bytes no read, edit or move changes", async () => {
    const frontend = await project("frontend");
    const created = await create("Corrupt", [frontend]);
    const file = join(saveAt("Corrupt"), "workspace.json");
    const bytes = '{ "version": 1, "name": "Checkout", "members": [ trunc';
    await writeFile(file, bytes, "utf8");

    expect((await getWorkspace(created.id))?.gap).toMatchObject({ kind: "corrupt", location: saveAt("Corrupt") });
    await expect(updateWorkspace(created.id, { name: "Fixed" })).rejects.toThrow(/not valid JSON/);
    await expect(moveWorkspace(created.id, saveAt("Elsewhere"))).rejects.toThrow(/not valid JSON/);
    expect(await readFile(file, "utf8")).toBe(bytes);
    expect(await readdir(saveAt("Corrupt"))).toEqual(["workspace.json"]);
  });

  it("is a named gap when its workspace.json belongs to another Workspace", async () => {
    const frontend = await project("frontend");
    const created = await create("Mine", [frontend]);
    const file = join(saveAt("Mine"), "workspace.json");
    const other = { ...(await readJson(file)), id: "someone-else" };
    await writeFile(file, JSON.stringify(other), "utf8");

    expect((await getWorkspace(created.id))?.gap).toMatchObject({ kind: "corrupt" });
    expect((await getWorkspace(created.id))?.gap?.message).toMatch(/another Workspace/);
  });
});

describe("moving a Workspace", () => {
  it("moves its files to another folder and changes only the stored path", async () => {
    const frontend = await project("frontend");
    const created = await create("Shop", [frontend]);
    const before = await readFile(join(saveAt("Shop"), "workspace.json"), "utf8");

    const moved = await moveWorkspace(created.id, saveAt("Moved"));

    expect(moved).toEqual({ ...created, location: saveAt("Moved") });
    expect(await readFile(join(saveAt("Moved"), "workspace.json"), "utf8")).toBe(before);
    expect(await readdir(saveAt("Shop"))).toEqual([]);
    expect(await readJson(workspacesPath())).toEqual({
      version: 2,
      workspaces: [{ id: created.id, location: saveAt("Moved") }],
    });
    expect(await readWorkspace(created.id)).toEqual(moved);
  });

  it("refuses a folder that holds a workspace.json, or that another Workspace saves to, and stays where it was", async () => {
    const frontend = await project("frontend");
    const one = await create("One", [frontend]);
    const two = await create("Two", [frontend]);

    await expect(moveWorkspace(one.id, saveAt("Two"))).rejects.toThrow(/already exists/);
    await rm(join(saveAt("Two"), "workspace.json"));
    await expect(moveWorkspace(one.id, saveAt("Two"))).rejects.toThrow(/Another Workspace already saves/);

    expect(await readWorkspace(one.id)).toEqual(one);
    expect(await readdir(saveAt("Two"))).toEqual([]);
    expect((await getWorkspace(two.id))?.gap?.kind).toBe("file-missing");
  });
});

describe("a Workspace from before save locations", () => {
  async function versionOne(): Promise<{ id: string; name: string; members: string[]; createdAt: string }> {
    const legacy = {
      id: "legacy-1",
      name: "Old shop",
      members: [await identityOf(await project("frontend"))],
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    await mkdir(join(home, ".codewiki"), { recursive: true });
    await writeFile(workspacesPath(), JSON.stringify({ version: 1, workspaces: [legacy] }), "utf8");
    return legacy;
  }

  it("is read from its old entry with no save location, and is read-only until moved over", async () => {
    const legacy = await versionOne();

    expect(await listWorkspaces()).toEqual([
      { id: legacy.id, workspace: { ...legacy, location: null }, gap: null },
    ]);
    await expect(updateWorkspace(legacy.id, { name: "New" })).rejects.toThrow(/no save location yet/);
    // Reading converts nothing.
    expect(await readJson(workspacesPath())).toMatchObject({ version: 1 });
  });

  it("keeps its name and members while other Workspaces are written beside it", async () => {
    const legacy = await versionOne();
    const created = await create("New", [join(work, "frontend")]);

    expect(await readJson(workspacesPath())).toEqual({
      version: 2,
      workspaces: [{ id: created.id, location: saveAt("New") }],
      unmoved: [legacy],
    });
    expect((await readWorkspace(legacy.id)).name).toBe("Old shop");
  });

  it("is moved over into the folder picked, keeping its id, name, members and creation time", async () => {
    const legacy = await versionOne();

    const moved = await moveWorkspace(legacy.id, saveAt("Old shop"));

    expect(moved).toEqual({ ...legacy, location: saveAt("Old shop") });
    expect(await readJson(join(saveAt("Old shop"), "workspace.json"))).toEqual({ version: 1, ...legacy });
    expect(await readJson(workspacesPath())).toEqual({
      version: 2,
      workspaces: [{ id: legacy.id, location: saveAt("Old shop") }],
    });
    // Once moved over it is an ordinary Workspace.
    expect((await updateWorkspace(legacy.id, { name: "Shop" })).name).toBe("Shop");
  });

  it("stays in its old entry when the folder picked is refused", async () => {
    const legacy = await versionOne();
    const taken = saveAt("taken");
    await mkdir(taken, { recursive: true });
    await writeFile(join(taken, "workspace.json"), "{}", "utf8");

    await expect(moveWorkspace(legacy.id, taken)).rejects.toThrow(/already exists/);
    await expect(moveWorkspace(legacy.id, "relative")).rejects.toThrow(/absolute path/);
    expect(await readWorkspace(legacy.id)).toEqual({ ...legacy, location: null });
  });
});
