import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OperationError } from "@/lib/outcome";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, resolveWorkspaceMembers, type Workspace } from "@/lib/projects/workspaces";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { CrossMemberHandOverWrite } from "@/lib/wiki/map-integrator/integrate";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { appHandOverStore, chooseWorkspace, readWorkspaceMemberships } from "./hand-over-routing";
import { moveHandOvers, planHandOverMove } from "./hand-over-move";
import { resolveCrossProjectLinks, withWorkspaceHandOvers } from "./hand-overs";
import { readSystemDiagram } from "./system-diagram";
import { serializeWorkspaceMap, EMPTY_WORKSPACE_MAP } from "./workspace-map-file";
import { readWorkspaceMap } from "./workspace-map-read";
import { workspaceMapPath } from "./workspace-map-store";

/**
 * Cross-member Hand-overs out of the members' maps and into the Workspace's
 * `workspace-map.json` (COD-291), with a real registry and workspaces file in
 * a scratch home, never the user's, and three registered checkouts, each
 * with its own wiki, Project id and Feature map on disk.
 */
describe("cross-member Hand-overs in the Workspace", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-hand-over-move-");
    const home = join(scratch, "home");
    await mkdir(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  async function member(name: string): Promise<{ path: string; wikiDir: string; projectId: ProjectId }> {
    const path = join(scratch, "work", name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    await addProject({ path, name });
    const minted = await establishProjectId(wikiDir, { authority: "human", request: { kind: "init" } });
    if (minted.status !== "minted") throw new Error(minted.status);
    return { path, wikiDir, projectId: minted.id };
  }

  const writeMap = (wikiDir: string, map: FeatureMap) => writeFile(featureMapPath(wikiDir), serializeFeatureMap(map), "utf8");
  const mapText = (wikiDir: string) => readFile(featureMapPath(wikiDir), "utf8");
  const exists = (path: string) => stat(path).then(() => true, () => false);

  /**
   * `web`'s "Log in" hands over to `api`'s "Issue a session" and to `pay`'s
   * "Take a payment", both held in web's own map as a map written before
   * COD-291 holds them. The Workspace "Shop" holds web and api only.
   */
  async function shop() {
    const [web, api, pay] = [await member("web"), await member("api"), await member("pay")];
    const session = testFeature("Issue a session");
    const payment = testFeature("Take a payment");
    const logIn = testFeature("Log in");
    logIn.handsOverTo = [
      { projectId: api.projectId, featureId: session.featureId, unverified: true },
      { projectId: pay.projectId, featureId: payment.featureId },
    ];
    await writeMap(api.wikiDir, testMap([session]));
    await writeMap(pay.wikiDir, testMap([payment]));
    await writeMap(web.wikiDir, testMap([logIn]));
    const workspace = await createWorkspace({ name: "Shop", members: [web.path, api.path], location: join(scratch, "shop") });
    return { web, api, pay, session, payment, logIn, workspace };
  }

  /** Everything a reader shows of the Hand-overs, read through every reader the app has. */
  async function readers(workspace: Workspace, web: { path: string; wikiDir: string; projectId: ProjectId }, api: { path: string; wikiDir: string; projectId: ProjectId }) {
    const loaded = async (wikiDir: string) => {
      const read = await readFeatureMap(wikiDir);
      if (read.load.status !== "ok") throw new Error(read.load.status);
      return read.load.map;
    };
    const webMap = await withWorkspaceHandOvers(await loaded(web.wikiDir), { cwd: web.path, projectId: web.projectId });
    const apiMap = await withWorkspaceHandOvers(await loaded(api.wikiDir), { cwd: api.path, projectId: api.projectId });
    const forward = await resolveCrossProjectLinks(webMap, { cwd: web.path, projectId: web.projectId });
    const back = await resolveCrossProjectLinks(apiMap, { cwd: api.path, projectId: api.projectId });
    const members = await resolveWorkspaceMembers(workspace);
    const map = await readWorkspaceMap(members, { member: null, feature: null }, workspace.location);
    const diagram = await readSystemDiagram(members, workspace.location);
    return {
      // As a set: a Hand-over the Workspace stores is read after the ones the map still holds.
      handsOverTo: webMap.features.map((feature) => feature.handsOverTo.map((entry) => JSON.stringify(entry)).sort()),
      targets: forward.targets,
      reachedFrom: back.reachedFrom,
      mapArrows: map.laid.flow.arrows
        .filter((arrow) => arrow.kind === "hand-over")
        .map((arrow) => arrow.kind === "hand-over" && { from: arrow.handOver.from.name, to: arrow.handOver.to.name, unverified: arrow.handOver.unverified }),
      mapGaps: map.gaps.map((gap) => ({ from: gap.from.name, featureId: gap.featureId })),
      diagram: diagram.arrows.filter((arrow) => arrow.kind === "hand-over"),
    };
  }

  describe("the move", () => {
    it("shows what it will move and what it cannot place, and writes nothing until it is confirmed", async () => {
      const { web, api, pay, logIn, session, workspace } = await shop();
      const before = await mapText(web.wikiDir);

      const plan = await planHandOverMove(workspace);

      expect(plan.problem).toBeNull();
      expect(plan.moves).toEqual([
        {
          member: expect.any(String),
          from: { projectId: web.projectId, featureId: logIn.featureId, name: "Log in", memberName: "web" },
          to: { projectId: api.projectId, featureId: session.featureId, name: "Issue a session", memberName: "api" },
          unverified: true,
        },
      ]);
      expect(plan.unplaced).toEqual([
        expect.objectContaining({
          // Not a member here, so named as its own registered checkout names it.
          to: expect.objectContaining({ projectId: pay.projectId, memberName: "pay", name: "Take a payment" }),
          reason: `No Workspace on this machine holds both web and pay (project ${pay.projectId}). It stays in web's Feature map.`,
        }),
      ]);
      expect(await exists(workspaceMapPath(workspace.location!))).toBe(false);
      expect(await mapText(web.wikiDir)).toBe(before);
    });

    it("names the other Workspace that could place one, so the person picks where it is kept", async () => {
      const { web, pay, workspace } = await shop();
      await createWorkspace({ name: "Payments", members: [web.path, pay.path], location: join(scratch, "payments") });

      const plan = await planHandOverMove(workspace);

      expect(plan.unplaced.map((entry) => entry.reason)).toEqual([
        `This Workspace does not hold pay (project ${pay.projectId}). "Payments" holds both: move it from there.`,
      ]);
    });

    it("writes the Workspace's file, then takes the Hand-over out of the member's map, and every reader shows the same", async () => {
      const { web, api, pay, workspace } = await shop();
      const before = await readers(workspace, web, api);
      expect(before.mapArrows).toEqual([{ from: "Log in", to: "Issue a session", unverified: true }]);
      expect(Object.values(before.reachedFrom).flat()).toEqual([expect.objectContaining({ name: "Log in", projectName: "web" })]);

      const plan = await planHandOverMove(workspace);
      const moved = await moveHandOvers(workspace, plan.basis);

      expect(moved).toMatchObject({ moved: 1, left: [] });
      const file = JSON.parse(await readFile(workspaceMapPath(workspace.location!), "utf8"));
      expect(file).toMatchObject({ schemaVersion: 4, handOvers: [{ from: { projectId: web.projectId }, to: { projectId: api.projectId }, unverified: true }] });
      const webText = await mapText(web.wikiDir);
      expect(webText).not.toContain(api.projectId);
      // The one this Workspace cannot place stays where it is.
      expect(webText).toContain(pay.projectId);

      expect(await readers(workspace, web, api)).toEqual(before);
      const again = await planHandOverMove(workspace);
      expect(again.moves).toEqual([]);
      expect(again.unplaced).toHaveLength(1);
    });

    it("is refused, with nothing written, when a map changed since the person was shown it", async () => {
      const { web, workspace, logIn } = await shop();
      const plan = await planHandOverMove(workspace);
      await writeMap(web.wikiDir, testMap([{ ...logIn, name: "Sign in" }]));

      const refused = await moveHandOvers(workspace, plan.basis).then(
        () => null,
        (err: unknown) => err,
      );

      expect(refused).toBeInstanceOf(OperationError);
      expect((refused as OperationError).message).toContain("changed since the move was shown");
      expect(await exists(workspaceMapPath(workspace.location!))).toBe(false);
    });

    it("reads a move stopped between its two writes as one Hand-over, and finishes it when run again", async () => {
      const { web, api, logIn, session, workspace } = await shop();
      const before = await readers(workspace, web, api);
      // As if the Workspace's file was written and the member's map was not.
      const handOver = { from: { projectId: web.projectId, featureId: logIn.featureId }, to: { projectId: api.projectId, featureId: session.featureId }, unverified: true as const };
      await writeFile(workspaceMapPath(workspace.location!), serializeWorkspaceMap({ ...EMPTY_WORKSPACE_MAP, handOvers: [handOver] }));

      expect(await readers(workspace, web, api)).toEqual(before);

      const plan = await planHandOverMove(workspace);
      expect(plan.moves).toHaveLength(1);
      await moveHandOvers(workspace, plan.basis);
      expect(JSON.parse(await readFile(workspaceMapPath(workspace.location!), "utf8")).handOvers).toEqual([handOver]);
      expect(await mapText(web.wikiDir)).not.toContain(api.projectId);
      expect(await readers(workspace, web, api)).toEqual(before);
    });
  });

  describe("where the app writes a new one", () => {
    const entry = (to: { projectId: ProjectId; featureId: string }): CrossMemberHandOverWrite => ({
      at: "features[0].handsOverTo[0]",
      from: "01M7E2E000000000000000000A" as never,
      to: to as never,
      unverified: false,
    });

    it("picks the one Workspace that holds both projects, the one the run started from among several, and names why it cannot", async () => {
      const { web, api, pay, workspace } = await shop();
      const memberships = await readWorkspaceMemberships();
      expect(chooseWorkspace(memberships, web.projectId, api.projectId)).toEqual({ ok: true, workspace: expect.objectContaining({ id: workspace.id }) });
      expect(chooseWorkspace(memberships, web.projectId, pay.projectId)).toMatchObject({ ok: false, reason: expect.stringContaining("no Workspace on this machine holds both") });

      const second = await createWorkspace({ name: "Everything", members: [web.path, api.path, pay.path], location: join(scratch, "everything") });
      const both = await readWorkspaceMemberships();
      expect(chooseWorkspace(both, web.projectId, api.projectId)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('the Workspaces "Shop" and "Everything" both hold'),
      });
      expect(chooseWorkspace(both, web.projectId, api.projectId, second.id)).toEqual({ ok: true, workspace: expect.objectContaining({ id: second.id }) });
    });

    it("checks before the map is written, and stores in the Workspace's file after it", async () => {
      const { web, api, pay, session, payment, workspace } = await shop();
      const store = appHandOverStore({ projectId: web.projectId });

      expect(await store.check([entry({ projectId: api.projectId, featureId: session.featureId })])).toEqual([]);
      expect(await store.check([entry({ projectId: pay.projectId, featureId: payment.featureId })])).toEqual([
        expect.stringMatching(/^features\[0\]\.handsOverTo\[0\]: no Workspace on this machine holds both/),
      ]);
      expect(await appHandOverStore({ projectId: null }).check([entry({ projectId: api.projectId, featureId: session.featureId })])).toEqual([
        expect.stringContaining("has no Project id"),
      ]);

      await store.write([entry({ projectId: api.projectId, featureId: session.featureId })]);
      expect(JSON.parse(await readFile(workspaceMapPath(workspace.location!), "utf8")).handOvers).toEqual([
        { from: { projectId: web.projectId, featureId: "01M7E2E000000000000000000A" }, to: { projectId: api.projectId, featureId: session.featureId } },
      ]);
    });
  });
});
