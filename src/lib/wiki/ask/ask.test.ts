import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DIST_DIR, distBundle } from "../../../../bin/dist-layout.mjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Agent, type AgentResult, type AgentToolset } from "@/lib/agents/agent";
import { createNativeAgent } from "@/lib/agents/runtime/native-agent";
import { askEvidencePack } from "@/lib/evidence/ask-evidence";
import type { EvidencePack } from "@/lib/evidence/pack";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { _clearPageBodyCorpusCache } from "@/lib/wiki/search/body-search";
import { ROUTED_RUNTIME_POLICY, observeAskTool, parseAskTranscript, runAskTurn, type AskTurn } from "./ask";
import type { PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import {
  FROZEN_ASK_CONFIGURATION,
  ROUTED_ASK_CONFIGURATION,
  type AskConfiguration,
  type AskRoutingPolicy,
  type AskRoutingRecord,
} from "./ask-routing";
import { CHECKOUT_BEHIND_MEANING } from "@/lib/wiki/placement/placement-summary";
import { WIKI_READ_TOOLS } from "@/lib/wiki/operations/wiki-read-tools";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent, answer, callTools, createScriptedModel } from "@/test/agents";
import { repositoryToolSet } from "@/lib/agents/repository-tools";

/**
 * A minimal on-disk wiki: two pages with distinct prose. No routing map is on
 * disk; the turn builds one from the Pages, as a fresh clone's reader would.
 */
let cwd: string;
let wikiDir: string;

const PAGE_A = `---
id: pg_aaaa1111
title: Drift detection
type: flow
generated_at_sha: 0000000000000000000000000000000000000000
references: []
---

Hashes are captured at generation time and compared at view time.

## Repair

A stale page is refreshed in place; a broken one asks for investigation.
`;

const PAGE_B = `---
id: pg_bbbb2222
title: Lag accounting
type: flow
generated_at_sha: 0000000000000000000000000000000000000000
references: []
---

Lag counts trunk commits after the freshness anchor that touched cited files.
`;

beforeEach(async () => {
  cwd = await scratchDir("ask-test-");
  wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  await writeFile(join(wikiDir, "drift-detection.mdx"), PAGE_A, "utf8");
  await writeFile(join(wikiDir, "lag-accounting.mdx"), PAGE_B, "utf8");
  _clearPageBodyCorpusCache();
});

afterEach(async () => {
  // Retries: on Windows a read the test abandoned (a failed pack) can hold the dir briefly.
  await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
});

const ANSWERED = JSON.stringify({ answer: "a", pages: [{ slug: "drift-detection" }] });

/** What an Agent on `toolChannel` is handed for one plain turn. */
async function handedTo(
  toolChannel: "api" | "mcp" | null,
  input: { question?: string; transcript?: AskTurn[] } = {},
) {
  const agent = createFakeAgent({ respond: ANSWERED, toolChannel });
  await runAskTurn({ agent, cwd, wikiDir, question: input.question ?? "q", appRoot: cwd, ...input });
  return agent.calls[0];
}

/** The read toolset an api-channel Agent is handed. */
async function askToolset(): Promise<AgentToolset> {
  return (await handedTo("api")).opts.toolset!;
}

/** Run one turn whose Agent answers `response`, and return the grounded answer. */
async function grounded(response: unknown) {
  const agent = createFakeAgent({ respond: JSON.stringify(response), toolChannel: "api" });
  const result = await runAskTurn({ agent, cwd, wikiDir, question: "q" });
  if (result.status !== "answered") throw new Error(`the turn did not answer: ${JSON.stringify(result)}`);
  return result;
}

describe("a transcript off the wire", () => {
  it("keeps well-formed turns within the window and an answer's bounds", () => {
    const turn = (i: number) => ({ question: `q${i}`, answer: `a${i}`, pageSlugs: Array.from({ length: 20 }, (_, n) => `p${n}`) });
    const wire: unknown[] = [...Array.from({ length: 10 }, (_, i) => turn(i)), { question: 1, answer: "a" }, null];

    const turns = parseAskTranscript(wire);

    // The malformed tail is dropped, not refused; the rest is the window's last turns.
    expect(turns.map((t) => t.question)).toEqual(["q6", "q7", "q8", "q9"]);
    expect(turns.every((t) => t.pageSlugs.length === 8)).toBe(true);
    expect(parseAskTranscript("not a transcript")).toEqual([]);
  });
});

describe("the Ask prompt", () => {
  it("resends only the last six turns of the transcript", async () => {
    const transcript: AskTurn[] = Array.from({ length: 10 }, (_, i) => ({
      question: `earlier question ${i}`,
      answer: `earlier answer ${i}`,
      pageSlugs: [],
    }));
    const { prompt } = await handedTo("api", { transcript });
    for (let i = 0; i < 10; i++) {
      if (i < 4) expect(prompt).not.toContain(`earlier question ${i}`);
      else expect(prompt).toContain(`earlier question ${i}`);
    }
  });

  it("includes catalog, transcript, contract, and the question", async () => {
    const { prompt } = await handedTo("api", {
      question: "how does repair work?",
      transcript: [{ question: "prior q", answer: "prior a", pageSlugs: ["drift-detection"] }],
    });
    expect(prompt).toContain("drift-detection — Drift detection");
    expect(prompt).toContain("prior q");
    expect(prompt).toContain("(cited: drift-detection)");
    expect(prompt).toContain('"answer"');
    expect(prompt).toContain("how does repair work?");
    // Tool-channel form: instructs tool use, carries no passages section.
    expect(prompt).toContain("search_wiki");
    expect(prompt).not.toContain("## Retrieved passages");
  });

});

