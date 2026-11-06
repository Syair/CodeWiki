import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { lenientArray, persistedState, versionedArtifact } from "./versioned-artifact";
import { scratchDir } from "@/test/scratch-dir";

const Schema = z.object({
  repositoryKey: z.string(),
  items: z.array(z.string()),
});

describe("versionedArtifact", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await scratchDir("versioned-artifact-");
    path = join(dir, "nested", ".cache.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const artifact = (version = 2) =>
    versionedArtifact({ path, version, schema: Schema });

  it("round-trips a payload and stamps the version first", async () => {
    const value = { repositoryKey: "repo-a", items: ["a", "b"] };
    await artifact().write(value);

    await expect(artifact().read()).resolves.toEqual(value);
    // The on-disk layout is the contract: existing caches on users' machines
    // must keep hitting, so `version` stays a sibling of the payload fields.
    expect(await readFile(path, "utf8")).toBe(
      '{"version":2,"repositoryKey":"repo-a","items":["a","b"]}',
    );
  });

  it("misses on an absent artifact", async () => {
    await expect(artifact().read()).resolves.toBeNull();
  });

  it("misses on corrupt or partially written JSON", async () => {
    await artifact().write({ repositoryKey: "repo-a", items: [] });
    const full = await readFile(path, "utf8");

    await writeFile(path, "not json at all", "utf8");
    await expect(artifact().read()).resolves.toBeNull();

    // A torn tail is the shape a non-atomic writer leaves behind.
    await writeFile(path, full.slice(0, Math.floor(full.length / 2)), "utf8");
    await expect(artifact().read()).resolves.toBeNull();

    await writeFile(path, "", "utf8");
    await expect(artifact().read()).resolves.toBeNull();

    // A JSON array/scalar is well-formed but is not a versioned artifact.
    await writeFile(path, "[1,2,3]", "utf8");
    await expect(artifact().read()).resolves.toBeNull();
  });

  it("misses on a version mismatch without consulting the schema", async () => {
    await artifact(1).write({ repositoryKey: "repo-a", items: [] });

    await expect(artifact(2).read()).resolves.toBeNull();
    await expect(artifact(1).read()).resolves.toEqual({
      repositoryKey: "repo-a",
      items: [],
    });
  });

  it("misses on a payload the schema rejects", async () => {
    await artifact().write({ repositoryKey: "repo-a", items: [] });
    await writeFile(
      path,
      JSON.stringify({ version: 2, repositoryKey: "repo-a" }),
      "utf8",
    );

    await expect(artifact().read()).resolves.toBeNull();
  });

  it("misses when the caller's fingerprint predicate rejects the entry", async () => {
    await artifact().write({ repositoryKey: "repo-a", items: [] });

    await expect(
      artifact().read((value) => value.repositoryKey === "repo-b"),
    ).resolves.toBeNull();
    await expect(
      artifact().read((value) => value.repositoryKey === "repo-a"),
    ).resolves.toEqual({ repositoryKey: "repo-a", items: [] });
  });

  it("treats a throwing predicate as a miss, never an error", async () => {
    await artifact().write({ repositoryKey: "repo-a", items: [] });

    // Predicates commonly hash a sibling artifact that may have been deleted.
    await expect(
      artifact().read(async () => {
        throw new Error("sibling artifact is gone");
      }),
    ).resolves.toBeNull();
  });

  it("rejects a raw file the accept guard refuses before parsing it", async () => {
    const guarded = versionedArtifact({
      path,
      version: 2,
      schema: Schema,
      accept: (raw) => raw.length < 60,
    });
    await guarded.write({ repositoryKey: "repo-a", items: [] });
    await expect(guarded.read()).resolves.toEqual({
      repositoryKey: "repo-a",
      items: [],
    });

    await guarded.write({ repositoryKey: "repo-a", items: ["x".repeat(80)] });
    await expect(guarded.read()).resolves.toBeNull();
  });

  it("never publishes a torn file under concurrent writers", async () => {
    const writers = Array.from({ length: 12 }, (_, index) =>
      artifact().write({ repositoryKey: `repo-${index}`, items: [`${index}`] }),
    );
    await Promise.all(writers);

    const value = await artifact().read();
    expect(value).not.toBeNull();
    // Whichever writer landed last, the reader sees one complete payload.
    expect(value!.items).toEqual([value!.repositoryKey.replace("repo-", "")]);
    // Staging files are cleaned up rather than left beside the artifact.
    expect(await readdir(join(dir, "nested"))).toEqual([".cache.json"]);
  });
});

