import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureMapEvidence, type SourceSnapshotReading } from "@/lib/drift/map-evidence";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { testFeature, testMap } from "@/test/feature-map";
import { fixedPlacement } from "@/test/fixed-placement";
import { scratchDir } from "@/test/scratch-dir";
import { judgeConnections } from "./connection-drift";
import { connectionEvidenceState, isDrifted } from "./connection-drift-model";
import type { MapMember } from "./workspace-map";
import type { Connection, ConnectionEvidence, ConnectionId } from "./workspace-map-file";

// Judging is deterministic: a spawned Agent would fail the test that checks none ran.
vi.mock("@/lib/agents/invoke", async (actual) => ({
  ...(await actual<typeof import("@/lib/agents/invoke")>()),
  invokeAgent: vi.fn(() => {
    throw new Error("The Connection drift check must not invoke an Agent.");
  }),
}));

const COMMIT = "0123456789ab";
const READING: SourceSnapshotReading = { commit: COMMIT, head: `${COMMIT}${"0".repeat(28)}`, cleanliness: null };
const NOW = new Date("2026-12-04T09:00:00.000Z");

const PUBLISH = "export function publishOrder(id: string) {\n  return id;\n}\n\nexport function cancelOrder() {}\n";
const CONSUME = "export function consumeOrder(id: string) {\n  return id.length;\n}\n";

const id = <T extends string>() => newFeatureId() as string as T;

