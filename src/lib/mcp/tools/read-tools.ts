import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildAuthoringGuide } from "@/lib/wiki/generate/authoring-guide";
import { parseLineRange } from "@/lib/source/window";
import {
  capabilitySearchOp,
  codeGraphOp,
  fileImportsOp,
  findRelatedOp,
  getPageOp,
  getRoutingMapOp,
  getSourceOp,
  searchWikiOp,
  type OpsPolicy,
} from "@/lib/mcp/operations";
import {
  addTool,
  errorResult,
  guard,
  text,
} from "@/lib/mcp/tool-registration";
import type { CapabilityHit } from "@/lib/wiki/search/capability-search";
import type { FlaggedReference, PageFreshness } from "@/lib/wiki/freshness/page-freshness";
import {
  CHECKOUT_BEHIND_MEANING,
  CHECKOUT_REMEDIES,
  NO_MAIN_CHECKOUT_FETCH,
} from "@/lib/wiki/citations/placement-summary";
import { UNATTENDED_NO_REWRITE, type McpAuthority } from "@/lib/mcp/authority";

const relatedHitShape = {
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  url: z.string(),
  score: z.number(),
};

const flaggedReferenceShape = z.object({
  path: z.string(),
  symbol: z.string().optional(),
  lines: z.tuple([z.number(), z.number()]).optional(),
  reason: z.string(),
});

const repairActionShape = z.enum(["refresh", "regenerate", "revalidate", "investigate"]);

// Additive only: the SDK rejects a result the published schema does not
// describe, so the remedy kinds come from the one runtime list, and a field
// is added here in the same change that makes it reachable.
const freshnessShape = z.object({
  state: z.enum(["fresh", "stale", "broken", "unknown"]),
  tone: z.enum(["none", "note", "warning", "alert"]),
  headline: z.string(),
  reason: z.string(),
  recommended: repairActionShape.nullable(),
  alternates: z.array(repairActionShape),
  humanOnly: z.array(repairActionShape),
  remedy: z
    .object({ kind: z.enum(CHECKOUT_REMEDIES), instruction: z.string() })
    .nullable(),
  missing: z.array(z.string()),
  lag: z.string(),
  lagCommits: z.number().nullable(),
  basis: z.string().nullable(),
  basisFacts: z.array(z.string()),
  identityError: z.string().nullable(),
  references: z.number(),
  role: z.enum(["category", "area", "content"]),
  changed: z.array(flaggedReferenceShape.extend({ status: z.enum(["stale", "broken"]) })),
  unchecked: z.array(flaggedReferenceShape),
  checkoutBehind: z.array(flaggedReferenceShape),
});

/** Citations named per list in the notice; the structured lists carry all of them. */
const NOTICE_MAX_CHANGED = 5;

/**
 * The line an Agent reads before the body, or null when there is nothing to
 * say. The verdict's own words lead, so the Agent and the reader banner never
 * disagree; what is added is fact, never a second verdict:
 *
 *   - a Page that cites nothing is called out even when its verdict is quiet,
 *     because "fresh" there means nothing it cites changed, not that anything
 *     was checked (a Category cites nothing by design, ADR-0032);
 *   - an Area whose coarse roll-up stays fresh (ADR-0048) still names the
 *     References under it that moved, whatever the Lag tone;
 *   - a Reference the drift check could not compare is listed as unchecked,
 *     never as changed, and one not compared at all because its evidence is
 *     newer than this checkout is listed apart from both, with no advice to
 *     check it against a source older than it;
 *   - a Checkout remedy (ADR-0059) is always named, in `remedyInstruction`'s
 *     words: the verdict's reason carries them, and where the notice sets
 *     that reason aside it adds them itself, so nothing can hide a remedy;
 *   - under `fetch-then-confirm` it says the next step is a human's, and
 *     which values to hand over: only a human may confirm missing evidence,
 *     after the fetch the remedy's instruction names (in the main checkout,
 *     or through the common dir where there is none), so no Agent can
 *     clear it;
 *   - whatever qualifies the Trunk basis (`basisFacts`, in the strip's
 *     words) follows the basis label, once there is a notice to qualify;
 *   - a clone that is not the code repository this wiki records
 *     (`identityError`, ADR-0059:27) leads with that one configuration
 *     error in place of the basis label, even over a quiet verdict, followed
 *     only by the verdict's headline and reason, as the reader's banner shows
 *     them: every comparison was made against the wrong code, so no citation
 *     is listed and nothing is to be checked against "the current source",
 *     which is another repository's (the reader's dialog withholds that
 *     advice too), and no Page has a remedy of its own to name.
 *
 * It names no tool: Ask's CLI transport reads Pages without `get_source`, so
 * which check to run is left to the tool description and the skills.
 */
