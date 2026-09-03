import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { versionedArtifact } from "./versioned-artifact";

const Schema = z.object({
  repositoryKey: z.string(),
  items: z.array(z.string()),
});

describe("versionedArtifact", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "versioned-artifact-"));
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
