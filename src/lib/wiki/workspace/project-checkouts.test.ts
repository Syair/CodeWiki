import { cp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, loadRegistry, setCurrentProject } from "@/lib/projects/registry";

// Exercise real state. One test changes the wiki while a binding is queued.
const beforeGroup = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/lib/projects/project-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projects/project-state")>();
  const updateProjectStateGroup: typeof actual.updateProjectStateGroup = async (...args) => {
    await beforeGroup();
    return actual.updateProjectStateGroup(...args);
  };
  return { ...actual, readProjectState: vi.fn(actual.readProjectState), updateProjectStateGroup };
});
import { CASE_INSENSITIVE_FS } from "@/lib/util/path";
import {
  parseProjectId,
  readWikiProjectId,
  type ProjectId,
} from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { WIKI_DIR, WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { resolveAgentWikiTarget, resolveAppWikiTarget } from "@/lib/wiki/store/target";
import { scratchDir } from "@/test/scratch-dir";
import * as projectState from "@/lib/projects/project-state";
import {
  bindProjectCheckout,
  openableMemberIdentities,
  projectIdOpenings,
  readProjectCheckouts,
  resolveRegisteredProjectId,
} from "./project-checkouts";

/**
 * A real registry in a scratch home, and real wiki dirs: the subject is what
 * a Project id resolves to once directories are moved, copied and registered
 * under other spellings. `home`, `work` and `wikis` are siblings, so an
 * external wiki dir is neither the home nor inside a source root.
 */
describe("Project id across registered checkouts", () => {
  let scratch: string;
  let work: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-checkouts-");
    const home = join(scratch, "home");
    work = join(scratch, "work");
    await mkdir(home);
    await mkdir(work);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    // The registry bootstraps itself on CODEWIKI_TARGET or the process cwd;
    // a path that is no directory keeps it to the projects a test adds.
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  /** A source root with an empty wiki dir: in-repo, or external when `external` names one. */
  async function checkout(name: string, opts: { external?: boolean } = {}) {
    const path = join(work, name);
    const wikiDir = opts.external ? join(scratch, "wikis", name) : join(path, WIKI_DIR);
    await mkdir(path, { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    return { path, wikiDir };
  }

  async function mint(wikiDir: string): Promise<ProjectId> {
    const result = await establishProjectId(wikiDir, {
      authority: "human",
      request: { kind: "init" },
    });
    if (result.status !== "minted") throw new Error(`expected a mint, got ${result.status}`);
    return result.id;
  }

  it("reads and resolves an id through both adapters, for an in-repo and an external wiki dir", async () => {
    const inRepo = await checkout("in-repo");
    const external = await checkout("external", { external: true });
    await addProject({ path: inRepo.path });
    await addProject({ path: external.path, outputPath: external.wikiDir });
    const inRepoId = await mint(inRepo.wikiDir);
    const externalId = await mint(external.wikiDir);
    expect(externalId).not.toBe(inRepoId);

    for (const [at, id] of [
      [inRepo, inRepoId],
      [external, externalId],
    ] as const) {
      await setCurrentProject(at.path);
      const app = await resolveAppWikiTarget();
      expect(await readWikiProjectId(app.wikiDir)).toEqual({ kind: "valid", id });

      const agent = await resolveAgentWikiTarget(undefined, {
        target: at.path,
        ...(at === external ? { wikiDir: at.wikiDir } : {}),
      });
      expect(await readWikiProjectId(agent.wikiDir)).toEqual({ kind: "valid", id });

      const resolution = await resolveRegisteredProjectId(id);
      expect(resolution).toMatchObject({
        kind: "resolved",
        checkout: { project: { path: at.path }, wikiDir: at.wikiDir },
      });
    }
  });

  it("keeps the id when the directory moves and is registered again", async () => {
    const before = await checkout("before");
    await addProject({ path: before.path });
    const id = await mint(before.wikiDir);

    const moved = join(work, "after");
    await rename(before.path, moved);
    await addProject({ path: moved });

    expect(await readWikiProjectId(join(moved, WIKI_DIR))).toEqual({ kind: "valid", id });
    expect(await resolveRegisteredProjectId(id)).toMatchObject({
      kind: "resolved",
      checkout: { project: { path: moved } },
    });
  });

  it("answers ambiguous for two checkouts that hold one id, whichever is current", async () => {
    const first = await checkout("first");
    const id = await mint(first.wikiDir);
    const second = join(work, "second");
    await cp(first.path, second, { recursive: true });
    await addProject({ path: first.path });
    await addProject({ path: second });

    for (const current of [first.path, second]) {
      await setCurrentProject(current);
      const resolution = await resolveRegisteredProjectId(id);

      expect(resolution.kind).toBe("ambiguous");
      if (resolution.kind !== "ambiguous") return;
      expect(resolution.checkouts.map(({ project }) => project.path).sort()).toEqual(
        [first.path, second].sort(),
      );
    }
  });

  /** Two registered checkouts that hold one id: the second is a copy of the first. */
  async function twins() {
    const first = await checkout("first");
    const id = await mint(first.wikiDir);
    const second = join(work, "second");
    await cp(first.path, second, { recursive: true });
    await addProject({ path: first.path });
    await addProject({ path: second });
    return { id, first: first.path, second };
  }

  it("resolves an id two checkouts hold to the one the user bound, and to the other once rebound", async () => {
    const { id, first, second } = await twins();

    await bindProjectCheckout(id, second);
    expect(await resolveRegisteredProjectId(id)).toMatchObject({
      kind: "resolved",
      checkout: { project: { path: second } },
    });

    await bindProjectCheckout(id, first);
    expect(await resolveRegisteredProjectId(id)).toMatchObject({
      kind: "resolved",
      checkout: { project: { path: first } },
    });
  });

  it("publishes one rebind and rejects a stale confirmation from another tab", async () => {
    const { id, first, second } = await twins();
    const third = join(work, "third");
    await cp(first, third, { recursive: true });
    await addProject({ path: third });
    await setCurrentProject(first);
    await bindProjectCheckout(id, first, null);
    const slot = { name: "unrelated", parse: (value: unknown) => typeof value === "string" ? value : undefined };
    await projectState.updateProjectState(first, slot, () => "keep");
    const results = await Promise.allSettled([
      bindProjectCheckout(id, second, first),
      bindProjectCheckout(id, third, first),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const selected = results[0].status === "fulfilled" ? second : third;
    const refused = results.find(result => result.status === "rejected");
    expect(refused).toMatchObject({ reason: { message: expect.stringMatching(/checkout choice changed/i) } });
    await expect(bindProjectCheckout(id, first, null)).rejects.toThrow(/checkout choice changed/i);
    expect(await resolveRegisteredProjectId(id)).toMatchObject({ kind: "resolved", checkout: { project: { path: selected } } });
    expect(await projectState.readProjectState(first, slot)).toBe("keep");
    expect((await loadRegistry()).currentPath).toBe(first);
    const listings = await projectIdOpenings(await readProjectCheckouts());
    expect(listings.get(selected)).toEqual({ kind: "self" });
    expect(listings.get(first)).toEqual({ kind: "elsewhere", path: selected });
  });

  it("rejects a rebind if the checkout the user reviewed no longer holds that id", async () => {
    const { id, first, second } = await twins();
    await bindProjectCheckout(id, first);
    await establishProjectId(join(first, WIKI_DIR), { authority: "human", request: { kind: "fork", from: id } });
    await expect(bindProjectCheckout(id, second, first)).rejects.toThrow(/checkout choice changed/i);
  });

  it("rechecks the destination when a wiki forks while the confirmation is queued", async () => {
    const { id, first, second } = await twins();
    await bindProjectCheckout(id, first);
    beforeGroup.mockImplementationOnce(async () => {
      await establishProjectId(join(second, WIKI_DIR), { authority: "human", request: { kind: "fork", from: id } });
    });
    await expect(bindProjectCheckout(id, second, first)).rejects.toThrow(/holds Project id/);
    // Bring back the original copy. The previous choice must still be intact.
    await cp(join(first, WIKI_DIR), join(second, WIKI_DIR), { recursive: true });
    expect(await resolveRegisteredProjectId(id)).toMatchObject({
      kind: "resolved", checkout: { project: { path: first } },
    });
  });

  it("says where a link to each checkout's own id opens: ambiguous, then the bound twin for both", async () => {
    const { id, first, second } = await twins();
    const bare = await checkout("bare");
    await addProject({ path: bare.path });
    const own = await checkout("own");
    await addProject({ path: own.path });
    await mint(own.wikiDir);

    const before = await projectIdOpenings(await readProjectCheckouts());
    expect(before.get(first)).toEqual({ kind: "ambiguous" });
    expect(before.get(second)).toEqual({ kind: "ambiguous" });
    expect(before.get(own.path)).toEqual({ kind: "self" });
    expect(before.get(bare.path)).toBeNull();

    // Bound to the copy, the first checkout's id no longer opens the first checkout.
    await bindProjectCheckout(id, second);
    const after = await projectIdOpenings(await readProjectCheckouts());
    expect(after.get(first)).toEqual({ kind: "elsewhere", path: second });
    expect(after.get(second)).toEqual({ kind: "self" });
  });

  it("names the members a link by their Project id opens, per checkout: of two twins, only the bound one (COD-303)", async () => {
    const { id, first, second } = await twins();
    const solo = await checkout("solo");
    await addProject({ path: solo.path });
    await mint(solo.wikiDir);
    // Both twins are members, the first drawn for the id; the id is bound to the second.
    await bindProjectCheckout(id, second);
    const members = [first, second, solo.path, join(work, "gone")].map((path, index) => ({
      identity: `member-${index}`,
      project: index < 3 ? { path } : null,
    }));
    expect(await openableMemberIdentities(members)).toEqual(["member-1", "member-2"]);
  });

  it("reads each holder's binding once for an id several checkouts hold, not once per holder", async () => {
    const { id, first, second } = await twins();
    for (const name of ["third", "fourth"]) {
      await cp(first, join(work, name), { recursive: true });
      await addProject({ path: join(work, name) });
    }
    await bindProjectCheckout(id, second);
    const checkouts = await readProjectCheckouts();
    const reads = vi.mocked(projectState.readProjectState);
    reads.mockClear();

    const openings = await projectIdOpenings(checkouts);

    expect(openings.get(second)).toEqual({ kind: "self" });
    expect([first, join(work, "third"), join(work, "fourth")].map((path) => openings.get(path))).toEqual(
      Array(3).fill({ kind: "elsewhere", path: second }),
    );
    // Four holders, one resolution: four binding reads, where one per holder per holder was sixteen.
    expect(reads).toHaveBeenCalledTimes(4);
  });

  it("refuses to bind a project whose wiki does not hold the id, and binds nothing", async () => {
    const { id } = await twins();
    const other = await checkout("other");
    await mint(other.wikiDir);
    await addProject({ path: other.path });

    await expect(bindProjectCheckout(id, other.path)).rejects.toThrow(/holds Project id/);
    await expect(bindProjectCheckout(id, join(work, "unregistered"))).rejects.toThrow(
      /holds Project id/,
    );
    expect((await resolveRegisteredProjectId(id)).kind).toBe("ambiguous");
  });

  it("does not carry a binding over to the id a bound checkout takes when it forks", async () => {
    const { id, second } = await twins();
    await bindProjectCheckout(id, second);
    const forked = await establishProjectId(join(second, WIKI_DIR), {
      authority: "human",
      request: { kind: "fork", from: id },
    });
    if (forked.status !== "forked") throw new Error(`expected a fork, got ${forked.status}`);
    const third = join(work, "third");
    await cp(second, third, { recursive: true });
    await addProject({ path: third });

    // `second` was bound for the old id. The new one is held by two
    // checkouts, and the old answer says nothing about it.
    expect((await resolveRegisteredProjectId(forked.id)).kind).toBe("ambiguous");
  });

  it("counts one directory registered under several spellings as one checkout", async () => {
    const { path, wikiDir } = await checkout("Spelled");
    const id = await mint(wikiDir);
    const spellings = [
      path,
      path + sep,
      join(path, "sub", ".."),
      path.split(sep).join("/"),
      ...(CASE_INSENSITIVE_FS ? [path.toUpperCase(), path.toLowerCase()] : []),
    ];

    for (const spelling of spellings) await addProject({ path: spelling });

    expect(await readProjectCheckouts()).toHaveLength(1);
    expect(await resolveRegisteredProjectId(id)).toMatchObject({
      kind: "resolved",
      checkout: { project: { path } },
    });
  });

  it("answers unknown for an id no registered wiki can vouch for, and lists why", async () => {
    const empty = await checkout("empty");
    const corrupt = await checkout("corrupt");
    await writeFile(join(corrupt.wikiDir, WIKI_POLICY_FILE), '{ "project": ');
    await addProject({ path: empty.path });
    await addProject({ path: corrupt.path });

    expect(
      await resolveRegisteredProjectId(parseProjectId("01J0000000000000000000ABCD")!),
    ).toEqual({ kind: "unknown" });
    expect(
      (await readProjectCheckouts()).map(({ project, reading }) => [project.name, reading.kind]),
    ).toEqual([
      ["empty", "absent"],
      ["corrupt", "corrupt"],
    ]);
  });
});