export function freshnessNotice(freshness: PageFreshness): string | null {
  if (freshness.identityError) {
    return freshness.tone === "none"
      ? freshness.identityError
      : `${freshness.identityError} ${freshness.headline}. ${freshness.reason}`;
  }
  const notice = verdictNotice(freshness);
  if (!notice || freshness.basisFacts.length === 0) return notice;
  return `${notice} Trunk basis ${freshness.basis ?? "none"} (${freshness.basisFacts.join(", ")}).`;
}

/** The notice the verdict alone makes, before anything about the clone is added. */
function verdictNotice(freshness: PageFreshness): string | null {
  const instruction = freshness.remedy?.instruction ?? "";
  const handOff =
    freshness.remedy?.kind === "fetch-then-confirm"
      ? // It follows the remedy's instruction, which words the fetch for every
        // layout (the main checkout, or the common dir where there is none).
        "A human must run that fetch and confirm in CodeWiki; an Agent cannot. " +
        `Hand these values to a human: ${freshness.missing.join(", ")}.`
      : "";
  const remedy = [instruction, handOff].filter(Boolean).join(" ");
  if (freshness.references === 0) {
    const shelf =
      freshness.role === "category"
        ? "Category shelf: it groups other Pages and cites no code itself; read its children for sourced detail."
        : "Not drift-tracked: this Page cites no code, so CodeWiki cannot check its prose against the source.";
    return remedy ? `${shelf} ${remedy}` : shelf;
  }
  const where = (ref: FlaggedReference) =>
    `${ref.path}${ref.symbol ? `#${ref.symbol}` : ref.lines ? `:${ref.lines[0]}-${ref.lines[1]}` : ""}`;
  const list = (labels: string[]) => {
    const shown = labels.slice(0, NOTICE_MAX_CHANGED);
    const more = labels.length - shown.length;
    return `${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
  };
  // Unchecked References are listed apart: they could not be compared, which
  // is not evidence that their code changed.
  const flagged = [
    freshness.changed.length
      ? `Changed citations: ${list(freshness.changed.map((ref) => `${where(ref)} (${ref.status})`))}.`
      : "",
    freshness.unchecked.length ? `Could not check: ${list(freshness.unchecked.map(where))}.` : "",
  ].filter(Boolean);
  const check = flagged.length
    ? `${flagged.join(" ")} Check these against the current source, or qualify what rests on them, before relying on this Page.`
    : "";
  // Not evidence of change either way, and this working tree cannot settle
  // them: it predates the code they cite.
  const behind = freshness.checkoutBehind.length
    ? `Not compared, because their evidence is newer than this checkout: ${list(freshness.checkoutBehind.map(where))}.`
    : "";
  const facts = [check, behind].filter(Boolean).join(" ");
  if (
    !freshness.remedy &&
    freshness.role === "area" &&
    freshness.state === "fresh" &&
    freshness.changed.length > 0
  ) {
    // The verdict's reason is the coarse roll-up speaking ("every citation
    // matches"), so it is replaced here rather than set beside a list that
    // contradicts it. The headline is kept, quoted, so the banner still agrees.
    // Under a remedy the verdict's own words lead instead: they name it.
    const lag =
      freshness.lagCommits === null ? asSentence(freshness.lag) : `Lag: ${freshness.lag}.`;
    return (
      `Overview reads "${freshness.headline}": an Area's roll-up is coarse by design, ` +
      `so it stays fresh while individual References change. ${lag} ${facts}`
    );
  }
  if (freshness.tone === "none" && !remedy) return null;
  // The verdict's reason already names its remedy; this keeps it named
  // exactly once whatever built the reason. The hand-off is never the
  // verdict's: the reader's banner speaks to a human, who is the one to act.
  const named =
    freshness.reason.includes(instruction) ? freshness.reason : `${freshness.reason} ${instruction}`;
  const reason = handOff ? `${named} ${handOff}` : named;
  return `${freshness.headline}. ${reason}${facts ? ` ${facts}` : ""}`;
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * capability_search's text content: one line per hit, flagged by what the
 * caller must do before reusing it. A Checkout-behind hit is flagged apart
 * from an Unknown one, since checking it against this working tree's source,
 * which is older than the Page, proves nothing; the flag names no remedy,
 * because the remedy is the verdict's to word, once (ADR-0059).
 */
