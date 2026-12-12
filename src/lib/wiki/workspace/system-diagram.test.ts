import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, getProjectByPath } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { featureMapUrl, featureUrl } from "@/lib/wiki/placement/reader-url";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readSystemDiagram } from "./system-diagram";
import * as apiCalls from "./api-calls";
import * as packages from "./package-dependencies";

/**
 * A real registry in a scratch home and registered checkouts: `web` hands
 * over to `api` and depends on `api`'s package; `worker` has no wiki and
 * depends on `api` too.
 */
describe("readSystemDiagram", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-system-");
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

  async function checkout(name: string, opts: { wiki: boolean; manifest: object; files?: Record<string, string> }) {
    const path = join(scratch, "work", name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), JSON.stringify(opts.manifest));
    for (const [file, text] of Object.entries(opts.files ?? {})) {
      await mkdir(dirname(join(path, file)), { recursive: true });
      await writeFile(join(path, file), text);
    }
    await addProject({ path, name });
    let projectId: ProjectId | null = null;
    const wikiDir = join(path, WIKI_DIR);
    if (opts.wiki) {
      await mkdir(wikiDir, { recursive: true });
      const minted = await establishProjectId(wikiDir, { authority: "human", request: { kind: "init" } });
      if (minted.status !== "minted") throw new Error(minted.status);
      projectId = minted.id;
    }
    const project = (await getProjectByPath(path))!;
    const member: ResolvedMember = { identity: project.canonicalPath ?? path, project };
    return { path, wikiDir, projectId, member };
  }

  const writeMap = (wikiDir: string, map: FeatureMap) => writeFile(featureMapPath(wikiDir), serializeFeatureMap(map), "utf8");

  it("keeps shared ids independent of member order and never substitutes a twin for a missing bound map", async () => {
    const { bindProjectCheckout } = await import("./project-checkouts");
    const { readWorkspaceMap } = await import("./workspace-map-read");
    const { wikiPolicyPath } = await import("@/lib/wiki/store/layout");
    const web = await checkout("web", { wiki: true, manifest: { name: "web" } });
    const a = await checkout("alpha", { wiki: true, manifest: { name: "alpha" } });
    const b = await checkout("beta", { wiki: true, manifest: { name: "beta" } });
    await writeFile(wikiPolicyPath(b.wikiDir), JSON.stringify({ project: { id: a.projectId } }));
    const pay = testFeature("Pay on beta");
    const start = testFeature("Start");
    start.handsOverTo = [{ projectId: a.projectId!, featureId: pay.featureId }];
    await writeMap(web.wikiDir, testMap([start]));
    await writeMap(b.wikiDir, testMap([pay]));
    const members = [web.member, b.member, a.member];
    const place = { member: a.projectId!, feature: pay.featureId };
    const read = async () => {
      const map = await readWorkspaceMap(members, place, null);
      const system = await readSystemDiagram(members, null);
      return { map, system, arrow: system.arrows.find((item) => item.kind === "hand-over") };
    };
    const ambiguous = await read();
    expect(ambiguous.map.selection).toBeNull();
    expect(ambiguous.arrow).toBeUndefined();
    expect(ambiguous.system.members[1]!.note).toMatch(/several|ambiguous/i);
    await bindProjectCheckout(a.projectId!, a.path);
    const missing = await read();
    expect(missing.map.selection).toBeNull();
    expect(missing.map.gaps[0]?.reason).toMatch(/no Feature map/);
    expect(missing.arrow?.to).toBe(a.member.identity);
    expect(missing.arrow?.handOvers[0]?.to.url).toBeNull();
    await writeMap(a.wikiDir, testMap([{ ...pay, name: "Pay on alpha" }]));
    const alpha = await read();
    expect(alpha.map.selection?.memberIdentity).toBe(a.member.identity);
    expect(alpha.arrow?.handOvers[0]?.to.name).toBe("Pay on alpha");
    await bindProjectCheckout(a.projectId!, b.path);
    const beta = await read();
    expect(beta.map.selection?.memberIdentity).toBe(b.member.identity);
    expect(beta.arrow?.handOvers[0]?.to.name).toBe("Pay on beta");
    expect(beta.arrow?.handOvers[0]?.to.url).not.toEqual(alpha.arrow?.handOvers[0]?.to.url);
    expect(beta.system.members[2]?.mapUrl).toBeNull();
  });

  it("audit: the diagram and member cards never offer another checkout's link", async () => {
    const { bindProjectCheckout } = await import("./project-checkouts");
    const { readMemberCards } = await import("./member-cards");
    const { resolveReaderScope } = await import("./reader-scope");
    const { wikiPolicyPath } = await import("@/lib/wiki/store/layout");
    const a = await checkout("alpha", { wiki: true, manifest: { name: "alpha" } });
    const b = await checkout("beta", { wiki: true, manifest: { name: "beta" } });
    await writeFile(wikiPolicyPath(b.wikiDir), JSON.stringify({ project: { id: a.projectId } }));
    await writeMap(a.wikiDir, testMap([testFeature("Pay on alpha")]));
    await writeMap(b.wikiDir, testMap([testFeature("Pay on beta")]));
    await bindProjectCheckout(a.projectId!, a.path);
    const members = [a.member, b.member];
    const cards = await readMemberCards(members);
    const diagram = await readSystemDiagram(members, null);
    expect(cards[1]!.wikiUrl).toBeNull();
    expect(await resolveReaderScope(a.projectId!)).toMatchObject({ kind: "served", target: { cwd: a.path } });
    expect(diagram.members[1]!.mapUrl).toBeNull();
  });

  it("audit: both diagrams choose the same Hand-over target with a shared Project id", async () => {
    const { bindProjectCheckout } = await import("./project-checkouts");
    const { readMapMember } = await import("./map-members");
    const { workspaceMapModel } = await import("./workspace-map");
    const { wikiPolicyPath } = await import("@/lib/wiki/store/layout");
    const web = await checkout("web", { wiki: true, manifest: { name: "web" } });
    const a = await checkout("alpha", { wiki: true, manifest: { name: "alpha" } });
    const b = await checkout("beta", { wiki: true, manifest: { name: "beta" } });
    await writeFile(wikiPolicyPath(b.wikiDir), JSON.stringify({ project: { id: a.projectId } }));
    await bindProjectCheckout(a.projectId!, a.path);
    const pay = testFeature("Pay on alpha");
    const start = testFeature("Check out");
    start.handsOverTo = [{ projectId: a.projectId!, featureId: pay.featureId }];
    await writeMap(web.wikiDir, testMap([start]));
    await writeMap(a.wikiDir, testMap([pay]));
    await writeMap(b.wikiDir, testMap([{ ...pay, name: "Pay on beta" }]));
    const members = [web.member, a.member, b.member];
    const map = workspaceMapModel(await Promise.all(members.map(readMapMember)));
    const diagram = await readSystemDiagram(members, null);
    const arrow = diagram.arrows.find(item => item.kind === "hand-over");
    expect(arrow?.kind === "hand-over" && arrow.handOvers[0]!.to.name).toBe(map.handOvers[0]!.to.name);
  });

  it("draws each member, a hand-over arrow, a package arrow and an API call arrow, each with its evidence", async () => {
    const api = await checkout("api", {
      wiki: true,
      manifest: { name: "@shop/api-client" },
      files: { "src/app/api/orders/[id]/route.ts": "export async function GET() {}\n" },
    });
    const web = await checkout("web", {
      wiki: true,
      manifest: { name: "web", dependencies: { "@shop/api-client": "^1.2.0" } },
      files: { "src/orders.ts": "export const order = (id: string) => fetch(`/api/orders/${id}`);\n" },
    });
    const worker = await checkout("worker", { wiki: false, manifest: { name: "worker", dependencies: { "@shop/api-client": "workspace:*" } } });
    const session = testFeature("Issue a session");
    const refund = testFeature("Refund an order");
    await writeMap(api.wikiDir, testMap([session, refund]));
    const logIn = testFeature("Log in");
    logIn.handsOverTo = [
      { projectId: api.projectId!, featureId: session.featureId },
      { projectId: api.projectId!, featureId: refund.featureId, unverified: true },
    ];
    await writeMap(web.wikiDir, testMap([logIn]));

    const location = join(scratch, "saved");
    await mkdir(location, { recursive: true });
    await writeFile(
      join(location, "workspace-map.json"),
      JSON.stringify({ schemaVersion: 1, externals: [{ key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "" }] }),
    );

    const diagram = await readSystemDiagram([web.member, api.member, worker.member], location);

    // Counted, not drawn: an External is a box of the Workspace Feature map.
    expect(diagram.externals).toEqual({ count: 1, problem: null });

    expect(diagram.members.map((m) => [m.name, m.features, m.gap])).toEqual([
      ["web", 1, false],
      ["api", 2, false],
      ["worker", null, false],
    ]);
    expect(diagram.members[1]!.mapUrl).toContain(`${featureMapUrl(api.projectId!)}?checkout=`);
    expect(diagram.members[2]!.mapUrl).toBeNull();

    const [handOver, ...rest] = diagram.arrows;
    const packages = rest.filter((arrow) => arrow.kind === "package");
    expect(handOver).toMatchObject({ kind: "hand-over", from: web.member.identity, to: api.member.identity });
    if (handOver!.kind !== "hand-over") throw new Error("not a hand-over");
    expect(handOver.handOvers.map((h) => [h.from.name, h.to.name, h.unverified])).toEqual([
      ["Log in", "Issue a session", false],
      ["Log in", "Refund an order", true],
    ]);
    expect(handOver.handOvers[0]!.to.url).toContain(`${featureUrl(api.projectId!, session)}?checkout=`);
    expect(handOver.handOvers[0]!.to.place).toEqual({ member: api.projectId, feature: session.featureId });
    expect(diagram.labels[handOver.id]).toBe("Issue a session +1");

    expect(packages.map((arrow) => [arrow.kind, arrow.from, arrow.to])).toEqual([
      ["package", web.member.identity, api.member.identity],
      ["package", worker.member.identity, api.member.identity],
    ]);
    expect(diagram.labels[packages[0]!.id]).toBe("@shop/api-client");

    const calls = rest.filter((arrow) => arrow.kind === "api");
    expect(calls.map((arrow) => [arrow.from, arrow.to])).toEqual([[web.member.identity, api.member.identity]]);
    if (calls[0]!.kind !== "api") throw new Error("not an API call");
    expect(calls[0]!.certainty).toBe("certain");
    expect(calls[0]!.evidence[0]).toMatchObject({ call: { file: "src/orders.ts", line: 1 }, route: { method: "GET" } });
    expect(diagram.labels[calls[0]!.id]).toBe("GET /api/orders/:id");
    for (const arrow of diagram.arrows) expect(diagram.layout.arrows[arrow.id]!.points.length).toBeGreaterThanOrEqual(2);
  });

  it("still draws a member that cannot be read, as a named gap with no arrow", async () => {
    const api = await checkout("api", { wiki: true, manifest: { name: "lib" } });
    await writeMap(api.wikiDir, testMap([testFeature("Serve")]));
    const gone: ResolvedMember = { identity: join(scratch, "work", "gone"), project: null };

    const http = vi.spyOn(apiCalls, "readApiCalls");
    const manifests = vi.spyOn(packages, "readPackageDependencies");
    let diagram;
    try {
      diagram = await readSystemDiagram([api.member, gone], null);
      expect(http).not.toHaveBeenCalled();
      expect(manifests).not.toHaveBeenCalled();
    } finally {
      http.mockRestore();
      manifests.mockRestore();
    }

    expect(diagram.members[1]).toMatchObject({ name: "gone", gap: true, features: null, mapUrl: null });
    expect(diagram.members[1]!.note).toContain("No longer a registered project");
    expect(diagram.arrows).toEqual([]);
    expect(Object.keys(diagram.layout.boxes)).toHaveLength(2);
  });
});
