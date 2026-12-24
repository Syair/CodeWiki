import { describe, expect, it } from "vitest";
import { newFeatureId, type FeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import {
  connectionEndsProblem,
  EMPTY_WORKSPACE_MAP,
  handOverKey,
  ExternalKeySchema,
  MAX_EXTERNAL_KEY_CHARS,
  parseWorkspaceMap,
  serializeWorkspaceMap,
  WORKSPACE_MAP_SCHEMA_VERSION,
  type ConnectionEnd,
} from "./workspace-map-file";

const ORDER_SYNC = { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Pulls orders hourly." };
const file = (body: object) =>
  JSON.stringify({ schemaVersion: 5, externals: [ORDER_SYNC], connections: [], handOvers: [], ...body });

const [WEB, API] = [newFeatureId() as string as ProjectId, newFeatureId() as string as ProjectId];
const CHECKOUT = { kind: "feature", projectId: WEB, featureId: newFeatureId() } as const;
const FULFIL = { kind: "feature", projectId: API, featureId: newFeatureId() } as const;
const WORKFLOW = { kind: "external", key: ORDER_SYNC.key } as const;

/** A Hand-over from a Feature of WEB to one of API, in the file's shape. */
function handOver(body: object = {}) {
  return {
    from: { projectId: WEB, featureId: CHECKOUT.featureId },
    to: { projectId: API, featureId: FULFIL.featureId },
    ...body,
  } as { from: { projectId: ProjectId; featureId: FeatureId }; to: { projectId: ProjectId; featureId: FeatureId } };
}

/** A Connection as the app writes it, with one captured citation. */
function connection(body: object = {}) {
  return {
    connectionId: newFeatureId(),
    from: CHECKOUT,
    to: WORKFLOW,
    verb: "publishes-to",
    note: "On every order.",
    evidence: [
      {
        projectId: WEB,
        reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" },
        capture: {
          state: "captured",
          contentHash: "sha256:abc",
          snapshot: { commit: "0123456789ab", clean: true },
          capturedAt: "2026-12-01T10:00:00.000Z",
        },
      },
    ],
    ...body,
  };
}

describe("ExternalKeySchema", () => {
  it.each(["n8n:order-sync", "github-actions:deploy.yml", "stripe", "sqs:orders/v2", "npm:@shop/api", "0cron_nightly"])(
    "takes %s",
    (key) => {
      expect(ExternalKeySchema.safeParse(key).success).toBe(true);
    },
  );

  it.each([
    ["empty", ""],
    ["uppercase", "N8N:Order-sync"],
    ["whitespace inside", "n8n: order sync"],
    ["a leading space", " stripe"],
    ["a leading punctuation mark", ":stripe"],
    ["a character outside the rule", "stripe#1"],
    ["too long", "a".repeat(MAX_EXTERNAL_KEY_CHARS + 1)],
  ])("refuses a key that is %s", (_, key) => {
    expect(ExternalKeySchema.safeParse(key).success).toBe(false);
  });

  it("takes a key of exactly the longest length", () => {
    expect(ExternalKeySchema.safeParse("a".repeat(MAX_EXTERNAL_KEY_CHARS)).success).toBe(true);
  });
});

describe("parseWorkspaceMap", () => {
  it("reads a file of this version", () => {
    expect(parseWorkspaceMap(file({}))).toEqual({
      status: "ok",
      file: { schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION, externals: [ORDER_SYNC], connections: [], handOvers: [] },
    });
  });

  it("reads a version 1 file as holding no Connections", () => {
    expect(parseWorkspaceMap(JSON.stringify({ schemaVersion: 1, externals: [ORDER_SYNC] }))).toEqual({
      status: "ok",
      file: { schemaVersion: 5, externals: [ORDER_SYNC], connections: [], handOvers: [] },
    });
    // Its own rules still hold: a version 1 file never had a Connection to keep.
    expect(parseWorkspaceMap(JSON.stringify({ schemaVersion: 1, externals: [], connections: [] })).status).toBe("corrupt");
  });

  it("reads a version 2 file as this version holds it, every External checked", () => {
    const v2 = JSON.stringify({ schemaVersion: 2, externals: [ORDER_SYNC], connections: [connection()] });
    expect(parseWorkspaceMap(v2)).toMatchObject({ status: "ok", file: { schemaVersion: 5, externals: [ORDER_SYNC], handOvers: [] } });
    // A version 2 External never carried a mark, so one that does is not a version 2 file.
    const marked = JSON.stringify({ schemaVersion: 2, externals: [{ ...ORDER_SYNC, unverified: true }], connections: [] });
    expect(parseWorkspaceMap(marked).status).toBe("corrupt");
  });

  it("reads a version 3 file as holding no cross-member Hand-overs, its marks kept", () => {
    const v3 = JSON.stringify({ schemaVersion: 3, externals: [{ ...ORDER_SYNC, unverified: true }], connections: [connection()] });
    expect(parseWorkspaceMap(v3)).toMatchObject({
      status: "ok",
      file: { schemaVersion: 5, externals: [{ unverified: true }], connections: [{ verb: "publishes-to" }], handOvers: [] },
    });
    // A version 3 file never held a Hand-over, so one that does is not a version 3 file.
    expect(parseWorkspaceMap(JSON.stringify({ schemaVersion: 3, externals: [], connections: [], handOvers: [] })).status).toBe("corrupt");
  });

  it("keeps an External's unverified mark, and refuses any other value of it", () => {
    expect(parseWorkspaceMap(file({ externals: [{ ...ORDER_SYNC, unverified: true }] }))).toMatchObject({
      status: "ok",
      file: { externals: [{ unverified: true }] },
    });
    expect(parseWorkspaceMap(file({ externals: [{ ...ORDER_SYNC, unverified: false }] })).status).toBe("corrupt");
  });

  it("reads a file an editor saved with a byte-order mark", () => {
    expect(parseWorkspaceMap(`﻿${file({})}`).status).toBe("ok");
  });

  it("round-trips what it writes, Connections included", () => {
    const parsed = parseWorkspaceMap(file({ connections: [connection(), connection({ from: WORKFLOW, to: FULFIL, verb: "triggers", evidence: [] })] }));
    if (parsed.status !== "ok") throw new Error(JSON.stringify(parsed));
    expect(parseWorkspaceMap(serializeWorkspaceMap(parsed.file))).toEqual(parsed);
    expect(serializeWorkspaceMap(EMPTY_WORKSPACE_MAP)).toBe(
      '{\n  "schemaVersion": 5,\n  "externals": [],\n  "connections": [],\n  "handOvers": []\n}\n',
    );
  });

  it("keeps an unverified mark and an uncaptured citation, which a writer that cannot check leaves", () => {
    const unchecked = connection({
      unverified: true,
      evidence: [{ projectId: WEB, reference: { kind: "file", path: "src/publish.ts" }, capture: { state: "uncaptured" } }],
    });
    const parsed = parseWorkspaceMap(file({ connections: [unchecked] }));
    expect(parsed).toMatchObject({ status: "ok", file: { connections: [{ unverified: true }] } });
  });

  it("reports a file that is not JSON as corrupt", () => {
    const parsed = parseWorkspaceMap('{ "schemaVersion": 2, "externals": [ trunc');
    expect(parsed.status).toBe("corrupt");
  });

  it("reports a file with no schemaVersion as corrupt, not as a version", () => {
    expect(parseWorkspaceMap(JSON.stringify({ externals: [] }))).toEqual({
      status: "corrupt",
      problems: ["schemaVersion: expected a positive integer, found none"],
    });
  });

  it("reports a newer version as unsupported without judging its shape", () => {
    expect(parseWorkspaceMap(JSON.stringify({ schemaVersion: 6, handOvers: "anything" }))).toEqual({
      status: "unsupported-version",
      found: 6,
      supported: 5,
    });
  });

  it("reports two Externals with one key as corrupt", () => {
    const parsed = parseWorkspaceMap(file({ externals: [ORDER_SYNC, { ...ORDER_SYNC, name: "Again" }] }));
    expect(parsed).toEqual({ status: "corrupt", problems: ["externals.1.key: n8n:order-sync names two Externals"] });
  });

  it("reports a key this version does not know rather than dropping it on the next write", () => {
    expect(parseWorkspaceMap(file({ owners: [] })).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ externals: [{ ...ORDER_SYNC, owner: "ops" }] })).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ handOvers: [{ ...handOver(), owner: "ops" }] })).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ connections: [connection({ owner: "ops" })] })).status).toBe("corrupt");
  });

  it("reads a version 4 file as this version holds it, and holds it to the kinds version 4 had", () => {
    const v4 = (kind: string) => JSON.stringify({ schemaVersion: 4, externals: [{ ...ORDER_SYNC, kind }], connections: [], handOvers: [] });
    expect(parseWorkspaceMap(v4("workflow"))).toMatchObject({ status: "ok", file: { schemaVersion: 5, externals: [{ kind: "workflow" }] } });
    // `database` came with version 5: a version 4 file that holds one was not written by CodeWiki.
    expect(parseWorkspaceMap(v4("database")).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ externals: [{ ...ORDER_SYNC, key: "postgres:orders", kind: "database" }] }))).toMatchObject({
      status: "ok",
      file: { externals: [{ kind: "database" }] },
    });
  });

  it("reports an External with an unknown kind, an empty name or a bad key as corrupt", () => {
    for (const external of [
      { ...ORDER_SYNC, kind: "mainframe" },
      { ...ORDER_SYNC, name: "  " },
      { ...ORDER_SYNC, key: "Order Sync" },
    ]) {
      expect(parseWorkspaceMap(file({ externals: [external] })).status).toBe("corrupt");
    }
  });

  it("reports a Connection to a key no External holds, two with one id, and an id CodeWiki did not mint", () => {
    expect(parseWorkspaceMap(file({ connections: [connection({ to: { kind: "external", key: "stripe" } })] }))).toEqual({
      status: "corrupt",
      problems: ["connections.0.to.key: no External has the key stripe"],
    });
    const twin = connection();
    expect(parseWorkspaceMap(file({ connections: [twin, { ...twin, verb: "calls" }] }))).toMatchObject({
      status: "corrupt",
      problems: [`connections.1.connectionId: ${twin.connectionId} names two Connections`],
    });
    expect(parseWorkspaceMap(file({ connections: [connection({ connectionId: "c1" })] })).status).toBe("corrupt");
  });

  it("reports a Connection with an unknown verb, a hash beside its Reference, or a citation of no member", () => {
    for (const bad of [
      connection({ verb: "pings" }),
      connection({ evidence: [{ projectId: WEB, reference: { kind: "file", path: "a.ts", body_hash: "x" }, capture: { state: "uncaptured" } }] }),
      connection({ evidence: [{ projectId: "web", reference: { kind: "file", path: "a.ts" }, capture: { state: "uncaptured" } }] }),
      connection({ unverified: false }),
    ]) {
      expect(parseWorkspaceMap(file({ connections: [bad] })).status).toBe("corrupt");
    }
  });

  it("reports a Connection between two Features of one member, or from an end to itself", () => {
    const inside = { kind: "feature", projectId: WEB, featureId: newFeatureId() };
    expect(parseWorkspaceMap(file({ connections: [connection({ to: inside })] })).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ connections: [connection({ from: WORKFLOW })] })).status).toBe("corrupt");
  });
});