export function capabilitySummary(capabilities: readonly CapabilityHit[]): string {
  if (capabilities.length === 0) {
    return "No existing capability matches — writing a new function is appropriate.";
  }
  return capabilities
    .map((c) => {
      const flags = [
        c.status === "internal" ? "internal — export it, don't rewrite" : null,
        c.stale ? "stale — verify with get_source" : null,
        c.checkoutBehind
          ? "checkout behind — not compared"
          : c.driftState === "unknown"
            ? "unknown — verify with get_source"
            : null,
      ].filter(Boolean);
      const suffix = flags.length ? ` [${flags.join("; ")}]` : "";
      return `${c.path} # ${c.symbol}: ${c.purpose}${suffix}`;
    })
    .join("\n");
}

const citingPageShape = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
});

const fileNeighborShape = z.object({
  path: z.string(),
  weight: z.number(),
  /** Capped per neighbor; `pageCount` is the total number citing it. */
  pages: z.array(citingPageShape),
  pageCount: z.number(),
});

/** A cycle is its member paths in walk order; `[a, b]` means `a → b → a`. */
const cycleShape = z.array(z.string());

/**
 * get_page's description for a server holding `authority`. It maps the
 * verdict's repair names onto this endpoint's tools (ADR-0041), and ADR-0059
 * amends that mapping for unattended mode: an Unattended endpoint lists no
 * `revalidate_page` and refuses every `save_page` update, so there the
 * rewriting repairs map to no tool and the Agent reports them instead.
 */
export function getPageDescription(authority: McpAuthority): string {
  const repairs =
    authority === "direct"
      ? "recommended uses the reader's repair names: on this endpoint refresh " +
        "and regenerate both mean rewriting the Page via save_page with its id, revalidate means revalidate_page, and " +
        "investigate means finding what the missing code became before repairing the citations; alternates lists the " +
        "other actions the verdict permits. "
      : `recommended uses the reader's repair names, and ${UNATTENDED_NO_REWRITE}: refresh, regenerate and ` +
        "revalidate map to no tool here, and investigate means finding what the missing code became; report the " +
        "recommendation, and what you found, instead of repairing the Page. alternates lists the other actions the " +
        "verdict permits. ";
  return (
    "Fetch one page's content by slug or immutable id, with its freshness: the same verdict the reader's banner shows " +
    "(state, headline, reason, recommended repair, Lag), the cited References whose code changed or is gone " +
    "(changed), any it could not compare (unchecked, not evidence of change), the Page's citation count and its Role. A Stale or Broken Page may describe code that has moved — " +
    "check its changed citations against the current source (get_source, where this endpoint exposes it) or qualify " +
    "what rests on them before relying on it. references: 0 means nothing on the Page is " +
    "drift-tracked; a Category cites nothing by design (ADR-0032), and an Area's roll-up is coarse (ADR-0048), so it " +
    "can read fresh while changed is non-empty. " +
    repairs +
    "When freshness.remedy is set, this checkout cannot judge the Page: " +
    "recommended is null (investigate for a Broken Page), alternates is empty, and refresh, regenerate and " +
    "revalidate map to no tool; stop and report remedy.instruction instead. Under remedy fetch-then-confirm the " +
    "Page holds evidence this code clone lacks (freshness.missing), and humanOnly lists the actions only a human " +
    "may take: an Agent cannot confirm missing evidence, so they map to no tool on any endpoint; hand the missing " +
    "values to a human, who fetches in the code repository's main checkout " +
    `(or ${NO_MAIN_CHECKOUT_FETCH}), as remedy.instruction says, and confirms in CodeWiki. ` +
    "Each citation in checkoutBehind was " +
    `${CHECKOUT_BEHIND_MEANING}. basis names the Trunk basis Lag was counted on (<ref>@<sha>), and ` +
    "basisFacts what qualifies it. When identityError is set, the code repository this endpoint reads is " +
    "not the one the wiki documents: every comparison is against the wrong code, so stop and report it. " +
    "Errors if no such page exists."
  );
}

/**
 * Register the read tools. `authority` only words the texts that would
 * otherwise send an Agent to a write tool (ADR-0059); it gates no read.
 */
