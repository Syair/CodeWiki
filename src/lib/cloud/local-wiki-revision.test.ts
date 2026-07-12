import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localWikiRevision } from "./local-wiki-revision";

const roots: string[] = [];
const page = "---\nid: reconnect-page\ntitle: Reconnect Page\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\nPortable wiki content.\n";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("localWikiRevision", () => {
  it("is independent of machine path and detects changed wiki content", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-wiki-revision-"));
    roots.push(root);
    const first = join(root, "machine-a", "wiki");
    const second = join(root, "machine-b", "another-repo", "wiki");
    await Promise.all([mkdir(first, { recursive: true }), mkdir(second, { recursive: true })]);
    await Promise.all([
      writeFile(join(first, "reconnect-page.mdx"), page),
      writeFile(join(second, "reconnect-page.mdx"), page),
    ]);
    const [firstRevision, secondRevision] = await Promise.all([
      localWikiRevision(first),
      localWikiRevision(second),
    ]);
    expect(firstRevision).toEqual(secondRevision);

    await writeFile(join(second, "reconnect-page.mdx"), page.replace("Portable", "Changed"));
    await expect(localWikiRevision(second)).resolves.not.toEqual(firstRevision);
  });
});