describe("the Ask toolset", () => {
  it("exposes exactly the five read operations — no source, no writes", async () => {
    const toolset = await askToolset();
    const names = toolset.definitions.map((d) => d.function.name).sort();
    expect(names).toEqual([
      "capability_search",
      "find_related",
      "get_page",
      "get_routing_map",
      "search_wiki",
    ]);
    expect(names).not.toContain("get_source");
    expect(names).not.toContain("save_page");
    // The CLI allowlist names the same operations, fully qualified.
    const allowed = (await handedTo("mcp")).opts.toolset?.cli?.allowedTools;
    expect([...(allowed ?? [])].sort()).toEqual(names.map((n) => `mcp__codewiki__${n}`).sort());
  });

  it("tells the answering model what get_page's remedy, alternates and checkoutBehind mean", async () => {
    // The payload carries all three (ADR-0059); a model told only about
    // `changed` and `unchecked` would read a Checkout-behind citation as one
    // it may vouch for, or suggest a repair this checkout cannot make.
    const getPage = (await askToolset()).definitions.find(
      (d) => d.function.name === "get_page",
    )!;
    const { description } = getPage.function;

    expect(description).toContain("alternates");
    expect(description).toContain("remedy.instruction");
    // The Live endpoint's get_page and capability_search say it in these words too.
    expect(description).toContain(`Each citation in checkoutBehind was ${CHECKOUT_BEHIND_MEANING}.`);
    // The remedy's own words live only in remedyInstruction.
    expect(description).not.toMatch(/\bpull\b|unshallow|full history/i);
  });

  it("search_wiki returns passages from page prose", async () => {
    const toolset = await askToolset();
    const raw = await toolset.execute(
      "search_wiki",
      JSON.stringify({ query: "stale refreshed" }),
    );
    const parsed = JSON.parse(raw) as { hits: { slug: string; passage: string }[] };
    expect(parsed.hits.some((h) => h.slug === "drift-detection")).toBe(true);
  });

  it("search_wiki answers a whole question with partial matches, not silence", async () => {
    const toolset = await askToolset();
    const raw = await toolset.execute(
      "search_wiki",
      JSON.stringify({ query: "how does a stale page get refreshed" }),
    );
    const parsed = JSON.parse(raw) as {
      hits: { slug: string; missing: string[] }[];
    };
    expect(parsed.hits[0]?.slug).toBe("drift-detection");
    expect(parsed.hits[0]?.missing).toContain("how");
  });

  it("get_page reads a full page by slug", async () => {
    const toolset = await askToolset();
    const raw = await toolset.execute("get_page", JSON.stringify({ ref: "lag-accounting" }));
    const parsed = JSON.parse(raw) as { title: string; body: string; freshness: PageFreshness };
    expect(parsed.title).toBe("Lag accounting");
    expect(parsed.body).toContain("freshness anchor");
    // The same freshness the Live endpoint carries (ADR-0052): this fixture
    // cites nothing, which the answering model must be able to see.
    expect(parsed.freshness).toMatchObject({
      references: 0,
      role: "content",
      changed: [],
      checkoutBehind: [],
      remedy: null,
      alternates: expect.any(Array),
    });
  });

  it("get_page reads a page by its immutable id with no routing map on disk", async () => {
    // index.json is a rebuildable cache, never the source of truth: this
    // fixture has none, and a by-id read must rebuild it in memory, as the
    // Live endpoint's get_page does, rather than report no such page.
    const toolset = await askToolset();
    const parsed = JSON.parse(
      await toolset.execute("get_page", JSON.stringify({ ref: "pg_bbbb2222" })),
    ) as { slug?: string; title?: string; error?: string };
    expect(parsed).toMatchObject({ slug: "lag-accounting", title: "Lag accounting" });
  });

  it("get_page drift-checks the cited code under the source root", async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    const auth = "export function login(user: string): boolean {\n  return user.length > 0;\n}\n";
    await writeFile(join(cwd, "src", "auth.ts"), auth, "utf8");
    const source = [
      "---",
      "id: pg_cccc3333",
      "title: Login",
      "type: flow",
      "generated_at_sha: 0000000000000000000000000000000000000000",
      "references:",
      "  - kind: symbol",
      "    path: src/auth.ts",
      "    symbol: login",
      "---",
      "",
      "Login accepts any non-empty user.",
      "",
    ].join("\n");
    await writeFile(join(wikiDir, "login.mdx"), await captureReferenceHashes(source, cwd), "utf8");
    await writeFile(join(cwd, "src", "auth.ts"), auth.replace("user.length", "user.trim().length"), "utf8");

    const toolset = await askToolset();
    const parsed = JSON.parse(await toolset.execute("get_page", JSON.stringify({ ref: "login" }))) as {
      freshness: PageFreshness;
    };
    expect(parsed.freshness).toMatchObject({ state: "stale", references: 1 });
    expect(parsed.freshness.changed).toEqual([
      expect.objectContaining({ path: "src/auth.ts", symbol: "login", status: "stale" }),
    ]);
  });

  it("describes each tool as the Live endpoint's Unattended server does (ADR-0052)", async () => {
    // The CLI transport's Agent reads the spawned endpoint's descriptions,
    // which runs Unattended (see the MCP config test); this one must read the same.
    const definitions = (await askToolset()).definitions;
    for (const tool of WIKI_READ_TOOLS) {
      const definition = definitions.find((d) => d.function.name === tool.name)!;
      expect(definition.function.description).toBe(tool.description("unattended"));
    }
  });

  it("answers unknown tools and missing args with tool errors, not throws", async () => {
    const toolset = await askToolset();
    expect(JSON.parse(await toolset.execute("get_source", "{}"))).toHaveProperty("error");
    expect(JSON.parse(await toolset.execute("search_wiki", "{}"))).toHaveProperty("error");
  });
});

