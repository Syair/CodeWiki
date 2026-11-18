import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, setCurrentProject } from "@/lib/projects/registry";
import { parseProjectId, type ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { WIKI_DIR, WIKI_POLICY_FILE } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { bindProjectCheckout } from "./project-checkouts";
import { resolveReaderScope } from "./reader-scope";

/**
 * A real registry in a scratch home and real wiki dirs, as in
 * `project-checkouts.test.ts`: the subject is which project a reader request
 * is about, and above all that a request which names a project is never
 * answered with the current one.
 */
describe("resolveReaderScope", () => {
  let scratch: string;
  let work: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-reader-scope-");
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

  /** A registered source root with an empty wiki dir, and a Project id unless `id: false`. */
  async function project(name: string, opts: { id?: boolean } = {}) {
    const path = join(work, name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    let id: ProjectId | null = null;
    if (opts.id !== false) {
      const minted = await establishProjectId(wikiDir, {
        authority: "human",
        request: { kind: "init" },
      });
      if (minted.status !== "minted") throw new Error(`expected a mint, got ${minted.status}`);
      id = minted.id;
    }
    await addProject({ path });
    return { path, wikiDir, id };
  }

  describe("a legacy URL, which names no project", () => {
    it("serves the current project in the legacy tree while its wiki has no Project id", async () => {
      const plain = await project("plain", { id: false });
      await setCurrentProject(plain.path);

      expect(await resolveReaderScope(undefined)).toMatchObject({
        kind: "served",
        projectId: null,
        target: { cwd: plain.path, wikiDir: plain.wikiDir },
      });
    });

    it("answers with the canonical project when the current project's wiki has a Project id", async () => {
      const named = await project("named");
      await setCurrentProject(named.path);

      expect(await resolveReaderScope(undefined)).toEqual({ kind: "moved", projectId: named.id });
    });

    it("keeps serving a wiki whose policy file cannot be read, and mints nothing", async () => {
      const broken = await project("broken", { id: false });
      await writeFile(join(broken.wikiDir, WIKI_POLICY_FILE), '{ "project": ');
      await setCurrentProject(broken.path);

      expect(await resolveReaderScope(undefined)).toMatchObject({ kind: "served", projectId: null });
    });
  });

  describe("a canonical URL, which names its project", () => {
    it("serves the project the id names, whichever project is current", async () => {
      const a = await project("a");
      const b = await project("b");

      for (const current of [a.path, b.path]) {
        await setCurrentProject(current);
        expect(await resolveReaderScope(a.id!)).toMatchObject({
          kind: "served",
          projectId: a.id,
          target: { cwd: a.path, wikiDir: a.wikiDir },
        });
      }
    });

    it("reads the segment's letters in either case", async () => {
      const a = await project("a");

      expect(await resolveReaderScope(a.id!.toLowerCase())).toMatchObject({
        kind: "served",
        projectId: a.id,
      });
    });

    it("answers unknown for an id no registered wiki holds, and never the current project", async () => {
      const current = await project("current");
      await setCurrentProject(current.path);
      const stranger = parseProjectId("01J0000000000000000000ABCD")!;

      expect(await resolveReaderScope(stranger)).toEqual({ kind: "unknown", projectId: stranger });
    });

    it("answers ambiguous for an id two checkouts hold, until the user binds one", async () => {
      const first = await project("first");
      const second = join(work, "second");
      await cp(first.path, second, { recursive: true });
      await addProject({ path: second });
      await setCurrentProject(first.path);

      const before = await resolveReaderScope(first.id!);
      expect(before.kind).toBe("ambiguous");
      if (before.kind !== "ambiguous") return;
      expect(before.checkouts.map(({ project: { path } }) => path).sort()).toEqual(
        [first.path, second].sort(),
      );

      await bindProjectCheckout(first.id!, second);
      expect(await resolveReaderScope(first.id!)).toMatchObject({
        kind: "served",
        projectId: first.id,
        target: { cwd: second },
      });
    });

    it("answers malformed for a segment that is no Project id", async () => {
      await project("a");

      for (const segment of ["nonsense", "01J0000000000000000000ABC", "%"]) {
        expect(await resolveReaderScope(segment)).toEqual({ kind: "malformed" });
      }
    });
  });
});
