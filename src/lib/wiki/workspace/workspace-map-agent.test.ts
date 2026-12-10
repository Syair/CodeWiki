import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, readFile, realpath, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OperationError } from "@/lib/outcome";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, withWorkspaceLocation, type Workspace } from "@/lib/projects/workspaces";
import { userStateLockDir } from "@/lib/util/user-state";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { OUT_OF_REACH_CAPTURE } from "./connection-check";
import type { MapMember } from "./workspace-map";
import {
  agentChangeConnections,
  agentChangeExternals,
  agentHandOverStore,
  agentRemoveHandOvers,
  resolveAgentWorkspaceDir,
  WorkspaceNotConfiguredError,
  type AgentWriteContext,
} from "./workspace-map-agent";
import { NO_WORKSPACE_MAP } from "./workspace-map-file";
import { changeConnections, changeExternals, workspaceMapPath, type ConnectionWriteDeps } from "./workspace-map-store";

vi.mock("node:fs/promises", async (actual) => {
  const fs = await actual<typeof import("node:fs/promises")>();
  return { ...fs, rmdir: vi.fn(fs.rmdir) };
});

/**
 * The Live endpoint's and the CLI's writes to `workspace-map.json`, reached
 * by the save location's path (COD-289), and a person's verdict on them in
 * the app. The home dir is a throwaway, so the real `~/.codewiki` is never
 * touched; the save-location lock lives under it.
 */
let home = "";
let work = "";
let workspace: Workspace;

beforeEach(async () => {
  home = await scratchDir("workspace-agent-home-");
  work = await scratchDir("workspace-agent-work-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", work);
  vi.stubEnv("CODEWIKI_WORKSPACE_DIR", "");
  const shop = join(work, "shop");
  await mkdir(shop, { recursive: true });
  await addProject({ path: shop });
  workspace = await createWorkspace({ name: "Shop", members: [shop], location: join(work, "saved") });
});

