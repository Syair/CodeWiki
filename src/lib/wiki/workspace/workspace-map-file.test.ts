import { describe, expect, it } from "vitest";
import {
  EMPTY_WORKSPACE_MAP,
  ExternalKeySchema,
  MAX_EXTERNAL_KEY_CHARS,
  parseWorkspaceMap,
  serializeWorkspaceMap,
  WORKSPACE_MAP_SCHEMA_VERSION,
} from "./workspace-map-file";

const ORDER_SYNC = { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Pulls orders hourly." };
const file = (body: object) => JSON.stringify({ schemaVersion: 1, externals: [ORDER_SYNC], ...body });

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
      file: { schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION, externals: [ORDER_SYNC] },
    });
  });

  it("reads a file an editor saved with a byte-order mark", () => {
    expect(parseWorkspaceMap(`﻿${file({})}`).status).toBe("ok");
  });

  it("round-trips what it writes", () => {
    const parsed = parseWorkspaceMap(file({}));
    if (parsed.status !== "ok") throw new Error(parsed.status);
    expect(parseWorkspaceMap(serializeWorkspaceMap(parsed.file))).toEqual(parsed);
    expect(serializeWorkspaceMap(EMPTY_WORKSPACE_MAP)).toBe('{\n  "schemaVersion": 1,\n  "externals": []\n}\n');
  });

  it("reports a file that is not JSON as corrupt", () => {
    const parsed = parseWorkspaceMap('{ "schemaVersion": 1, "externals": [ trunc');
    expect(parsed.status).toBe("corrupt");
  });

  it("reports a file with no schemaVersion as corrupt, not as a version", () => {
    expect(parseWorkspaceMap(JSON.stringify({ externals: [] }))).toEqual({
      status: "corrupt",
      problems: ["schemaVersion: expected a positive integer, found none"],
    });
  });

  it("reports a newer version as unsupported without judging its shape", () => {
    expect(parseWorkspaceMap(JSON.stringify({ schemaVersion: 2, connections: "anything" }))).toEqual({
      status: "unsupported-version",
      found: 2,
      supported: 1,
    });
  });

  it("reports two Externals with one key as corrupt", () => {
    const parsed = parseWorkspaceMap(file({ externals: [ORDER_SYNC, { ...ORDER_SYNC, name: "Again" }] }));
    expect(parsed).toEqual({ status: "corrupt", problems: ["externals.1.key: n8n:order-sync names two Externals"] });
  });

  it("reports a key this version does not know rather than dropping it on the next write", () => {
    expect(parseWorkspaceMap(file({ connections: [] })).status).toBe("corrupt");
    expect(parseWorkspaceMap(file({ externals: [{ ...ORDER_SYNC, owner: "ops" }] })).status).toBe("corrupt");
  });

  it("reports an External with an unknown kind, an empty name or a bad key as corrupt", () => {
    for (const external of [
      { ...ORDER_SYNC, kind: "database" },
      { ...ORDER_SYNC, name: "  " },
      { ...ORDER_SYNC, key: "Order Sync" },
    ]) {
      expect(parseWorkspaceMap(file({ externals: [external] })).status).toBe("corrupt");
    }
  });
});
