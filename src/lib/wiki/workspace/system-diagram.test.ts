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
    expect(diagram.members[1]!.mapUrl).toBe(featureMapUrl(api.projectId!));
    expect(diagram.members[2]!.mapUrl).toBeNull();

    const [handOver, ...rest] = diagram.arrows;
    const packages = rest.filter((arrow) => arrow.kind === "package");
    expect(handOver).toMatchObject({ kind: "hand-over", from: web.member.identity, to: api.member.identity });
    if (handOver!.kind !== "hand-over") throw new Error("not a hand-over");
    expect(handOver.handOvers.map((h) => [h.from.name, h.to.name, h.unverified])).toEqual([
      ["Log in", "Issue a session", false],
      ["Log in", "Refund an order", true],
    ]);
    expect(handOver.handOvers[0]!.to.url).toBe(featureUrl(api.projectId!, session));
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