describe("grounding an answer", () => {
  it("drops unresolvable slugs and deduplicates the rest", async () => {
    const { pages } = await grounded({
      answer: "a",
      pages: [{ slug: "drift-detection" }, { slug: "drift-detection" }, { slug: "hallucinated-page" }],
    });
    expect(pages.map((p) => p.slug)).toEqual(["drift-detection"]);
    expect(pages[0].url).toContain("--pg_aaaa1111");
  });

  it("verifies verbatim quotes and flags paraphrases", async () => {
    const { quotes } = await grounded({
        answer: "a",
        pages: [{ slug: "drift-detection" }],
        quotes: [
          // Verbatim modulo whitespace folding.
          { slug: "drift-detection", quote: "A stale page is  refreshed in place" },
          // Paraphrase — one word changed.
          { slug: "drift-detection", quote: "A stale page is rebuilt in place" },
          // Valid text, hallucinated page — dropped with its slug.
          { slug: "no-such-page", quote: "A stale page is refreshed in place" },
          // Verbatim from the *raw* body (heading markup) — the get_page
          // haystack, absent from the stripped prose corpus.
          { slug: "drift-detection", quote: "## Repair" },
        ],
    });
    expect(quotes).toHaveLength(3);
    expect(quotes[0].verified).toBe(true);
    expect(quotes[1].verified).toBe(false);
    expect(quotes[2].verified).toBe(true);
  });

  it("keeps the first eight quotes in order instead of rejecting a longer list", async () => {
    const verbatim = { slug: "drift-detection", quote: "A stale page is refreshed in place" };
    const paraphrase = { slug: "drift-detection", quote: "A stale page is rebuilt in place" };
    const { quotes } = await grounded({
      answer: "a",
      pages: [{ slug: "drift-detection" }],
      // A paraphrase eighth, then two more verbatim quotes: the cap keeps the
      // Agent's order and never trades the paraphrase for a later verbatim one.
      quotes: [...Array.from({ length: 7 }, () => verbatim), paraphrase, verbatim, verbatim],
    });
    expect(quotes.map((q) => q.verified)).toEqual([true, true, true, true, true, true, true, false]);
  });

  it("verifies a stripped quote across two paragraphs of a section, never across sections", async () => {
    await writePoolPage();
    const { quotes } = await grounded({
        answer: "a",
        pages: [{ slug: "capacity-pool" }],
        quotes: [
          // Markup-stripped, as search_wiki and the EvidencePack serve it, and
          // across a paragraph break: the raw body has the backticks and bold.
          { slug: "capacity-pool", quote: "when done with the slot. If signal.aborted is already true" },
          // The same seam across the "## Limits" heading is not one passage.
          { slug: "capacity-pool", quote: "the call rejects at once. The pool is bounded" },
        ],
    });
    expect(quotes.map((q) => q.verified)).toEqual([true, false]);
  });
});

/**
 * A Page whose second section spans two paragraphs with markup in each, and
 * whose third has fenced code between its paragraphs.
 */
const POOL_PAGE = `---
id: pg_cccc3333
title: Capacity pool
type: flow
generated_at_sha: 0000000000000000000000000000000000000000
references: []
---

The pool bounds concurrent Agent invocations.

## Queue

A waiter calls \`release()\` when done with the slot.

If **signal.aborted** is already true, the call rejects at once.

## Limits

The pool is bounded by the configured limit.

\`\`\`ts
pool.grow(10);
\`\`\`

It shrinks when idle.
`;

async function writePoolPage(): Promise<void> {
  await writeFile(join(wikiDir, "capacity-pool.mdx"), POOL_PAGE, "utf8");
  _clearPageBodyCorpusCache();
}

