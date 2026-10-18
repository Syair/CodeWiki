/**
 * **Ask** (ADR-0052) — the read-only conversational surface: answer questions
 * no single Page answers, quoting Page bodies verbatim and landing every
 * answer on validated Page links.
 *
 * This module owns everything except transport: the shared toolset (the same
 * five read operations on every Agent), the CLI MCP attachment, the prompt,
 * and the grounding checks. Grounding is a *server-side check, not a promise
 * the Agent keeps*: page links are resolved against the Routing map (an
 * unresolvable slug is dropped, never rendered) and quotes are verified
 * verbatim against Page prose before they render with a verified badge.
 *
 * Conversation state is a stateless resend: the caller keeps the transcript
 * and this module prepends a bounded window of it to each fresh invocation —
 * one code path across all three Agents, and the same window the overlay
 * renders.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Agent, AgentToolObservation, AgentToolset } from "@/lib/agents/agent";
import { askEvidencePack, renderAskEvidence, type AskEvidenceOptions } from "@/lib/evidence/ask-evidence";
import type { EvidencePack } from "@/lib/evidence/pack";
import { loadPageBodyCorpus, pageBodyHits, proseSections } from "./body-search";
import { capabilitySearchHits } from "./capability-search";
import { extractJson } from "@/lib/wiki/citations/extract";
import { findRelatedHits } from "./find-related";
import type { NativeRuntimePolicy } from "@/lib/agents/runtime/policy";
import { generateValidatedJson, type AgentJsonOutcome } from "@/lib/wiki/runtime/agent-json";
import {
  askQualityGate,
  awaitsRetrieval,
  decideAskRoute,
  type AskAttemptRecord,
  type AskConfiguration,
  type AskFallbackCause,
  type AskRoutingPolicy,
  type AskRoutingRecord,
} from "./ask-routing";
import type { PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { CHECKOUT_BEHIND_MEANING } from "@/lib/wiki/citations/placement-summary";
import {
  loadOrBuildRoutingMapReadOnly,
  slimRoutingMap,
  type RoutingMap,
} from "@/lib/wiki/page/routing-map";

/** Turns of history resent per invocation. Tool traces are never resent —
 * only questions, answers, and cited slugs, so the window stays cheap. */
export const ASK_TRANSCRIPT_WINDOW = 6;
/** Pages one answer may land on. */
const MAX_ANSWER_PAGES = 8;
/** Quotes one answer may carry. */
const MAX_ANSWER_QUOTES = 8;
/** Passages pre-retrieved for an Agent with no tool channel (degraded form). */
const DEGRADED_PASSAGE_LIMIT = 8;

export type AskPageRef = {
  id: string;
  slug: string;
  title: string;
  /** Canonical id-bearing reader permalink from the Routing map. */
  url: string;
};

export type AskQuote = {
  /** Whitespace-normalized quote text as the Agent returned it. */
  quote: string;
  /** The Page the quote is attributed to (always a validated ref). */
  page: AskPageRef;
  /** True only when the text was found verbatim in that Page's prose. */
  verified: boolean;
};

/** One completed exchange, as the overlay stores and this module resends it. */
export type AskTurn = {
  question: string;
  answer: string;
  /** Slugs the answer landed on — enough for the window; refs re-resolve. */
  pageSlugs: string[];
};

export type AskAnswer = {
  status: "answered";
  answer: string;
  pages: AskPageRef[];
  quotes: AskQuote[];
  /** True when the Agent had no tool channel and answered single-round over
   * pre-retrieved passages (ADR-0052's degraded form; surfaced in the UI). */
  degraded: boolean;
  /** Under routing (COD-208), the configuration whose answer this is. */
  configuration?: AskConfiguration;
};

export type AskFailure = { status: "failed"; message: string };
export type AskResult = AskAnswer | AskFailure;

/* ------------------------------------------------------------------ */
/* Shared toolset — the five read operations, bound to one WikiTarget  */
/* ------------------------------------------------------------------ */

/** MCP server key in the attachment config; tool names derive from it. */
const MCP_SERVER_KEY = "codewiki";
/** The read allowlist — `save_page`/`revalidate_page`/`get_source` are
 * excluded by omission, which is what makes Ask structurally read-only and
 * wiki-only (ADR-0052). */
