import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RoutingMap } from "@/lib/wiki/routing-map";
import {
  buildCompleteSnapshotPublication,
  canonicalJson,
  loadPermittedAssets,
} from "./complete-snapshot";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const page = (id: string, slug: string, content: string) => ({
  slug,
  source: `---\nid: ${id}\ntitle: ${slug}\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\n${content}\n`,
});

function map(ids: Array<[string, string]>): RoutingMap {
  return {
    version: 4,
    pages: ids.map(([id, slug]) => ({
      id, slug, path: `${slug}.mdx`, url: `/wiki/${slug}--${id}`,
      title: slug, type: "flow", parent: null, provenance: null,
      references: [], symbols: [], files: [], lines: [], capabilities: [],
    })),
    byFile: {},
    bySymbol: {},
  };
}

describe("complete snapshot manifest", () => {
  it("is deterministic across input ordering and independent of source revision", () => {
    const pages = [page("page-b", "b", "B"), page("page-a", "a", "A")];
    const first = buildCompleteSnapshotPublication({
      pages,
      routingMap: map([["page-b", "b"], ["page-a", "a"]]),
      assets: [],
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });
    const retry = buildCompleteSnapshotPublication({
      pages: [...pages].reverse(),
      routingMap: map([["page-b", "b"], ["page-a", "a"]]),
      assets: [],
      sourceRef: "feature",
      sourceCommitSha: "def5678",
    });
    expect(retry.manifestJson).toBe(first.manifestJson);
    expect(retry.wikiRevision).toBe(first.wikiRevision);
    expect(retry.sourceRevision).not.toEqual(first.sourceRevision);
  });

  it("includes Routing map and asset content in the wiki revision", () => {
    const base = {
      pages: [page("page-a", "a", "A")],
      routingMap: map([["page-a", "a"]]),
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    };
    const withoutAsset = buildCompleteSnapshotPublication({ ...base, assets: [] });
    const withAsset = buildCompleteSnapshotPublication({
      ...base,
      assets: [{ path: "images/a.png", mediaType: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
    });
    expect(withAsset.wikiRevision).not.toBe(withoutAsset.wikiRevision);
  });

  it("rejects a Routing map that omits or adds Pages", () => {
    expect(() => buildCompleteSnapshotPublication({
      pages: [page("page-a", "a", "A")],
      routingMap: map([]),
      assets: [],
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    })).toThrow(/exactly the published Pages/);
  });

  it("canonicalizes object keys recursively", () => {
    expect(canonicalJson({ z: 1, a: { y: 2, b: 3 } })).toBe('{"a":{"b":3,"y":2},"z":1}');
  });

  it("uploads only referenced, magic-byte-validated local images", async () => {
    const root = await mkdtemp(join(tmpdir(), "codewiki-cloud-assets-"));
    tempDirs.push(root);
    await mkdir(join(root, "images"));
    await writeFile(
      join(root, "images", "screen.png"),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const assets = await loadPermittedAssets(root, [
      { source: '<Screenshot src="images/screen.png" alt="screen" />' },
    ]);
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ path: "images/screen.png", mediaType: "image/png" });
  });

  it("rejects remote asset URLs before filesystem access", async () => {
    const root = await mkdtemp(join(tmpdir(), "codewiki-cloud-assets-"));
    tempDirs.push(root);
    await expect(
      loadPermittedAssets(root, [
        { source: '<Screenshot src="https://example.test/tracker.svg" alt="x" />' },
      ]),
    ).rejects.toThrow(/local relative path/);
  });
});
