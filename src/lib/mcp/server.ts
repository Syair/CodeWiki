/**
 * The CodeWiki live endpoint as an MCP server (ADR-0020, ADR-0027).
 *
 * A thin adapter: it registers the read **Resources** (`codewiki://routing-map`,
 * `codewiki://page/{slug}`, `codewiki://authoring-guide`) and the **Tools**
 * (`capability_search`, `check_dedup`, `check_drift`, `find_related`,
 * `get_authoring_guide`, `get_coverage`, `get_page`, `get_routing_map`,
 * `get_source`, `revalidate_page`, `save_page`) over the domain operations in `operations.ts`,
 * then maps their
 * results onto MCP content. There is no `expand` here (ADR-0027): the caller
 * is itself an agent, so CodeWiki never spawns a nested Agent on its behalf —
 * the write operation is Direct authoring via `save_page`, and no
 * `CODEWIKI_AGENT` is required.
 *
 * Result convention (ADR-0020): tools return `structuredContent` (validated
 * against a declared output schema — the caller's contract) plus a short text
 * summary. `isError` is reserved for "could not complete" (a missing target,
 * a missing git HEAD, an unknown page id); expected outcomes the caller
 * should branch on — `created`, `updated`, `duplicate`, `invalid`, `busy` —
 * are normal results carrying a `status` field.
 *
 * Constructing the server has no side effects (no stdio, no scans), so it can be
 * driven from an in-memory transport in tests. `main.ts` wires the stdio
 * transport for the published bin.
 */

import { z, type ZodRawShape } from "zod";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildAuthoringGuide } from "@/lib/wiki/authoring-guide";
import { parseLineRange } from "@/lib/source/window";
import { WikiNotGeneratedError } from "@/lib/wiki/target";
import {
  capabilitySearchOp,
  checkDedupOp,
  checkDriftOp,
  coverageOp,
  findRelatedOp,
  getPageOp,
  getRoutingMapOp,
  getSourceOp,
  listPageSlugs,
  McpUserError,
  revalidatePageOp,
  savePageOp,
} from "@/lib/mcp/operations";
import { PAGE_TYPES } from "@/lib/wiki/schema";

export const SERVER_NAME = "codewiki";
export const SERVER_VERSION = "0.1.0";

/** Minimal view of the tool-callback extra we rely on (progress + cancel). */
type ToolExtra = {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: string;
    params: Record<string, unknown>;
  }) => Promise<void>;
};

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function text(summary: string): { type: "text"; text: string }[] {
  return [{ type: "text", text: summary }];
}

function errorResult(message: string): ToolResult {
  return { content: text(message), isError: true };
}

/** Run a tool body, mapping caller-facing + unexpected errors to `isError`. */
async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    // A wiki-not-generated target is a caller-facing condition, same as an
    // McpUserError — the agent pointed us at a repo with no wiki.
    if (err instanceof McpUserError || err instanceof WikiNotGeneratedError) {
      return errorResult(err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    return errorResult(`Unexpected error: ${message}`);
  }
}

type ToolHandler<I extends ZodRawShape> = (
  args: z.infer<z.ZodObject<I>>,
  extra: ToolExtra,
) => Promise<ToolResult>;

/**
 * Register a tool with fully-typed handler args. The cast is needed only
 * because the SDK bundles its own copy of zod, so its registerTool generics
 * reference a nominally-distinct `$ZodType` brand than this package's zod and
 * won't unify in types. The schemas are valid zod v4 and validate at runtime;
 * the handler keeps real types via `z.infer` on the input shape.
 */
function addTool<I extends ZodRawShape>(
  server: McpServer,
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema?: I;
    outputSchema?: ZodRawShape;
  },
  handler: ToolHandler<I>,
): void {
  const register = server.registerTool.bind(server) as unknown as (
    n: string,
    c: unknown,
    h: (a: unknown, e: unknown) => Promise<ToolResult>,
  ) => void;
  register(name, config, handler as (a: unknown, e: unknown) => Promise<ToolResult>);
}

