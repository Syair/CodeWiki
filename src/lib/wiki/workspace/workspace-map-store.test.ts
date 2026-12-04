import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OperationError } from "@/lib/outcome";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, moveWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { scratchDir } from "@/test/scratch-dir";
import { NO_WORKSPACE_MAP } from "./workspace-map-file";
import { changeExternals, readExternals, workspaceMapPath, workspaceMapRevision } from "./workspace-map-store";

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

describe("readExternals", () => {
  it("reads a save location with no workspace-map.json as no Externals yet, and writes nothing", async () => {
    expect(await readExternals(location())).toEqual({ status: "ok", externals: [], revision: NO_WORKSPACE_MAP });
    await expect(stat(workspaceMapPath(location()))).rejects.toThrow();
  });

  it("says a Workspace with no save location has nowhere to keep Externals", async () => {
    expect(await readExternals(null)).toMatchObject({ status: "no-location" });
  });

  it("reports a corrupt file and a newer one with their path, and leaves their bytes", async () => {
    for (const bytes of ['{ "schemaVersion": 1, "externals": [ trunc', '{ "schemaVersion": 2, "externals": [] }']) {
      await writeFile(workspaceMapPath(location()), bytes);
      const read = await readExternals(location());
      expect(read).toMatchObject({ status: "unavailable", path: workspaceMapPath(location()) });
      expect(await fileText()).toBe(bytes);
    }
    expect(await readExternals(location())).toMatchObject({
      message: expect.stringContaining("newer CodeWiki (schemaVersion 2; this one reads 1)"),
    });
  });
});

describe("changeExternals", () => {
  it("adds, edits and removes an External, each in workspace-map.json beside workspace.json", async () => {
    const added = await changeExternals(workspace.id, NO_WORKSPACE_MAP, {
      op: "add",
      external: { ...ORDER_SYNC, key: "  n8n:order-sync ", name: " Order sync " },
    });
    expect(added.externals).toEqual([ORDER_SYNC]);
    const text = await fileText();
    expect(JSON.parse(text)).toEqual({ schemaVersion: 1, externals: [ORDER_SYNC] });
    expect(added.revision).toBe(workspaceMapRevision(text));
    expect(await readExternals(location())).toEqual({ status: "ok", externals: [ORDER_SYNC], revision: added.revision });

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
    expect(JSON.parse(await fileText())).toEqual({ schemaVersion: 1, externals: [] });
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
    expect((await bad({ ...ORDER_SYNC, kind: "database" })).message).toMatch(/^The kind is one of service, workflow/);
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
    for (const bytes of ['{ "schemaVersion": 1, "externals": [ trunc', '{ "schemaVersion": 2, "connections": [] }']) {
      await writeFile(workspaceMapPath(location()), bytes);
      const read = await readExternals(location());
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
    expect(JSON.parse(await readFile(workspaceMapPath(moved.location!), "utf8"))).toEqual({ schemaVersion: 1, externals: [] });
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
