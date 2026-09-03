import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildAuthoringGuide } from "@/lib/wiki/authoring-guide";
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

const relatedHitShape = {
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  url: z.string(),
  score: z.number(),
};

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

export function registerReadTools(
  server: McpServer,
  policy: OpsPolicy = {},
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
          }),
        ),
      },
    },
    async ({ query, limit, cwd: callCwd }) =>
      guard(async () => {
        const capabilities = await capabilitySearchOp(query, callCwd, { limit });
        const summary = capabilities.length
          ? capabilities
              .map((c) => {
                const flags = [
                  c.status === "internal" ? "internal — export it, don't rewrite" : null,
                  c.stale ? "stale — verify with get_source" : null,
                  c.driftState === "unknown" ? "unknown — verify with get_source" : null,
                ].filter(Boolean);
                const suffix = flags.length ? ` [${flags.join("; ")}]` : "";
                return `${c.path} # ${c.symbol}: ${c.purpose}${suffix}`;
              })
              .join("\n")
          : "No existing capability matches — writing a new function is appropriate.";
        return { content: text(summary), structuredContent: { capabilities } };
      }),
  );

  addTool(server, "get_page",
    {
      title: "Get a wiki page",
      description:
        "Fetch one page's content by slug or immutable id. Errors if no such page exists.",
      inputSchema: { ref: z.string().min(1), cwd: z.string().optional() },
      outputSchema: {
        slug: z.string(),
        id: z.string().nullable(),
        title: z.string(),
        type: z.string(),
        body: z.string(),
      },
    },
    async ({ ref, cwd: callCwd }) =>
      guard(async () => {
        const page = await getPageOp(ref, callCwd);
        if (!page) return errorResult(`No page with slug or id "${ref}".`);
        return {
          content: text(`# ${page.title}\n\n${page.body}`),
          structuredContent: {
            slug: page.slug,
            id: page.id,
            title: page.title,
            type: page.type,
            body: page.body,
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
      guard(async () => ({ content: text(buildAuthoringGuide()) })),
  );

}