export function createCodewikiMcpServer(opts: { readOnly?: boolean } = {}): McpServer {
  const readOnly =
    opts.readOnly ?? Boolean(process.env.CODEWIKI_MCP_READONLY);

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  // ---- Resources (primary read surface) -------------------------------

  server.registerResource(
    "routing-map",
    "codewiki://routing-map",
    {
      title: "Routing map",
      description:
        "The wiki's navigation contract — every page's id, title, type, forest position (parent), the code files it cites, and its reusable capabilities. Slimmed for the wire (no drift hashes or reverse index); for code→pages lookups use get_source.",
      mimeType: "application/json",
    },
    async (uri) => {
      const map = await getRoutingMapOp();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(map, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "authoring-guide",
    "codewiki://authoring-guide",
    {
      title: "Authoring guide",
      description:
        "The Direct-authoring contract (ADR-0027): workflow, page types, " +
        "title rule, citation model, component vocabulary, Capability " +
        "judgment, and content guidance. Read before your first save_page.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "text/markdown", text: buildAuthoringGuide() },
      ],
    }),
  );

  server.registerResource(
    "page",
    new ResourceTemplate("codewiki://page/{slug}", {
      list: async () => {
        const slugs = await listPageSlugs();
        return {
          resources: slugs.map((slug) => ({
            name: slug,
            uri: `codewiki://page/${slug}`,
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Wiki page",
      description: "A single wiki page's MDX body, by slug.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const slug = String(variables.slug);
      const page = await getPageOp(slug);
      if (!page) throw new McpUserError(`No page with slug "${slug}".`);
      return {
        contents: [
          { uri: uri.href, mimeType: "text/markdown", text: page.body },
        ],
      };
    },
  );

  // ---- Tools ----------------------------------------------------------

  const relatedHitShape = {
    id: z.string(),
    slug: z.string(),
    title: z.string(),
    url: z.string(),
    score: z.number(),
  };

  addTool(server, "find_related",
    {
      title: "Find related pages",
      description:
        "Query→page text search over the wiki. Returns the pages whose titles best match the query (empty list when nothing is related).",
      inputSchema: { query: z.string().min(1), cwd: z.string().optional() },
      outputSchema: { related: z.array(z.object(relatedHitShape)) },
    },
    async ({ query, cwd: callCwd }) =>
      guard(async () => {
        const related = await findRelatedOp(query, callCwd);
        const summary = related.length
          ? `${related.length} related page(s): ${related.map((r) => r.title).join(", ")}`
          : "No related pages.";
        return { content: text(summary), structuredContent: { related } };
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
        "with get_source before relying on it. An empty result means no known " +
        "capability covers this; only then write a new function.",
      inputSchema: {
        query: z.string().min(1).describe("What the code should do, in plain words"),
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
          }),
        ),
      },
    },
    async ({ query, cwd: callCwd }) =>
      guard(async () => {
        const capabilities = await capabilitySearchOp(query, callCwd);
        const summary = capabilities.length
          ? capabilities
              .map((c) => {
                const flags = [
                  c.status === "internal" ? "internal — export it, don't rewrite" : null,
                  c.stale ? "stale — verify with get_source" : null,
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
      inputSchema: { cwd: z.string().optional() },
    },
    async ({ cwd: callCwd }) =>
      guard(async () => {
        const map = await getRoutingMapOp(callCwd);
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

  addTool(server, "check_dedup",
    {
      title: "Dedup check (duplicate-page precheck)",
      description:
        "Would this page duplicate an existing one? Call this BEFORE " +
        "authoring a page with save_page, so you don't spend the work on " +
        "content that will be turned away as a duplicate. Advisory only — " +
        "save_page re-runs the authoritative check under the write lock. " +
        "duplicate=true returns the existing page: read it with get_page and " +
        "update it (save_page with its id) instead of creating a " +
        "near-duplicate. (For what the wiki does and doesn't cover " +
        "codebase-wide, use get_coverage instead.) First time authoring? " +
        "Read the guide: get_authoring_guide.",
      inputSchema: {
        concept: z.string().min(1).describe("The topic you intend to write about"),
        cwd: z.string().optional(),
      },
      outputSchema: {
        duplicate: z.boolean(),
        page: z
          .object({
            id: z.string(),
            slug: z.string(),
            title: z.string(),
            url: z.string(),
          })
          .optional(),
        score: z.number().optional(),
      },
    },
    async ({ concept, cwd: callCwd }) =>
      guard(async () => {
        const result = await checkDedupOp(concept, callCwd);
        const summary = result.duplicate
          ? `Duplicate of "${result.page.title}" (${result.page.url}) — update that page instead of creating a new one.`
          : `No duplicate — authoring a new page is appropriate.`;
        return {
          content: text(summary),
          structuredContent: result as unknown as Record<string, unknown>,
        };
      }),
  );

  addTool(server, "get_coverage",
    {
      title: "Coverage (file tiers + Gap list)",
      description:
        "What does the wiki not cover? Classifies every source file live " +
        "against the wiki: documented (a non-overview page cites it), mapped " +
        "(only an Area overview claims it — territory without pages), or " +
        "unmapped (nothing cites it; the file postdates the last bootstrap). " +
        "gaps is the worklist: non-documented files ranked by import-graph " +
        "degree, most load-bearing first — pick your next page from the top " +
        "of it rather than guessing. Distinct from check_dedup, which asks " +
        "whether one specific concept already has a page. Computed fresh on " +
        "every call; nothing is cached.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Max gap rows to return (default 50)"),
        cwd: z.string().optional(),
      },
      outputSchema: {
        totals: z.object({
          files: z.number(),
          documented: z.number(),
          mapped: z.number(),
          unmapped: z.number(),
        }),
        areas: z.array(
          z.object({
            overview: z.object({
              id: z.string(),
              slug: z.string(),
              title: z.string(),
              url: z.string(),
            }),
            documented: z.number(),
            mapped: z.number(),
            total: z.number(),
          }),
        ),
        gaps: z.array(
          z.object({
            path: z.string(),
            tier: z.enum(["unmapped", "mapped"]),
            degree: z.number(),
            area: z
              .object({
                id: z.string(),
                slug: z.string(),
                title: z.string(),
                url: z.string(),
              })
              .nullable(),
          }),
        ),
        gapsTruncated: z.boolean(),
      },
    },
    async ({ limit, cwd: callCwd }) =>
      guard(async () => {
        const report = await coverageOp(callCwd);
        const max = limit ?? 50;
        const gaps = report.gaps.slice(0, max);
        const { totals } = report;
        const top = gaps
          .slice(0, 10)
          .map((g) => `${g.path} (degree ${g.degree}, ${g.tier})`)
          .join("\n");
        const summary =
          `${totals.documented}/${totals.files} files documented, ` +
          `${totals.mapped} mapped, ${totals.unmapped} unmapped.` +
          (gaps.length ? `\nTop gaps:\n${top}` : "\nNo gaps — fully documented.");
        return {
          content: text(summary),
          // The per-file classification list is dropped from the wire (like
          // slimRoutingMap): an agent acts on the gaps, not the inventory.
          structuredContent: {
            totals,
            areas: report.areas,
            gaps,
            gapsTruncated: report.gaps.length > gaps.length,
          },
        };
      }),
  );

  addTool(server, "check_drift",
    {
      title: "Check drift for changed files",
      description:
        "Which wiki pages did these edits affect? Given source paths " +
        "(defaulting to the files dirty against HEAD — run it after finishing " +
        "a change, before committing), returns every page whose References " +
        "cite one of them, with the page's fresh/stale/broken roll-up and a " +
        "per-reference verdict + reason. stale = cited content changed " +
        "(rewrite the page via save_page); broken = a cited symbol/range no " +
        "longer resolves (you likely renamed or moved it — you know where it " +
        "went, so repair the citations too). An empty result means no page " +
        "cites the changed code.",
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "Project-relative source paths; omit to use the git-dirty files",
          ),
        cwd: z.string().optional(),
      },
      outputSchema: {
        paths: z.array(z.string()),
        pages: z.array(
          z.object({
            id: z.string().nullable(),
            slug: z.string(),
            title: z.string(),
            state: z.enum(["fresh", "stale", "broken", "unknown"]),
            refs: z.array(
              z.object({
                kind: z.enum(["symbol", "lines", "file"]),
                path: z.string(),
                symbol: z.string().optional(),
                lines: z.tuple([z.number(), z.number()]).optional(),
                status: z.enum(["fresh", "stale", "broken", "unknown"]),
                reason: z.string(),
              }),
            ),
          }),
        ),
      },
    },
    async ({ paths, cwd: callCwd }) =>
      guard(async () => {
        const result = await checkDriftOp(paths, callCwd);
        const pages = result.pages.map((p) => ({
          id: p.id,
          slug: p.slug,
          title: p.title,
          state: p.state,
          refs: p.refs.map((r) => ({
            kind: r.ref.kind,
            path: r.ref.path,
            ...(r.ref.kind === "symbol" ? { symbol: r.ref.symbol } : {}),
            ...(r.ref.kind === "lines" ? { lines: r.ref.lines } : {}),
            status: r.status,
            reason: r.reason,
          })),
        }));
        const summary =
          pages.length === 0
            ? result.paths.length === 0
              ? "Working tree is clean — nothing to check."
              : `No page cites the ${result.paths.length} checked file(s).`
            : pages
                .map((p) => `${p.slug}: ${p.state} — ${p.title}`)
                .join("\n");
        return {
          content: text(summary),
          structuredContent: { paths: result.paths, pages },
        };
      }),
  );

  // Mutating tools are omitted entirely in read-only mode so they never
  // appear in tools/list.
  if (!readOnly) {
    addTool(server, "revalidate_page",
      {
        title: "Revalidate an unchanged wiki Page",
        description:
          "Assert that an existing Page still accurately describes the code " +
          "you just changed, without rewriting its prose or spawning another " +
          "Agent (ADR-0039). Use only when you are the direct change-author " +
          "and have inspected the Page. CodeWiki strictly resolves every " +
          "Reference, recaptures hashes, and records verification separately " +
          'from generation. status "invalid" means evidence could not be ' +
          'resolved; status "conflict" means source changed during the check; ' +
          'status "busy" means another wiki write holds the lock.',
        inputSchema: {
          ref: z
            .string()
            .min(1)
            .describe("Existing Page slug or immutable Page id"),
          cwd: z.string().optional(),
        },
        outputSchema: {
          status: z.enum(["revalidated", "invalid", "conflict", "busy"]),
          slug: z.string().optional(),
          url: z.string().optional(),
          verifiedAtSha: z.string().optional(),
          sourceClean: z.boolean().optional(),
          errors: z.array(z.string()).optional(),
          target: z.enum(["source"]).optional(),
          message: z.string().optional(),
        },
      },
      async ({ ref, cwd: callCwd }) =>
        guard(async () => {
          const outcome = await revalidatePageOp(ref, callCwd);
          if (outcome.status === "not-found" || outcome.status === "forbidden") {
            throw new McpUserError(
              outcome.status === "not-found"
                ? `No Page with slug "${outcome.slug}".`
                : "This caller is not authorized to Revalidate.",
            );
          }
          const summary =
            outcome.status === "revalidated"
              ? `Revalidated "${outcome.slug}" at ${outcome.verifiedAtSha} without changing Page prose.`
              : outcome.status === "invalid"
                ? `Could not Revalidate:\n${outcome.errors.map((error) => `- ${error}`).join("\n")}`
                : outcome.status === "conflict"
                  ? outcome.message
                  : "Another wiki write is in progress; try again shortly.";
          return {
            content: text(summary),
            structuredContent: { ...outcome },
          };
        }),
    );

    addTool(server, "save_page",
      {
        title: "Save a wiki page (Direct authoring)",
        description:
          "Create a wiki page you authored yourself (ADR-0027). Submit " +
          "structured fields — title, type, optional parentId, and the MDX " +
          "body WITHOUT frontmatter; CodeWiki assembles the file and stamps " +
          "identity (id, slug), provenance, generated_at_sha, and drift " +
          "hashes itself. References are derived from the body's <Citation " +
          'path="…" symbol="…"/> tags (string-literal attributes; lines={[N, ' +
          "M]} for a range; symbol and lines are mutually exclusive) — do " +
          "not write a references list. Validation is strict: every cited " +
          "symbol must resolve, every line range must be in-bounds, every " +
          "cited file must exist, and only the locked component vocabulary " +
          'is allowed. status "invalid" carries per-reference errors — fix ' +
          'and resubmit. status "duplicate" means the concept is already ' +
          "covered (dedup-at-source): update the returned page (save_page " +
          "with its id) instead of retitling to force a create. status " +
          '"busy" means another write holds the lock; retry shortly. Call ' +
          "check_dedup before authoring to avoid wasted work, and read " +
          "the authoring guide (get_authoring_guide / " +
          "codewiki://authoring-guide) before your first save.",
        inputSchema: {
          id: z
            .string()
            .optional()
            .describe(
              "Existing page's immutable id to UPDATE in place (full content replacement; parent may not change). Omit to create.",
            ),
          title: z.string().min(1).describe("Topic-noun page title"),
          type: z.enum(PAGE_TYPES),
          parentId: z
            .string()
            .optional()
            .describe("Forest parent's page id; omit for a root page. Create-only."),
          body: z
            .string()
            .min(1)
            .describe("MDX body without frontmatter"),
          capabilities: z
            .array(
              z.object({
                path: z.string().min(1),
                symbol: z.string().min(1),
                purpose: z
                  .string()
                  .min(1)
                  .describe("What it does, in the words a searcher would type"),
                status: z.enum(["exported", "internal"]),
              }),
            )
            .optional()
            .describe(
              "Reusable functions this page documents (ADR-0025) — symbol-anchored, validated strictly. A content field: on update the list fully replaces the existing one (absent = none).",
            ),
          // Same per-call targeting the read tools take (ADR-0020). Without it a
          // write always resolves to CODEWIKI_TARGET ?? process.cwd() — so an
          // agent that read one repo could author into another.
          cwd: z.string().optional(),
        },
        outputSchema: {
          status: z.enum(["created", "updated", "duplicate", "invalid", "busy"]),
          page: z
            .object({
              id: z.string(),
              slug: z.string(),
              title: z.string(),
              url: z.string(),
            })
            .optional(),
          score: z.number().optional(),
          errors: z.array(z.string()).optional(),
          warnings: z.array(z.string()).optional(),
        },
      },
      async ({ id, title, type, parentId, body, capabilities, cwd: callCwd }) =>
        guard(async () => {
          const outcome = await savePageOp(
            {
              id,
              title,
              type,
              parentId,
              body,
              capabilities,
            },
            callCwd,
          );
          const summary =
            outcome.status === "created"
              ? `Created "${title}" (${outcome.page.url}).` +
                (outcome.warnings?.length
                  ? `\n${outcome.warnings.map((w) => `⚠ ${w}`).join("\n")}`
                  : "")
              : outcome.status === "updated"
                ? `Updated "${title}" (${outcome.page.url}) — restamped Fresh.`
                : outcome.status === "duplicate"
                  ? `Already covered by "${outcome.page.title}" (${outcome.page.url}) — update it via save_page with id "${outcome.page.id}" instead.`
                  : outcome.status === "invalid"
                    ? `Invalid page — fix and resubmit:\n${outcome.errors
                        .map((e) => `- ${e}`)
                        .join("\n")}`
                    : "Another write is in progress; try again shortly.";
          const structured: Record<string, unknown> = { status: outcome.status };
          if (outcome.status === "created" || outcome.status === "updated") {
            structured.page = outcome.page;
            if (outcome.status === "created" && outcome.warnings?.length) {
              structured.warnings = outcome.warnings;
            }
          }
          if (outcome.status === "duplicate") {
            structured.page = outcome.page;
            structured.score = outcome.score;
          }
          if (outcome.status === "invalid") structured.errors = outcome.errors;
          return { content: text(summary), structuredContent: structured };
        }),
    );

  }

  return server;
}