export const ASK_TOOL_NAMES = [
  "search_wiki",
  "get_page",
  "find_related",
  "get_routing_map",
  "capability_search",
] as const;

export const ASK_ALLOWED_MCP_TOOLS = ASK_TOOL_NAMES.map(
  (name) => `mcp__${MCP_SERVER_KEY}__${name}`,
);

const ASK_SYSTEM_INSTRUCTION =
  "You are CodeWiki's Ask agent. Answer questions about this codebase using ONLY the wiki pages reachable through the provided tools — never from any other knowledge. Quote page prose verbatim when you quote. Return only the JSON the user prompt specifies.";

function json(value: unknown): string {
  return JSON.stringify(value);
}

type ToolArgs = { query?: unknown; ref?: unknown; limit?: unknown };

function parseArgs(raw: string): ToolArgs {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ToolArgs) : {};
  } catch {
    return {};
  }
}

function stringArg(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function limitArg(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1, Math.min(20, Math.floor(value)))
    : fallback;
}

/**
 * The bounded trace record of one Ask tool result (COD-209). Ask's tools
 * answer with their payload on success and `{ error }` otherwise, not the
 * repository tools' `{ ok }`, so they say for themselves which is which.
 * Counts only: never a hit, a query, or Page text.
 */
export function observeAskTool(content: string): AgentToolObservation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { outcome: "error" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { outcome: "error" };
  const record = parsed as Record<string, unknown>;
  if (typeof record.error === "string") {
    if (record.error.startsWith("Unknown tool")) return { outcome: "unknown-tool" };
    if (record.error.includes(" requires ")) return { outcome: "invalid-arguments" };
    if (record.error.startsWith("No page matches") || record.error.includes("no routing map")) {
      return { outcome: "not-found" };
    }
    return { outcome: "error" };
  }
  for (const key of ["hits", "related", "capabilities"]) {
    if (Array.isArray(record[key])) return { outcome: "ok", items: (record[key] as unknown[]).length };
  }
  return { outcome: "ok" };
}

/**
 * The API-transport binding of the Ask toolset: the same operations the MCP
 * server exposes, executed in-process against an explicitly resolved
 * WikiTarget (the app adapter's resolution, not the agent adapter's — this
 * runs inside the app on the current project).
 */