describe("the cross-member Hand-overs", () => {
  it("round-trips one from a Feature of one member to another's, its unverified mark kept", () => {
    const parsed = parseWorkspaceMap(file({ handOvers: [handOver(), handOver({ to: { projectId: API, featureId: newFeatureId() }, unverified: true })] }));
    if (parsed.status !== "ok") throw new Error(JSON.stringify(parsed));
    expect(parsed.file.handOvers).toHaveLength(2);
    expect(parsed.file.handOvers[1]).toMatchObject({ unverified: true });
    expect(parseWorkspaceMap(serializeWorkspaceMap(parsed.file))).toEqual(parsed);
  });

  it("reports one inside one member, one listed twice, and a mark of any other value as corrupt", () => {
    const inside = handOver({ to: { projectId: WEB, featureId: newFeatureId() } });
    expect(parseWorkspaceMap(file({ handOvers: [inside] }))).toMatchObject({
      status: "corrupt",
      problems: [expect.stringContaining("stored in the member's own Feature map")],
    });
    const twice = handOver();
    expect(parseWorkspaceMap(file({ handOvers: [twice, { ...twice, unverified: true }] }))).toMatchObject({
      status: "corrupt",
      problems: [expect.stringContaining("listed twice")],
    });
    expect(parseWorkspaceMap(file({ handOvers: [handOver({ unverified: false })] })).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ handOvers: [handOver({ from: { projectId: "web", featureId: newFeatureId() } })] })).status).toBe("corrupt");
  });

  it("names a Hand-over by its two ends", () => {
    const one = handOver();
    expect(handOverKey(one)).toBe(handOverKey({ ...one, unverified: true } as typeof one));
    expect(handOverKey(one)).not.toBe(handOverKey({ from: one.to, to: one.from }));
  });
});

describe("connectionEndsProblem", () => {
  const SECOND = { kind: "external", key: "stripe" } as const;
  it.each<[string, ConnectionEnd, ConnectionEnd]>([
    ["a Feature to an External", CHECKOUT, WORKFLOW],
    ["an External to a Feature", WORKFLOW, FULFIL],
    ["Features of two members", CHECKOUT, FULFIL],
    ["one External to another", WORKFLOW, SECOND],
  ])("allows %s", (_, from, to) => {
    expect(connectionEndsProblem(from, to)).toBeNull();
  });

  it("refuses two Features of one member, and an end joined to itself", () => {
    const pay: ConnectionEnd = { kind: "feature", projectId: WEB, featureId: newFeatureId() };
    expect(connectionEndsProblem(CHECKOUT, pay)).toContain("Both ends are Features of one member.");
    expect(connectionEndsProblem(WORKFLOW, WORKFLOW)).toContain("Both ends name the same thing");
  });
});