describe("Drift on Connection evidence, per member checkout", () => {
  let work: string;
  let web: string;
  let api: string;
  let W: ProjectId;
  let A: ProjectId;
  let members: MapMember[];
  let opened: string[];
  const placement = fixedPlacement();
  const openPlacement = async (target: WikiTarget) => {
    opened.push(target.cwd);
    return placement;
  };

  beforeEach(async () => {
    work = await scratchDir("connection-drift-");
    web = join(work, "web");
    api = join(work, "api");
    await mkdir(join(web, "src"), { recursive: true });
    await mkdir(join(api, "src"), { recursive: true });
    await writeFile(join(web, "src", "publish.ts"), PUBLISH, "utf8");
    await writeFile(join(api, "src", "consume.ts"), CONSUME, "utf8");
    [W, A] = [id<ProjectId>(), id<ProjectId>()];
    const member = (name: string, cwd: string, projectId: ProjectId): MapMember => ({
      identity: cwd,
      name,
      projectId,
      note: null,
      map: testMap([testFeature(`${name} feature`)]),
      cwd,
      wikiDir: join(cwd, ".codewiki"),
    });
    members = [member("web", web, W), member("api", api, A)];
    opened = [];
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  async function cite(projectId: ProjectId, cwd: string, reference: ReferenceAnchor): Promise<ConnectionEvidence> {
    const result = await captureMapEvidence(cwd, reference, READING, NOW);
    if (!result.ok) throw new Error(result.refusal.message);
    return { projectId, reference, capture: result.capture };
  }

  function connection(evidence: ConnectionEvidence[]): Connection {
    return {
      connectionId: id<ConnectionId>(),
      from: { kind: "external", key: "n8n:order-sync" },
      to: { kind: "external", key: "stripe" },
      verb: "triggers",
      note: "",
      evidence,
    };
  }

  const publishOrder = () => cite(W, web, { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" });
  const consumeOrder = () => cite(A, api, { kind: "symbol", path: "src/consume.ts", symbol: "consumeOrder" });

  it("reads Fresh while every member's cited code matches its capture, reading each checkout once for every Connection", async () => {
    const both = connection([await publishOrder(), await consumeOrder()]);
    const again = connection([await publishOrder(), await cite(A, api, { kind: "file", path: "src/consume.ts" })]);
    const verdicts = await judgeConnections([both, again], members, { openPlacement });

    expect(verdicts[both.connectionId]).toMatchObject({ state: "fresh", evidence: [{ status: "fresh" }, { status: "fresh" }] });
    expect(verdicts[again.connectionId]!.state).toBe("fresh");
    // Grouped by member: two members, two checkouts read, whatever the number of Connections or citations.
    expect(opened.sort()).toEqual([api, web].sort());
  });

  it("marks a Connection Stale when a cited symbol changes in one member, naming that citation", async () => {
    const both = connection([await publishOrder(), await consumeOrder()]);
    const other = connection([await consumeOrder()]);
    await writeFile(join(web, "src", "publish.ts"), PUBLISH.replace("return id;", "return id.trim();"), "utf8");

    const verdicts = await judgeConnections([both, other], members, { openPlacement });
    const verdict = verdicts[both.connectionId]!;
    expect(verdict.state).toBe("stale");
    expect(isDrifted(verdict.state)).toBe(true);
    expect(verdict.evidence).toEqual([
      expect.objectContaining({
        projectId: W,
        reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" },
        status: "stale",
        reason: `Changed since it was captured at commit ${COMMIT}.`,
      }),
      expect.objectContaining({ projectId: A, status: "fresh" }),
    ]);
    // A Connection that cites only the other member's code is not touched.
    expect(verdicts[other.connectionId]!.state).toBe("fresh");
  });

  it.each<[string, () => Promise<ConnectionEvidence>, () => Promise<void>]>([
    ["its file is removed", () => consumeOrder(), () => rm(join(api, "src", "consume.ts"))],
    [
      "its symbol is removed",
      () => cite(W, web, { kind: "symbol", path: "src/publish.ts", symbol: "cancelOrder" }),
      () => writeFile(join(web, "src", "publish.ts"), PUBLISH.replace("export function cancelOrder() {}\n", ""), "utf8"),
    ],
  ])("reads Broken evidence when %s", async (_name, citation, change) => {
    const broken = connection([await citation()]);
    await change();
    const verdict = (await judgeConnections([broken], members, { openPlacement }))[broken.connectionId]!;
    expect(verdict.state).toBe("broken");
    expect(verdict.evidence[0]!.status).toBe("broken");
  });

  it("names a citation whose member is not registered here as a gap, never drift, and checks the rest", async () => {
    const stranger = id<ProjectId>();
    const citation = { ...(await publishOrder()), projectId: stranger };
    const onlyGap = connection([citation]);
    const mixed = connection([citation, await consumeOrder()]);
    // Even with the code changed in a checkout of the same name, a member this Workspace cannot read is not compared.
    await writeFile(join(web, "src", "publish.ts"), "export const nothing = 0;\n", "utf8");

    const verdicts = await judgeConnections([onlyGap, mixed], members, { openPlacement });
    expect(verdicts[onlyGap.connectionId]!.state).toBe("gap");
    expect(verdicts[onlyGap.connectionId]!.evidence[0]).toMatchObject({ projectId: stranger, status: "gap" });
    expect(verdicts[onlyGap.connectionId]!.evidence[0]!.reason).toContain(`Project id ${stranger}`);
    // Fresh beside a gap is not Fresh: one citation was not compared.
    expect(verdicts[mixed.connectionId]!.state).toBe("unknown");
    expect(isDrifted(verdicts[mixed.connectionId]!.state)).toBe(false);
    expect(opened).toEqual([api]);
  });

  it("judges only the identified owner even without a map, and reports ambiguity without reading either copy", async () => {
    const link = connection([await publishOrder()]);
    const other = { ...members[1]!, projectId: W };
    const owner = { ...members[0]!, map: null, note: "No map." };
    const uncertain = await judgeConnections([link], [other, owner], { openPlacement });
    expect(uncertain[link.connectionId]?.state).toBe("gap");
    expect(opened).toEqual([]);
    const bound = await judgeConnections([link], [other, { ...owner, checkout: "chosen" }], { openPlacement });
    expect(bound[link.connectionId]?.state).toBe("fresh");
    expect(opened).toEqual([web]);
  });

  it("names a member whose checkout cannot be read as a gap, never drift", async () => {
    const citation = await publishOrder();
    await writeFile(join(web, "src", "publish.ts"), "export const nothing = 0;\n", "utf8");
    const gone: MapMember[] = [{ ...members[0]!, cwd: null, wikiDir: null, note: "Source root not found." }, members[1]!];
    const failing = async (target: WikiTarget) => {
      if (target.cwd === web) throw new Error("EACCES");
      return placement;
    };

    const [first, second] = [connection([citation]), connection([citation])];
    const noCheckout = (await judgeConnections([first], gone, { openPlacement }))[first.connectionId]!;
    expect(noCheckout).toMatchObject({ state: "gap", evidence: [{ status: "gap" }] });
    expect(noCheckout.evidence[0]!.reason).toBe("web's checkout cannot be read: Source root not found. The citation is not checked.");

    const unreadable = (await judgeConnections([second], members, { openPlacement: failing }))[second.connectionId]!;
    expect(unreadable).toMatchObject({ state: "gap", evidence: [{ status: "gap" }] });
    expect(unreadable.evidence[0]!.reason).toContain("EACCES");
  });

  it("reports an uncaptured citation as such, and a Connection that cites no code as having nothing to drift", async () => {
    const uncaptured = connection([
      { projectId: W, reference: { kind: "file", path: "src/publish.ts" }, capture: { state: "uncaptured", reason: "Written by the CLI." } },
    ]);
    const noteOnly = connection([]);
    const verdicts = await judgeConnections([uncaptured, noteOnly], members, { openPlacement });
    expect(verdicts[uncaptured.connectionId]).toMatchObject({
      state: "uncaptured",
      evidence: [{ status: "uncaptured", reason: "Written by the CLI." }],
    });
    expect(verdicts[noteOnly.connectionId]).toEqual({ state: "none", evidence: [] });
  });
});

describe("connectionEvidenceState", () => {
  it("is the worst citation judged, never Drift for a gap, and nothing for no evidence", () => {
    expect(connectionEvidenceState([])).toBe("none");
    expect(connectionEvidenceState([{ status: "gap" }, { status: "gap" }])).toBe("gap");
    expect(connectionEvidenceState([{ status: "fresh" }, { status: "gap" }])).toBe("unknown");
    expect(connectionEvidenceState([{ status: "stale" }, { status: "gap" }])).toBe("stale");
    expect(connectionEvidenceState([{ status: "stale" }, { status: "broken" }])).toBe("broken");
    expect(connectionEvidenceState([{ status: "uncaptured" }])).toBe("uncaptured");
    expect(connectionEvidenceState([{ status: "fresh" }, { status: "uncaptured" }])).toBe("unknown");
  });
});
