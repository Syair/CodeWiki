import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent } from "@/lib/agents";
import { createFakeGit } from "@/lib/git";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";
import { refreshPage } from "@/lib/wiki/page-refresh";
import { savePage } from "@/lib/wiki/save-page";
import { loadReviewQueue } from "./load";
import type { Project } from "@/lib/projects/registry";

const SOURCE = `export function login(user: string): boolean {
  return user.trim().length > 0;
}

export function logout(): void {}
`;

const refreshPatch = JSON.stringify({
  disposition: "patch",
  edits: [
    {
      find: "The login check currently accepts every non-empty user name.",
      replaceWith: "The login check now requires at least three characters.",
    },
  ],
  summary: "Update the login length rule.",
});

function projectWithBaseline(
  path: string,
  baselineIds: string[] | undefined,
  reviewedPageIds: string[] = [],
): Project {
  return {
    path,
    name: "fixture",
    addedAt: "2026-01-01T00:00:00.000Z",
    lastReviewedAt: "2026-06-01T00:00:00.000Z",
    ...(baselineIds === undefined ? {} : { reviewQueueBaselineIds: baselineIds }),
    ...(reviewedPageIds.length > 0 ? { reviewedPageIds } : {}),
  };
}

describe("review queue identity baseline", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "review-queue-integration-"));
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), SOURCE, "utf8");
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("keeps save_page updates out while admitting a genuinely new page", async () => {
    const git = createFakeGit({ headSha: "old0000", changedFiles: [] });
    const save = (over: Partial<Parameters<typeof savePage>[0]> = {}) =>
      savePage(
        {
          title: "Login handling",
          type: "flow",
          body:
            "# Login handling\n\n" +
            '<Citation path="src/auth.ts" symbol="login" />.\n',
          ...over,
        },
        { cwd, wikiDir, git },
      );

    const created = await save();
    expect(created.status).toBe("created");
    if (created.status !== "created") return;
    const baseline = (await loadWikiPages(wikiDir)).map(
      (page) => page.id ?? `slug:${page.slug}`,
    );
    const project = projectWithBaseline(cwd, baseline);

    const updated = await save({
      id: created.page.id,
      title: "Login lifecycle",
      body:
        "# Login lifecycle\n\n" +
        '<Citation path="src/auth.ts" symbol="logout" />.\n',
    });
    expect(updated.status).toBe("updated");
    expect(await loadReviewQueue(wikiDir, undefined, project)).toEqual([]);

    const newPage = await save({
      title: "Logout handling",
      body:
        "# Logout handling\n\n" +
        '<Citation path="src/auth.ts" symbol="logout" />.\n',
    });
    expect(newPage.status).toBe("created");
    if (newPage.status !== "created") return;
    expect(
      (await loadReviewQueue(wikiDir, undefined, project)).map((item) => item.id),
    ).toEqual([newPage.page.id]);
  });

  it("keeps refreshPage updates out under the same identity baseline", async () => {
    const id = "PAGE_LOGIN";
    const source = [
      "---",
      `id: ${id}`,
      "title: Login flow",
      "type: flow",
      "role: content",
      "parent: PARENT_AUTH",
      "provenance: direct",
      "generated_at_sha: old0000",
      "generated_at: 2026-05-01T00:00:00.000Z",
      "references:",
      "  - kind: symbol",
      "    path: src/auth.ts",
      "    symbol: login",
      "    body_hash: old-body",
      "    signature_hash: old-signature",
      "---",
      "",
      "# Login flow",
      "",
      "The login check currently accepts every non-empty user name.",
      "",
      '<Citation path="src/auth.ts" symbol="login" />',
      "",
    ].join("\n");
    await writeFile(join(wikiDir, "login-flow.mdx"), source, "utf8");

    const result = await refreshPage({
      slug: "login-flow",
      agent: createFakeAgent({ respond: refreshPatch }),
      cwd,
      wikiDir,
      git: createFakeGit({ headSha: "new0000", changedFiles: ["src/auth.ts"] }),
      now: () => new Date("2026-07-01T00:00:00.000Z"),
    });
    expect(result.status).toBe("updated");
    expect(await readFile(join(wikiDir, "login-flow.mdx"), "utf8")).toContain(
      "now requires at least three characters",
    );

    const project = projectWithBaseline(cwd, [id]);
    expect(await loadReviewQueue(wikiDir, undefined, project)).toEqual([]);
  });

  it("keeps an id stamped legacy page out via its captured slug identity", async () => {
    const writeLegacy = async (idLine: string, generatedAt: string) => {
      await writeFile(
        join(wikiDir, "legacy-page.mdx"),
        [
          "---",
          ...(idLine ? [idLine] : []),
          "title: Legacy page",
          "type: flow",
          "provenance: direct",
          "generated_at_sha: sha0000",
          `generated_at: ${generatedAt}`,
          "---",
          "",
          "# Legacy page",
          "",
        ].join("\n"),
        "utf8",
      );
    };

    await writeLegacy("", "2026-05-01T00:00:00.000Z");
    const project = projectWithBaseline(cwd, ["slug:legacy-page"]);
    await writeLegacy(
      "id: 01J00000000000000000000003",
      "2026-07-01T00:00:00.000Z",
    );

    expect(await loadReviewQueue(wikiDir, undefined, project)).toEqual([]);
  });

  it("still honors an individual reviewed-set dismissal", async () => {
    const result = await savePage(
      {
        title: "Login handling",
        type: "flow",
        body:
          "# Login handling\n\n" +
          '<Citation path="src/auth.ts" symbol="login" />.\n',
      },
      { cwd, wikiDir, git: createFakeGit({ headSha: "head0000" }) },
    );
    expect(result.status).toBe("created");
    if (result.status !== "created") return;

    const project = projectWithBaseline(cwd, undefined, [result.page.id]);
    expect(await loadReviewQueue(wikiDir, undefined, project)).toEqual([]);
  });
});
