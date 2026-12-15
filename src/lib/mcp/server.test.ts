import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execSync } from "node:child_process";
import { access, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import type { PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { CHECKOUT_BEHIND_MEANING, NO_MAIN_CHECKOUT_FETCH } from "@/lib/wiki/placement/placement-summary";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { writeRoutingMap } from "@/lib/wiki/store/routing-map";
import type { McpAuthority } from "./authority";
import { createCodewikiMcpServer, parseReadOnlyEnv } from "./server";
import { scratchDir } from "@/test/scratch-dir";
import {
  MCP_READ_TOOL_NAMES,
  MCP_IMPACT_HINT_TOOL_NAMES,
  MCP_TOOL_NAMES,
  MCP_UNATTENDED_TOOL_NAMES,
} from "./tool-names";

async function pageAt(
  wikiDir: string,
  slug: string,
  title: string,
  type = "flow",
) {
  const src = ["---", `id: ${slug.toUpperCase()}`, `title: ${title}`, `type: ${type}`, "generated_at_sha: abc1234", "---", "", `# ${title}`, "", "Body text.", ""].join("\n");
  await writeFile(join(wikiDir, `${slug}.mdx`), src, "utf8");
}

async function page(dir: string, slug: string, title: string, type = "flow") {
  await pageAt(join(dir, WIKI_DIR), slug, title, type);
}

/**
 * For a case that builds a real repository, or reads through the drift tools:
 * each read opens an Evidence placement, up to a dozen git spawns,
 * and each write reads HEAD, which a loaded Windows runner can stretch past
 * vitest's default 5s (1-2s here under a full suite, 5s for the heaviest).
 */
const GIT_HEAVY = { timeout: 20_000 };

/**
 * Every construction names its authority. CI runs this suite with
 * CI=true, so a server left to its env default would run Unattended there and
 * drop revalidate_page; only the env-default cases below leave it unset.
 */
async function connect(opts: { readOnly?: boolean; authority?: McpAuthority } = {}) {
  return attach(createCodewikiMcpServer({ authority: "direct", ...opts }));
}

async function attach(server: ReturnType<typeof createCodewikiMcpServer>) {
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { server, client };
}

describe("the env default authority", () => {
  beforeEach(() => { vi.stubEnv("CODEWIKI_MCP_IMPACT_HINTS", undefined); });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** The tool list of a server left to its env default (readOnly pinned off). */
  async function defaultTools(): Promise<string[]> {
    const { client } = await attach(createCodewikiMcpServer({ readOnly: false }));
    return (await client.listTools()).tools.map((t) => t.name).sort();
  }

  it("advertises the compact schemas only on opt-in and keeps the endpoint read-only", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const flag of [undefined, "oops", "0", "1"]) {
      vi.stubEnv("CODEWIKI_MCP_IMPACT_HINTS", flag);
      const { client, server } = await attach(createCodewikiMcpServer({ authority: "unattended", readOnly: true }));
      try {
        const list = (await client.listTools()).tools;
        const expected = [...MCP_READ_TOOL_NAMES, ...(flag === "1" ? MCP_IMPACT_HINT_TOOL_NAMES : [])];
        expect(list.map(t => t.name).sort()).toEqual(expected.sort());
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    }
  });

  it("runs Unattended under CI when no authority variable is set", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("CODEWIKI_MCP_AUTHORITY", undefined);
    expect(await defaultTools()).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
  });

  it("keeps direct authority without CI or an authority variable", async () => {
    vi.stubEnv("CI", undefined);
    vi.stubEnv("CODEWIKI_MCP_AUTHORITY", undefined);
    expect(await defaultTools()).toEqual([...MCP_TOOL_NAMES]);
  });

  it("takes CODEWIKI_MCP_AUTHORITY over CI in both directions", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("CODEWIKI_MCP_AUTHORITY", "direct");
    expect(await defaultTools()).toEqual([...MCP_TOOL_NAMES]);

    vi.stubEnv("CI", undefined);
    vi.stubEnv("CODEWIKI_MCP_AUTHORITY", "unattended");
    expect(await defaultTools()).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
  });

  it("runs Unattended, with one warning, on CODEWIKI_MCP_AUTHORITY=human", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("CI", undefined);
    vi.stubEnv("CODEWIKI_MCP_AUTHORITY", "human");
    expect(await defaultTools()).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("CODEWIKI_MCP_AUTHORITY");
  });
});

describe("parseReadOnlyEnv", () => {
  const warnings: string[] = [];
  const parse = (raw: string | undefined) =>
    parseReadOnlyEnv(raw, (m) => {
      warnings.push(m);
    });
  beforeEach(() => {
    warnings.length = 0;
  });

  it("treats the affirmative spellings as read-only", () => {
    for (const raw of ["1", "true", "TRUE", "yes", "on", " on "]) {
      expect(parse(raw), raw).toBe(true);
    }
    expect(warnings).toEqual([]);
  });

  it("treats unset, empty and the negative spellings as writable", () => {
    // The bug this replaces: `Boolean(env)` made every one of these enable
    // read-only, so `CODEWIKI_MCP_READONLY=0` withheld save_page.
    for (const raw of [undefined, "", "  ", "0", "false", "FALSE", "no", "off"]) {
      expect(parse(raw), String(raw)).toBe(false);
    }
    expect(warnings).toEqual([]);
  });

  it("enables read-only with a warning on an unrecognized value", () => {
    expect(parse("maybe")).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("CODEWIKI_MCP_READONLY");
  });
});

