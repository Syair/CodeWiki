import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sourceFingerprint } from "@/lib/code/hash";
import { OperationError } from "@/lib/outcome";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, moveWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import { fixedPlacement } from "@/test/fixed-placement";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { checkConnection } from "./connection-check";
import { judgeConnections } from "./connection-drift";
import type { MapMember } from "./workspace-map";
import { NO_WORKSPACE_MAP, type Connection } from "./workspace-map-file";
import {
  changeConnections,
  changeExternals,
  changeHandOvers,
  readStoredHandOvers,
  readWorkspaceMapState,
  storeHandOvers,
  workspaceMapPath,
  workspaceMapRevision,
  type ConnectionWriteDeps,
} from "./workspace-map-store";

/**
 * Every case points the home dir at a throwaway directory, so the user's real
 * `~/.codewiki` is never read or written, and saves its Workspace under `work`.
 */
let home = "";
let work = "";
let workspace: Workspace;

const ORDER_SYNC = { key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Pulls orders hourly." };

beforeEach(async () => {
  home = await scratchDir("workspace-map-home-");
  work = await scratchDir("workspace-map-work-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", work);
  const shop = join(work, "shop");
  await mkdir(shop, { recursive: true });
  await addProject({ path: shop });
  workspace = await createWorkspace({ name: "Shop", members: [shop], location: join(work, "saved") });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

const location = () => workspace.location!;
const fileText = () => readFile(workspaceMapPath(location()), "utf8");

/** The refusal `work` throws, for its outcome and words. */
async function refusal(work: Promise<unknown>): Promise<OperationError> {
  const err = await work.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  if (!(err instanceof OperationError)) throw new Error(`expected a refusal, got ${String(err)}`);
  return err;
}

describe("readWorkspaceMapState", () => {
  it("reads a save location with no workspace-map.json as no Externals yet, and writes nothing", async () => {
    expect(await readWorkspaceMapState(location())).toEqual({ status: "ok", externals: [], connections: [], handOvers: [], revision: NO_WORKSPACE_MAP });
    await expect(stat(workspaceMapPath(location()))).rejects.toThrow();
  });

  it("says a Workspace with no save location has nowhere to keep Externals", async () => {
    expect(await readWorkspaceMapState(null)).toMatchObject({ status: "no-location" });
  });

  it("reports a corrupt file and a newer one with their path, and leaves their bytes", async () => {
    for (const bytes of ['{ "schemaVersion": 1, "externals": [ trunc', '{ "schemaVersion": 6, "externals": [] }']) {
      await writeFile(workspaceMapPath(location()), bytes);
      const read = await readWorkspaceMapState(location());
      expect(read).toMatchObject({ status: "unavailable", path: workspaceMapPath(location()) });
      expect(await fileText()).toBe(bytes);
    }
    expect(await readWorkspaceMapState(location())).toMatchObject({
      message: expect.stringContaining("newer CodeWiki (schemaVersion 6; this one reads 5)"),
    });
  });
});

describe("changeExternals", () => {
  it("keeps the revision of valid UTF-8 with a BOM and writes it normally", async () => {
    const previous = { ...ORDER_SYNC, note: "Résumé 📦" };
    const text = "\uFEFF" + JSON.stringify({ schemaVersion: 1, externals: [previous] });
    await writeFile(workspaceMapPath(location()), text);
    const revision = workspaceMapRevision(text);
    expect(await readWorkspaceMapState(location())).toMatchObject({ status: "ok", revision, externals: [previous] });
    const written = await changeExternals(workspace.id, revision, {
      op: "add", external: { ...ORDER_SYNC, key: "n8n:stock-sync" },
    });
    expect(written.externals[0]).toEqual(previous);
    const bytes = await readFile(workspaceMapPath(location()));
    expect(written.revision).toBe(workspaceMapRevision(bytes));
    expect(bytes.toString("utf8")).not.toMatch(/^\uFEFF/u);
  });

  it("preserves a corrupt map through a save-location move and an ordinary write refusal", async () => {
    const bytes = Buffer.concat([
      Buffer.from('{"schemaVersion":1,"externals":[{"key":"n8n:order-sync","kind":"workflow","name":"Order sync","note":"'),
      Buffer.from([0x80]), Buffer.from('"}]}'),
    ]);
    await writeFile(workspaceMapPath(location()), bytes);
    const moved = await moveWorkspace(workspace.id, join(work, "moved"));
    const path = workspaceMapPath(moved.location!);
    const error = await refusal(changeExternals(workspace.id, workspaceMapRevision(bytes), {
      op: "add", external: ORDER_SYNC,
    }));
    expect(error).toMatchObject({ outcome: "conflict", message: expect.stringContaining("invalid UTF-8") });
    expect(await readFile(path)).toEqual(bytes);
  });

  it("adds, edits and removes an External, each in workspace-map.json beside workspace.json", async () => {
    const added = await changeExternals(workspace.id, NO_WORKSPACE_MAP, {
      op: "add",
      external: { ...ORDER_SYNC, key: "  n8n:order-sync ", name: " Order sync " },
    });
    expect(added.externals).toEqual([ORDER_SYNC]);
    const text = await fileText();
    expect(JSON.parse(text)).toEqual({ schemaVersion: 5, externals: [ORDER_SYNC], connections: [], handOvers: [] });
    expect(added.revision).toBe(workspaceMapRevision(text));
    expect(await readWorkspaceMapState(location())).toEqual({ status: "ok", externals: [ORDER_SYNC], connections: [], handOvers: [], revision: added.revision });

    const edited = await changeExternals(workspace.id, added.revision, {
      op: "edit",
      key: ORDER_SYNC.key,
      kind: "scheduler",
      name: "Order sync job",
      note: "",
    });
    expect(edited.externals).toEqual([{ key: ORDER_SYNC.key, kind: "scheduler", name: "Order sync job", note: "" }]);

    const removed = await changeExternals(workspace.id, edited.revision, { op: "remove", key: ORDER_SYNC.key });
    expect(removed.externals).toEqual([]);
    expect(JSON.parse(await fileText())).toEqual({ schemaVersion: 5, externals: [], connections: [], handOvers: [] });
  });

  it("refuses a key the Workspace already holds, and writes nothing", async () => {
    const { revision } = await changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: ORDER_SYNC });
    const before = await fileText();
    const err = await refusal(
      changeExternals(workspace.id, revision, { op: "add", external: { ...ORDER_SYNC, name: "Another" } }),
    );
    expect(err.outcome).toBe("conflict");
    expect(err.message).toBe(
      "This Workspace already has an External with the key n8n:order-sync (Order sync). A key names one External; pick another.",
    );
    expect(await fileText()).toBe(before);
  });

  it("refuses a key outside the rule, an unknown kind and an empty name, naming what is wrong", async () => {
    const bad = async (external: typeof ORDER_SYNC) =>
      refusal(changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external }));
    expect((await bad({ ...ORDER_SYNC, key: "Order Sync" })).message).toMatch(/^A key is 1 to 80 characters/);
    expect((await bad({ ...ORDER_SYNC, kind: "mainframe" })).message).toMatch(/^The kind is one of service, workflow/);
    expect((await bad({ ...ORDER_SYNC, name: "   " })).message).toBe("The name is empty");
    await expect(stat(workspaceMapPath(location()))).rejects.toThrow();
  });

  it("refuses a change built on an older revision, as the Map integrator's revision guard does", async () => {
    const first = await changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: ORDER_SYNC });
    await changeExternals(workspace.id, first.revision, {
      op: "add",
      external: { key: "stripe", kind: "third-party-api", name: "Stripe" },
    });
    const before = await fileText();

    const stale = await refusal(changeExternals(workspace.id, first.revision, { op: "remove", key: ORDER_SYNC.key }));
    expect(stale.outcome).toBe("conflict");
    expect(stale.message).toContain("changed since this change was made. Nothing was written and nothing was merged");
    // A second first write, from a page opened before the file existed, is refused too.
    const created = await refusal(
      changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: { ...ORDER_SYNC, key: "cron:nightly" } }),
    );
    expect(created.outcome).toBe("conflict");
    expect(await fileText()).toBe(before);
  });

  it("refuses to edit or remove a key the file does not hold", async () => {
    const { revision } = await changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: ORDER_SYNC });
    expect((await refusal(changeExternals(workspace.id, revision, { op: "remove", key: "stripe" }))).outcome).toBe("not-found");
  });

  it("never writes over a corrupt file or a newer one", async () => {
    for (const bytes of ['{ "schemaVersion": 1, "externals": [ trunc', '{ "schemaVersion": 6, "connections": [] }']) {
      await writeFile(workspaceMapPath(location()), bytes);
      const read = await readWorkspaceMapState(location());
      expect(read.status).toBe("unavailable");
      const err = await refusal(changeExternals(workspace.id, workspaceMapRevision(bytes), { op: "add", external: ORDER_SYNC }));
      expect(err.outcome).toBe("conflict");
      expect(err.message).toContain("It is kept as it is");
      expect(await fileText()).toBe(bytes);
    }
  });

  it("refuses a Workspace whose workspace.json cannot be read, and writes nothing beside it", async () => {
    await writeFile(join(location(), "workspace.json"), "{ trunc");
    const err = await refusal(changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: ORDER_SYNC }));
    expect(err.outcome).toBe("conflict");
    await expect(stat(workspaceMapPath(location()))).rejects.toThrow();
  });

  it("refuses a Workspace that is not there", async () => {
    const err = await refusal(changeExternals("no-such-workspace", NO_WORKSPACE_MAP, { op: "remove", key: "stripe" }));
    expect(err.outcome).toBe("not-found");
  });

  it("is carried along when the Workspace moves, with the same bytes and revision", async () => {
    const { revision } = await changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: ORDER_SYNC });
    const bytes = await fileText();
    const moved = await moveWorkspace(workspace.id, join(work, "moved"));

    expect(await readFile(workspaceMapPath(moved.location!), "utf8")).toBe(bytes);
    await expect(stat(workspaceMapPath(location()))).rejects.toThrow();
    // A change built on the revision read before the move still lands, now in the new folder.
    const next = await changeExternals(workspace.id, revision, { op: "remove", key: ORDER_SYNC.key });
    expect(next.externals).toEqual([]);
    expect(JSON.parse(await readFile(workspaceMapPath(moved.location!), "utf8"))).toEqual({ schemaVersion: 5, externals: [], connections: [], handOvers: [] });
  });

  it("is refused when a new save location already holds a workspace-map.json", async () => {
    const taken = join(work, "taken");
    await mkdir(taken, { recursive: true });
    await writeFile(join(taken, "workspace-map.json"), "{}");
    const err = await refusal(moveWorkspace(workspace.id, taken));
    expect(err.outcome).toBe("conflict");
    expect(await readFile(join(taken, "workspace-map.json"), "utf8")).toBe("{}");
  });
});