export function registerReadTools(
  server: McpServer,
  policy: OpsPolicy,
  { authority }: { authority: McpAuthority },
): void {
  addTool(server, "find_related",
    {
      title: "Find related pages",
      description:
        "Query→page text search over the wiki. Returns the pages whose titles best match the query (empty list when nothing is related).",
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
        cwd: z.string().optional(),
      },
      outputSchema: { related: z.array(z.object(relatedHitShape)) },
    },
    async ({ query, limit, cwd: callCwd }) =>
      guard(async () => {
        const related = await findRelatedOp(query, callCwd, { limit });
        const summary = related.length
          ? `${related.length} related page(s): ${related.map((r) => r.title).join(", ")}`
          : "No related pages.";
        return { content: text(summary), structuredContent: { related } };
      }),
  );

  addTool(server, "search_wiki",
    {
      title: "Search page bodies",
      description:
        "Passage-level search over wiki page *prose* — the recall tool. " +
        "Returns each matching page's best passage with its enclosing " +
        "heading, so answers can quote real page text. Complements " +
        "find_related (title match) with body match. A whole question is " +
        "fine: passages containing every word rank first; when none does, " +
        "the best partial matches are returned and each lists the words it " +
        "is `missing` (empty on a full match). Then get_page to read a " +
        "promising page in full.",
      inputSchema: {
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
        cwd: z.string().optional(),
      },
      outputSchema: {
        hits: z.array(
          z.object({
            id: z.string().nullable(),
            slug: z.string(),
            pageTitle: z.string(),
            heading: z.string().nullable(),
            passage: z.string(),
            missing: z.array(z.string()),
          }),
        ),
      },
    },
    async ({ query, limit, cwd: callCwd }) =>
      guard(async () => {
        const hits = await searchWikiOp(query, callCwd, { limit });
        const summary = hits.length
          ? hits
              .map(
                (h) =>
                  `${h.pageTitle}${h.heading ? ` › ${h.heading}` : ""} (${h.slug}): ${h.passage}` +
                  (h.missing.length ? ` [missing: ${h.missing.join(", ")}]` : ""),
              )
              .join("\n")
          : "No page prose matches this query.";
        return { content: text(summary), structuredContent: { hits } };
      }),
  );

  addTool(server, "get_code_graph",
    {
      title: "Import graph overview (load-bearing files + cycles)",
      description:
        "The repository's file-level import graph at a glance: how many " +
        "source files and import edges, the most load-bearing files (ranked " +
        "by distinct import relationships, barrels excluded — the same " +
        "ranking get_coverage's gaps use), and the shortest import cycles. " +
        "Orient here before a cross-cutting change or when deciding what " +
        "deserves a page; then get_file_imports for one file's neighborhood. " +
        "Tests, configs, generated and vendored code are not graph nodes.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max load-bearing files and cycles to return (default 10)"),
        cwd: z.string().optional(),
      },
      outputSchema: {
        fileCount: z.number(),
        edgeCount: z.number(),
        loadBearing: z.array(
          z.object({
            file: z.string(),
            inDegree: z.number(),
            outDegree: z.number(),
            degree: z.number(),
          }),
        ),
        cycles: z.array(cycleShape),
        cyclesTruncated: z.boolean(),
      },
    },
    async ({ limit, cwd: callCwd }) =>
      guard(async () => {
        const summary = await codeGraphOp(callCwd, { limit, ...policy });
        const top = summary.loadBearing
          .map((n) => `${n.file} (in ${n.inDegree}, out ${n.outDegree})`)
          .join("\n");
        const cycles = summary.cycles.map((c) => c.join(" → ")).join("\n");
        const text_ =
          `${summary.fileCount} source files, ${summary.edgeCount} import edges.` +
          (top ? `\nLoad-bearing:\n${top}` : "") +
          (cycles
            ? `\nImport cycles${summary.cyclesTruncated ? " (truncated)" : ""}:\n${cycles}`
            : "\nNo import cycles.");
        return {
          content: text(text_),
          structuredContent: summary as unknown as Record<string, unknown>,
        };
      }),
  );

  addTool(server, "get_file_imports",
    {
      title: "One file's import neighborhood",
      description:
        "Who depends on this file and what it depends on, from the import " +
        "graph: importers (fan-in) and imports (fan-out) with edge weights, " +
        "the import cycles the file sits in, and — for the file and every " +
        "neighbor — the wiki pages citing it, so an edit's blast radius " +
        "comes with the prose that constrains it. Call it before changing a " +
        "file's exports, moving it, or adding a dependency; read the cited " +
        "pages of the importers you will affect. Paths are project-relative. " +
        "A file that is not a graph node (test, config, generated, untracked, " +
        "or an unsupported language) is an error naming why — never an " +
        "empty neighborhood.",
      inputSchema: {
        path: z.string().min(1).describe("Project-relative source path"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max importers, imports and cycles to return (default 25)"),
        cwd: z.string().optional(),
      },
      outputSchema: {
        path: z.string(),
        inDegree: z.number(),
        outDegree: z.number(),
        importers: z.array(fileNeighborShape),
        importersTruncated: z.boolean(),
        imports: z.array(fileNeighborShape),
        importsTruncated: z.boolean(),
        cycles: z.array(cycleShape),
        cyclesTruncated: z.boolean(),
        pages: z.array(citingPageShape),
      },
    },
    async ({ path, limit, cwd: callCwd }) =>
      guard(async () => {
        const result = await fileImportsOp(path, callCwd, { limit, ...policy });
        const list = (neighbors: typeof result.importers) =>
          neighbors
            .map(
              (n) =>
                `  ${n.path} (×${n.weight})` +
                (n.pages.length ? ` — ${n.pages.map((p) => p.slug).join(", ")}` : "") +
                (n.pageCount > n.pages.length ? ` +${n.pageCount - n.pages.length} more` : ""),
            )
            .join("\n");
        const summary =
          `${result.path}: ${result.inDegree} importers, ${result.outDegree} imports, ` +
          `${result.cycles.length} cycles` +
          (result.pages.length
            ? `; cited by ${result.pages.map((p) => p.slug).join(", ")}`
            : "; cited by no page") +
          (result.importers.length
            ? `\nImporters${result.importersTruncated ? " (truncated)" : ""}:\n${list(result.importers)}`
            : "") +
          (result.imports.length
            ? `\nImports${result.importsTruncated ? " (truncated)" : ""}:\n${list(result.imports)}`
            : "") +
          (result.cycles.length
            ? `\nCycles:\n${result.cycles.map((c) => `  ${c.join(" → ")}`).join("\n")}`
            : "");
        return {
          content: text(summary),
          structuredContent: result as unknown as Record<string, unknown>,
        };
      }),
  );

  addTool(server, "capability_search",
    {
      title: "Search reusable capabilities",
      description:
        "Call this BEFORE writing any new function or helper: it checks whether " +
        "the capability already exists in this codebase. Searches agent-authored " +
        "descriptions of reusable functions by what the code *does* (e.g. " +
        '"sum cart prices"), so it finds matches even when the symbol is named ' +
        "differently — use intent words, not guessed symbol names. Each hit has a " +
        'status: "exported" = import and call it as-is; "internal" = it exists but ' +
        "is private — export that function and call it instead of rewriting the " +
        "logic. stale=true means the code changed since it was described — verify " +
        "with get_source before relying on it. driftState=unknown means the " +
        "anchor could not be verified — verify with get_source before relying on it. " +
        `checkoutBehind=true means the hit was ${CHECKOUT_BEHIND_MEANING}; get_page on its ` +
        "page names what to do first (freshness.remedy). " +
        "An empty result means no known " +
        "capability covers this; only then write a new function.",
      inputSchema: {
        query: z.string().min(1).describe("What the code should do, in plain words"),
        limit: z.number().int().min(1).max(50).optional(),
        cwd: z.string().optional(),
      },
      outputSchema: {
        capabilities: z.array(
          z.object({
            path: z.string(),
            symbol: z.string(),
            purpose: z.string(),
            status: z.enum(["exported", "internal"]),
            page: z.object({ slug: z.string(), title: z.string() }),
            score: z.number(),
            stale: z.boolean(),
            driftState: z.enum(["fresh", "stale", "broken", "unknown"]),
            verifiable: z.boolean(),
            checkoutBehind: z.boolean(),
          }),
        ),
      },
    },
    async ({ query, limit, cwd: callCwd }) =>
      guard(async () => {
        const capabilities = await capabilitySearchOp(query, callCwd, { limit });
        return { content: text(capabilitySummary(capabilities)), structuredContent: { capabilities } };
      }),
  );

  addTool(server, "get_page",
    {
      title: "Get a wiki page",
      description: getPageDescription(authority),
      inputSchema: { ref: z.string().min(1), cwd: z.string().optional() },
      outputSchema: {
        slug: z.string(),
        id: z.string().nullable(),
        title: z.string(),
        type: z.string(),
        body: z.string(),
        freshness: freshnessShape,
      },
    },
    async ({ ref, cwd: callCwd }) =>
      guard(async () => {
        const page = await getPageOp(ref, callCwd, { freshness: true });
        if (!page?.freshness) return errorResult(`No page with slug or id "${ref}".`);
        const notice = freshnessNotice(page.freshness);
        return {
          content: text(`${notice ? `> ${notice}\n\n` : ""}# ${page.title}\n\n${page.body}`),
          structuredContent: {
            slug: page.slug,
            id: page.id,
            title: page.title,
            type: page.type,
            body: page.body,
            freshness: page.freshness,
          },
        };
      }),
  );

  addTool(server, "get_routing_map",
    {
      title: "Get the routing map",
      description:
        "Return the wiki's navigation contract as JSON — pages (id, title, type), the forest (parent), the code files each page cites, and its capabilities. Slimmed for the wire (no drift hashes or reverse index); use get_source for code→pages lookups. A tool mirror of the codewiki://routing-map resource.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).max(1000000).optional(),
        filter: z.string().max(200).optional(),
        cwd: z.string().optional(),
      },
    },
    async ({ limit, offset, filter, cwd: callCwd }) =>
      guard(async () => {
        const map = await getRoutingMapOp(callCwd, { limit, offset, filter });
        return {
          content: text(JSON.stringify(map, null, 2)),
          structuredContent: map as unknown as Record<string, unknown>,
        };
      }),
  );

  addTool(server, "get_source",
    {
      title: "Get a Source window",
      description:
        "Open a bounded window of *current* source — the code a wiki Reference points at. " +
        'An explicit lines range ("N-M", 1-based inclusive) wins; else a symbol anchors a ' +
        "fixed window around the line where it resolves (a miss degrades to the whole file); " +
        "else the whole file. Hard byte/line caps apply and truncation is never silent: " +
        "truncated=true whenever the full file is not shown, byteCapped=true when the file's " +
        "tail is unreachable even via lines. citedBy lists the wiki pages citing this file.",
      inputSchema: {
        path: z.string().min(1).describe("Project-relative source path"),
        symbol: z.string().optional().describe("Symbol to anchor the window on"),
        lines: z
          .string()
          .regex(/^\d+-\d+$/, 'expected "N-M"')
          .optional()
          .describe('Explicit 1-based inclusive range "N-M"; wins over symbol'),
        cwd: z.string().optional(),
      },
      outputSchema: {
        path: z.string(),
        ext: z.string(),
        symbol: z.string().nullable(),
        symbolLine: z.number().nullable(),
        startLine: z.number(),
        endLine: z.number(),
        totalLines: z.number(),
        body: z.string(),
        truncated: z.boolean(),
        byteCapped: z.boolean(),
        citedBy: z.array(z.object({ slug: z.string(), title: z.string() })),
      },
    },
    async ({ path, symbol, lines, cwd: callCwd }) =>
      guard(async () => {
        const result = await getSourceOp(
          { path, symbol, lines: parseLineRange(lines) },
          callCwd,
        );
        if (!result.ok) return errorResult(`${result.message} (${result.code}).`);
        const w = result.window;
        const anchor =
          w.symbolLine !== null ? `, ${w.symbol} at line ${w.symbolLine}` : "";
        const cut = w.byteCapped
          ? " [byte-capped: the tail is unreachable]"
          : w.truncated
            ? " [windowed: page with lines=N-M]"
            : "";
        const summary = `${w.path} lines ${w.startLine}-${w.endLine} of ${w.totalLines}${anchor}${cut}`;
        return {
          content: text(`${summary}\n\n\`\`\`${w.ext.slice(1)}\n${w.body}\n\`\`\``),
          structuredContent: { ...w, citedBy: result.citedBy },
        };
      }),
  );

  addTool(server, "get_authoring_guide",
    {
      title: "Get the authoring guide",
      description:
        "The Direct-authoring contract: workflow, page types, title rule, " +
        "citation model, component vocabulary, Capability judgment, and " +
        "content guidance. Read this BEFORE your first save_page — the hard " +
        "rules are enforced by validation, but the guide is what makes a " +
        "page CodeWiki-shaped (thin Modules, narrative Flows, topic-noun " +
        "titles). A tool mirror of the codewiki://authoring-guide resource.",
      inputSchema: {},
    },
    async () =>
      guard(async () => ({ content: text(buildAuthoringGuide(authority)) })),
  );

}
