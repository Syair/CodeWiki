import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_ID_HEADER } from "@/lib/http/project-header";
import { addProject, setCurrentProject } from "@/lib/projects/registry";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { requireProjectTarget } from "./preamble";

/**
 * A real registry in a scratch home. The subject is which wiki a request may
 * read or write: the target becomes an Agent's working directory and a write
 * root, so a request that names a project must act on that project or on
 * nothing.
 */
describe("requireProjectTarget", () => {
  let scratch: string;
  let work: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-preamble-");
    const home = join(scratch, "home");
    work = join(scratch, "work");
    await mkdir(home);
    await mkdir(work);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  async function project(name: string): Promise<{ path: string; wikiDir: string; id: ProjectId }> {
    const path = join(work, name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    const minted = await establishProjectId(wikiDir, {
      authority: "human",
      request: { kind: "init" },
    });
    if (minted.status !== "minted") throw new Error(`expected a mint, got ${minted.status}`);
    await addProject({ path });
    return { path, wikiDir, id: minted.id };
  }

  const request = (projectId?: string) =>
    new Request("http://localhost/api/drift", {
      headers: projectId === undefined ? {} : { [PROJECT_ID_HEADER]: projectId },
    });

  it("acts on the project the request names, whichever project is current", async () => {
    const a = await project("a");
    const b = await project("b");

    for (const current of [a.path, b.path]) {
      await setCurrentProject(current);
      expect(await requireProjectTarget(request(a.id))).toMatchObject({
        cwd: a.path,
        wikiDir: a.wikiDir,
        project: { path: a.path },
      });
    }
  });

  it("acts on the current project for a request that names none", async () => {
    const a = await project("a");
    const b = await project("b");
    await setCurrentProject(b.path);

    expect(await requireProjectTarget(request())).toMatchObject({ cwd: b.path });
    expect(a.path).not.toBe(b.path);
  });

  it("refuses a named project it cannot resolve to one checkout, and never falls back", async () => {
    const a = await project("a");
    await setCurrentProject(a.path);
    const copy = join(work, "copy");
    await cp(a.path, copy, { recursive: true });
    await addProject({ path: copy });

    await expect(requireProjectTarget(request("01J0000000000000000000ABCD"))).rejects.toMatchObject({
      status: 404,
    });
    await expect(requireProjectTarget(request(a.id))).rejects.toMatchObject({ status: 409 });
    await expect(requireProjectTarget(request("nonsense"))).rejects.toMatchObject({ status: 400 });
    // An empty header still names something, and it is not a Project id.
    await expect(requireProjectTarget(request(""))).rejects.toMatchObject({ status: 400 });
  });

  it("answers 409 when no project is named and none is current", async () => {
    await expect(requireProjectTarget(request())).rejects.toMatchObject({ status: 409 });
  });
});