describe("runAskTurn", () => {
  const answered = JSON.stringify({
    answer: "Refresh unless most citations drifted.",
    pages: [{ slug: "drift-detection" }, { slug: "made-up" }],
    quotes: [{ slug: "drift-detection", quote: "A stale page is refreshed in place" }],
  });

  it("passes the toolset on an api-channel agent and grounds the result", async () => {
    const agent = createFakeAgent({ respond: answered, toolChannel: "api" });
    const result = await runAskTurn({ agent, cwd, wikiDir, question: "refresh or regenerate?" });
    expect(result.status).toBe("answered");
    if (result.status !== "answered") return;
    expect(result.degraded).toBe(false);
    // Hallucinated slug dropped; real one resolved to a permalink.
    expect(result.pages.map((p) => p.slug)).toEqual(["drift-detection"]);
    expect(result.quotes[0]?.verified).toBe(true);
    expect(agent.calls[0].opts.toolset?.definitions.map((d) => d.function.name)).toContain("search_wiki");
    expect(agent.calls[0].opts.toolset?.cli).toBeUndefined();
  });

  it("falls back to the degraded single-round form when the agent has no channel", async () => {
    const agent = createFakeAgent({ respond: answered, toolChannel: null });
    const result = await runAskTurn({ agent, cwd, wikiDir, question: "stale refreshed repair" });
    expect(result.status).toBe("answered");
    if (result.status !== "answered") return;
    expect(result.degraded).toBe(true);
    // No toolset travels; the prompt carries pre-retrieved passages instead.
    expect(agent.calls[0].opts.toolset).toBeUndefined();
    expect(agent.calls[0].prompt).toContain("You have NO tools");
    expect(agent.calls[0].prompt).toContain("## Retrieved passages");
  });

  /** An mcp-channel turn, reading the MCP config while the Agent runs. */
  async function mcpTurn(appRoot = cwd) {
    let config: unknown = null;
    const agent = createFakeAgent({
      toolChannel: "mcp",
      respond: () => {
        config = JSON.parse(readFileSync(agent.calls[0].opts.toolset!.cli!.mcpConfigPath, "utf8"));
        return answered;
      },
    });
    const result = await runAskTurn({ agent, cwd, wikiDir, question: "q", appRoot });
    return { agent, result, config };
  }

  /** The command line of the one Live endpoint an mcp-channel turn attaches. */
  async function attachedEndpoint(appRoot: string) {
    const { config } = await mcpTurn(appRoot);
    const servers = Object.values(
      (config as { mcpServers: Record<string, { args: string[] }> }).mcpServers,
    );
    expect(servers).toHaveLength(1);
    return servers[0].args;
  }

  it("spawns the packaged MCP bundle from the published server's cwd, the dist dir (ADR-0008)", async () => {
    // bin/codewiki.mjs runs the web server with cwd at <pkg>/dist, and the
    // standalone server.js chdirs there too.
    const pkgRoot = join(cwd, "pkg");
    const bundle = distBundle(pkgRoot, "mcp");
    await mkdir(dirname(bundle), { recursive: true });
    await writeFile(bundle, "", "utf8");
    expect(await attachedEndpoint(join(pkgRoot, DIST_DIR))).toEqual([bundle]);
    expect(await attachedEndpoint(pkgRoot)).toEqual([bundle]);
  });

  it("falls back to the dev launcher in a source checkout with no built bundle", async () => {
    expect(await attachedEndpoint(cwd)).toEqual([join(cwd, "scripts", "mcp-dev.mjs")]);
  });

  it("attaches the MCP channel for an mcp-capable agent and cleans up its config", async () => {
    const { agent, result, config } = await mcpTurn();
    expect(result.status).toBe("answered");
    expect(config).not.toBeNull();
    const toolset = agent.calls[0].opts.toolset;
    expect(toolset?.cli?.allowedTools).toContain("mcp__codewiki__search_wiki");
    expect(toolset?.cli?.mcpConfigPath).toMatch(/mcp-.*\.json$/);
    expect(() => readFileSync(toolset!.cli!.mcpConfigPath)).toThrow(/ENOENT/);
  });

  it("spawns its Live endpoint read-only and Unattended, whatever CI says (ADR-0052, ADR-0059)", async () => {
    const { config } = await mcpTurn();
    const servers = Object.values(
      (config as { mcpServers: Record<string, { env: Record<string, string> }> }).mcpServers,
    );
    expect(servers).toHaveLength(1);
    expect(servers[0].env).toMatchObject({
      CODEWIKI_TARGET: cwd,
      CODEWIKI_WIKI_DIR: wikiDir,
      CODEWIKI_MCP_READONLY: "1",
      CODEWIKI_MCP_AUTHORITY: "unattended",
    });
  });

  it("reports a failure when the agent cannot produce valid JSON", async () => {
    const agent = createFakeAgent({ respond: "not json at all", toolChannel: "api" });
    const result = await runAskTurn({ agent, cwd, wikiDir, question: "q" });
    expect(result.status).toBe("failed");
  });
});

describe("observeAskTool (COD-209)", () => {
  it("reads success as ok with an item count, never content", () => {
    expect(observeAskTool(JSON.stringify({ hits: [{ slug: "a" }, { slug: "b" }] }))).toEqual({
      outcome: "ok",
      items: 2,
    });
    expect(observeAskTool(JSON.stringify({ id: "p", body: "text" }))).toEqual({ outcome: "ok" });
  });

  it("names each failure the toolset answers, whatever its wording", async () => {
    const toolset = await askToolset();
    const observe = async (name: string, args: unknown) =>
      observeAskTool(await toolset.execute(name, JSON.stringify(args))).outcome;

    expect(await observe("search_wiki", {})).toBe("invalid-arguments");
    expect(await observe("search_wiki", { query: "x", limit: 0 })).toBe("invalid-arguments");
    expect(await observe("get_page", { ref: "no-such-page" })).toBe("not-found");
    expect(await observe("get_source", { path: "src/a.ts" })).toBe("unknown-tool");
    expect(observeAskTool("not json").outcome).toBe("error");
  });
});