describe("Connections", () => {
  const ORDER_SYNC_EXTERNAL = { key: "n8n:order-sync", kind: "workflow" as const, name: "Order sync", note: "" };
  let web: string;
  let checkout: Feature;
  let fulfil: Feature;
  let W: ProjectId;
  let A: ProjectId;
  let deps: ConnectionWriteDeps;
  let members: MapMember[];

  beforeEach(async () => {
    web = join(work, "web");
    await mkdir(join(web, "src"), { recursive: true });
    await writeFile(join(web, "src", "publish.ts"), "export function publishOrder(id: string) {\n  return id;\n}\n");
    [W, A] = [newFeatureId() as string as ProjectId, newFeatureId() as string as ProjectId];
    checkout = testFeature("Check out");
    fulfil = testFeature("Fulfil an order");
    members = [
      { identity: web, name: "web", projectId: W, note: null, map: testMap([checkout]), cwd: web, wikiDir: join(web, ".codewiki") },
      { identity: join(work, "api"), name: "api", projectId: A, note: null, map: testMap([fulfil]), cwd: join(work, "api") },
      { identity: join(work, "gone"), name: "gone", projectId: null, note: "No longer a registered project.", map: null, cwd: null },
    ];
    deps = {
      members: async () => members,
      git: stampingGit({ cwd: web, files: ["src/publish.ts"] }).git,
      now: new Date("2026-12-01T10:00:00.000Z"),
    };
  });

  const featureEnd = (projectId: ProjectId, feature: Feature) => ({ kind: "feature", projectId, featureId: feature.featureId });
  const externalEnd = { kind: "external", key: ORDER_SYNC_EXTERNAL.key };
  const publishes = (evidence: { projectId: string; reference: unknown }[] = []) => ({
    from: featureEnd(W, checkout),
    to: externalEnd,
    verb: "publishes-to",
    note: " On every order. ",
    evidence,
  });
  const withExternal = () => changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external: ORDER_SYNC_EXTERNAL });

  it("names a duplicate Project id for opt-in Connection end and citation checks", async () => {
    const reference = { kind: "file", path: "src/publish.ts" };
    const input = publishes([{ projectId: W, reference }]);
    const context = {
      members: [...members, { ...members[0]!, identity: join(work, "second-web"), name: "second web", map: null }],
      externals: [ORDER_SYNC_EXTERNAL],
      git: deps.git!,
    };
    expect(await checkConnection(input, context)).toMatchObject({ evidence: [{ capture: { state: "captured" } }] });
    const err = await refusal(checkConnection(input, { ...context, requireUniqueProjectIds: true }));
    const problem = `The Project id ${W} is ambiguous: more than one member of this Workspace has it.`;
    expect(err.message).toBe(`${problem} src/publish.ts: ${problem}`);
  });

  it("requires each cited fingerprint and reuses a member snapshot across Connection checks", async () => {
    const file = join(web, "src", "publish.ts");
    const input = publishes([{ projectId: W, reference: { kind: "file", path: "./src/publish.ts" } }]);
    const head = vi.spyOn(deps.git!, "headFullSha");
    const expectedFingerprints = new Map([[W, new Map([["src/publish.ts", sourceFingerprint(await readFile(file))]])]]);
    const context = { members, externals: [ORDER_SYNC_EXTERNAL], git: deps.git!, sourceReadings: new Map() };
    await expect(checkConnection(input, { ...context, expectedFingerprints: new Map() })).rejects.toThrow("no exact source fingerprint was recorded");
    expect(head).not.toHaveBeenCalled();
    const strict = { ...context, expectedFingerprints };
    const [first, next] = await Promise.all([
      checkConnection(input, strict),
      checkConnection({ ...input, verb: "triggers" }, strict),
    ]);
    expect(next.evidence[0]?.capture).toMatchObject({ state: "captured", snapshot: expect.anything() });
    expect(first.evidence[0]?.capture).toMatchObject({ state: "captured", snapshot: expect.anything() });
    expect(head).toHaveBeenCalledTimes(1);
    await writeFile(file, "export const changed = true;\n");
    await expect(checkConnection(input, strict)).rejects.toThrow("src/publish.ts: file changed since collection");
    expect(head).toHaveBeenCalledTimes(1);
  });

  it("adds a Connection with an id CodeWiki mints and evidence captured against the member's checkout", async () => {
    const { revision } = await withExternal();
    const reference = { kind: "symbol", path: "./src/publish.ts", symbol: "publishOrder" };
    const written = await changeConnections(
      workspace.id,
      revision,
      { op: "add", connection: publishes([{ projectId: W, reference }]) },
      deps,
    );

    const [connection] = written.connections;
    expect(connection!.connectionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(connection).toMatchObject({
      from: featureEnd(W, checkout),
      to: externalEnd,
      verb: "publishes-to",
      note: "On every order.",
      evidence: [
        {
          projectId: W,
          reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" },
          capture: { state: "captured", snapshot: { commit: expect.any(String) }, capturedAt: "2026-12-01T10:00:00.000Z" },
        },
      ],
    });
    expect(connection).not.toHaveProperty("unverified");
    expect(JSON.parse(await fileText())).toMatchObject({
      schemaVersion: 5,
      connections: [{ connectionId: connection!.connectionId }],
    });

    // An edit keeps the id, and the evidence may be empty: a note-only Connection is allowed.
    const edited = await changeConnections(
      workspace.id,
      written.revision,
      { op: "edit", connectionId: connection!.connectionId, connection: { ...publishes(), verb: "triggers" } },
      deps,
    );
    expect(edited.connections).toEqual([
      expect.objectContaining({ connectionId: connection!.connectionId, verb: "triggers", evidence: [] }),
    ]);

    const removed = await changeConnections(
      workspace.id,
      edited.revision,
      { op: "remove", connectionId: connection!.connectionId },
      deps,
    );
    expect(removed.connections).toEqual([]);
  });

  it("refuses a missing Feature, an unknown External key and evidence that does not resolve, naming each, and writes nothing", async () => {
    const { revision } = await withExternal();
    const before = await fileText();
    const err = await refusal(
      changeConnections(
        workspace.id,
        revision,
        {
          op: "add",
          connection: {
            from: { kind: "feature", projectId: A, featureId: newFeatureId() },
            to: { kind: "external", key: "stripe" },
            verb: "calls",
            evidence: [{ projectId: W, reference: { kind: "symbol", path: "src/publish.ts", symbol: "noSuchThing" } }],
          },
        },
        deps,
      ),
    );
    expect(err.outcome).toBe("bad-request");
    expect(err.message).toContain("api's Feature map does not hold the Feature");
    expect(err.message).toContain("No External has the key stripe in this Workspace now.");
    expect(await fileText()).toBe(before);

    const unresolved = await refusal(
      changeConnections(
        workspace.id,
        revision,
        { op: "add", connection: publishes([{ projectId: W, reference: { kind: "file", path: "src/missing.ts" } }]) },
        deps,
      ),
    );
    expect(unresolved.message).toBe("web: src/missing.ts: file does not exist.");
    const symbol = await refusal(
      changeConnections(
        workspace.id,
        revision,
        {
          op: "add",
          connection: publishes([{ projectId: W, reference: { kind: "symbol", path: "src/publish.ts", symbol: "noSuchThing" } }]),
        },
        deps,
      ),
    );
    expect(symbol.message).toBe("web: src/publish.ts#noSuchThing: symbol does not resolve.");
    expect(await fileText()).toBe(before);
  });

  it("refuses ends the rule does not allow, a member not on this machine, and the same Connection twice", async () => {
    const { revision } = await withExternal();
    const add = (connection: object) =>
      refusal(changeConnections(workspace.id, revision, { op: "add", connection: connection as never }, deps));

    const inside = await add({ ...publishes(), to: featureEnd(W, testFeature("Pay")) });
    expect(inside.message).toContain("Both ends are Features of one member.");
    const stranger = newFeatureId();
    const unknown = await add({ ...publishes(), from: { kind: "feature", projectId: stranger, featureId: newFeatureId() } });
    expect(unknown.message).toBe(`No member of this Workspace has the Project id ${stranger} on this machine now.`);
    const bad = await add({ ...publishes(), verb: "pings" });
    expect(bad.message).toContain("The verb is one of triggers, calls, publishes-to, consumes-from.");

    // Two Features of two members, with no External, are allowed; the same again is not.
    const across = { from: featureEnd(W, checkout), to: featureEnd(A, fulfil), verb: "calls", evidence: [] };
    const first = await changeConnections(workspace.id, revision, { op: "add", connection: across }, deps);
    const twice = await refusal(changeConnections(workspace.id, first.revision, { op: "add", connection: across }, deps));
    expect(twice.outcome).toBe("conflict");
  });

  it("re-verifies a Connection whose cited code changed: captured again under the revision guard, so its drift mark clears", async () => {
    const { revision } = await withExternal();
    const reference = { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" };
    const added = await changeConnections(
      workspace.id,
      revision,
      { op: "add", connection: publishes([{ projectId: W, reference }]) },
      deps,
    );
    const stored = added.connections[0]!;
    const judge = async (connections: Connection[]) =>
      (await judgeConnections(connections, members, { openPlacement: async () => fixedPlacement() }))[stored.connectionId]!;

    await writeFile(join(web, "src", "publish.ts"), "export function publishOrder(id: string) {\n  return id.trim();\n}\n");
    expect((await judge(added.connections)).state).toBe("stale");

    // Built on an older revision, it is refused like any write.
    const stale = await refusal(
      changeConnections(workspace.id, revision, { op: "reverify", connectionId: stored.connectionId }, deps),
    );
    expect(stale.outcome).toBe("conflict");

    const reverified = await changeConnections(
      workspace.id,
      added.revision,
      { op: "reverify", connectionId: stored.connectionId },
      deps,
    );
    const [again] = reverified.connections;
    // Nothing a person wrote changes; only the capture is taken again.
    expect(again).toMatchObject({ connectionId: stored.connectionId, from: stored.from, to: stored.to, verb: stored.verb, note: stored.note });
    expect(again!.evidence[0]!.reference).toEqual(stored.evidence[0]!.reference);
    expect(again!.evidence[0]!.capture).not.toEqual(stored.evidence[0]!.capture);
    expect((await judge(reverified.connections)).state).toBe("fresh");
  });

  it("refuses to re-verify a Connection whose cited symbol is gone, naming it, and writes nothing", async () => {
    const { revision } = await withExternal();
    const reference = { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" };
    const added = await changeConnections(
      workspace.id,
      revision,
      { op: "add", connection: publishes([{ projectId: W, reference }]) },
      deps,
    );
    await writeFile(join(web, "src", "publish.ts"), "export const nothing = 0;\n");
    const before = await fileText();
    const err = await refusal(
      changeConnections(workspace.id, added.revision, { op: "reverify", connectionId: added.connections[0]!.connectionId }, deps),
    );
    expect(err.message).toBe("web: src/publish.ts#publishOrder: symbol does not resolve.");
    expect(await fileText()).toBe(before);
    const missing = await refusal(changeConnections(workspace.id, added.revision, { op: "reverify", connectionId: "nope" }, deps));
    expect(missing.outcome).toBe("not-found");
  });

  it("removes the Connections to and from an External with it", async () => {
    const { revision } = await withExternal();
    const kept = { from: featureEnd(W, checkout), to: featureEnd(A, fulfil), verb: "calls", evidence: [] };
    const one = await changeConnections(workspace.id, revision, { op: "add", connection: publishes() }, deps);
    const two = await changeConnections(workspace.id, one.revision, { op: "add", connection: kept }, deps);

    const removed = await changeExternals(workspace.id, two.revision, { op: "remove", key: ORDER_SYNC_EXTERNAL.key });
    expect(removed.externals).toEqual([]);
    expect(removed.connections.map((connection) => connection.verb)).toEqual(["calls"]);
  });

  it("reads a version 1 file as holding no Connections, and upgrades it on the first write", async () => {
    const v1 = `${JSON.stringify({ schemaVersion: 1, externals: [{ ...ORDER_SYNC_EXTERNAL, note: "" }] }, null, 2)}\n`;
    await writeFile(workspaceMapPath(location()), v1);
    const read = await readWorkspaceMapState(location());
    expect(read).toEqual({
      status: "ok",
      externals: [{ ...ORDER_SYNC_EXTERNAL, note: "" }],
      connections: [],
      handOvers: [],
      revision: workspaceMapRevision(v1),
    });
    if (read.status !== "ok") throw new Error(read.status);
    await changeConnections(workspace.id, read.revision, { op: "add", connection: publishes() }, deps);
    expect(JSON.parse(await fileText())).toMatchObject({ schemaVersion: 5, connections: [{ verb: "publishes-to" }] });
  });
});

describe("cross-member Hand-overs", () => {
  let W: ProjectId;
  let A: ProjectId;
  let checkout: Feature;
  let fulfil: Feature;
  let members: MapMember[];

  beforeEach(() => {
    [W, A] = [newFeatureId() as string as ProjectId, newFeatureId() as string as ProjectId];
    checkout = testFeature("Check out");
    fulfil = testFeature("Fulfil an order");
    members = [
      { identity: join(work, "web"), name: "web", projectId: W, note: null, map: testMap([checkout]) },
      { identity: join(work, "api"), name: "api", projectId: A, note: null, map: testMap([fulfil]) },
    ];
  });

  const ends = () => ({ from: { projectId: W, featureId: checkout.featureId }, to: { projectId: A, featureId: fulfil.featureId } });

  it("stores one on no revision, once however often it is written, and a checked copy clears the mark", async () => {
    await storeHandOvers(workspace.id, [{ ...ends(), unverified: true }]);
    await storeHandOvers(workspace.id, [{ ...ends(), unverified: true }]);
    expect(JSON.parse(await fileText()).handOvers).toEqual([{ ...ends(), unverified: true }]);

    const written = await storeHandOvers(workspace.id, [ends()]);
    expect(written.handOvers).toEqual([ends()]);
    // An unverified copy never puts the mark back.
    await storeHandOvers(workspace.id, [{ ...ends(), unverified: true }]);
    expect(JSON.parse(await fileText()).handOvers).toEqual([ends()]);
    expect(await readStoredHandOvers([location(), null])).toEqual([ends()]);
  });

  it("approves one by looking both ends up in the members' maps, and refuses naming each end that fails", async () => {
    const { revision } = await storeHandOvers(workspace.id, [{ ...ends(), unverified: true }]);
    const approved = await changeHandOvers(workspace.id, revision, { op: "approve", ...ends() }, { members: async () => members });
    expect(approved.handOvers).toEqual([ends()]);

    const gone = { from: ends().from, to: { projectId: A, featureId: newFeatureId() } };
    const next = await storeHandOvers(workspace.id, [{ ...gone, unverified: true }]);
    const err = await refusal(changeHandOvers(workspace.id, next.revision, { op: "approve", ...gone }, { members: async () => members }));
    expect(err.outcome).toBe("bad-request");
    expect(err.message).toContain(`api's Feature map does not hold the Feature ${gone.to.featureId} now.`);
    expect(JSON.parse(await fileText()).handOvers[1]).toMatchObject({ unverified: true });
  });

  it("removes one, refused on a stale revision or a Hand-over the file does not hold", async () => {
    const { revision } = await storeHandOvers(workspace.id, [ends()]);
    expect((await refusal(changeHandOvers(workspace.id, NO_WORKSPACE_MAP, { op: "remove", ...ends() }))).outcome).toBe("conflict");
    const removed = await changeHandOvers(workspace.id, revision, { op: "remove", ...ends() });
    expect(removed.handOvers).toEqual([]);
    expect((await refusal(changeHandOvers(workspace.id, removed.revision, { op: "remove", ...ends() }))).outcome).toBe("not-found");
  });
});