describe("createCodewikiMcpServer", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;
  const prevWikiDir = process.env.CODEWIKI_WIKI_DIR;
  const prevAgent = process.env.CODEWIKI_AGENT;

  beforeEach(async () => {
    vi.stubEnv("CODEWIKI_MCP_IMPACT_HINTS", undefined);
    cwd = await scratchDir("mcp-server-");
    await mkdir(join(cwd, WIKI_DIR), { recursive: true });
    process.env.CODEWIKI_TARGET = cwd;
    delete process.env.CODEWIKI_WIKI_DIR;
    delete process.env.CODEWIKI_AGENT;
    await page(cwd, "login-flow", "Login flow");
    await page(cwd, "retry-logic", "Retry logic");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    process.env.CODEWIKI_TARGET = prevTarget;
    if (prevWikiDir === undefined) delete process.env.CODEWIKI_WIKI_DIR;
    else process.env.CODEWIKI_WIKI_DIR = prevWikiDir;
    process.env.CODEWIKI_AGENT = prevAgent;
    await rm(cwd, { recursive: true, force: true });
  });

  it("exposes the read tools plus the mutating tools under direct authority", async () => {
    const { client } = await connect({ authority: "direct" });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    // Exact equality against the declared surface (tool-names.ts): addTool's
    // name type catches a registration the list lacks; this catches a listed
    // name nothing registers. scripts/mcp-bundle.test.ts asserts the same
    // list against the shipped bundle.
    expect(names).toEqual([...MCP_TOOL_NAMES]);
    expect(names).toEqual(expect.arrayContaining(["save_page", "revalidate_page", "repair_crosslink"]));
    // expand is gone from the MCP surface entirely: the caller is
    // itself an agent, so the write operation is save_page — never a nested
    // generation Agent.
    expect(names).not.toContain("expand");
  });

  it("drops revalidate_page under unattended authority, keeping save_page and repair_crosslink", async () => {
    // An Unattended run never Revalidates. save_page stays: its
    // creates remain, and it refuses updates itself (below).
    const { client } = await connect({ authority: "unattended" });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
    expect(names).not.toContain("revalidate_page");
    expect(names).toEqual(expect.arrayContaining(["save_page", "repair_crosslink"]));
  });

  it("runs Unattended when handed an authority other than direct (the endpoint never holds human)", async () => {
    const { client } = await connect({ authority: "human" as McpAuthority });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...MCP_UNATTENDED_TOOL_NAMES]);
  });

  it("advertises forbidden in save_page's output schema", async () => {
    const { client } = await connect({ authority: "unattended" });
    const savePage = (await client.listTools()).tools.find((t) => t.name === "save_page");
    const status = (savePage?.outputSchema?.properties as Record<string, { enum?: string[] }>)
      .status;
    // Additive: every status the tool returned before is still listed.
    expect(status.enum).toEqual(
      expect.arrayContaining(["created", "updated", "duplicate", "invalid", "busy", "forbidden"]),
    );
  });

  describe("tool texts follow the authority (unattended mode amends the tool mapping)", () => {
    /** Every Agent-facing text a server publishes before any call. */
    async function surfaceText(opts: { readOnly?: boolean; authority: McpAuthority }) {
      const { client } = await connect(opts);
      // Tool descriptions, input-field descriptions and output schemas alike.
      const { tools } = await client.listTools();
      const { resources } = await client.listResources();
      const guide = await client.readResource({ uri: "codewiki://authoring-guide" });
      const guideTool = await client.callTool({ name: "get_authoring_guide", arguments: {} });
      const instructions = client.getInstructions();
      return JSON.stringify({ instructions, tools, resources, guide, guideTool });
    }
    /** Advice an Unattended endpoint would refuse: an update by id. */
    const UPDATE_ADVICE = /save_page`? (with|and) its `?id/;

    it("sends its standing rules on initialize, worded by authority", async () => {
      // The rules the shipped skills used to carry alone, so a client without
      // them still learns them (instructions.ts).
      const direct = (await connect({ authority: "direct" })).client.getInstructions() ?? "";
      expect(direct).toContain("never by hand");
      expect(direct).toContain("Consolidation");
      expect(direct).toContain("check_drift once");
      const unattended = (await connect({ authority: "unattended" })).client.getInstructions() ?? "";
      expect(unattended).toContain("runs Unattended");
      expect(unattended).not.toContain("check_drift once");
      const readOnly = (await connect({ readOnly: true })).client.getInstructions() ?? "";
      expect(readOnly).toContain("read-only");
      expect(readOnly).not.toMatch(/save_page|revalidate_page/);
    });

    it("sends a direct Agent to the update and Revalidation tools it lists", async () => {
      // Pins both patterns to real text, so their absence under unattended
      // authority below is not vacuous.
      const text = await surfaceText({ authority: "direct" });
      expect(text).toContain("revalidate_page");
      expect(text).toMatch(UPDATE_ADVICE);
    });

    it("never sends an Unattended Agent to revalidate_page or a save_page update", async () => {
      // The Unattended endpoint lists no revalidate_page and refuses
      // every save_page update, so no text may route an Agent to either.
      for (const readOnly of [false, true]) {
        const text = await surfaceText({ readOnly, authority: "unattended" });
        expect(text, `readOnly=${readOnly}`).not.toContain("revalidate_page");
        expect(text, `readOnly=${readOnly}`).not.toMatch(UPDATE_ADVICE);
        expect(text, `readOnly=${readOnly}`).toContain("runs Unattended");
      }
    });

    it("maps the rewriting repairs to no tool in get_page's description, keeping the remedy rule", async () => {
      const { client } = await connect({ authority: "unattended" });
      const getPage = (await client.listTools()).tools.find((tool) => tool.name === "get_page");
      const description = getPage?.description ?? "";
      expect(description).toContain("refresh, regenerate and revalidate map to no tool here");
      expect(description).toContain("report the recommendation");
      expect(description).toContain("stop and report remedy.instruction instead");
      expect(description).toContain(CHECKOUT_BEHIND_MEANING);
    });

    it("names the main checkout in every tool description that sends a human to fetch and confirm", async () => {
      // The user's decision of 2026-09-25: only the common dir's FETCH_HEAD
      // validates a confirmation, so an Agent relaying a hand-off that dropped
      // the main checkout would send the human to a fetch that cannot count.
      // A description sees no clone, so it also words the fetch through the
      // common dir, for a clone with no main checkout.
      for (const authority of ["direct", "unattended"] as const) {
        const { client } = await connect({ authority });
        const { tools } = await client.listTools();
        const handOffs = tools.filter((tool) => /confirm\w* in CodeWiki/.test(tool.description ?? ""));
        const names = handOffs.map((tool) => tool.name);
        expect(names, authority).toContain("save_page");
        if (authority === "direct") expect(names).toContain("revalidate_page");
        for (const tool of handOffs) {
          expect(tool.description, `${authority} ${tool.name}`).toContain(
            "in the code repository's main checkout",
          );
          expect(tool.description, `${authority} ${tool.name}`).toContain(NO_MAIN_CHECKOUT_FETCH);
        }
      }
    });

    it("answers a duplicate with a hand-off, not an update, in check_dedup's summary", async () => {
      const { client } = await connect({ authority: "unattended" });
      const hit = await client.callTool({ name: "check_dedup", arguments: { concept: "login" } });
      expect((hit.structuredContent as { duplicate: boolean }).duplicate).toBe(true);
      const [summary] = hit.content as { type: string; text: string }[];
      expect(summary.text).not.toContain("update that page");
      expect(summary.text).toContain("runs Unattended");

      const { client: direct } = await connect({ authority: "direct" });
      const directHit = await direct.callTool({ name: "check_dedup", arguments: { concept: "login" } });
      const [directSummary] = directHit.content as { type: string; text: string }[];
      expect(directSummary.text).toContain("update that page instead of creating a new one");
    });
  });

  it("describes Checkout behind in its one wording, and leaves a remedy's words to remedy.instruction", async () => {
    // Both tools can hand an Agent a Checkout-behind citation. A
    // description that paraphrased the remedy would be a second wording that
    // can drift from remedyInstruction's; get_page's payload carries the real one.
    const { client } = await connect();
    const { tools } = await client.listTools();
    for (const name of ["get_page", "capability_search"]) {
      const description = tools.find((tool) => tool.name === name)?.description ?? "";
      expect(description, name).toContain(CHECKOUT_BEHIND_MEANING);
      expect(description, name).toContain("remedy");
      expect(description, name).not.toMatch(/\bpull\b|unshallow|full history/i);
    }
  });

  it("omits the mutating tools in read-only mode, keeping the read tools", async () => {
    const { client } = await connect({ readOnly: true });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    // The gate withholds exactly the write set and nothing else — the health
    // reads (check_dedup, get_coverage, check_drift) mutate nothing and must
    // survive it.
    expect(names).toEqual([...MCP_READ_TOOL_NAMES].sort());
    // Named literally: a write tool misfiled into the read list would make the
    // equality above pass with it exposed.
    for (const name of ["save_page", "revalidate_page", "repair_crosslink"]) {
      expect(names).not.toContain(name);
    }
  });

  it("find_related returns structured matches", async () => {
    const { client } = await connect();
    const res = await client.callTool({ name: "find_related", arguments: { query: "login" } });
    expect(res.isError).toBeFalsy();
    const related = (res.structuredContent as { related: { slug: string }[] }).related;
    expect(related.some((r) => r.slug === "login-flow")).toBe(true);
  });

  it("get_page returns a page, and errors on a miss", async () => {
    const { client } = await connect();
    const ok = await client.callTool({ name: "get_page", arguments: { ref: "login-flow" } });
    expect(ok.isError).toBeFalsy();
    expect((ok.structuredContent as { title: string }).title).toBe("Login flow");
    // Every read carries the reader's freshness verdict. This
    // fixture cites nothing, which the Agent is told before the body.
    expect((ok.structuredContent as { freshness: { references: number } }).freshness.references).toBe(0);
    const [first] = ok.content as { type: string; text: string }[];
    expect(first.text).toMatch(/^> Not drift-tracked: this Page cites no code/);

    const miss = await client.callTool({ name: "get_page", arguments: { ref: "nope" } });
    expect(miss.isError).toBe(true);
  });

  it("get_page drift-checks citations against the source root, not an external wiki dir", GIT_HEAVY, async () => {
    const wikiDir = await scratchDir("mcp-freshness-wiki-");
    try {
      process.env.CODEWIKI_WIKI_DIR = wikiDir;
      await mkdir(join(cwd, "src"), { recursive: true });
      const auth = [
        "export function login(user: string): boolean {",
        "  return user.length > 0;",
        "}",
        "",
        "export function logout(): void {}",
        "",
      ].join("\n");
      await writeFile(join(cwd, "src", "auth.ts"), auth, "utf8");
      const source = [
        "---",
        "id: AUTH",
        "title: Auth",
        "type: flow",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: symbol",
        "    path: src/auth.ts",
        "    symbol: login",
        "  - kind: lines",
        "    path: src/auth.ts",
        "    lines: [5, 5]",
        "---",
        "",
        "# Auth",
        "",
        "Login accepts any non-empty user.",
        "",
      ].join("\n");
      await writeFile(join(wikiDir, "auth.mdx"), await captureReferenceHashes(source, cwd), "utf8");
      await writeFile(
        join(cwd, "src", "auth.ts"),
        auth.replace("user.length", "user.trim().length").replace("void {}", "void { return; }"),
        "utf8",
      );
      const { client } = await connect();
      // Listing first makes the client validate structuredContent against the
      // declared output schema on every call below.
      await client.listTools();

      const res = await client.callTool({ name: "get_page", arguments: { ref: "auth" } });
      expect(res.isError).toBeFalsy();
      const freshness = (res.structuredContent as { freshness: PageFreshness }).freshness;
      // Stale, not Broken: resolved under the wiki dir, src/auth.ts would not exist.
      expect(freshness).toMatchObject({ state: "stale", references: 2, role: "content" });
      expect(freshness.changed).toEqual([
        expect.objectContaining({ path: "src/auth.ts", symbol: "login", status: "stale" }),
        expect.objectContaining({ path: "src/auth.ts", lines: [5, 5], status: "stale" }),
      ]);
      const [first] = res.content as { type: string; text: string }[];
      expect(first.text.startsWith("> ")).toBe(true);
      expect(first.text).toContain("src/auth.ts#login (stale), src/auth.ts:5-5 (stale)");
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("get_page resolves an id with no index.json on disk", async () => {
    // index.json is a rebuildable cache, not the source of truth,
    // and a fresh clone or a `git clean` leaves it absent. get_routing_map
    // already rebuilt in memory; get_page consulted the map without building
    // it, so by-id lookups failed on exactly the wikis that need them most.
    // An id that is not also the slug — on a case-insensitive filesystem the
    // uppercased slug would resolve as a filename and prove nothing.
    await writeFile(
      join(cwd, WIKI_DIR, "queue-worker.mdx"),
      [
        "---",
        "id: PGID9Q",
        "title: Queue worker",
        "type: flow",
        "generated_at_sha: abc1234",
        "---",
        "",
        "# Queue worker",
        "",
      ].join("\n"),
      "utf8",
    );
    await expect(access(join(cwd, WIKI_DIR, "index.json"))).rejects.toThrow();
    const { client } = await connect();
    const res = await client.callTool({
      name: "get_page",
      arguments: { ref: "PGID9Q" },
    });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { slug: string }).slug).toBe("queue-worker");
    // Still a read: resolving an id must not materialize the map.
    await expect(access(join(cwd, WIKI_DIR, "index.json"))).rejects.toThrow();
  });

  it("read-only map reads of a fresh clone write nothing, not even the trust key", GIT_HEAVY, async () => {
    // A committed map with no machine-local key: what a clone checks out.
    // The key would be a write under `.cache/`, which
    // CODEWIKI_MCP_READONLY promises not to make.
    const wikiDir = join(cwd, WIKI_DIR);
    await writeRoutingMap(wikiDir);
    await rm(join(wikiDir, ".cache"), { recursive: true, force: true });
    const entries = (await readdir(wikiDir)).sort();
    const committed = await readFile(join(wikiDir, "index.json"), "utf8");

    const { client } = await connect({ readOnly: true });
    for (const [name, args] of [
      ["get_routing_map", {}],
      ["get_page", { ref: "RETRY-LOGIC" }],
      ["find_related", { query: "login" }],
      ["check_dedup", { concept: "login" }],
      ["capability_search", { query: "login" }],
    ] as const) {
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError, name).toBeFalsy();
    }

    expect((await readdir(wikiDir)).sort()).toEqual(entries);
    expect(await readFile(join(wikiDir, "index.json"), "utf8")).toBe(committed);
  });

  it("get_routing_map returns the slimmed navigation map", async () => {
    const { client } = await connect();
    const res = await client.callTool({ name: "get_routing_map", arguments: {} });
    expect(res.isError).toBeFalsy();
    const map = res.structuredContent as Record<string, unknown> & {
      version: number;
      pages: Record<string, unknown>[];
    };
    expect(map.version).toBe(5);
    expect(map.pages.length).toBe(2);
    // Slimmed for the wire: the reverse indexes and per-page citation units are
    // dropped, so the payload carries only what an agent navigates on.
    expect(map.byFile).toBeUndefined();
    expect(map.bySymbol).toBeUndefined();
    const entry = map.pages[0];
    expect(entry.purpose).toEqual(expect.any(String));
    expect(entry).toHaveProperty("id");
    expect(entry).toHaveProperty("url");
    expect(entry).toHaveProperty("references");
    expect(entry).toHaveProperty("capabilities");
    expect(entry.symbols).toBeUndefined();
    expect(entry.files).toBeUndefined();
    expect(entry.lines).toBeUndefined();
    expect(map.pagination).toMatchObject({ limit: 50, offset: 0, total: 2, hasMore: false });
  });

  it("paginates and filters get_routing_map deterministically", async () => {
    const { client } = await connect();
    const first = await client.callTool({
      name: "get_routing_map",
      arguments: { limit: 1, offset: 0 },
    });
    const firstMap = first.structuredContent as {
      pages: { slug: string }[];
      pagination: { total: number; hasMore: boolean; nextOffset: number | null };
    };
    expect(firstMap.pages.map((page) => page.slug)).toEqual(["login-flow"]);
    expect(firstMap.pagination).toMatchObject({
      total: 2,
      hasMore: true,
      nextOffset: 1,
    });

    const second = await client.callTool({
      name: "get_routing_map",
      arguments: { limit: 1, offset: firstMap.pagination.nextOffset },
    });
    const secondMap = second.structuredContent as {
      pages: { slug: string }[];
      pagination: { total: number; hasMore: boolean; nextOffset: number | null };
    };
    expect(secondMap.pages.map((page) => page.slug)).toEqual(["retry-logic"]);
    expect(secondMap.pagination).toMatchObject({ total: 2, hasMore: false, nextOffset: null });

    const filtered = await client.callTool({
      name: "get_routing_map",
      arguments: { filter: "LOGIN" },
    });
    expect(
      (filtered.structuredContent as { pages: { slug: string }[] }).pages.map((page) => page.slug),
    ).toEqual(["login-flow"]);
  });

  it("serves the routing-map resource", async () => {
    const { client } = await connect();
    const res = await client.readResource({ uri: "codewiki://routing-map" });
    expect(res.contents[0].mimeType).toBe("application/json");
    const map = JSON.parse((res.contents[0] as { text: string }).text);
    expect(map.pages).toHaveLength(2);
    expect(map.pagination).toMatchObject({ offset: 0, total: 2, hasMore: false });
  });

  it("serves query routing-map pages and rejects invalid continuation values", async () => {
    const { client } = await connect();
    const page = await client.readResource({
      uri: "codewiki://routing-map?limit=1&offset=1",
    });
    const map = JSON.parse((page.contents[0] as { text: string }).text) as {
      pages: { slug: string }[];
      pagination: { offset: number; nextOffset: number | null };
    };
    expect(map.pages.map((entry) => entry.slug)).toEqual(["retry-logic"]);
    expect(map.pagination).toMatchObject({ offset: 1, nextOffset: null });

    await expect(
      client.readResource({ uri: "codewiki://routing-map?limit=not-an-int" }),
    ).rejects.toThrow();
    await expect(
      client.readResource({ uri: "codewiki://routing-map?offset=-1" }),
    ).rejects.toThrow();
  });

  it("serves a page resource by slug", async () => {
    const { client } = await connect();
    const res = await client.readResource({ uri: "codewiki://page/retry-logic" });
    expect((res.contents[0] as { text: string }).text).toContain("Body text.");
  });

  it("get_source returns a Source window with citedBy", async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "util.ts"),
      "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
      "utf8",
    );
    const { client } = await connect();
    const res = await client.callTool({
      name: "get_source",
      arguments: { path: "src/util.ts", lines: "2-3" },
    });
    expect(res.isError).toBeFalsy();
    const w = res.structuredContent as {
      path: string;
      startLine: number;
      endLine: number;
      body: string;
      truncated: boolean;
      citedBy: unknown[];
    };
    expect(w.path).toBe("src/util.ts");
    expect(w.startLine).toBe(2);
    expect(w.endLine).toBe(3);
    expect(w.body).toBe("export const b = 2;\nexport const c = 3;");
    expect(w.truncated).toBe(true);
    expect(w.citedBy).toEqual([]); // the fixture pages cite nothing
    expect(JSON.stringify(res.content)).toContain("export const b = 2;");
  });

  it("get_source maps domain failures to isError with the code", async () => {
    const { client } = await connect();
    const escape = await client.callTool({
      name: "get_source",
      arguments: { path: "../evil.ts" },
    });
    expect(escape.isError).toBe(true);
    expect(JSON.stringify(escape.content)).toContain("escapes-root");

    const missing = await client.callTool({
      name: "get_source",
      arguments: { path: "src/nope.ts" },
    });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toContain("not-found");
  });

  it("capability_search hits on intent words the symbol name doesn't contain", async () => {
    // The capability index's motivating case: the caller searches by concept
    // ("sum total prices"); the symbol is named for its implementation
    // (computeCartValue). grep would return nothing — the authored
    // purpose-prose bridges the gap.
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "cart.ts"),
      "export function computeCartValue(items: { price: number }[]) {\n" +
        "  return items.reduce((s, i) => s + i.price, 0);\n" +
        "}\n",
      "utf8",
    );
    const src = [
      "---",
      "id: CART",
      "title: Cart module",
      "type: module",
      "generated_at_sha: abc1234",
      "capabilities:",
      "  - path: src/cart.ts",
      "    symbol: computeCartValue",
      "    purpose: sum the total price of all items in a shopping cart",
      "    status: internal",
      "---",
      "",
      "# Cart module",
      "",
    ].join("\n");
    await writeFile(join(cwd, WIKI_DIR, "cart-module.mdx"), src, "utf8");

    const { client } = await connect();
    const res = await client.callTool({
      name: "capability_search",
      arguments: { query: "sum total prices" },
    });
    expect(res.isError).toBeFalsy();
    const caps = (
      res.structuredContent as {
        capabilities: {
          symbol: string;
          status: string;
          stale: boolean;
          driftState: string;
          verifiable: boolean;
          checkoutBehind: boolean;
          page: { slug: string };
        }[];
      }
    ).capabilities;
    expect(caps).toHaveLength(1);
    expect(caps[0].symbol).toBe("computeCartValue");
    // No git here: placement cannot prove the Page newer, so it was compared.
    expect(caps[0].checkoutBehind).toBe(false);
    // `internal` is distinguishable from `exported`: the corrective action is
    // "export this one", and the text summary says so.
    expect(caps[0].status).toBe("internal");
    expect(caps[0].stale).toBe(false);
    expect(caps[0].driftState).toBe("unknown");
    expect(caps[0].verifiable).toBe(false);
    expect(caps[0].page.slug).toBe("cart-module");
    expect(JSON.stringify(res.content)).toContain("export it, don't rewrite");
  });

  it("reads the repo the caller names, not the ambient CODEWIKI_TARGET", GIT_HEAVY, async () => {
    // A monorepo agent points every call at the package it is working in. A
    // read tool without `cwd` silently answers about a different
    // wiki than the one the agent is reasoning about.
    const other = await scratchDir("mcp-other-");
    try {
      await mkdir(join(other, WIKI_DIR), { recursive: true });
      await page(other, "queue-draining", "Queue draining");
      const { client } = await connect();

      const got = await client.callTool({
        name: "get_page",
        arguments: { ref: "queue-draining", cwd: other },
      });
      expect(got.isError).toBeFalsy();
      expect((got.structuredContent as { title: string }).title).toBe("Queue draining");

      const map = await client.callTool({
        name: "get_routing_map",
        arguments: { cwd: other },
      });
      const pages = (map.structuredContent as { pages: { slug: string }[] }).pages;
      expect(pages.map((p) => p.slug)).toEqual(["queue-draining"]);

      const related = await client.callTool({
        name: "find_related",
        arguments: { query: "queue", cwd: other },
      });
      const hits = (related.structuredContent as { related: { slug: string }[] }).related;
      expect(hits.map((r) => r.slug)).toEqual(["queue-draining"]);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("reads and writes through an out-of-repo wiki bound to the source root", GIT_HEAVY, async () => {
    const wikiDir = await scratchDir("mcp-external-wiki-");
    try {
      process.env.CODEWIKI_TARGET = cwd;
      process.env.CODEWIKI_WIKI_DIR = wikiDir;
      await pageAt(wikiDir, "external-queue", "External queue");
      execSync("git init -q", { cwd });
      execSync(
        'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init',
        { cwd },
      );
      const { client } = await connect();

      const got = await client.callTool({
        name: "get_page",
        arguments: { ref: "external-queue" },
      });
      expect(got.isError).toBeFalsy();
      expect((got.structuredContent as { title: string }).title).toBe(
        "External queue",
      );

      const saved = await client.callTool({
        name: "save_page",
        arguments: {
          title: "External writes",
          type: "module",
          body: "# External writes\n\nStored outside the source repository.\n",
        },
      });
      expect(saved.isError).toBeFalsy();
      expect((saved.structuredContent as { status: string }).status).toBe(
        "created",
      );
      await expect(
        readFile(join(wikiDir, "external-writes.mdx"), "utf8"),
      ).resolves.toContain("Stored outside the source repository.");
      await expect(
        readFile(join(cwd, WIKI_DIR, "external-writes.mdx"), "utf8"),
      ).rejects.toThrow();
    } finally {
      await rm(wikiDir, { recursive: true, force: true });
    }
  });

  it("never requires CODEWIKI_AGENT (no nested generation)", async () => {
    // beforeEach deletes CODEWIKI_AGENT; construction and every tool must
    // work without it. save_page is exercised in its own suite below.
    const { client } = await connect();
    const res = await client.callTool({
      name: "find_related",
      arguments: { query: "login" },
    });
    expect(res.isError).toBeFalsy();
  });

  it("serves the authoring guide as a resource and a tool mirror", async () => {
    const { client } = await connect({ readOnly: true });
    const res = await client.readResource({ uri: "codewiki://authoring-guide" });
    const text = (res.contents[0] as { text: string }).text;
    expect(res.contents[0].mimeType).toBe("text/markdown");
    expect(text).toContain("# CodeWiki authoring guide");
    expect(text).toContain("## Citation model");

    const tool = await client.callTool({
      name: "get_authoring_guide",
      arguments: {},
    });
    expect(tool.isError).toBeFalsy();
    expect(JSON.stringify(tool.content)).toContain("CodeWiki authoring guide");
  });

  it("check_dedup answers the dedup precheck without writing", async () => {
    await page(cwd, "login-alt", "Login alternative");
    const { client } = await connect({ readOnly: true }); // read-only survives
    const hit = await client.callTool({
      name: "check_dedup",
      arguments: { concept: "login", limit: 2 },
    });
    expect(hit.isError).toBeFalsy();
    const dup = hit.structuredContent as {
      duplicate: boolean;
      page?: { slug: string };
    };
    expect(dup.duplicate).toBe(true);
    expect(dup.page?.slug).toBe("login-alt");
    expect((dup as { matches?: { page: { slug: string }; score: number }[] }).matches).toEqual([
      expect.objectContaining({
        page: expect.objectContaining({ slug: "login-alt" }),
        score: 1,
      }),
      expect.objectContaining({
        page: expect.objectContaining({ slug: "login-flow" }),
        score: 1,
      }),
    ]);

    const miss = await client.callTool({
      name: "check_dedup",
      arguments: { concept: "database sharding strategy" },
    });
    expect((miss.structuredContent as { duplicate: boolean }).duplicate).toBe(false);
  });

  it("get_coverage classifies the file universe and ranks the gap list", GIT_HEAVY, async () => {
    // Coverage's denominator is the tracked-file walk, so the target must be
    // a git repo with the source files in the index.
    execSync("git init -q", { cwd });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "auth.ts"),
      'import { session } from "./session";\nexport const a = session;\n',
      "utf8",
    );
    await writeFile(join(cwd, "src", "session.ts"), "export const session = 1;\n", "utf8");
    execSync("git add src", { cwd });

    // An Area overview stamps both files (jurisdiction, not documentation)…
    await writeFile(
      join(cwd, WIKI_DIR, "auth-area.mdx"),
      [
        "---",
        "id: AUTHAREA",
        "title: Auth",
        "type: overview",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: file",
        "    path: src/auth.ts",
        "  - kind: file",
        "    path: src/session.ts",
        "---",
        "",
        "# Auth",
        "",
      ].join("\n"),
      "utf8",
    );
    // …while a flow's authored citation documents only auth.ts.
    await writeFile(
      join(cwd, WIKI_DIR, "login.mdx"),
      [
        "---",
        "id: LOGIN",
        "title: Login",
        "type: flow",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: file",
        "    path: src/auth.ts",
        "---",
        "",
        "# Login",
        "",
      ].join("\n"),
      "utf8",
    );

    const { client } = await connect({ readOnly: true }); // read-only survives
    const res = await client.callTool({ name: "get_coverage", arguments: {} });
    expect(res.isError).toBeFalsy();
    const report = res.structuredContent as {
      totals: { files: number; documented: number; mapped: number; unmapped: number };
      areas: { overview: { slug: string }; documented: number; mapped: number }[];
      gaps: { path: string; tier: string; bridge: boolean; area: { slug: string } | null }[];
      gapsTruncated: boolean;
      bridgeGaps: unknown[];
    };
    expect(report.totals).toEqual({ files: 2, documented: 1, mapped: 1, unmapped: 0 });
    expect(report.areas).toHaveLength(1);
    expect(report.areas[0]).toMatchObject({ documented: 1, mapped: 1 });
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({
      path: "src/session.ts",
      tier: "mapped",
      area: expect.objectContaining({ slug: "auth-area" }),
    });
    expect(report.gapsTruncated).toBe(false);
    // Two files have no shortest path through a third: nothing bridges.
    expect(report.gaps[0].bridge).toBe(false);
    expect(report.bridgeGaps).toEqual([]);

    // Read-only means the wiki dir is untouched, not merely that the write
    // tools are absent: the import-graph snapshot behind Coverage is computed
    // in memory and its derived artifact is never persisted.
    await expect(access(join(cwd, WIKI_DIR, ".cache"))).rejects.toThrow();
  });

  it("persists the import-graph cache when not read-only", GIT_HEAVY, async () => {
    // The negative assertion above only means something if the same call does
    // write the artifact with the gate open.
    execSync("git init -q", { cwd });
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(
      join(cwd, "src", "billing.ts"),
      ['import { ledger } from "./ledger";', "export const b = ledger;", ""].join("\n"),
      "utf8",
    );
    await writeFile(
      join(cwd, "src", "ledger.ts"),
      ["export const ledger = 1;", ""].join("\n"),
      "utf8",
    );
    execSync("git add src", { cwd });

    const { client } = await connect();
    const res = await client.callTool({ name: "get_coverage", arguments: {} });
    expect(res.isError).toBeFalsy();
    await expect(
      access(join(cwd, WIKI_DIR, ".cache", "import-graph.json")),
    ).resolves.toBeUndefined();
  });

  it("check_drift lists the pages citing the given paths", GIT_HEAVY, async () => {
    await mkdir(join(cwd, "src"), { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), "export const a = 1;\n", "utf8");
    const src = [
      "---",
      "id: AUTHPAGE",
      "title: Auth constants",
      "type: module",
      "generated_at_sha: abc1234",
      "references:",
      "  - kind: file",
      "    path: src/auth.ts",
      "---",
      "",
      "# Auth constants",
      "",
    ].join("\n");
    await writeFile(join(cwd, WIKI_DIR, "auth-constants.mdx"), src, "utf8");

    const { client } = await connect();
    const res = await client.callTool({
      name: "check_drift",
      arguments: { paths: ["src/auth.ts"] },
    });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as {
      paths: string[];
      pages: { slug: string; state: string; refs: { path: string }[] }[];
      checkoutBehind: number;
    };
    expect(out.paths).toEqual(["src/auth.ts"]);
    expect(out.checkoutBehind).toBe(0);
    expect(out.pages).toHaveLength(1);
    expect(out.pages[0].slug).toBe("auth-constants");
    expect(out.pages[0].refs[0].path).toBe("src/auth.ts");

    const uncited = await client.callTool({
      name: "check_drift",
      arguments: { paths: ["src/nothing.ts"] },
    });
    expect(uncited.isError).toBeFalsy();
    expect(
      (uncited.structuredContent as { pages: unknown[] }).pages,
    ).toEqual([]);
  });

  it("check_drift counts a Page newer than this checkout, and get_page names its remedy", GIT_HEAVY, async () => {
    // A real clone: main holds the commit the Page was written at, and HEAD
    // is checked out one commit behind it.
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    const git = (args: string) =>
      execSync(
        `git -c user.email=test@codewiki -c user.name=codewiki-test -c commit.gpgsign=false ${args}`,
        { cwd, encoding: "utf8" },
      ).trim();
    try {
      git("init -q -b main");
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src", "auth.ts"), "export const a = 1;\n", "utf8");
      git("add src");
      git('commit -q -m "first"');
      const first = git("rev-parse HEAD");
      await writeFile(join(cwd, "src", "auth.ts"), "export const a = 2;\n", "utf8");
      git('commit -q -am "second"');
      const second = git("rev-parse HEAD");
      git(`checkout -q ${first}`);
      await writeFile(
        join(cwd, WIKI_DIR, "auth-constants.mdx"),
        [
          "---",
          "id: AUTHPAGE",
          "title: Auth constants",
          "type: module",
          `generated_at_sha: ${second}`,
          "references:",
          "  - kind: file",
          "    path: src/auth.ts",
          "---",
          "",
          "# Auth constants",
          "",
        ].join("\n"),
        "utf8",
      );
      // Written at HEAD, with one Reference since relocated at the newer
      // commit: listed, that Reference alone carrying notCompared.
      await writeFile(
        join(cwd, WIKI_DIR, "auth-moved.mdx"),
        [
          "---",
          "id: AUTHMOVED",
          "title: Auth moved",
          "type: module",
          `generated_at_sha: ${first}`,
          "references:",
          "  - kind: file",
          "    path: src/auth.ts",
          "  - kind: lines",
          "    path: src/auth.ts",
          "    lines: [1, 1]",
          `    located_at: "${second}"`,
          "---",
          "",
          "# Auth moved",
          "",
        ].join("\n"),
        "utf8",
      );

      const { client } = await connect();
      // Listing caches each tool's outputSchema, so the client validates the
      // payload below as well as the server.
      await client.listTools();
      const res = await client.callTool({
        name: "check_drift",
        arguments: { paths: ["src/auth.ts"] },
      });

      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({
        paths: ["src/auth.ts"],
        pages: [
          {
            id: "AUTHMOVED",
            slug: "auth-moved",
            title: "Auth moved",
            state: "unknown",
            refs: [
              { kind: "file", path: "src/auth.ts", status: "fresh", reason: expect.any(String) },
              {
                kind: "lines",
                path: "src/auth.ts",
                lines: [1, 1],
                status: "unknown",
                reason: `Not compared: this Reference's Location commit ${second} is newer than this checkout.`,
                notCompared: { cause: "checkout-behind", value: "location", commit: second },
              },
            ],
          },
        ],
        checkoutBehind: 1,
      });
      const summary = (res.content as { type: string; text: string }[])[0].text;
      expect(summary).toBe(
        "auth-moved: unknown — Auth moved\n1 Page holds evidence newer than this checkout.",
      );

      // get_page on the Page check_drift counted: the pull remedy, no stamping
      // action, and its citation held apart, through the declared outputSchema.
      const pull = "Pull main in the code repository before any write on this Page.";
      const read = await client.callTool({ name: "get_page", arguments: { ref: "auth-constants" } });
      expect(read.isError).toBeFalsy();
      expect((read.structuredContent as { freshness: PageFreshness }).freshness).toMatchObject({
        state: "unknown",
        headline: "Newer than this checkout",
        recommended: null,
        alternates: [],
        remedy: { kind: "pull", instruction: pull },
        basis: `main@${second.slice(0, 12)}`,
        changed: [],
        unchecked: [],
        checkoutBehind: [
          {
            path: "src/auth.ts",
            reason: `Not compared: this Reference's Evidence commit ${second} is newer than this checkout.`,
          },
        ],
      });
      const [notice] = read.content as { type: string; text: string }[];
      expect(notice.text.startsWith("> Newer than this checkout.")).toBe(true);
      expect(notice.text.split(pull)).toHaveLength(2);
      expect(notice.text).toContain("Not compared, because their evidence is newer than this checkout: src/auth.ts.");
      expect(notice.text).not.toContain("Check these against the current source");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("repair_crosslink (the shared repair operation, COD-173)", GIT_HEAVY, () => {
    /** A Page whose CrossLink names a title no Page carries. */
    const dangling = (target: string) =>
      [
        "---",
        "id: CALLER",
        "title: Caller",
        "type: flow",
        "generated_at_sha: abc1234",
        "references: []",
        "---",
        "",
        "# Caller",
        "",
        `See <CrossLink page="${target}">the other page</CrossLink> for details.`,
        "",
      ].join("\n");

    beforeEach(async () => {
      // The repair republishes the Page, which anchors against the real HEAD.
      execSync("git init -q", { cwd });
      execSync(
        "git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init",
        { cwd },
      );
      await writeFile(join(cwd, WIKI_DIR, "caller.mdx"), dangling("Ghost page"), "utf8");
    });

    it("re-points a dangling link at an existing Page, through the same operation the browser calls", async () => {
      await page(cwd, "target", "Session tokens");
      const { client } = await connect();

      const res = await client.callTool({
        name: "repair_crosslink",
        arguments: { slug: "caller", from: "Ghost page", to: "Session tokens" },
      });

      expect(res.structuredContent).toMatchObject({ status: "repaired", count: 1 });
      const written = await readFile(join(cwd, WIKI_DIR, "caller.mdx"), "utf8");
      expect(written).toContain('page="Session tokens"');
      // Bound to the target id, so the link survives a later rename.
      expect(written).toContain("TARGET");
    });

    it("unwraps to plain text when the target genuinely does not exist", async () => {
      const { client } = await connect();

      const res = await client.callTool({
        name: "repair_crosslink",
        arguments: { slug: "caller", from: "Ghost page", to: null },
      });

      expect(res.structuredContent).toMatchObject({ status: "repaired", count: 1 });
      const written = await readFile(join(cwd, WIKI_DIR, "caller.mdx"), "utf8");
      expect(written).not.toContain("CrossLink");
      expect(written).toContain("the other page");
    });

    it("refuses to move a dangling link to a title no Page carries", async () => {
      const { client } = await connect();
      const before = await readFile(join(cwd, WIKI_DIR, "caller.mdx"), "utf8");

      const res = await client.callTool({
        name: "repair_crosslink",
        arguments: { slug: "caller", from: "Ghost page", to: "Also missing" },
      });

      // An outcome the Agent branches on, not a could-not-complete.
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({ status: "no-such-target", title: "Also missing" });
      expect(await readFile(join(cwd, WIKI_DIR, "caller.mdx"), "utf8")).toBe(before);
    });
  });

  describe("save_page (Direct authoring)", GIT_HEAVY, () => {
    beforeEach(() => {
      // savePageOp stamps generated_at_sha from the source root's real HEAD.
      execSync("git init -q", { cwd });
      execSync(
        'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init',
        { cwd },
      );
    });

    it("creates a directly-authored page end-to-end", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src", "auth.ts"),
        "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
        "utf8",
      );
      const { client } = await connect();
      const res = await client.callTool({
        name: "save_page",
        arguments: {
          title: "Session tokens",
          type: "flow",
          body:
            "# Session tokens\n\nAuth starts at " +
            '<Citation path="src/auth.ts" symbol="login" />.\n',
        },
      });
      expect(res.isError).toBeFalsy();
      const out = res.structuredContent as {
        status: string;
        page?: { id: string; slug: string; url: string };
      };
      expect(out.status).toBe("created");
      expect(out.page?.slug).toBe("session-tokens");

      const source = await readFile(
        join(cwd, WIKI_DIR, "session-tokens.mdx"),
        "utf8",
      );
      expect(source).toContain("provenance: direct");
      expect(source).toContain("body_hash:");
    });

    it("updates a page in place via its id", async () => {
      const { client } = await connect();
      const created = await client.callTool({
        name: "save_page",
        arguments: {
          title: "Config loading",
          type: "module",
          body: "# Config loading\n\nInitial prose.\n",
        },
      });
      const page = (created.structuredContent as { page: { id: string } }).page;

      const updated = await client.callTool({
        name: "save_page",
        arguments: {
          id: page.id,
          title: "Config loading",
          type: "module",
          body: "# Config loading\n\nRewritten prose.\n",
        },
      });
      expect(updated.isError).toBeFalsy();
      const out = updated.structuredContent as {
        status: string;
        page: { id: string; slug: string };
      };
      expect(out.status).toBe("updated");
      expect(out.page.id).toBe(page.id);

      const source = await readFile(
        join(cwd, WIKI_DIR, "config-loading.mdx"),
        "utf8",
      );
      expect(source).toContain("Rewritten prose.");
      expect(source).not.toContain("Initial prose.");
    });

    it("explicitly revalidates unchanged prose as the direct change-author", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src", "auth.ts"),
        "export function login(user: string): boolean {\n  return user.length > 0;\n}\n",
        "utf8",
      );
      execSync("git add src/auth.ts", { cwd });
      execSync(
        'git -c user.email=t@t -c user.name=t commit -q -m source',
        { cwd },
      );
      const { client } = await connect();
      const created = await client.callTool({
        name: "save_page",
        arguments: {
          title: "Login contract",
          type: "flow",
          body:
            "# Login contract\n\nAuthentication uses " +
            '<Citation path="src/auth.ts" symbol="login" />.\n',
        },
      });
      const page = (
        created.structuredContent as { page: { id: string; slug: string } }
      ).page;
      const pagePath = join(cwd, WIKI_DIR, `${page.slug}.mdx`);
      const before = splitPage(await readFile(pagePath, "utf8"))!;

      await writeFile(
        join(cwd, "src", "auth.ts"),
        "export function login(user: string): boolean {\n  return user.trim().length >= 3;\n}\n",
        "utf8",
      );
      const result = await client.callTool({
        name: "revalidate_page",
        arguments: { ref: page.id },
      });

      expect(result.isError).toBeFalsy();
      expect(
        (result.structuredContent as { status: string }).status,
      ).toBe("revalidated");
      const after = splitPage(await readFile(pagePath, "utf8"))!;
      expect(after.body).toBe(before.body);
      expect(after.frontmatter.generated_at_sha).toBe(
        before.frontmatter.generated_at_sha,
      );
      expect(after.frontmatter.verified_by).toBe("direct");
      expect(after.frontmatter.verified_source_clean).toBe(false);
    });

    it("authors into the repo the caller names, not the ambient target", async () => {
      // The write half of the same contract: the agent that ran check_dedup
      // against one package must be able to save_page into it. Without `cwd`
      // the write resolves to CODEWIKI_TARGET ?? process.cwd() — a different
      // wiki than every read that informed it.
      const other = await scratchDir("mcp-other-save-");
      try {
        await mkdir(join(other, WIKI_DIR), { recursive: true });
        execSync("git init -q", { cwd: other });
        execSync(
          'git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init',
          { cwd: other },
        );
        const { client } = await connect();

        const res = await client.callTool({
          name: "save_page",
          arguments: {
            title: "Queue draining",
            type: "module",
            body: "# Queue draining\n\nProse.\n",
            cwd: other,
          },
        });

        expect(res.isError).toBeFalsy();
        expect((res.structuredContent as { status: string }).status).toBe("created");
        expect(
          await readFile(join(other, WIKI_DIR, "queue-draining.mdx"), "utf8"),
        ).toContain("title: Queue draining");
        await expect(
          readFile(join(cwd, WIKI_DIR, "queue-draining.mdx"), "utf8"),
        ).rejects.toThrow();
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    });

    it("refuses an update under unattended authority, writing nothing, and still creates", async () => {
      const { client: direct } = await connect({ authority: "direct" });
      const created = await direct.callTool({
        name: "save_page",
        arguments: {
          title: "Config loading",
          type: "module",
          body: "# Config loading\n\nInitial prose.\n",
        },
      });
      const page = (created.structuredContent as { page: { id: string } }).page;
      const pagePath = join(cwd, WIKI_DIR, "config-loading.mdx");
      const indexPath = join(cwd, WIKI_DIR, "index.json");
      const pageBefore = await readFile(pagePath, "utf8");
      const indexBefore = await readFile(indexPath, "utf8");

      const { client } = await connect({ authority: "unattended" });
      const refused = await client.callTool({
        name: "save_page",
        arguments: {
          id: page.id,
          title: "Config loading",
          type: "module",
          body: "# Config loading\n\nRewritten prose.\n",
        },
      });

      // A branchable status, not isError: the SDK turns an output-schema enum
      // miss into isError, so this also proves "forbidden" validates.
      expect(refused.isError).toBeFalsy();
      expect(refused.structuredContent).toMatchObject({
        status: "forbidden",
        message: expect.stringContaining("never update"),
      });
      const [summary] = refused.content as { type: string; text: string }[];
      expect(summary.text).toContain("an Unattended run may create Pages but never update one");
      // Names every way the env leaves an endpoint Unattended, not only two.
      expect(summary.text).toContain('CODEWIKI_MCP_AUTHORITY is not "direct"');
      expect(await readFile(pagePath, "utf8")).toBe(pageBefore);
      expect(await readFile(indexPath, "utf8")).toBe(indexBefore);

      // Creates remain.
      const fresh = await client.callTool({
        name: "save_page",
        arguments: {
          title: "Queue draining",
          type: "module",
          body: "# Queue draining\n\nProse.\n",
        },
      });
      expect(fresh.isError).toBeFalsy();
      expect(fresh.structuredContent).toMatchObject({ status: "created" });
      expect(
        await readFile(join(cwd, WIKI_DIR, "queue-draining.mdx"), "utf8"),
      ).toContain("title: Queue draining");

      // A duplicate under unattended authority is not steered at the update
      // this endpoint would refuse.
      const duplicate = await client.callTool({
        name: "save_page",
        arguments: {
          title: "Config loading",
          type: "module",
          body: "# Config loading\n\nAgain.\n",
        },
      });
      expect(duplicate.structuredContent).toMatchObject({ status: "duplicate" });
      const [advice] = duplicate.content as { type: string; text: string }[];
      expect(advice.text).not.toContain("update it via save_page");
      expect(advice.text).toContain("runs Unattended");
    });

    it("returns a branchable invalid status, not isError, for a bad citation", async () => {
      const { client } = await connect();
      const res = await client.callTool({
        name: "save_page",
        arguments: {
          title: "Login handling",
          type: "flow",
          body: 'See <Citation path="src/nope.ts" symbol="x" />.\n',
        },
      });
      // Live endpoint convention: the caller is expected to fix and resubmit, so
      // this is a normal result carrying a status — never a protocol error.
      expect(res.isError).toBeFalsy();
      const out = res.structuredContent as { status: string; errors?: string[] };
      expect(out.status).toBe("invalid");
      expect(out.errors?.[0]).toContain("src/nope.ts");
    });

    it("returns needs-checkout-remedy, not isError, for an update this checkout is behind", async () => {
      // Saved at the trunk's tip, then updated from a checkout one commit
      // behind it: the stamp would move the Page's anchor backward (I6).
      vi.stubEnv(TRUNK_REMOTE_ENV, "");
      try {
        const git = (args: string) =>
          execSync(`git -c user.email=t@t -c user.name=t -c commit.gpgsign=false ${args}`, {
            cwd,
            encoding: "utf8",
          }).trim();
        git("branch -M main");
        const first = git("rev-parse HEAD");
        git('commit -q --allow-empty -m "second"');
        const second = git("rev-parse HEAD");

        const { client } = await connect();
        // Listing caches each tool's outputSchema, so the client validates the
        // refusal's payload as well as the server.
        await client.listTools();
        const created = await client.callTool({
          name: "save_page",
          arguments: { title: "Config loading", type: "module", body: "# Config loading\n\nInitial prose.\n" },
        });
        const page = (created.structuredContent as { page: { id: string; slug: string } }).page;
        const pagePath = join(cwd, WIKI_DIR, `${page.slug}.mdx`);
        const before = await readFile(pagePath, "utf8");

        git(`checkout -q --detach ${first}`);
        const res = await client.callTool({
          name: "save_page",
          arguments: {
            id: page.id,
            title: "Config loading",
            type: "module",
            body: "# Config loading\n\nRewritten prose.\n",
          },
        });

        expect(res.isError).toBeFalsy();
        expect(res.structuredContent).toEqual({
          status: "needs-checkout-remedy",
          code: "checkout-behind",
          remedy: "pull",
          values: [second.slice(0, 12)],
          readAt: null,
          message: expect.stringContaining("Nothing was written."),
        });
        const [summary] = res.content as { type: string; text: string }[];
        expect(summary.text).toBe((res.structuredContent as { message: string }).message);
        expect(await readFile(pagePath, "utf8")).toBe(before);

        // An attestation at the older commit is refused the same way.
        const revalidated = await client.callTool({
          name: "revalidate_page",
          arguments: { ref: page.id },
        });
        expect(revalidated.isError).toBeFalsy();
        expect(revalidated.structuredContent).toMatchObject({
          status: "needs-checkout-remedy",
          slug: page.slug,
          code: "checkout-behind",
          remedy: "pull",
          values: [second.slice(0, 12)],
          readAt: null,
        });
        expect(await readFile(pagePath, "utf8")).toBe(before);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("hands evidence a wiki repository's clone lacks to a human, which no call here can confirm", async () => {
      // The wiki dir is ignored by the code repository, so it is a wiki
      // repository, and an anchor this clone lacks may be newer than its
      // last fetch: only a human's Missing-evidence confirmation, which no
      // MCP schema accepts, lets a write replace it.
      vi.stubEnv(TRUNK_REMOTE_ENV, "");
      try {
        execSync("git branch -M main", { cwd });
        await writeFile(join(cwd, ".gitignore"), [`${WIKI_DIR}/`, ""].join("\n"), "utf8");

        const { client } = await connect();
        await client.listTools();
        const body = (prose: string) => ["# Config loading", "", prose, ""].join("\n");
        const created = await client.callTool({
          name: "save_page",
          arguments: { title: "Config loading", type: "module", body: body("Initial prose.") },
        });
        const page = (created.structuredContent as { page: { id: string; slug: string } }).page;
        const pagePath = join(cwd, WIKI_DIR, `${page.slug}.mdx`);
        const absent = "f00dfeed0000";
        const held = (await readFile(pagePath, "utf8")).replace(
          /^generated_at_sha: .*$/m,
          `generated_at_sha: ${absent}`,
        );
        expect(held).toContain(`generated_at_sha: ${absent}`);
        await writeFile(pagePath, held, "utf8");

        const handOff =
          "A direct Agent cannot confirm missing evidence; ask a human to run the fetch this " +
          "refusal names and confirm in CodeWiki.";
        const saved = await client.callTool({
          name: "save_page",
          arguments: { id: page.id, title: "Config loading", type: "module", body: body("Rewritten.") },
        });
        expect(saved.isError).toBeFalsy();
        expect(saved.structuredContent).toEqual({
          status: "needs-checkout-remedy",
          code: "evidence-missing",
          remedy: "fetch-then-confirm",
          values: [absent],
          readAt: expect.any(Number),
          message: expect.stringContaining("in the code repository's main checkout"),
        });
        const [savedSummary] = saved.content as { type: string; text: string }[];
        expect(savedSummary.text).toBe(
          `${(saved.structuredContent as { message: string }).message} ${handOff}`,
        );

        const revalidated = await client.callTool({ name: "revalidate_page", arguments: { ref: page.id } });
        expect(revalidated.isError).toBeFalsy();
        expect(revalidated.structuredContent).toMatchObject({
          status: "needs-checkout-remedy",
          code: "evidence-missing",
          remedy: "fetch-then-confirm",
          values: [absent],
        });
        const [revalidatedSummary] = revalidated.content as { type: string; text: string }[];
        expect(revalidatedSummary.text.endsWith(handOff)).toBe(true);
        expect(await readFile(pagePath, "utf8")).toBe(held);

        // No tool takes a confirmation: an Agent has nothing to send one with.
        const schemas = JSON.stringify((await client.listTools()).tools.map((tool) => tool.inputSchema));
        expect(schemas).not.toContain("confirmation");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});

describe("import-graph reads", () => {
  let cwd: string;
  const prevTarget = process.env.CODEWIKI_TARGET;
  const prevWikiDir = process.env.CODEWIKI_WIKI_DIR;

  beforeEach(async () => {
    cwd = await scratchDir("mcp-graph-");
    process.env.CODEWIKI_TARGET = cwd;
    delete process.env.CODEWIKI_WIKI_DIR;
    await mkdir(join(cwd, WIKI_DIR, "src"), { recursive: true });
    await mkdir(join(cwd, "src"), { recursive: true });
    // a → b ⇄ c, plus a test file the graph policy excludes.
    await writeFile(join(cwd, "src", "a.ts"), 'import { b } from "./b";\nexport const a = b;\n', "utf8");
    await writeFile(join(cwd, "src", "b.ts"), 'import { c } from "./c";\nexport const b = c;\n', "utf8");
    await writeFile(join(cwd, "src", "c.ts"), 'import type { b } from "./b";\nexport const c: typeof b = 1;\n', "utf8");
    await writeFile(join(cwd, "src", "a.test.ts"), 'import { a } from "./a";\nvoid a;\n', "utf8");
    await writeFile(
      join(cwd, WIKI_DIR, "b-internals.mdx"),
      ["---", "id: PAGE_B", "title: B internals", "type: module", "generated_at_sha: abc1234", "references:", "  - kind: file", "    path: src/b.ts", "---", "", "# B internals", ""].join("\n"),
      "utf8",
    );
    // The File universe is `git ls-files`, so the sources must be staged.
    execSync("git init -q", { cwd });
    execSync("git add -A", { cwd });
  });
  afterEach(async () => {
    process.env.CODEWIKI_TARGET = prevTarget;
    if (prevWikiDir === undefined) delete process.env.CODEWIKI_WIKI_DIR;
    else process.env.CODEWIKI_WIKI_DIR = prevWikiDir;
    await rm(cwd, { recursive: true, force: true });
  });

  it("get_file_imports joins a file's neighborhood to the pages citing it", async () => {
    const { client } = await connect({ readOnly: true });
    const res = await client.callTool({
      name: "get_file_imports",
      arguments: { path: "src/b.ts" },
    });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as {
      inDegree: number;
      outDegree: number;
      importers: { path: string; pages: { slug: string }[] }[];
      imports: { path: string }[];
      cycles: string[][];
      pages: { slug: string }[];
    };
    expect(out.inDegree).toBe(2);
    expect(out.outDegree).toBe(1);
    expect(out.importers.map((n) => n.path)).toEqual(["src/a.ts", "src/c.ts"]);
    expect(out.imports.map((n) => n.path)).toEqual(["src/c.ts"]);
    expect(out.cycles).toEqual([["src/b.ts", "src/c.ts"]]);
    expect(out.pages.map((p) => p.slug)).toEqual(["b-internals"]);
    expect((res.content as { text: string }[])[0].text).toContain("b-internals");
  });

  it("get_file_imports refuses a non-node with the reason, never an empty neighborhood", async () => {
    const { client } = await connect();
    const excluded = await client.callTool({
      name: "get_file_imports",
      arguments: { path: "src/a.test.ts" },
    });
    expect(excluded.isError).toBe(true);
    expect((excluded.content as { text: string }[])[0].text).toContain("excluded");

    const unknown = await client.callTool({
      name: "get_file_imports",
      arguments: { path: "src/nope.ts" },
    });
    expect(unknown.isError).toBe(true);
    expect((unknown.content as { text: string }[])[0].text).toContain("not a tracked");
  });

  it("get_code_graph ranks the load-bearing file first and lists the cycle", async () => {
    const { client } = await connect();
    const res = await client.callTool({ name: "get_code_graph", arguments: {} });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as {
      fileCount: number;
      edgeCount: number;
      loadBearing: { file: string; degree: number }[];
      cycles: string[][];
    };
    expect(out.fileCount).toBe(3);
    expect(out.edgeCount).toBe(3);
    expect(out.loadBearing[0]).toMatchObject({ file: "src/b.ts", degree: 3 });
    expect(out.cycles).toEqual([["src/b.ts", "src/c.ts"]]);
  });
});