describe("runAskTurn with an EvidencePack (COD-204)", () => {
  const answered = JSON.stringify({
    answer: "A stale page is refreshed.",
    pages: [{ slug: "drift-detection" }],
    quotes: [{ slug: "drift-detection", quote: "A stale page is refreshed in place" }],
  });

  it("leaves the prompt as the baseline's when evidence is off", async () => {
    const agent = createFakeAgent({ respond: answered, toolChannel: "api" });
    await runAskTurn({ agent, cwd, wikiDir, question: "how is a stale page repaired?" });
    expect(agent.calls[0].prompt).not.toContain("## Evidence pack");
  });

  it("pre-selects verbatim Page prose into the prompt and reports the pack", async () => {
    const agent = createFakeAgent({ respond: answered, toolChannel: "api" });
    const packs: EvidencePack[] = [];
    const result = await runAskTurn({
      agent,
      cwd,
      wikiDir,
      question: "how is a stale page repaired?",
      evidence: { config: { budgetTokens: 2000 }, onPack: (pack) => packs.push(pack) },
    });
    expect(result.status).toBe("answered");
    expect(packs).toHaveLength(1);
    const [pack] = packs;
    expect(pack.items[0]).toMatchObject({ id: "wiki:drift-detection#1", form: "full" });
    expect(pack.usedTokens).toBeLessThanOrEqual(2000);
    // The worktree is no repository, so the revision is the wiki's alone.
    expect(pack.revision.sha).toBeNull();
    const prompt = agent.calls[0].prompt;
    expect(prompt).toContain("## Evidence pack");
    expect(prompt).toContain("### [drift-detection] Drift detection › Repair");
    expect(prompt).toContain("A stale page is refreshed in place; a broken one asks for investigation.");
    // The tools stay available: the pack narrows the search, it does not replace it.
    expect(prompt).toContain("Use the tools for anything they lack.");
    expect(agent.calls[0].opts.toolset?.definitions.length).toBeGreaterThan(0);
  });

  it("verifies a quote copied from a pack section across its paragraph break", async () => {
    await writePoolPage();
    const pack = await askEvidencePack({ cwd, wikiDir }, "when is the slot released?", {
      config: { budgetTokens: 2000 },
    });
    const item = pack.items.find((candidate) => candidate.id === "wiki:capacity-pool#1");
    expect(item?.form).toBe("full");
    const [first, second] = item!.text.split("\n\n");
    expect(second).toBeDefined();
    // The tail of one paragraph and the head of the next, exactly as rendered.
    const quote = `${first.slice(-24)}\n\n${second.slice(0, 32)}`;
    const { quotes } = await grounded({
      answer: "a",
      pages: [{ slug: "capacity-pool" }],
      quotes: [{ slug: "capacity-pool", quote }],
    });
    expect(quotes[0]?.verified).toBe(true);
  });

  it("verifies a quote across code the pack passage omits, as ADR-0052's amendment allows", async () => {
    await writePoolPage();
    const pack = await askEvidencePack({ cwd, wikiDir }, "how is the pool bounded?", {
      config: { budgetTokens: 2000 },
    });
    const item = pack.items.find((candidate) => candidate.id === "wiki:capacity-pool#2");
    // The fenced code leaves no trace in the passage, so the model sees these
    // two sentences as adjacent and the check has to agree.
    expect(item?.text).toBe("The pool is bounded by the configured limit.\n\nIt shrinks when idle.");
    const { quotes } = await grounded({
      answer: "a",
      pages: [{ slug: "capacity-pool" }],
      quotes: [
        { slug: "capacity-pool", quote: "the configured limit. It shrinks when idle." },
        // The code itself is never prose, so it cannot be quoted into the seam.
        { slug: "capacity-pool", quote: "the configured limit. pool.grow(10); It shrinks" },
      ],
    });
    expect(quotes.map((q) => q.verified)).toEqual([true, false]);
  });

  it("does not ask for tools in the degraded form, which has none", async () => {
    const agent = createFakeAgent({ respond: answered, toolChannel: null });
    const result = await runAskTurn({
      agent,
      cwd,
      wikiDir,
      question: "how is a stale page repaired?",
      evidence: { config: { budgetTokens: 2000 } },
    });
    expect(result.status).toBe("answered");
    const prompt = agent.calls[0].prompt;
    expect(agent.calls[0].opts.toolset).toBeUndefined();
    expect(prompt).toContain(
      "You have NO tools. Answer in one round from the evidence pack, passages and catalog below — nothing else.",
    );
    expect(prompt).toContain("## Evidence pack");
    expect(prompt).not.toContain("Use the tools");
  });

  it("drives the native runtime with the pack in its first request", async () => {
    const model = createScriptedModel([
      callTools({ id: "c1", name: "get_page", arguments: JSON.stringify({ ref: "drift-detection" }) }),
      answer(answered),
    ]);
    const agent = createNativeAgent({
      id: "scripted",
      adapter: model,
      repositoryTools: {
        ...repositoryToolSet(),
        createExecutor: () => {
          throw new Error("Ask injects its own toolset");
        },
      },
    });
    const result = await runAskTurn({
      agent,
      cwd,
      wikiDir,
      question: "how is a stale page repaired?",
      evidence: { config: { budgetTokens: 2000 } },
    });
    expect(result.status).toBe("answered");
    if (result.status !== "answered") return;
    expect(result.quotes[0]?.verified).toBe(true);
    const user = model.requests[0].messages.find((message) => message.role === "user");
    expect(user && "content" in user ? user.content : "").toContain("## Evidence pack");
    expect(model.requests[0].tools?.map((tool) => tool.function.name)).toContain("get_page");
  });
});

