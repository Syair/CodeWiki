import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeAgent, type ResolveAgentResult } from "@/lib/agents";
import { deepenArea } from "./deepen-area";
import { WIKI_DIR } from "./read";

const fence = (json: string) => "```json\n" + json + "\n```";

const goodDetail = JSON.stringify({
  pages: [
    {
      title: "Outline pipeline",
      type: "flow",
      purpose: "How the outline pass works.",
      topic: "Document the outline pipeline.",
      candidate_references: [{ kind: "file", path: "src/a.ts" }],
    },
    {
      title: "Page schema",
      type: "module",
      purpose: "The frontmatter schema.",
      topic: "Document the page schema.",
      candidate_references: [],
    },
  ],
});

/** A resolver that hands back a fake agent (used for the propose path). */
const okAgent = (): ResolveAgentResult => ({
  ok: true,
  agent: createFakeAgent({ respond: fence(goodDetail) }),
});

function overviewPage(o: { id?: string; refs?: string[] }): string {
  const lines = [
    "---",
    ...(o.id ? [`id: ${o.id}`] : []),
    "title: The Area",
    "type: overview",
    "generated_at_sha: abc1234",
  ];
  if (o.refs && o.refs.length) {
    lines.push("references:");
    for (const p of o.refs) lines.push(`  - kind: file`, `    path: ${p}`);
  } else {
    lines.push("references: []");
  }
  lines.push("---", "", "# The Area", "");
  return lines.join("\n");
}

async function seed(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "deepen-area-"));
  await mkdir(join(dir, WIKI_DIR), { recursive: true });
  for (const [slug, contents] of Object.entries(files)) {
    await writeFile(join(dir, WIKI_DIR, `${slug}.mdx`), contents);
  }
  return dir;
}

describe("deepenArea", () => {
  let dir: string;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const opts = (overrides: Record<string, unknown> = {}) => ({
    cwd: dir,
    wikiDir: join(dir, WIKI_DIR),
    slug: "area",
    resolveAgent: okAgent,
    readAreaFile: async () => "",
    ...overrides,
  });

  it("returns not-found for a missing slug", async () => {
    dir = await seed({});
    expect(await deepenArea(opts())).toEqual({ status: "not-found" });
  });

  it("rejects a non-overview page", async () => {
    dir = await seed({
      area: [
        "---",
        "id: ID_A",
        "title: A flow",
        "type: flow",
        "generated_at_sha: abc1234",
        "references: []",
        "---",
        "",
        "Body.",
        "",
      ].join("\n"),
    });
    expect(await deepenArea(opts())).toEqual({ status: "not-overview" });
  });

  it("rejects an overview that cites no files", async () => {
    dir = await seed({ area: overviewPage({ id: "ID_A" }) });
    expect(await deepenArea(opts())).toEqual({ status: "no-files" });
  });

  it("reports agent-unavailable without generating — after the page validates", async () => {
    dir = await seed({ area: overviewPage({ id: "ID_A", refs: ["src/a.ts"] }) });
    const result = await deepenArea(
      opts({
        resolveAgent: (): ResolveAgentResult => ({
          ok: false,
          reason: "none-available",
          message: "No agent available on PATH",
        }),
      }),
    );
    expect(result).toEqual({
      status: "agent-unavailable",
      reason: "none-available",
      error: "No agent available on PATH",
    });
  });

  it("proposeOnly returns the proposal and generates nothing", async () => {
    dir = await seed({ area: overviewPage({ id: "ID_A", refs: ["src/a.ts"] }) });
    const result = await deepenArea(opts({ proposeOnly: true }));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.areaTitle).toBe("The Area");
    expect(result.files).toEqual(["src/a.ts"]);
    expect(result.proposed).toHaveLength(2);
    expect(result.created).toEqual([]);
  });

  // COD-94 / AC#1: a Coverage-scoped Area plan must prompt on *exactly* its
  // target set. The overview claims a documented connector (`src/aaa_doc.ts`,
  // which sorts first lexicographically) alongside the real gap (`src/zzz.ts`,
  // which sorts last). Before the fix, the prompt path recovered every claimed
  // file and lexicographically truncated — so the connector leaked in and a
  // late-sorting target could be dropped. With `targetFiles` threaded, the
  // prompt cites the gap and nothing but the gap.
  it("scopes the prompt to targetFiles, excluding documented/earlier-sorting files", async () => {
    dir = await seed({
      area: overviewPage({ id: "ID_A", refs: ["src/aaa_doc.ts", "src/zzz.ts"] }),
    });
    const agent = createFakeAgent({ respond: fence(goodDetail) });
    const result = await deepenArea(
      opts({
        proposeOnly: true,
        resolveAgent: (): ResolveAgentResult => ({ ok: true, agent }),
        targetFiles: ["src/zzz.ts"],
      }),
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.files).toEqual(["src/zzz.ts"]);

    const prompt = agent.calls[0]!.prompt;
    expect(prompt).toContain("src/zzz.ts");
    expect(prompt).not.toContain("src/aaa_doc.ts");
  });
});