export function buildAskToolset(target: { cwd: string; wikiDir: string }): AgentToolset {
  const { cwd, wikiDir } = target;
  const definitions: AgentToolset["definitions"] = [
    {
      type: "function",
      function: {
        name: "search_wiki",
        description:
          "Passage-level search over wiki page prose. Returns each matching page's best passage with its heading. A whole question is fine: when no passage contains every word, the best partial matches are returned and each lists the words it is missing.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_page",
        description:
          "Read one wiki page in full by slug or page id: title, purpose, complete body, and freshness — whether its cited code still matches (state, headline, reason, the recommended repair and the alternates the verdict also permits, changed citations, and unchecked ones it could not compare). Qualify anything you take from a Stale or Broken page, or that rests on a changed citation (an Area can read fresh while some of its citations changed). " +
          "When freshness.remedy is set, this checkout cannot judge the page: recommended is null (investigate for a Broken page) and alternates is empty, so qualify what you take from it and quote remedy.instruction rather than suggesting a repair. " +
          `Each citation in checkoutBehind was ${CHECKOUT_BEHIND_MEANING}. ` +
          "references: 0 means nothing on the page is drift-tracked.",
        parameters: {
          type: "object",
          properties: { ref: { type: "string" } },
          required: ["ref"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "find_related",
        description: "Query→page title search. Returns pages whose titles best match.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_routing_map",
        description:
          "The whole wiki catalog: every page's slug, title, type, one-line purpose, and forest position.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "capability_search",
        description:
          "Does something already do X? Searches authored descriptions of reusable functions by intent words.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
    },
  ];

  return {
    definitions,
    systemInstruction: ASK_SYSTEM_INSTRUCTION,
    observe: (_name, _rawArguments, content) => observeAskTool(content),
    async execute(name, rawArguments) {
      const args = parseArgs(rawArguments);
      switch (name) {
        case "search_wiki": {
          const query = stringArg(args.query);
          if (!query) return json({ error: "search_wiki requires a query" });
          const hits = await pageBodyHits(wikiDir, query, {
            limit: limitArg(args.limit, 6),
            relax: true,
          });
          return json({ hits });
        }
        case "get_page": {
          const ref = stringArg(args.ref);
          if (!ref) return json({ error: "get_page requires a ref" });
          const page = await readAskPage({ cwd, wikiDir }, ref);
          return page
            ? json(page)
            : json({ error: `No page matches "${ref}"` });
        }
        case "find_related": {
          const query = stringArg(args.query);
          if (!query) return json({ error: "find_related requires a query" });
          const related = await findRelatedHits(wikiDir, query, {
            limit: limitArg(args.limit, 8),
          });
          return json({ related });
        }
        case "get_routing_map": {
          const map = await loadOrBuildRoutingMapReadOnly(wikiDir).catch(() => null);
          return map
            ? json(slimRoutingMap(map))
            : json({ error: "The wiki has no routing map yet" });
        }
        case "capability_search": {
          const query = stringArg(args.query);
          if (!query) return json({ error: "capability_search requires a query" });
          const capabilities = await capabilitySearchHits(cwd, wikiDir, query, {
            limit: limitArg(args.limit, 8),
          });
          return json({ capabilities });
        }
        default:
          return json({ error: `Unknown tool "${name}"` });
      }
    },
  };
}

/**
 * `get_page` for Ask's API executor: body + identity, resolved by slug then by
 * id, plus the same freshness the Live endpoint's `get_page` carries, so both
 * Ask transports see one verdict (ADR-0052's shared read operations).
 */
async function readAskPage(
  target: { cwd: string; wikiDir: string },
  ref: string,
): Promise<
  | { slug: string; title: string; purpose: string; body: string; freshness: PageFreshness }
  | null
> {
  const { wikiDir } = target;
  const { readPage } = await import("@/lib/wiki/page/read");
  const { splitPage } = await import("@/lib/drift/frontmatter");
  const raw = await readPage(ref, wikiDir);
  let source = raw?.source ?? null;
  let slug = ref;
  if (!source) {
    const map = await import("@/lib/wiki/page/routing-map").then((m) =>
      m.loadRoutingMap(wikiDir),
    );
    const byId = map
      ? (await import("@/lib/wiki/page/routing-map")).routingMapPageById(map, ref)
      : null;
    if (byId) {
      slug = byId.slug;
      source = (await readPage(slug, wikiDir))?.source ?? null;
    }
  }
  if (!source) return null;
  const split = splitPage(source);
  if (!split) return null;
  const { pageFreshness } = await import("@/lib/wiki/freshness/page-freshness");
  return {
    slug,
    title: split.frontmatter.title,
    purpose: split.frontmatter.purpose ?? "",
    body: split.body,
    freshness: await pageFreshness(target, { key: slug, frontmatter: split.frontmatter }),
  };
}

/* ------------------------------------------------------------------ */
/* CLI MCP attachment                                                  */
/* ------------------------------------------------------------------ */

/**
 * Author the per-invocation MCP config the claude transport attaches with
 * `--mcp-config` (ADR-0052). The spawned server is the Live endpoint itself,
 * pointed at this WikiTarget via its own env contract; `--strict-mcp-config`
 * keeps the user's own MCP servers out of the run. Returns the config path
 * and a cleanup that best-effort deletes it.
 */
export async function writeAskMcpConfig(target: {
  cwd: string;
  wikiDir: string;
  /** The CodeWiki app root (where dist/ and scripts/ live). */
  appRoot?: string;
}): Promise<{ configPath: string; cleanup: () => Promise<void> }> {
  const appRoot = target.appRoot ?? process.cwd();
  const bundled = join(appRoot, "dist", "mcp", "server.mjs");
  // Dev fallback: the sanctioned launcher builds the ESM bundle then runs it
  // (the server cannot run from source under tsx — see scripts/mcp-dev.mjs).
  const entry = existsSync(bundled) ? bundled : join(appRoot, "scripts", "mcp-dev.mjs");
  const config = {
    mcpServers: {
      [MCP_SERVER_KEY]: {
        command: process.execPath,
        args: [entry],
        env: {
          CODEWIKI_TARGET: target.cwd,
          CODEWIKI_WIKI_DIR: target.wikiDir,
          // Ask's tools are read-only by allowlist, so it needs no write
          // authority; pinning Unattended keeps the spawned endpoint from
          // taking direct authority whenever CI happens to be unset (ADR-0059).
          CODEWIKI_MCP_AUTHORITY: "unattended",
        },
      },
    },
  };
  const dir = join(tmpdir(), "codewiki-ask");
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, `mcp-${randomBytes(8).toString("hex")}.json`);
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  return {
    configPath,
    cleanup: async () => {
      try {
        await unlink(configPath);
      } catch {
        // Best-effort: a leaked config is inert and tmp-cleaned eventually.
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Prompt                                                              */
/* ------------------------------------------------------------------ */

const askResponseSchema = z.object({
  answer: z.string().min(1),
  pages: z
    .array(z.object({ slug: z.string().min(1) }))
    .max(MAX_ANSWER_PAGES),
  quotes: z
    .array(z.object({ slug: z.string().min(1), quote: z.string().min(1) }))
    .max(MAX_ANSWER_QUOTES)
    .optional(),
});

type AskResponse = z.infer<typeof askResponseSchema>;

export function askWindow(turns: readonly AskTurn[]): AskTurn[] {
  return turns.slice(-ASK_TRANSCRIPT_WINDOW);
}

function transcriptSection(turns: readonly AskTurn[]): string {
  if (turns.length === 0) return "";
  const lines = turns.flatMap((turn) => [
    `Q: ${turn.question}`,
    `A: ${turn.answer}`,
    turn.pageSlugs.length ? `(cited: ${turn.pageSlugs.join(", ")})` : "",
    "",
  ]);
  return ["## Conversation so far", "", ...lines].join("\n");
}

function catalogSection(map: RoutingMap | null): string {
  if (!map) return "";
  const lines = map.pages.map((p) => `- ${p.slug} — ${p.title} (${p.type})`);
  return ["## Page catalog (slug — title)", "", ...lines].join("\n");
}

const RESPONSE_CONTRACT = [
  "## Response format",
  "",
  "Return ONLY a JSON object, no prose around it:",
  "",
  "```json",
  "{",
  '  "answer": "the answer, plain markdown, citing pages by title",',
  '  "pages": [{ "slug": "<slug of every page the answer draws on>" }],',
  '  "quotes": [{ "slug": "<slug>", "quote": "<verbatim sentence(s) copied exactly from that page\'s prose>" }]',
  "}",
  "```",
  "",
  "Rules:",
  "- Every slug must be one you saw in a tool result or the catalog — never invent one.",
  "- Quotes must be copied character-for-character from page prose; they are checked verbatim and a changed word marks them unverified.",
  "- If the wiki does not answer the question, say so in `answer`, return the closest pages, and do not guess.",
].join("\n");

export function buildAskPrompt(input: {
  question: string;
  window: readonly AskTurn[];
  map: RoutingMap | null;
  /** Pre-retrieved passages for the degraded (no tool channel) form. */
  passages?: { slug: string; pageTitle: string; heading: string | null; passage: string }[];
  /** Pre-selected evidence (COD-204); absent, the prompt is the baseline's. */
  evidence?: EvidencePack;
  validationErrors?: readonly string[];
}): string {
  const sections = [
    "Answer a reader's question about this codebase's wiki.",
    "",
    input.passages
      ? input.evidence?.items.length
        ? "You have NO tools. Answer in one round from the evidence pack, passages and catalog below — nothing else."
        : "You have NO tools. Answer in one round from the passages and catalog below — nothing else."
      : "Use the provided read-only wiki tools (search_wiki, get_page, find_related, get_routing_map, capability_search) to find the pages that answer the question. Read pages before quoting them. Do not read repository source; the wiki is the only ground truth here.",
    "",
    catalogSection(input.map),
    "",
    transcriptSection(input.window),
    "",
    input.passages
      ? [
          "## Retrieved passages",
          "",
          ...input.passages.map(
            (p) =>
              `- [${p.slug}] ${p.pageTitle}${p.heading ? ` › ${p.heading}` : ""}: ${p.passage}`,
          ),
        ].join("\n")
      : "",
    "",
    // Passages travel only in the degraded form, which has no tool channel.
    input.evidence ? renderAskEvidence(input.evidence, { tools: !input.passages }) : "",
    "",
    RESPONSE_CONTRACT,
    "",
    input.validationErrors?.length
      ? [
          "## Your previous response was rejected",
          "",
          ...input.validationErrors.map((e) => `- ${e}`),
          "",
        ].join("\n")
      : "",
    `## Question`,
    "",
    input.question,
  ];
  return sections.filter(Boolean).join("\n");
}

/* ------------------------------------------------------------------ */
/* Grounding checks                                                    */
/* ------------------------------------------------------------------ */

function foldWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Resolve the Agent's slugs against the Routing map and verify quotes against
 * Page prose. Unresolvable slugs are dropped, never rendered (ADR-0052);
 * quotes on a valid Page render with `verified` reflecting a verbatim
 * whitespace-folded containment check against the same prose corpus
 * `search_wiki` serves.
 */
export async function validateAskResponse(
  response: AskResponse,
  target: { cwd: string; wikiDir: string },
  map: RoutingMap | null,
): Promise<{ pages: AskPageRef[]; quotes: AskQuote[] }> {
  const bySlug = new Map(
    (map?.pages ?? []).map((p) => [
      p.slug,
      { id: p.id, slug: p.slug, title: p.title, url: p.url } satisfies AskPageRef,
    ]),
  );

  const seen = new Set<string>();
  const pages: AskPageRef[] = [];
  for (const { slug } of response.pages) {
    const ref = bySlug.get(slug);
    if (ref && !seen.has(slug)) {
      seen.add(slug);
      pages.push(ref);
    }
  }

  const quotes: AskQuote[] = [];
  if (response.quotes?.length) {
    const corpus = await loadPageBodyCorpus(target.wikiDir);
    // One line per Page section, its paragraphs run together: the EvidencePack
    // shows a section's paragraphs as one passage (ADR-0067), so a quote may
    // span a paragraph break, which whitespace folding turns into a space. A
    // quote may never span sections, since a heading separates them.
    //
    // The prose omits fenced code, charts and component markup and leaves no
    // trace of them, and the pack shows them the same way. So a quote may also
    // span one of them, which is the looser "verbatim" in ADR-0052's
    // amendment. Tightening that needs an omission marker in the pack text and
    // a matching break here. Both change together, under a new pack version.
    const proseBySlug = new Map(
      corpus.map((doc) => [
        doc.slug,
        proseSections(doc.blocks)
          .map((section) => foldWhitespace(section.blocks.map((b) => b.text).join(" ")))
          .join("\n"),
      ]),
    );
    const { readPage } = await import("@/lib/wiki/page/read");
    const { splitPage } = await import("@/lib/drift/frontmatter");
    for (const q of response.quotes) {
      const ref = bySlug.get(q.slug);
      if (!ref) continue; // A quote on an invalid page is dropped with it.
      const folded = foldWhitespace(q.quote);
      // Two legitimate quote sources, two haystacks: `search_wiki` and the
      // EvidencePack serve the markup-stripped corpus text, `get_page` serves
      // the raw MDX body — a quote copied faithfully from either counts as
      // verbatim.
      let verified =
        folded.length > 0 && (proseBySlug.get(q.slug) ?? "").includes(folded);
      if (!verified && folded.length > 0) {
        const raw = await readPage(q.slug, target.wikiDir);
        const body = raw ? splitPage(raw.source)?.body : null;
        verified = Boolean(body && foldWhitespace(body).includes(folded));
      }
      quotes.push({ quote: folded, page: ref, verified });
    }
  }

  return { pages, quotes };
}

/* ------------------------------------------------------------------ */
/* One Ask turn                                                        */
/* ------------------------------------------------------------------ */

export type RunAskTurnInput = {
  agent: Agent;
  cwd: string;
  wikiDir: string;
  question: string;
  transcript?: readonly AskTurn[];
  signal?: AbortSignal;
  /** The CodeWiki app root for the CLI MCP attachment; defaults to cwd of
   * the server process. Injectable for tests. */
  appRoot?: string;
  /**
   * Pre-select an EvidencePack into the prompt (COD-204). Off by default: the
   * baseline's prompt is unchanged byte for byte. The tools stay available.
   */
  evidence?: AskEvidenceOptions & { onPack?: (pack: EvidencePack) => void };
  /**
   * Route the turn (COD-208, ADR-0069): a question the policy places in the
   * routed class runs first on the cheaper configuration, and falls back to
   * `agent` once if that attempt fails or misses the quality gate. Absent or
   * disabled, the turn runs exactly as before routing.
   */
  routing?: AskRoutingOptions;
};

export type AskRoutingOptions = {
  enabled: boolean;
  policy?: AskRoutingPolicy;
  /**
   * Build an Agent for a configuration under the given native-runtime
   * overrides (always {@link ROUTED_RUNTIME_POLICY}); null when it cannot be
   * built. The overrides are what hold the routed attempt to one request per
   * provider round, so a builder must pass them on.
   */
  createAgent: (
    configuration: AskConfiguration,
    runtimePolicy: Readonly<Partial<NativeRuntimePolicy>>,
  ) => Promise<Agent | null>;
  /** Called once per turn with the decision and every attempt. */
  onRecord?: (record: AskRoutingRecord) => void;
  /**
   * Called with the EvidencePack routing built itself, when the routed
   * attempt reads it. A pack the caller asked for is reported through
   * `evidence.onPack` instead, so it is never reported twice.
   */
  onPack?: (pack: EvidencePack) => void;
  /** Injectable clock for attempt durations. */
  now?: () => number;
  /** The routed attempt's deadline; {@link ROUTED_ATTEMPT_TIMEOUT_MS} unless a test shortens it. */
  attemptTimeoutMs?: number;
};

/**
 * The routed attempt's own deadline. The evaluation's longest routed attempt
 * took 10.4 s (p50 5.7 s, ADR-0069). An attempt still running after a minute
 * is not going to be the cheap answer, and the deadline leaves the fallback
 * at least about two of `/api/ask`'s three minutes.
 */
export const ROUTED_ATTEMPT_TIMEOUT_MS = 60_000;

/**
 * The native runtime's limits for the routed Agent: one request per provider
 * round, so a busy or unreachable provider hands over to the fallback at once
 * instead of retrying in place (COD-213's round retries). The fallback runs
 * on the caller's Agent, with the frozen defaults and its own retries.
 */
export const ROUTED_RUNTIME_POLICY: Readonly<Partial<NativeRuntimePolicy>> = Object.freeze({
  roundAttempts: 1,
});

/**
 * The routed configuration reads an EvidencePack before it answers: the pack
 * that measured the question's retrieval concentration for the decision. The
 * fallback attempt never gets one unless the caller asked, so it is the
 * pre-routing turn byte for byte. Exported so a benchmark treatment records
 * the pack configuration a routed prompt was built under.
 */
export const ROUTED_EVIDENCE: AskEvidenceOptions = {};

const configurationOf = (agent: Agent): AskConfiguration => ({
  agentId: agent.id,
  model: agent.model ?? null,
  effort: agent.effort ?? null,
});

/** What a failed attempt's validate/retry loop said about why. */
type AttemptFailure = Pick<
  Extract<AgentJsonOutcome<unknown>, { ok: false }>,
  "cause" | "transientCause" | "terminalReason"
>;

/**
 * A failed attempt's cause in routing's vocabulary (ADR-0069). Only an
 * overloaded or rate-limited provider is `capacity`; a provider body or an
 * output that never parsed or validated is `malformed`; anything else, a
 * network failure included, is `provider-error`. Never asked about a
 * cancellation.
 */
function failureCause(failure: AttemptFailure): AskFallbackCause {
  if (failure.cause === "invalid") return "malformed";
  if (failure.transientCause === "malformed-body" || failure.terminalReason === "malformed-response") {
    return "malformed";
  }
  if (failure.transientCause === "rate-limit" || failure.transientCause === "capacity") return "capacity";
  return "provider-error";
}

/** The EvidencePack's Pages, best first, each at its best item's score. */
function rankedPages(pack: EvidencePack): { page: string; score: number }[] {
  const best = new Map<string, number>();
  for (const item of pack.items) {
    const page = item.location.slug ?? item.id;
    if (!best.has(page)) best.set(page, item.score);
  }
  return [...best].map(([page, score]) => ({ page, score })).sort((a, b) => b.score - a.score);
}

/**
 * Run one Ask exchange: choose the Agent's tool channel (API toolset, CLI
 * MCP attachment, or the degraded pre-retrieved form), invoke through the
 * shared validate/retry loop, then apply the grounding checks. Under routing,
 * the first attempt may run on the routed configuration, and at most one
 * fallback attempt follows it.
 */
export async function runAskTurn(input: RunAskTurnInput): Promise<AskResult> {
  const { agent, cwd, wikiDir, question } = input;
  const target = { cwd, wikiDir };
  const window = askWindow(input.transcript ?? []);
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir).catch(() => null);
  const routing = input.routing?.enabled ? input.routing : null;
  const now = input.routing?.now ?? Date.now;

  const cleanups: (() => Promise<void>)[] = [];
  try {
    let evidence: EvidencePack | undefined;
    if (input.evidence) {
      evidence = await askEvidencePack(target, question, input.evidence);
      input.evidence.onPack?.(evidence);
    }

    /** One attempt on one Agent, with its own tool channel. */
    const attempt = async (
      attemptAgent: Agent,
      options: { evidence: EvidencePack | undefined; routed: boolean; signal?: AbortSignal },
    ): Promise<{ result: AskResult; failure?: AttemptFailure }> => {
      const toolset = buildAskToolset(target);
      let degraded = false;
      let passages: NonNullable<Parameters<typeof buildAskPrompt>[0]["passages"]> = [];
      if (attemptAgent.toolChannel === "mcp") {
        const channel = await writeAskMcpConfig({ ...target, appRoot: input.appRoot });
        cleanups.push(channel.cleanup);
        toolset.cli = {
          mcpConfigPath: channel.configPath,
          allowedTools: ASK_ALLOWED_MCP_TOOLS,
        };
      } else if (attemptAgent.toolChannel !== "api") {
        // No usable channel (codex today): the degraded single-round form —
        // CodeWiki retrieves, the Agent only synthesizes (ADR-0052).
        degraded = true;
        // The question goes in verbatim, so the relaxed fallback is what keeps
        // a degraded turn from starting with zero passages.
        passages = await pageBodyHits(wikiDir, question, {
          limit: DEGRADED_PASSAGE_LIMIT,
          relax: true,
        });
      }

      const outcome = await generateValidatedJson({
        agent: attemptAgent,
        label: "Ask",
        buildPrompt: (errors) =>
          buildAskPrompt({
            question,
            window,
            map,
            ...(degraded ? { passages } : {}),
            ...(options.evidence ? { evidence: options.evidence } : {}),
            validationErrors: errors,
          }),
        extract: (stdout) => extractJson(stdout, { requiredKey: "answer" }),
        schema: askResponseSchema,
        transform: (data) => ({ value: data }),
        cwd,
        signal: options.signal ?? input.signal,
        ...(degraded ? {} : { toolset }),
        attribution: { stage: "ask" },
        // A routed attempt is one Agent invocation: no validation retry and
        // no pipeline transient retry, and its Agent makes one request per
        // provider round (ROUTED_RUNTIME_POLICY). Any failure hands over to
        // the fallback, which keeps its own bounded retries.
        ...(options.routed ? { maxAttempts: 1, maxTransientRetries: 0 } : {}),
      });

      if (!outcome.ok) {
        const { cause, transientCause, terminalReason } = outcome;
        return {
          result: { status: "failed", message: outcome.error },
          failure: {
            cause,
            ...(transientCause ? { transientCause } : {}),
            ...(terminalReason ? { terminalReason } : {}),
          },
        };
      }

      const { pages, quotes } = await validateAskResponse(outcome.value, target, map);
      return {
        result: {
          status: "answered",
          answer: outcome.value.answer,
          pages,
          quotes,
          degraded,
        },
      };
    };

    if (!routing) return (await attempt(agent, { evidence, routed: false })).result;

    // The retrieval-free rules first: a turn one of them keeps (another
    // Agent, a follow-up, a question outside the routed class) never reads
    // the whole wiki for a pack it would not use. A pack that cannot be built
    // is no retrieval, and the turn falls back rather than failing.
    const routeInput = {
      question,
      transcriptTurns: window.length,
      agent: configurationOf(agent),
      enabled: true,
    };
    let decision = decideAskRoute({ ...routeInput, retrieval: null }, routing.policy);
    let routedEvidence: EvidencePack | null = null;
    if (awaitsRetrieval(decision)) {
      routedEvidence =
        evidence ?? (await askEvidencePack(target, question, ROUTED_EVIDENCE).catch(() => null));
      if (routedEvidence) {
        decision = decideAskRoute({ ...routeInput, retrieval: rankedPages(routedEvidence) }, routing.policy);
      }
    }
    const attempts: AskAttemptRecord[] = [];
    const record = (fallback: AskFallbackCause | null) =>
      routing.onRecord?.({ decision, packId: routedEvidence?.packId ?? null, attempts, fallback });

    let fallback: AskFallbackCause | null = null;
    if (decision.route === "routed" && routedEvidence) {
      const started = now();
      const routedAgent = await routing
        .createAgent(decision.configuration, ROUTED_RUNTIME_POLICY)
        .catch(() => null);
      if (!routedAgent) {
        fallback = "unavailable";
        attempts.push({ configuration: decision.configuration, outcome: "failed", cause: fallback, durationMs: now() - started });
      } else {
        if (!evidence) routing.onPack?.(routedEvidence);
        // The routed attempt's own deadline, so a slow attempt cannot spend
        // the fallback's time. Only the caller's signal is a cancellation.
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), routing.attemptTimeoutMs ?? ROUTED_ATTEMPT_TIMEOUT_MS);
        const signal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
        let routedOutcome: Awaited<ReturnType<typeof attempt>>;
        try {
          routedOutcome = await attempt(routedAgent, { evidence: routedEvidence, routed: true, signal });
        } finally {
          clearTimeout(timer);
        }
        const { result, failure } = routedOutcome;
        const durationMs = now() - started;
        const cancelled = failure?.cause === "cancelled";
        const timedOut = cancelled && !input.signal?.aborted && deadline.signal.aborted;
        if (cancelled && !timedOut) {
          attempts.push({ configuration: decision.configuration, outcome: "cancelled", cause: null, durationMs });
          record(null);
          return result;
        }
        fallback = failure
          ? timedOut
            ? "timeout"
            : failureCause(failure)
          : result.status === "answered" && askQualityGate(result)
            ? "quality-gate"
            : null;
        attempts.push({
          configuration: decision.configuration,
          outcome: result.status === "answered" ? "answered" : "failed",
          cause: fallback,
          durationMs,
        });
        if (fallback === null && result.status === "answered") {
          record(null);
          return { ...result, configuration: decision.configuration };
        }
      }
    }

    // A cancellation that lands between the attempts still never falls back.
    // No fallback ran, so the record names none; the routed attempt's own
    // cause still says why it would have handed over.
    if (attempts.length > 0 && input.signal?.aborted) {
      record(null);
      return { status: "failed", message: "Cancelled" };
    }

    // The fallback, or the only attempt for a question routing kept: the
    // caller's own Agent, as the turn ran before routing. Never retried here.
    const started = now();
    const { result, failure } = await attempt(agent, { evidence, routed: false });
    attempts.push({
      configuration: configurationOf(agent),
      outcome: result.status === "answered" ? "answered" : failure?.cause === "cancelled" ? "cancelled" : "failed",
      cause: failure && failure.cause !== "cancelled" ? failureCause(failure) : null,
      durationMs: now() - started,
    });
    record(fallback);
    return result.status === "answered" ? { ...result, configuration: configurationOf(agent) } : result;
  } finally {
    for (const cleanup of cleanups) await cleanup();
  }
}