afterEach(async () => {
  vi.mocked(rmdir).mockReset();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

const location = () => workspace.location!;
const fileText = () => readFile(workspaceMapPath(location()), "utf8");
const linkType = process.platform === "win32" ? "junction" : "dir";

it("lets a headless writer finish an app release after EBUSY strands an empty Workspace lock", async () => {
  const external = { key: "queue:orders", kind: "queue", name: "Orders" };
  const other = { key: "queue:returns", kind: "queue", name: "Returns" };
  // Inject the Windows refusal at the final directory removal on every
  // attempt so this also exercises recovery by another writer on POSIX.
  vi.mocked(rmdir).mockClear().mockRejectedValue(Object.assign(new Error("directory is in use"), { code: "EBUSY" }));
  const written = await changeExternals(workspace.id, NO_WORKSPACE_MAP, { op: "add", external });
  expect(rmdir).toHaveBeenCalledTimes(5);
  vi.mocked(rmdir).mockReset();

  const locks = userStateLockDir("workspace");
  const [held] = await readdir(locks);
  expect(await readdir(join(locks, held!))).toEqual([]);
  const retried = await agentChangeExternals(location(), written.revision, { op: "add", ...other });
  expect(retried.externals.map(({ key }) => key)).toEqual([external.key, other.key]);
  expect(await readdir(locks)).toEqual([]);
});

describe("Workspace save location aliases", () => {
  it.for(["app", "headless"])("serializes app and headless writes when the %s writer uses an alias", async (writer, { skip }) => {
    const parent = join(work, "physical-parent");
    const alias = join(work, "alias");
    await mkdir(parent);
    try {
      await symlink(parent, alias, linkType);
    } catch (err) {
      return skip(`Cannot create a Workspace ${linkType} fixture: ${(err as Error).message}`);
    }
    const physical = join(parent, "new", "saved");
    const aliased = join(alias, "new", "saved");
    // Both the app's create and the shared lock must resolve an alias above missing components.
    const app = await createWorkspace({ name: "Alias", members: [join(work, "shop")], location: writer === "app" ? aliased : physical });
    const headless = await resolveAgentWorkspaceDir({ dir: writer === "headless" ? aliased : physical });
    const pinned = await realpath(physical);
    const external = { key: "queue:orders", kind: "queue", name: "Orders" };
    const other = { key: "queue:returns", kind: "queue", name: "Returns" };
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const appWrite = withWorkspaceLocation(app.id, async (path) => {
      entered.resolve(path);
      await release.promise;
      return changeExternals(app.id, NO_WORKSPACE_MAP, { op: "add", external });
    });
    try {
      expect(await Promise.race([entered.promise, appWrite])).toBe(pinned);
      const headlessWrite = agentChangeExternals(headless, NO_WORKSPACE_MAP, { op: "add", ...other });
      const headlessOutcome = headlessWrite.then(() => "written", (err: unknown) => err);
      expect(await Promise.race([headlessOutcome, delay(250, "waiting")])).toBe("waiting");
      release.resolve();
      const written = await appWrite;
      expect(await headlessOutcome).toMatchObject({ outcome: "conflict", message: expect.stringContaining("changed since") });
      const retried = await agentChangeExternals(headless, written.revision, { op: "add", ...other });
      expect(retried.externals.map(({ key }) => key)).toEqual([external.key, other.key]);
    } finally {
      release.resolve();
      await appWrite.catch(() => {});
    }
  });

  it("refuses app creates and headless writes through an unresolvable alias", async ({ skip }) => {
    const missing = join(work, "missing");
    const alias = join(work, "dangling");
    try {
      await symlink(missing, alias, linkType);
    } catch (err) {
      return skip(`Cannot create a dangling Workspace ${linkType} fixture: ${(err as Error).message}`);
    }
    const saved = join(alias, "saved");
    await expect(createWorkspace({ name: "Dangling", members: [join(work, "shop")], location: saved }))
      .rejects.toThrow("Save location cannot be resolved");
    await expect(agentChangeExternals(saved, NO_WORKSPACE_MAP, { op: "add", key: "queue:orders", kind: "queue", name: "Orders" }))
      .rejects.toThrow("Save location cannot be resolved");
    await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

async function refusal(pending: Promise<unknown>): Promise<OperationError> {
  const err = await pending.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  if (!(err instanceof OperationError)) throw new Error(`expected a refusal, got ${String(err)}`);
  return err;
}

describe("resolveAgentWorkspaceDir", () => {
  it("says no Workspace is configured when the variable is unset, naming it", async () => {
    const err = await refusal(resolveAgentWorkspaceDir());
    expect(err).toBeInstanceOf(WorkspaceNotConfiguredError);
    expect(err.message).toContain("No Workspace is configured. Set CODEWIKI_WORKSPACE_DIR");
  });

  it("refuses a relative path, a folder that is gone and a folder that is not a save location", async () => {
    expect((await refusal(resolveAgentWorkspaceDir({ dir: "saved" }))).message).toContain("must be the absolute path");
    const gone = await refusal(resolveAgentWorkspaceDir({ dir: join(work, "nowhere") }));
    expect(gone.message).toContain("The save location is gone");
    const plain = join(work, "plain");
    await mkdir(plain);
    const notOne = await refusal(resolveAgentWorkspaceDir({ dir: plain }));
    expect(notOne.message).toContain("holds no workspace.json");
    // Nothing is created in a folder that is not a save location.
    await expect(stat(join(plain, "workspace-map.json"))).rejects.toThrow();
  });

  it("names the save location the variable holds, without the registry's help", async () => {
    vi.stubEnv("CODEWIKI_WORKSPACE_DIR", location());
    expect(await resolveAgentWorkspaceDir()).toBe(location());
  });
});

describe("an Agent's Externals", () => {
  it("adds, edits and removes one, each marked unverified and built on the revision it read", async () => {
    const added = await agentChangeExternals(location(), NO_WORKSPACE_MAP, {
      op: "add",
      key: " n8n:order-sync ",
      kind: "workflow",
      name: "Order sync",
    });
    expect(added.externals).toEqual([{ key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "", unverified: true }]);
    expect(JSON.parse(await fileText())).toMatchObject({ schemaVersion: 4, externals: [{ unverified: true }] });

    // An edit gives only what changes; the rest is kept.
    const edited = await agentChangeExternals(location(), added.revision, { op: "edit", key: "n8n:order-sync", note: "Hourly." });
    expect(edited.externals).toEqual([{ key: "n8n:order-sync", kind: "workflow", name: "Order sync", note: "Hourly.", unverified: true }]);

    // A write built on an older revision is refused and writes nothing.
    const before = await fileText();
    const stale = await refusal(agentChangeExternals(location(), added.revision, { op: "remove", key: "n8n:order-sync" }));
    expect(stale.outcome).toBe("conflict");
    expect(await fileText()).toBe(before);

    const removed = await agentChangeExternals(location(), edited.revision, { op: "remove", key: "n8n:order-sync" });
    expect(removed).toMatchObject({ externals: [], removedConnections: [] });
  });

  it("refuses what the file's rules refuse: a bad key, a taken key, an edit that changes nothing", async () => {
    expect((await refusal(agentChangeExternals(location(), NO_WORKSPACE_MAP, { op: "add", key: "Has Space", kind: "queue", name: "Q" }))).message).toContain(
      "A key is 1 to 80 characters",
    );
    const { revision } = await agentChangeExternals(location(), NO_WORKSPACE_MAP, { op: "add", key: "sqs:orders", kind: "queue", name: "Orders" });
    expect((await refusal(agentChangeExternals(location(), revision, { op: "add", key: "sqs:orders", kind: "queue", name: "Again" }))).outcome).toBe(
      "conflict",
    );
    expect((await refusal(agentChangeExternals(location(), revision, { op: "edit", key: "sqs:orders" }))).message).toContain("at least one of");
  });
});

describe("an Agent's Connections, and a person's verdict on them", () => {
  let web: string;
  let checkout: Feature;
  let fulfil: Feature;
  let W: ProjectId;
  let A: ProjectId;
  let own: MapMember;
  let context: AgentWriteContext;
  let appDeps: ConnectionWriteDeps;

  beforeEach(async () => {
    web = join(work, "web");
    await mkdir(join(web, "src"), { recursive: true });
    await writeFile(join(web, "src", "publish.ts"), "export function publishOrder(id: string) {\n  return id;\n}\n");
    [W, A] = [newFeatureId() as string as ProjectId, newFeatureId() as string as ProjectId];
    checkout = testFeature("Check out");
    fulfil = testFeature("Fulfil an order");
    own = { identity: web, name: "web", projectId: W, note: null, map: testMap([checkout]), cwd: web };
    const git = stampingGit({ cwd: web, files: ["src/publish.ts"] }).git;
    const now = new Date("2026-12-04T10:00:00.000Z");
    context = { own, git, now };
    const members: MapMember[] = [
      own,
      { identity: join(work, "api"), name: "api", projectId: A, note: null, map: testMap([fulfil]), cwd: join(work, "api") },
    ];
    appDeps = { members: async () => members, git, now };
  });

  const feature = (projectId: ProjectId, featureId: string) => ({ kind: "feature", projectId, featureId });
  const queue = { kind: "external", key: "sqs:orders" };
  const publishOrder = { projectId: "", reference: { kind: "symbol", path: "src/publish.ts", symbol: "publishOrder" } };
  const withQueue = () => agentChangeExternals(location(), NO_WORKSPACE_MAP, { op: "add", key: "sqs:orders", kind: "queue", name: "Orders queue" });

  it("captures its own project's evidence, keeps another member's uncaptured, mints the id and marks it unverified", async () => {
    const { revision } = await withQueue();
    const written = await agentChangeConnections(
      location(),
      revision,
      {
        op: "add",
        connection: {
          from: feature(W, checkout.featureId),
          to: queue,
          verb: "publishes-to",
          note: "Every order.",
          evidence: [
            { ...publishOrder, projectId: W },
            { projectId: A, reference: { kind: "file", path: "src/consume.ts" } },
          ],
        },
      },
      context,
    );
    expect(written.connectionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(written.connections).toEqual([
      expect.objectContaining({
        connectionId: written.connectionId,
        unverified: true,
        evidence: [
          expect.objectContaining({ projectId: W, capture: expect.objectContaining({ state: "captured" }) }),
          { projectId: A, reference: { kind: "file", path: "src/consume.ts" }, capture: { state: "uncaptured", reason: OUT_OF_REACH_CAPTURE } },
        ],
      }),
    ]);

    // A Feature of another member is kept as given; an edit gives only what changes and stays unverified.
    const edited = await agentChangeConnections(
      location(),
      written.revision,
      { op: "edit", connectionId: written.connectionId!, connection: { to: feature(A, newFeatureId()), verb: "calls" } },
      context,
    );
    expect(edited.connections).toEqual([
      expect.objectContaining({ connectionId: written.connectionId, verb: "calls", note: "Every order.", unverified: true }),
    ]);

    const removed = await agentChangeConnections(location(), edited.revision, { op: "remove", connectionId: written.connectionId! }, context);
    expect(removed.connections).toEqual([]);
  });

  it("refuses what it can check: its own missing Feature, its own unresolved evidence, an unknown key, the ends rule", async () => {
    const { revision } = await withQueue();
    const before = await fileText();
    const err = await refusal(
      agentChangeConnections(
        location(),
        revision,
        {
          op: "add",
          connection: {
            from: feature(W, newFeatureId()),
            to: { kind: "external", key: "stripe" },
            verb: "calls",
            evidence: [{ projectId: W, reference: { kind: "file", path: "src/missing.ts" } }],
          },
        },
        context,
      ),
    );
    expect(err.message).toContain("web's Feature map does not hold the Feature");
    expect(err.message).toContain("No External has the key stripe in this Workspace now.");
    const evidence = await refusal(
      agentChangeConnections(
        location(),
        revision,
        { op: "add", connection: { from: queue, to: feature(A, newFeatureId()), verb: "triggers", evidence: [{ projectId: W, reference: { kind: "file", path: "src/missing.ts" } }] } },
        context,
      ),
    );
    expect(evidence.message).toBe("web: src/missing.ts: file does not exist.");
    const inside = await refusal(
      agentChangeConnections(location(), revision, { op: "add", connection: { from: feature(A, newFeatureId()), to: feature(A, newFeatureId()), verb: "calls", evidence: [] } }, context),
    );
    expect(inside.message).toContain("Both ends are Features of one member.");
    expect(await fileText()).toBe(before);
  });

  it("checks nothing beyond the file when the writer has no Project id", async () => {
    const { revision } = await withQueue();
    const written = await agentChangeConnections(
      location(),
      revision,
      { op: "add", connection: { from: feature(W, newFeatureId()), to: queue, verb: "publishes-to", evidence: [{ projectId: W, reference: { kind: "file", path: "src/missing.ts" } }] } },
      { ...context, own: { ...own, projectId: null } },
    );
    expect(written.connections[0]).toMatchObject({ unverified: true, evidence: [{ capture: { state: "uncaptured" } }] });
  });

  it("is approved in the app with the app's checks, which name what fails, and rejected by removal", async () => {
    const { revision } = await withQueue();
    const agentWrite = await agentChangeConnections(
      location(),
      revision,
      { op: "add", connection: { from: feature(W, checkout.featureId), to: queue, verb: "publishes-to", evidence: [{ ...publishOrder, projectId: W }] } },
      context,
    );
    const ghost = await agentChangeConnections(
      location(),
      agentWrite.revision,
      { op: "add", connection: { from: queue, to: feature(A, newFeatureId()), verb: "triggers", evidence: [] } },
      context,
    );

    // A checked Connection never hangs off an External nobody has checked.
    const early = await refusal(changeConnections(workspace.id, ghost.revision, { op: "reverify", connectionId: agentWrite.connectionId! }, appDeps));
    expect(early.message).toBe("The External Orders queue (sqs:orders) is not verified yet; approve it first.");

    const external = await changeExternals(workspace.id, ghost.revision, { op: "approve", key: "sqs:orders" });
    expect(external.externals).toEqual([{ key: "sqs:orders", kind: "queue", name: "Orders queue", note: "" }]);

    const approved = await changeConnections(workspace.id, external.revision, { op: "reverify", connectionId: agentWrite.connectionId! }, appDeps);
    const [first, second] = approved.connections;
    expect(first).toMatchObject({ connectionId: agentWrite.connectionId, evidence: [{ capture: { state: "captured" } }] });
    expect(first).not.toHaveProperty("unverified");
    expect(second).toMatchObject({ unverified: true });

    // The Agent named a Feature api's map does not hold: approving says so, and writes nothing.
    const before = await fileText();
    const failed = await refusal(changeConnections(workspace.id, approved.revision, { op: "reverify", connectionId: ghost.connectionId! }, appDeps));
    expect(failed.message).toContain("api's Feature map does not hold the Feature");
    expect(await fileText()).toBe(before);

    const rejected = await changeConnections(workspace.id, approved.revision, { op: "remove", connectionId: ghost.connectionId! }, appDeps);
    expect(rejected.connections.map((each) => each.connectionId)).toEqual([agentWrite.connectionId]);
  });

  it("removes only what is still unverified: what a person approved, a person removes; an edit puts it back up for review", async () => {
    const { revision } = await withQueue();
    const added = await agentChangeConnections(
      location(),
      revision,
      { op: "add", connection: { from: feature(W, checkout.featureId), to: queue, verb: "publishes-to", evidence: [] } },
      context,
    );
    const external = await changeExternals(workspace.id, added.revision, { op: "approve", key: "sqs:orders" });
    const approved = await changeConnections(workspace.id, external.revision, { op: "reverify", connectionId: added.connectionId! }, appDeps);
    const before = await fileText();

    const connection = await refusal(agentChangeConnections(location(), approved.revision, { op: "remove", connectionId: added.connectionId! }, context));
    expect(connection.outcome).toBe("forbidden");
    expect(connection.message).toContain("A person approved it, so a person removes it, in the app's Workspace Feature map.");
    const approvedExternal = await refusal(agentChangeExternals(location(), approved.revision, { op: "remove", key: "sqs:orders" }));
    expect(approvedExternal.outcome).toBe("forbidden");
    expect(await fileText()).toBe(before);

    // An edit of the approved External marks it unverified again, and still cannot take the approved Connection with it.
    const edited = await agentChangeExternals(location(), approved.revision, { op: "edit", key: "sqs:orders", note: "FIFO." });
    expect(edited.externals).toEqual([expect.objectContaining({ key: "sqs:orders", unverified: true })]);
    const carrying = await refusal(agentChangeExternals(location(), edited.revision, { op: "remove", key: "sqs:orders" }));
    expect(carrying.message).toContain(`would remove the Connection ${added.connectionId} with it`);

    // An edit of the approved Connection marks it unverified again, and then the Agent may remove both.
    const reopened = await agentChangeConnections(location(), edited.revision, { op: "edit", connectionId: added.connectionId!, connection: { note: "Retracted." } }, context);
    expect(reopened.connections).toEqual([expect.objectContaining({ unverified: true })]);
    const removed = await agentChangeExternals(location(), reopened.revision, { op: "remove", key: "sqs:orders" });
    expect(removed).toMatchObject({ externals: [], connections: [], removedConnections: [added.connectionId] });
  });
});

describe("an Agent's cross-member Hand-overs", () => {
  const [OWN, OTHER] = [newFeatureId() as string as ProjectId, newFeatureId() as string as ProjectId];
  const write = { at: "features[0].handsOverTo[0]", from: newFeatureId(), to: { projectId: OTHER, featureId: newFeatureId() }, unverified: false };
  const stored = () => fileText().then((text) => JSON.parse(text).handOvers);

  it("stores one from its own project's Feature, always unverified, at the save location it is pointed at", async () => {
    const store = agentHandOverStore({ location: async () => location(), projectId: OWN });
    expect(await store.check([write])).toEqual([]);
    await store.write([write]);
    expect(await stored()).toEqual([{ from: { projectId: OWN, featureId: write.from }, to: write.to, unverified: true }]);
  });

  it("refuses before anything is written with no save location configured, or no Project id of its own", async () => {
    const unset = agentHandOverStore({ location: () => resolveAgentWorkspaceDir(), projectId: OWN });
    expect(await unset.check([write])).toEqual([
      expect.stringContaining("features[0].handsOverTo[0]: A Hand-over to another project's Feature is stored in the workspace-map.json"),
    ]);
    expect((await unset.check([write]))[0]).toContain("No Workspace is configured. Set CODEWIKI_WORKSPACE_DIR");
    const anonymous = agentHandOverStore({ location: async () => location(), projectId: null });
    expect((await anonymous.check([write]))[0]).toContain("has no Project id");
  });

  it("removes only one still unverified, and skips one the file no longer holds", async () => {
    const mine = { from: { projectId: OWN, featureId: write.from }, to: write.to };
    await agentHandOverStore({ location: async () => location(), projectId: OWN }).write([write]);
    await agentRemoveHandOvers(location(), [mine]);
    expect(await stored()).toEqual([]);
    await agentRemoveHandOvers(location(), [mine]);

    // As a person's approval in the app leaves it: no mark.
    await writeFile(workspaceMapPath(location()), JSON.stringify({ schemaVersion: 4, externals: [], connections: [], handOvers: [mine] }));
    const err = await refusal(agentRemoveHandOvers(location(), [mine]));
    expect(err.outcome).toBe("forbidden");
    expect(err.message).toContain("A person approved it, so a person removes it");
    expect(await stored()).toEqual([mine]);
  });
});
