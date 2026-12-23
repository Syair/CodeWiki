import { describe, expect, it } from "vitest";
import type { Agent, AgentResult } from "@/lib/agents/agent";
import { emptyBucket } from "@/lib/agents/token-usage";
import { OperationError } from "@/lib/outcome";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { checkConnection } from "@/lib/wiki/workspace/connection-check";
import type { MapMember } from "@/lib/wiki/workspace/workspace-map";
import { EMPTY_WORKSPACE_MAP } from "@/lib/wiki/workspace/workspace-map-file";
import { applyLinks, executeLinking, type LinkingDeps, type LinkingReading } from "./linking-run";
import type { IndexedInterface, ProposedLink } from "./linking-prompt";

const projectA = newFeatureId() as string as ProjectId;
const projectB = newFeatureId() as string as ProjectId;
const orders = newFeatureId();
const billing = newFeatureId();
const capture = { capturedAt: "2026-01-01T00:00:00.000Z" } as never;

function scriptedAgent(respond: (prompt: string, opts: { cwd: string }) => string): Agent & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    id: "fake", version: "1", model: null, effort: null, toolChannel: null, prompts,
    async invoke(prompt, opts): Promise<AgentResult> {
      prompts.push(prompt);
      return { stdout: respond(prompt, opts), stderr: "", code: 0 };
    },
  };
}

const source = (projectId: ProjectId, name: string, featureId: typeof orders, cwd: string): LinkingReading => ({
  name,
  source: { projectId, name, cwd, features: [{ featureId, name: `${name} feature`, userGoal: "g", evidence: [{ reference: { kind: "file", path: "a.ts" }, capture }] }] },
});

function harness(readings: LinkingReading[]) {
  const writes: Parameters<LinkingDeps["write"]>[0][] = [];
  const deps: LinkingDeps = {
    readMembers: async () => readings,
    readExisting: async () => ({ externals: [], connections: [] }),
    write: async (proposal) => {
      writes.push(proposal);
      return { externals: proposal.externals.length, connections: proposal.links.length, skipped: [] };
    },
  };
  const snapshot = { step: "inventory", members: [], usage: emptyBucket(), result: null } as never as {
    step: string; members: { name: string; status: string; interfaces: number; reason: string | null }[];
    usage: ReturnType<typeof emptyBucket>; result: { connections: number; proposed: number } | null;
  };
  const ctx = { signal: new AbortController().signal, update: (mutate: (s: never) => void) => mutate(snapshot as never) };
  return { deps, writes, snapshot, ctx };
}

const inventory = (kind: string, path: string, featureId: string) =>
  JSON.stringify({ interfaces: [{ kind, channel: "order.created", system: "kafka", path, symbol: "", startLine: 1, endLine: 2, featureIds: [featureId], note: "" }] });

describe("a Workspace linking run", () => {
  it("inventories each member in its own checkout, then joins them without code access", async () => {
    const { deps, writes, snapshot, ctx } = harness([
      source(projectA, "shop", orders, "/co/shop"),
      source(projectB, "billing", billing, "/co/billing"),
      { name: "docs", source: null, reason: "It has no Feature map yet." },
    ]);
    const cwds: string[] = [];
    const agent = scriptedAgent((prompt, opts) => {
      cwds.push(opts.cwd);
      if (prompt.startsWith('You are reading the repository of "shop"')) return inventory("publish", "src/orders.ts", orders);
      if (prompt.startsWith('You are reading the repository of "billing"')) return inventory("consume", "src/charge.ts", billing);
      return JSON.stringify({
        externals: [{ key: "kafka:order.created", kind: "queue", name: "order.created", note: "" }],
        connections: [
          { from: { kind: "feature", projectId: projectA, featureId: orders, key: "" }, to: { kind: "external", projectId: "", featureId: "", key: "kafka:order.created" }, verb: "publishes-to", note: "", interfaceIds: ["m1-1"] },
          { from: { kind: "feature", projectId: projectB, featureId: billing, key: "" }, to: { kind: "external", projectId: "", featureId: "", key: "kafka:order.created" }, verb: "consumes-from", note: "", interfaceIds: ["m2-1"] },
        ],
      });
    });
    await executeLinking({ agent, deps }, ctx as never);
    expect(cwds).toEqual(["/co/shop", "/co/billing", "/co/shop"]);
    expect(snapshot.members.map((m) => m.status)).toEqual(["done", "done", "skipped"]);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.links.map((link) => link.citations[0]!.path)).toEqual(["src/orders.ts", "src/charge.ts"]);
    expect(snapshot.result).toMatchObject({ connections: 2, proposed: 2 });
    expect(snapshot.usage.calls).toBe(3);
  });

  it("names a member whose inventory fails and links nothing with one side left", async () => {
    const { deps, writes, snapshot, ctx } = harness([
      source(projectA, "shop", orders, "/co/shop"),
      source(projectB, "billing", billing, "/co/billing"),
    ]);
    const agent = scriptedAgent((prompt) => (prompt.startsWith('You are reading the repository of "shop"') ? inventory("publish", "a.ts", orders) : "no json here"));
    await executeLinking({ agent, deps }, ctx as never);
    expect(snapshot.members[1]).toMatchObject({ status: "failed" });
    expect(writes).toEqual([]);
    expect(snapshot.result).toMatchObject({ connections: 0, proposed: 0 });
  });

  it("skips both members that share a Project id", async () => {
    const { deps, snapshot, ctx } = harness([source(projectA, "one", orders, "/a"), source(projectA, "two", billing, "/b")]);
    const agent = scriptedAgent(() => "{}");
    await executeLinking({ agent, deps }, ctx as never);
    expect(agent.prompts).toEqual([]);
    expect(snapshot.members.map((m) => m.status)).toEqual(["skipped", "skipped"]);
  });
});