describe("persistedState", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await scratchDir("persisted-state-");
    path = join(dir, "nested", "state.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const State = z.object({ items: lenientArray(z.string()) });
  const state = (legacy?: z.ZodType<{ items: string[] }>) =>
    persistedState({
      path,
      version: 1,
      schema: State,
      empty: () => ({ items: [] }),
      lockDir: join(dir, "locks", "state"),
      ...(legacy ? { legacy } : {}),
    });

  it("reads a missing file as the empty state", async () => {
    await expect(state().read()).resolves.toEqual({ items: [] });
  });

  it("reads a corrupt or foreign file as the empty state", async () => {
    await mkdir(join(dir, "nested"), { recursive: true });
    await writeFile(path, "not json", "utf8");
    await expect(state().read()).resolves.toEqual({ items: [] });
    await writeFile(path, '{"version":9,"items":["x"]}', "utf8");
    await expect(state().read()).resolves.toEqual({ items: [] });
  });

  it("surfaces a file that exists but cannot be read", async () => {
    // A directory stands in for an unreadable file portably (EISDIR). Read as
    // "empty", the next update would overwrite whatever the file held.
    await mkdir(path, { recursive: true });
    await expect(state().read()).rejects.toMatchObject({ code: "EISDIR" });
    await expect(state().update((current) => current)).rejects.toMatchObject({
      code: "EISDIR",
    });
  });

  it("drops a malformed entry and keeps its siblings", async () => {
    await mkdir(join(dir, "nested"), { recursive: true });
    await writeFile(path, '{"version":1,"items":["a",7,"b"]}', "utf8");
    await expect(state().read()).resolves.toEqual({ items: ["a", "b"] });
  });

  it("reads the pretty-printed layout earlier writers left", async () => {
    await mkdir(join(dir, "nested"), { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, items: ["a"] }, null, 2), "utf8");
    await expect(state().read()).resolves.toEqual({ items: ["a"] });
  });

  it("reads a pre-versioned layout and rewrites it versioned on the next update", async () => {
    await mkdir(join(dir, "nested"), { recursive: true });
    await writeFile(path, '["a"]', "utf8");
    const legacy = z.array(z.string()).transform((items) => ({ items }));
    await expect(state(legacy).read()).resolves.toEqual({ items: ["a"] });

    await state(legacy).update(({ items }) => ({ items: [...items, "b"] }));
    expect(await readFile(path, "utf8")).toBe('{"version":1,"items":["a","b"]}');
  });

  it("loses no update when writers race", async () => {
    const writers = Array.from({ length: 12 }, (_, index) =>
      state().update(async ({ items }) => {
        // Yield inside the read-modify-write: a writer that read before this
        // one wrote would drop its item.
        await new Promise((resolve) => setTimeout(resolve, 1));
        return { items: [...items, `${index}`] };
      }),
    );
    await Promise.all(writers);

    const { items } = await state().read();
    expect(items.sort((a, b) => Number(a) - Number(b))).toEqual(
      Array.from({ length: 12 }, (_, index) => `${index}`),
    );
  });

  it("leaves the file untouched when the update returns undefined", async () => {
    await expect(state().update(() => undefined)).resolves.toEqual({ items: [] });
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
