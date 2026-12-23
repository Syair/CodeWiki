import { describe, expect, it } from "vitest";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import {
  anchorOf,
  buildInventoryPrompt,
  buildJoinPrompt,
  checkJoin,
  inventoryErrors,
  type IndexedInterface,
  type InventoryEntry,
  type Join,
  type LinkingMember,
} from "./linking-prompt";

const projectA = newFeatureId() as string as ProjectId;
const projectB = newFeatureId() as string as ProjectId;
const orders = newFeatureId();
const billing = newFeatureId();
const capture = { capturedAt: "2026-01-01T00:00:00.000Z" } as never;

const members: LinkingMember[] = [
  { projectId: projectA, name: "shop", features: [{ featureId: orders, name: "Place an order", userGoal: "Buy", evidence: [{ reference: { kind: "file", path: "src/orders.ts" }, capture }] }] },
  { projectId: projectB, name: "billing", features: [{ featureId: billing, name: "Charge a card", userGoal: "Pay", evidence: [{ reference: { kind: "file", path: "src/charge.ts" }, capture }] }] },
];

const entry = (over: Partial<InventoryEntry> = {}): InventoryEntry => ({
  kind: "publish", channel: "order.created", system: "kafka", path: "src/orders.ts", symbol: "placeOrder",
  startLine: 3, endLine: 9, featureIds: [], note: "", ...over,
});

const interfaces: IndexedInterface[] = [
  { ...entry({ featureIds: [orders] }), id: "m1-1", projectId: projectA },
  { ...entry({ kind: "consume", path: "src/charge.ts", symbol: "onOrder", featureIds: [billing] }), id: "m2-1", projectId: projectB },
];

const feature = (projectId: ProjectId, featureId: string) => ({ kind: "feature" as const, projectId, featureId, key: "" });
const external = (key: string) => ({ kind: "external" as const, projectId: "", featureId: "", key });
const existing = { externals: [], connections: [] };

describe("the inventory turn", () => {
  it("shows the member's Features as data and folds refused answers back in", () => {
    const prompt = buildInventoryPrompt({ member: members[0]!, validationErrors: ["interfaces.0: bad"] });
    expect(prompt).toContain(orders);
    expect(prompt).toContain("src/orders.ts");
    expect(prompt).toContain("interfaces.0: bad");
  });

  it("refuses a Feature id the member does not hold and lines that run backwards", () => {
    const errors = inventoryErrors({ interfaces: [entry({ featureIds: [billing], startLine: 9, endLine: 3 })] }, members[0]!);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("is not one of this project's Feature ids");
    expect(inventoryErrors({ interfaces: [entry({ featureIds: [orders] })] }, members[0]!)).toEqual([]);
  });
});

describe("the join turn", () => {
  it("lists each member's interfaces by id under it", () => {
    const prompt = buildJoinPrompt({ members, interfaces, existing, validationErrors: [] });
    expect(prompt).toContain("m1-1");
    expect(prompt).toContain("m2-1");
  });

  it("accepts a queue linked through one External, citing both sides", () => {
    const join: Join = {
      externals: [{ key: "kafka:order.created", kind: "queue", name: "order.created", note: "" }],
      connections: [
        { from: feature(projectA, orders), to: external("kafka:order.created"), verb: "publishes-to", note: "Emits on checkout.", interfaceIds: ["m1-1"] },
        { from: feature(projectB, billing), to: external("kafka:order.created"), verb: "consumes-from", note: "", interfaceIds: ["m2-1"] },
      ],
    };
    const checked = checkJoin(join, { members, interfaces, existing });
    expect("value" in checked && checked.value.links.map((link) => link.citations[0]!.id)).toEqual(["m1-1", "m2-1"]);
    expect("value" in checked && checked.value.externals).toHaveLength(1);
  });

  it("refuses an invented Feature, External or interface id, and two Features of one member", () => {
    const join: Join = {
      externals: [],
      connections: [
        { from: feature(projectA, newFeatureId()), to: feature(projectB, billing), verb: "calls", note: "", interfaceIds: [] },
        { from: feature(projectA, orders), to: external("nowhere"), verb: "publishes-to", note: "", interfaceIds: [] },
        { from: feature(projectA, orders), to: feature(projectB, billing), verb: "calls", note: "", interfaceIds: ["m9-9"] },
        { from: feature(projectA, orders), to: feature(projectA, orders), verb: "calls", note: "", interfaceIds: [] },
      ],
    };
    const checked = checkJoin(join, { members, interfaces, existing });
    expect("errors" in checked && checked.errors).toHaveLength(4);
  });

  it("drops a Connection the Workspace holds and reuses a held External as it is", () => {
    const held = {
      externals: [{ key: "kafka:order.created", kind: "queue" as const, name: "Orders topic" }],
      connections: [{ from: { kind: "feature" as const, projectId: projectA, featureId: orders }, to: { kind: "external" as const, key: "kafka:order.created" }, verb: "publishes-to" as const }],
    };
    const join: Join = {
      externals: [{ key: "kafka:order.created", kind: "service", name: "renamed", note: "" }],
      connections: [
        { from: feature(projectA, orders), to: external("kafka:order.created"), verb: "publishes-to", note: "", interfaceIds: [] },
        { from: feature(projectB, billing), to: external("kafka:order.created"), verb: "consumes-from", note: "", interfaceIds: [] },
      ],
    };
    const checked = checkJoin(join, { members, interfaces, existing: held });
    expect("value" in checked && checked.value.externals).toEqual([]);
    expect("value" in checked && checked.value.links.map((link) => link.verb)).toEqual(["consumes-from"]);
  });
});

describe("a citation's Reference", () => {
  it("is its symbol, then its lines, then its file", () => {
    expect(anchorOf(entry(), 0)).toEqual({ kind: "symbol", path: "src/orders.ts", symbol: "placeOrder" });
    expect(anchorOf(entry(), 1)).toEqual({ kind: "lines", path: "src/orders.ts", lines: [3, 9] });
    expect(anchorOf(entry({ path: "./src/orders.ts" }), 2)).toEqual({ kind: "file", path: "src/orders.ts" });
    expect(anchorOf(entry({ symbol: " " }), 0)).toBeNull();
    expect(anchorOf(entry({ startLine: 0, endLine: 0 }), 1)).toBeNull();
  });
});