describe("writing what the join proposed", () => {
  const members: MapMember[] = [
    { identity: "a", name: "shop", projectId: projectA, map: { features: [{ featureId: orders, name: "Place an order" }] } as never, note: null },
    { identity: "b", name: "billing", projectId: projectB, map: { features: [{ featureId: billing, name: "Charge" }] } as never, note: null },
  ];
  const cite = (projectId: ProjectId, path: string): IndexedInterface => ({
    kind: "publish", channel: "c", system: "", path, symbol: "fn", startLine: 1, endLine: 4, featureIds: [], note: "", id: path, projectId,
  });
  const link = (over: Partial<ProposedLink>): ProposedLink => ({
    from: { kind: "feature", projectId: projectA, featureId: orders },
    to: { kind: "external", key: "kafka:orders" },
    verb: "publishes-to",
    note: "",
    citations: [cite(projectA, "src/orders.ts")],
    ...over,
  });
  const passing: typeof checkConnection = async (input) => ({
    from: input.from, to: input.to, verb: input.verb, note: input.note ?? "", evidence: [],
  }) as never;

  it("marks every entry unverified and leaves out an External nothing reaches", async () => {
    const { file, result } = await applyLinks(
      EMPTY_WORKSPACE_MAP,
      {
        externals: [
          { key: "kafka:orders", kind: "queue", name: "orders", note: "" },
          { key: "postgres:unused", kind: "service", name: "unused", note: "" },
        ],
        links: [link({})],
      },
      members,
      passing,
    );
    expect(file.externals.map((e) => [e.key, e.unverified])).toEqual([["kafka:orders", true]]);
    expect(file.connections.map((c) => c.unverified)).toEqual([true]);
    expect(result).toMatchObject({ externals: 1, connections: 1, skipped: [] });
  });

  it("tries a citation at its lines and then its file before skipping the link", async () => {
    const kinds: string[] = [];
    const symbolsFail: typeof checkConnection = async (input, context) => {
      const kind = (input.evidence[0]!.reference as { kind: string }).kind;
      kinds.push(kind);
      if (kind === "symbol") throw new OperationError("bad-request", "No symbol fn in src/orders.ts.");
      return passing(input, context);
    };
    const kept = await applyLinks(EMPTY_WORKSPACE_MAP, { externals: [{ key: "kafka:orders", kind: "queue", name: "o", note: "" }], links: [link({})] }, members, symbolsFail);
    expect(kinds).toEqual(["symbol", "lines"]);
    expect(kept.result.connections).toBe(1);

    const neverPasses: typeof checkConnection = async () => {
      throw new OperationError("bad-request", "src/gone.ts is not in the checkout.");
    };
    const skipped = await applyLinks(EMPTY_WORKSPACE_MAP, { externals: [{ key: "kafka:orders", kind: "queue", name: "o", note: "" }], links: [link({})] }, members, neverPasses);
    expect(skipped.result).toMatchObject({ connections: 0, externals: 0 });
    expect(skipped.result.skipped).toEqual([{ label: "Place an order (shop) publishes-to kafka:orders", reason: "src/gone.ts is not in the checkout." }]);
    expect(skipped.file.externals).toEqual([]);
  });

  it("keeps a Connection the file already holds as it is", async () => {
    const first = await applyLinks(EMPTY_WORKSPACE_MAP, { externals: [{ key: "kafka:orders", kind: "queue", name: "o", note: "" }], links: [link({})] }, members, passing);
    const again = await applyLinks(first.file, { externals: [], links: [link({})] }, members, passing);
    expect(again.file.connections).toHaveLength(1);
    expect(again.result.skipped[0]!.reason).toContain("already has that Connection");
  });
});
