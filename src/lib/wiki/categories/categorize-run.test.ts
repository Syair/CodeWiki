/**
 * Categorization as one core operation (COD-173).
 *
 * The recipe under test is short but order-dependent, and shared by the HTTP
 * route and `pnpm categorize`. These pin the two things it is for: the git
 * precondition refuses before anything is written, and the role migration runs
 * before the Agent sees the candidate set.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import { GIT_TIMED_OUT } from "@/lib/git-internal";
import { type GitPort } from "@/lib/git";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { loadPageDocs } from "@/lib/wiki/store/wiki-pages";
import { createFakeGit } from "@/test/fake-git";
import { createFakeAgent } from "@/test/agents";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { runCategorization } from "./categorize-run";

const fence = (json: string) => "```json\n" + json + "\n```";

/** Past the default size gate, so the rebalance asks the Agent. */
const PAGE_COUNT = 8;
const slugs = Array.from({ length: PAGE_COUNT }, (_, i) => `area-${i}`);

let root: string;
let wikiDir: string;

beforeEach(async () => {
  root = await scratchDir("codewiki-categorize-run-");
  wikiDir = join(root, WIKI_DIR);
  await mkdir(wikiDir, { recursive: true });
  // Legacy overview Pages: written before roles existed, so none carries one.
  for (const [i, slug] of slugs.entries()) {
    await writePage(
      slug,
      joinPage(
        {
          id: `ID_${i}`,
          title: `Area ${i}`,
          type: "overview",
          generated_at_sha: "abc1234",
          references: [{ kind: "file", path: `src/a${i}.ts` }],
        },
        `Area ${i} groups the src/a${i}.ts subsystem.\n`,
      ),
      { wikiDir },
    );
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (agent: Agent, git: GitPort = stampingGit({ cwd: root }).git) =>
  runCategorization({ cwd: root, wikiDir, agent, authority: "human", git });

const pageSources = () =>
  Promise.all(slugs.map((slug) => readFile(join(wikiDir, `${slug}.mdx`), "utf8")));

describe("the categorization recipe", () => {
  it("stamps explicit Areas before the Agent sees the candidate set", async () => {
    let rolesAtAgentTime: (string | undefined)[] = [];
    const agent: Agent = {
      ...createFakeAgent({ respond: [] }),
      async invoke() {
        if (rolesAtAgentTime.length === 0) {
          rolesAtAgentTime = (await loadPageDocs(wikiDir)).map((doc) => doc.data.role as string | undefined);
        }
        return { stdout: "no plan", stderr: "", code: 0 };
      },
    };

    const result = await run(agent);

    expect(rolesAtAgentTime).toEqual(slugs.map(() => "area"));
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && [...result.stamped].sort((a, b) => a.slug.localeCompare(b.slug))).toEqual(
      slugs.map((slug) => ({ slug, role: "area" })),
    );
  });

  it("files the stamped Areas under Categories anchored to the source root", async () => {
    const plan = {
      categories: [
        { title: "Front half", purpose: "First four.", pages: ["P0", "P1", "P2", "P3"] },
        { title: "Back half", purpose: "Last four.", pages: ["P4", "P5", "P6", "P7"] },
      ],
    };

    const result = await run(createFakeAgent({ respond: fence(JSON.stringify(plan)) }));

    expect(result).toMatchObject({ ok: true, rebalance: { ok: true, status: "applied" } });
    const docs = await loadPageDocs(wikiDir);
    expect(docs.filter((doc) => doc.data.role === "category")).toHaveLength(2);
    const areas = docs.filter((doc) => doc.id?.startsWith("ID_"));
    expect(areas.every((doc) => typeof doc.data.parent === "string")).toBe(true);
  });

  it("refuses without a HEAD to anchor to, before writing or invoking anything", async () => {
    const before = await pageSources();
    const agent = createFakeAgent({ respond: [] });

    const result = await run(agent, createFakeGit({}));

    expect(result).toMatchObject({ ok: false, reason: "no-git" });
    expect(result.ok || result.message).toContain(`${root} has none`);
    expect(agent.calls).toHaveLength(0);
    expect(await pageSources()).toEqual(before);
  });

  it("words a git timeout as one, not as a repository with no HEAD", async () => {
    const result = await run(createFakeAgent({ respond: [] }), {
      ...createFakeGit({}),
      headSha: async () => GIT_TIMED_OUT,
    });

    expect(result).toMatchObject({ ok: false, reason: "no-git" });
    expect(result.ok || result.message).toContain("did not answer in time");
    expect(result.ok || result.message).not.toContain("has none");
  });

  it("returns the engine's own failure rather than translating it", async () => {
    const result = await run(createFakeAgent({ respond: () => "no plan" }));

    expect(result).toMatchObject({ ok: true, rebalance: { ok: false } });
    expect(result.ok && !result.rebalance.ok && result.rebalance.error).toEqual(expect.any(String));
  });
});
