/**
 * The CodeWiki live endpoint as an MCP server (ADR-0020).
 *
 * A thin adapter: it registers the read **Resources** (`codewiki://routing-map`,
 * `codewiki://page/{slug}`) and the **Tools** (`capability_search`, `find_related`,
 * `get_page`, `get_routing_map`, `get_source`, `expand`) over the domain operations in
 * `operations.ts` and the shared `expandConcept`, then maps their results onto
 * MCP content.
 *
 * Result convention (ADR-0020): tools return `structuredContent` (validated
 * against a declared output schema — the caller's contract) plus a short text
 * summary. `isError` is reserved for "could not complete" (a missing target, a
 * missing `CODEWIKI_AGENT`, a generation that failed, a `get_page` miss);
 * expected outcomes the caller should branch on — `exists`, `created`, `busy`,
 * `rate-limited` — are normal results carrying a `status` field.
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
import type { GenEvent } from "@/lib/wiki/generate-page";
import { createCliAgent } from "@/lib/agents";
import { buildAuthoringGuide } from "@/lib/wiki/authoring-guide";
import { expandConcept } from "@/lib/wiki/expand-service";
import { parseLineRange } from "@/lib/source/window";
import { WikiNotGeneratedError } from "@/lib/wiki/target";
import {
  capabilitySearchOp,
  checkCoverageOp,
  checkDriftOp,
  findRelatedOp,
  getPageOp,
  getRoutingMapOp,
  getSourceOp,
  listPageSlugs,
  McpUserError,
  requireConfiguredAgent,
  resolveAgentWikiTarget,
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
      inputSchema: { query: z.string().min(1) },
      outputSchema: { related: z.array(z.object(relatedHitShape)) },
    },
    async ({ query }) =>
      guard(async () => {
        const related = await findRelatedOp(query);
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
      inputSchema: { ref: z.string().min(1) },
      outputSchema: {
        slug: z.string(),
        id: z.string().nullable(),
        title: z.string(),
        type: z.string(),
        body: z.string(),
      },
    },
    async ({ ref }) =>
      guard(async () => {
        const page = await getPageOp(ref);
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
      inputSchema: {},
    },
    async () =>
      guard(async () => {
        const map = await getRoutingMapOp();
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

  addTool(server, "check_coverage",
    {
      title: "Coverage check (dedup precheck)",
      description:
        "Is this concept already covered by an existing page? Call this " +
        "BEFORE authoring a page with save_page, so you don't spend the work " +
        "on content that will be turned away as a duplicate. Advisory only — " +
        "save_page re-runs the authoritative check under the write lock. " +
        "covered=true returns the existing page: read it with get_page and " +
        "update it (save_page with its id) instead of creating a " +
        "near-duplicate. First time authoring? Read the guide: " +
        "get_authoring_guide.",
      inputSchema: {
        concept: z.string().min(1).describe("The topic you intend to write about"),
        cwd: z.string().optional(),
      },
      outputSchema: {
        covered: z.boolean(),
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
        const result = await checkCoverageOp(concept, callCwd);
        const summary = result.covered
          ? `Covered by "${result.page.title}" (${result.page.url}) — update that page instead of creating a new one.`
          : `Not covered — authoring a new page is appropriate.`;
        return {
          content: text(summary),
          structuredContent: result as unknown as Record<string, unknown>,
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
          "check_coverage before authoring to avoid wasted work, and read " +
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
      async ({ id, title, type, parentId, body, capabilities }) =>
        guard(async () => {
          const outcome = await savePageOp({
            id,
            title,
            type,
            parentId,
            body,
            capabilities,
          });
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

    addTool(server, "expand",
      {
        title: "Expand the wiki",
        description:
          "Retrieve-or-generate a page for a concept. Returns the existing page when already covered (dedup-at-source); otherwise generates a new sub-page. status is one of exists | created | busy | rate-limited.",
        inputSchema: {
          concept: z.string().min(1),
          parentId: z.string().optional(),
          cwd: z.string().optional(),
        },
        outputSchema: {
          status: z.enum(["exists", "created", "busy", "rate-limited"]),
          page: z
            .object({
              id: z.string(),
              slug: z.string(),
              title: z.string(),
              url: z.string(),
            })
            .optional(),
          score: z.number().optional(),
          retryAfterMs: z.number().optional(),
        },
      },
      async ({ concept, parentId, cwd: callCwd }, extra) =>
        guard(async () => {
          // MCP keeps the in-repo wiki contract (ADR-0020/0023).
          const { cwd, wikiDir } = await resolveAgentWikiTarget(callCwd);
          // Required up front: expand without an Agent is always an error.
          const agent = createCliAgent(requireConfiguredAgent());

          const onEvent = makeProgressForwarder(extra);
          const outcome = await expandConcept({
            cwd,
            wikiDir,
            concept,
            parentId: parentId ?? null,
            agent,
            onEvent,
          });

          if (outcome.status === "generation-failed") {
            return errorResult(
              `Generation failed (${outcome.phase}): ${outcome.errors.join("; ")}`,
            );
          }

          const summary =
            outcome.status === "exists"
              ? `Already covered by "${outcome.page.title}" (${outcome.page.url}).`
              : outcome.status === "created"
                ? `Created "${outcome.page.title}" (${outcome.page.url}).`
                : outcome.status === "busy"
                  ? "Another expand is in progress; try again shortly."
                  : `Rate limited; retry in ~${Math.ceil(outcome.retryAfterMs / 1000)}s.`;

          const structured: Record<string, unknown> = { status: outcome.status };
          if (outcome.status === "exists") {
            structured.page = outcome.page;
            structured.score = outcome.score;
          } else if (outcome.status === "created") {
            structured.page = outcome.page;
          } else if (outcome.status === "rate-limited") {
            structured.retryAfterMs = outcome.retryAfterMs;
          }
          return { content: text(summary), structuredContent: structured };
        }),
    );
  }

  return server;
}

/**
 * Forward generation phase events as MCP progress notifications, when the caller
 * supplied a progressToken. Best-effort — progress is a convenience, so any
 * failure to notify is swallowed rather than failing the expand.
 */
function makeProgressForwarder(
  extra: ToolExtra,
): ((event: GenEvent) => void) | undefined {
  const progressToken = extra?._meta?.progressToken;
  const send = extra?.sendNotification;
  if (progressToken === undefined || !send) return undefined;

  let progress = 0;
  return (event: GenEvent) => {
    if (event.kind !== "phase") return;
    progress += 1;
    void send({
      method: "notifications/progress",
      params: { progressToken, progress, message: event.phase },
    }).catch(() => {});
  };
}
