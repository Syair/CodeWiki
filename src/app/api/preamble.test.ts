import { cp, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT_CHECKOUT_HEADER, PROJECT_ID_HEADER } from "@/lib/http/project-header";
import { readerCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { withCheckoutGuard } from "@/lib/wiki/store/checkout-guard";
import { withWikiWrite } from "@/lib/wiki/store/write-lock";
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

  it.each(["source", "wiki"])("refuses an identical copy replacing the %s directory", async (part) => {
    const a = await project("a");
    const req = request(a.id);
    req.headers.set(PROJECT_CHECKOUT_HEADER, await readerCheckoutToken({ cwd: a.path, wikiDir: a.wikiDir }));
    await expect(requireProjectTarget(req)).resolves.toMatchObject({ cwd: a.path });
    const original = part === "source" ? a.path : a.wikiDir;
    const moved = join(work, "moved");
    await rename(original, moved);
    await cp(moved, original, { recursive: true });
    await expect(requireProjectTarget(req)).rejects.toMatchObject({ status: 409 });
  });

  it("promotes a missing wiki on first creation and refuses a replacement", async () => {
    const cwd = join(work, "new");
    const wikiDir = join(cwd, WIKI_DIR);
    await mkdir(cwd);
    await addProject({ path: cwd });
    await setCurrentProject(cwd);
    const req = request();
    req.headers.set(PROJECT_CHECKOUT_HEADER, await readerCheckoutToken({ cwd, wikiDir }));
    await expect(requireProjectTarget(req)).resolves.toMatchObject({ wikiDir });
    await mkdir(wikiDir);
    await expect(requireProjectTarget(req)).resolves.toMatchObject({ wikiDir });
    await rename(wikiDir, join(cwd, "old"));
    await mkdir(wikiDir);
    await expect(requireProjectTarget(req)).rejects.toMatchObject({ status: 409 });
  });

  it("discards a read if the default changes before the response is ready", async () => {
    const a = await project("a");
    const b = await project("b");
    await setCurrentProject(a.path);
    const req = request();
    req.headers.set(PROJECT_CHECKOUT_HEADER, await readerCheckoutToken({ cwd: a.path, wikiDir: a.wikiDir }));
    await expect(withCheckoutGuard(async () => {
      await requireProjectTarget(req);
      await setCurrentProject(b.path);
      return "read";
    })).rejects.toMatchObject({ status: 409 });
  });

  it("checks again under the lease when the default changes after request resolution", async () => {
    const a = await project("a");
    const b = await project("b");
    await setCurrentProject(a.path);
    const req = new Request(request(), { method: "POST" });
    req.headers.set(PROJECT_CHECKOUT_HEADER, await readerCheckoutToken({ cwd: a.path, wikiDir: a.wikiDir }));
    const write = vi.fn(async () => {});
    await withCheckoutGuard(async () => {
      const target = await requireProjectTarget(req);
      await setCurrentProject(b.path);
      await expect(withWikiWrite(target.wikiDir, write)).rejects.toMatchObject({ status: 409 });
    });
    expect(write).not.toHaveBeenCalled();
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