describe("runAskTurn with routing (COD-208)", () => {
  const grounded = JSON.stringify({
    answer: "In place.",
    pages: [{ slug: "drift-detection" }],
    quotes: [{ slug: "drift-detection", quote: "A stale page is refreshed in place" }],
  });
  const paraphrased = JSON.stringify({
    answer: "In place.",
    pages: [{ slug: "drift-detection" }],
    quotes: [{ slug: "drift-detection", quote: "Stale pages get rebuilt from scratch" }],
  });
  const OVERLOADED = { stdout: "API Error: 529 Overloaded. Try again in a moment.", stderr: "", code: 1 };
  // Thresholds at zero: these tests are about the attempts, not the decision.
  const POLICY: AskRoutingPolicy = {
    routedKinds: ["locate"],
    maxQuestionChars: 400,
    maxTranscriptTurns: 0,
    minTopScore: 0,
    minMargin: 0,
    minConfidence: 0,
  };
  const LOCATE = "Where is a stale page repaired?";

  /** A fake that reports itself as the frozen configuration. */
  function frozen(respond: Parameters<typeof createFakeAgent>[0]["respond"]) {
    return { ...createFakeAgent({ respond, toolChannel: "api" }), ...FROZEN_ASK_CONFIGURATION, id: "deepseek" };
  }

  async function routed(input: {
    question?: string;
    routedAgent: Agent | null;
    fallbackAgent: Agent;
    signal?: AbortSignal;
    transcript?: AskTurn[];
    attemptTimeoutMs?: number;
    now?: () => number;
  }) {
    const records: AskRoutingRecord[] = [];
    const built: AskConfiguration[] = [];
    const runtimePolicies: unknown[] = [];
    const packs: string[] = [];
    let clock = 0;
    const result = await runAskTurn({
      agent: input.fallbackAgent,
      cwd,
      wikiDir,
      question: input.question ?? LOCATE,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.transcript ? { transcript: input.transcript } : {}),
      routing: {
        enabled: true,
        policy: POLICY,
        createAgent: async (configuration, runtimePolicy) => {
          built.push(configuration);
          runtimePolicies.push(runtimePolicy);
          return input.routedAgent;
        },
        onRecord: (record) => records.push(record),
        onPack: (pack) => packs.push(pack.packId),
        now: input.now ?? (() => (clock += 10)),
        ...(input.attemptTimeoutMs ? { attemptTimeoutMs: input.attemptTimeoutMs } : {}),
      },
    });
    expect(records).toHaveLength(1);
    return { result, record: records[0], built, runtimePolicies, packs };
  }

  /** An API-transport failure, as the native runtime reports one. */
  function apiFailure(invocation: AgentResult["invocation"]) {
    return { stdout: "", stderr: "DeepSeek failed.", code: 1, invocation };
  }

  /** A routed Agent that answers only once its signal aborts, as a hung request does. */
  function hanging(): Agent & { calls: number } {
    const agent = {
      id: "deepseek",
      version: null,
      model: ROUTED_ASK_CONFIGURATION.model,
      effort: ROUTED_ASK_CONFIGURATION.effort,
      toolChannel: "api" as const,
      calls: 0,
      invoke: (_prompt: string, opts: { signal?: AbortSignal } = {}) => {
        agent.calls += 1;
        return new Promise<AgentResult>((resolve) => {
          const done = () => resolve({ stdout: "", stderr: "", code: 143 });
          if (opts.signal?.aborted) done();
          else opts.signal?.addEventListener("abort", done, { once: true });
        });
      },
    };
    return agent;
  }

  it("answers on the routed configuration when its answer passes the gate", async () => {
    const routedAgent = createFakeAgent({ respond: grounded, toolChannel: "api" });
    const fallbackAgent = frozen(grounded);
    const { result, record, built, runtimePolicies, packs } = await routed({ routedAgent, fallbackAgent });
    expect(built).toEqual([ROUTED_ASK_CONFIGURATION]);
    // One request per provider round: the routed attempt's one try is one request.
    expect(runtimePolicies).toEqual([ROUTED_RUNTIME_POLICY]);
    expect(result).toMatchObject({ status: "answered", configuration: ROUTED_ASK_CONFIGURATION });
    expect(record.decision).toMatchObject({ route: "routed", reasons: ["eligible"] });
    expect(record.attempts).toEqual([
      { configuration: ROUTED_ASK_CONFIGURATION, outcome: "answered", cause: null, durationMs: 10 },
    ]);
    expect(record.fallback).toBeNull();
    // The record names the pack the decision and the routed attempt read.
    expect(record.packId).toMatch(/^[0-9a-f]{64}$/);
    // The pack the routed prompt read is reported once, for the trace.
    expect(packs).toEqual([record.packId]);
    expect(routedAgent.calls).toHaveLength(1);
    expect(fallbackAgent.calls).toHaveLength(0);
    // The routed prompt carries the pack the decision read: the 8k hybrid
    // EvidencePack the evaluation measured (ADR-0069).
    const prompt = routedAgent.calls[0].prompt;
    expect(prompt).toContain("## Evidence pack");
    expect(prompt).toContain("A stale page is refreshed in place");
    expect(prompt).toContain("within a 8000-token budget");
  });

  it.each([
    ["provider-error", { stdout: "", stderr: "boom", code: 1 }],
    ["capacity", OVERLOADED],
    ["malformed", "not json at all"],
    ["quality-gate", paraphrased],
  ] as const)("falls back once on %s, after a single routed call", async (cause, response) => {
    const routedAgent = createFakeAgent({ respond: response, toolChannel: "api" });
    const fallbackAgent = frozen(grounded);
    const { result, record } = await routed({ routedAgent, fallbackAgent });
    expect(result).toMatchObject({ status: "answered", configuration: FROZEN_ASK_CONFIGURATION });
    expect(record.fallback).toBe(cause);
    expect(record.attempts.map((a) => [a.outcome, a.cause])).toEqual([
      [cause === "quality-gate" ? "answered" : "failed", cause],
      ["answered", null],
    ]);
    // No transient retry and no validation retry on the routed path.
    expect(routedAgent.calls).toHaveLength(1);
    expect(fallbackAgent.calls).toHaveLength(1);
    // The fallback is the pre-routing turn: no pack unless the caller asked.
    expect(routedAgent.calls[0].prompt).toContain("## Evidence pack");
    expect(fallbackAgent.calls[0].prompt).not.toContain("## Evidence pack");
  });

  it.each([
    ["capacity", { transport: "api", terminalReason: "provider-error", transientCause: "rate-limit" }],
    ["capacity", { transport: "api", terminalReason: "provider-capacity", transientCause: "capacity" }],
    ["provider-error", { transport: "api", terminalReason: "network-error", transientCause: "network" }],
    ["provider-error", { transport: "api", terminalReason: "provider-error", transientCause: "unavailable" }],
    ["malformed", { transport: "api", terminalReason: "malformed-response", transientCause: "malformed-body" }],
    ["malformed", { transport: "api", terminalReason: "malformed-response" }],
    ["provider-error", { transport: "api", terminalReason: "tool-budget-exhausted" }],
  ] as const)("names an API failure %s by what it was (%j)", async (cause, invocation) => {
    const routedAgent = createFakeAgent({ respond: apiFailure({ ...invocation }), toolChannel: "api" });
    const { record } = await routed({ routedAgent, fallbackAgent: frozen(grounded) });
    expect(record.fallback).toBe(cause);
    expect(record.attempts.map((a) => a.cause)).toEqual([cause, null]);
  });

  it("falls back on its own deadline, and the fallback still answers", async () => {
    const routedAgent = hanging();
    const fallbackAgent = frozen(grounded);
    const { result, record } = await routed({ routedAgent, fallbackAgent, attemptTimeoutMs: 20 });
    expect(result).toMatchObject({ status: "answered", configuration: FROZEN_ASK_CONFIGURATION });
    expect(record.fallback).toBe("timeout");
    expect(record.attempts.map((a) => [a.outcome, a.cause])).toEqual([
      ["failed", "timeout"],
      ["answered", null],
    ]);
    expect(routedAgent.calls).toBe(1);
    expect(fallbackAgent.calls).toHaveLength(1);
  });

  it("never falls back when the caller cancels during the routed attempt", async () => {
    const controller = new AbortController();
    const routedAgent = hanging();
    const fallbackAgent = frozen(grounded);
    setTimeout(() => controller.abort(), 20);
    const { result, record } = await routed({
      routedAgent,
      fallbackAgent,
      signal: controller.signal,
      attemptTimeoutMs: 60_000,
    });
    expect(result).toEqual({ status: "failed", message: "Cancelled" });
    expect(record.attempts.map((a) => a.outcome)).toEqual(["cancelled"]);
    expect(record.fallback).toBeNull();
    expect(fallbackAgent.calls).toHaveLength(0);
  });

  it("records a cancellation during the fallback as cancelled, not as a failure", async () => {
    const controller = new AbortController();
    const routedAgent = createFakeAgent({ respond: { stdout: "", stderr: "boom", code: 1 }, toolChannel: "api" });
    const fallbackAgent = frozen(() => {
      controller.abort();
      return grounded;
    });
    const { result, record } = await routed({ routedAgent, fallbackAgent, signal: controller.signal });
    expect(result).toEqual({ status: "failed", message: "Cancelled" });
    expect(record.attempts.map((a) => [a.outcome, a.cause])).toEqual([
      ["failed", "provider-error"],
      ["cancelled", null],
    ]);
    expect(record.fallback).toBe("provider-error");
  });

  it("starts no fallback when the caller cancels between the attempts", async () => {
    const controller = new AbortController();
    const routedAgent = createFakeAgent({ respond: paraphrased, toolChannel: "api" });
    const fallbackAgent = frozen(grounded);
    let ticks = 0;
    // The second tick is read just after the routed attempt returns.
    const now = () => {
      ticks += 1;
      if (ticks === 2) controller.abort();
      return ticks * 10;
    };
    const { result, record } = await routed({ routedAgent, fallbackAgent, signal: controller.signal, now });
    expect(result).toEqual({ status: "failed", message: "Cancelled" });
    expect(record.fallback).toBeNull();
    expect(record.attempts.map((a) => [a.outcome, a.cause])).toEqual([["answered", "quality-gate"]]);
    expect(fallbackAgent.calls).toHaveLength(0);
  });

  it.each([
    ["another Agent", { ...createFakeAgent({ respond: grounded, toolChannel: "api" }), id: "claude", model: "opus" }],
    ["the frozen model at another effort", { ...frozen(grounded), effort: "max" }],
  ] as const)("keeps %s on the caller's Agent, and builds no pack for it", async (_label, agent) => {
    const { result, record, built, packs } = await routed({ routedAgent: null, fallbackAgent: agent });
    expect(result.status).toBe("answered");
    expect(built).toEqual([]);
    expect(packs).toEqual([]);
    expect(record.decision.reasons).toEqual(["agent-not-frozen"]);
    expect(record.decision.configuration).toMatchObject({ agentId: agent.id, effort: agent.effort });
    expect(record.packId).toBeNull();
  });

  it("keeps a follow-up on the caller's Agent", async () => {
    const { record, built } = await routed({
      routedAgent: null,
      fallbackAgent: frozen(grounded),
      transcript: [{ question: "What is drift?", answer: "A hash mismatch.", pageSlugs: ["drift-detection"] }],
    });
    expect(built).toEqual([]);
    expect(record.decision.reasons).toEqual(["follow-up"]);
    expect(record.packId).toBeNull();
  });

  it("answers a kept question even when the wiki cannot be read for a pack", async () => {
    // A directory where a Page file should be makes every full-wiki read
    // throw. Quote checks read the wiki too, so these answers quote nothing.
    await mkdir(join(wikiDir, "broken.mdx"));
    const unquoted = JSON.stringify({ answer: "In place.", pages: [{ slug: "drift-detection" }], quotes: [] });
    const kept = await routed({
      routedAgent: null,
      fallbackAgent: { ...createFakeAgent({ respond: unquoted, toolChannel: "api" }), id: "claude" },
    });
    expect(kept.result.status).toBe("answered");
    expect(kept.record.decision.reasons).toEqual(["agent-not-frozen"]);
    // A routable question whose pack fails falls back for lack of retrieval.
    const routedAgent = createFakeAgent({ respond: unquoted, toolChannel: "api" });
    const unread = await routed({ routedAgent, fallbackAgent: frozen(unquoted) });
    expect(unread.result.status).toBe("answered");
    expect(unread.record.decision.reasons).toEqual(["no-retrieval"]);
    expect(unread.record.packId).toBeNull();
    expect(routedAgent.calls).toHaveLength(0);
  });

  it("falls back when the routed Agent cannot be built", async () => {
    const fallbackAgent = frozen(grounded);
    const { result, record } = await routed({ routedAgent: null, fallbackAgent });
    expect(result.status).toBe("answered");
    expect(record.fallback).toBe("unavailable");
    expect(record.attempts.map((a) => a.outcome)).toEqual(["failed", "answered"]);
  });

  it("never falls back from a cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    const routedAgent = createFakeAgent({ respond: grounded, toolChannel: "api" });
    const fallbackAgent = frozen(grounded);
    const { result, record } = await routed({ routedAgent, fallbackAgent, signal: controller.signal });
    expect(result).toEqual({ status: "failed", message: "Cancelled" });
    expect(record.attempts.map((a) => a.outcome)).toEqual(["cancelled"]);
    expect(record.fallback).toBeNull();
    expect(fallbackAgent.calls).toHaveLength(0);
  });

  it("bounds a failing fallback by its own retries, and counts both attempts", async () => {
    const routedAgent = createFakeAgent({ respond: "not json", toolChannel: "api" });
    const fallbackAgent = frozen("still not json");
    const { result, record } = await routed({ routedAgent, fallbackAgent });
    expect(result.status).toBe("failed");
    // One routed call, then the fallback's two validation attempts, and no more.
    expect(routedAgent.calls).toHaveLength(1);
    expect(fallbackAgent.calls).toHaveLength(2);
    expect(record.attempts.map((a) => [a.outcome, a.cause, a.durationMs])).toEqual([
      ["failed", "malformed", 10],
      ["failed", "malformed", 10],
    ]);
    // The cause that started the fallback, not the fallback's own.
    expect(record.fallback).toBe("malformed");
  });

  it("runs a question outside the routed class on the caller's Agent, as before routing", async () => {
    const question = "What happens to a stale page?";
    const fallbackAgent = frozen(grounded);
    const { result, record, built } = await routed({ question, routedAgent: null, fallbackAgent });
    expect(built).toEqual([]);
    expect(result).toMatchObject({ status: "answered", configuration: FROZEN_ASK_CONFIGURATION });
    expect(record.decision.reasons).toEqual(["kind-not-routed"]);
    expect(record.attempts).toHaveLength(1);
    const plain = frozen(grounded);
    await runAskTurn({ agent: plain, cwd, wikiDir, question });
    expect(fallbackAgent.calls[0].prompt).toBe(plain.calls[0].prompt);
  });

  it("does nothing when routing is disabled", async () => {
    const records: AskRoutingRecord[] = [];
    const agent = frozen(grounded);
    const result = await runAskTurn({
      agent,
      cwd,
      wikiDir,
      question: LOCATE,
      routing: { enabled: false, createAgent: async () => null, onRecord: (r) => records.push(r) },
    });
    expect(result.status).toBe("answered");
    expect(result).not.toHaveProperty("configuration");
    expect(records).toEqual([]);
  });
});
