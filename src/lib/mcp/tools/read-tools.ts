import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildAuthoringGuide } from "@/lib/wiki/generation/authoring-guide";
import { parseLineRange } from "@/lib/source/window";
import { featureMapOp } from "@/lib/wiki/operations/feature-map-ops";
import {
  codeGraphOp,
  fileImportsOp,
  getSourceOp,
  type OpsPolicy,
} from "@/lib/wiki/operations/operations";
import { resolveAgentWikiTarget } from "@/lib/wiki/store/target";
import { addTool, errorResult, guard, text, type ToolResult } from "@/lib/mcp/tool-registration";
import type { CapabilityHit } from "@/lib/wiki/search/capability-search";
import { freshnessNotice } from "@/lib/wiki/freshness/freshness-notice";
import {
  capabilitySearchTool,
  findRelatedTool,
  getPageTool,
  getRoutingMapTool,
  limitSchema,
  searchWikiTool,
  type WikiReadTool,
} from "@/lib/wiki/operations/wiki-read-tools";
import type { McpAuthority } from "@/lib/mcp/authority";
import type { McpToolName } from "@/lib/mcp/tool-names";

/**
 * capability_search's text content: one line per hit, flagged by what the
 * caller must do before reusing it. A Checkout-behind hit is flagged apart
 * from an Unknown one, since checking it against this working tree's source,
 * which is older than the Page, proves nothing; the flag names no remedy,
 * because the remedy is the verdict's to word, once.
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
 * Register one shared read tool (`wiki-read-tools.ts`) on this endpoint: its
 * contract as declared there, plus the per-call `cwd` this transport takes and
 * the text summary MCP content carries beside the structured result.
 */
function addSharedReadTool<N extends McpToolName, I extends z.ZodRawShape, R extends object>(
  server: McpServer,
  tool: WikiReadTool<N, I, R>,
  authority: McpAuthority,
  summary: (result: R) => string,
): void {
  addTool(server, tool.name,
    {
      title: tool.title,
      description: tool.description(authority),
      inputSchema: { ...tool.input, cwd: z.string().optional() },
      ...(tool.output ? { outputSchema: tool.output } : {}),
    },
    async (input): Promise<ToolResult> =>
      guard(async () => {
        // The SDK validated `input` against this very shape, so the split is
        // exact: the per-call target, and the tool's own arguments.
        const { cwd, ...args } = input as { cwd?: string } & Record<string, unknown>;
        const result = await tool.run(await resolveAgentWikiTarget(cwd), args as z.infer<z.ZodObject<I>>);
        return {
          content: text(summary(result)),
          // Held to its output shape where the tool is declared (`tool()`).
          structuredContent: result as Record<string, unknown>,
        };
      }),
  );
}

/**
 * Register the read tools. `authority` only words the texts that would
 * otherwise send an Agent to a write tool; it gates no read.
 */
export function registerReadTools(
  server: McpServer,
  policy: OpsPolicy,
  { authority }: { authority: McpAuthority },
): void {
  addSharedReadTool(server, findRelatedTool, authority, ({ related }) =>
    related.length
      ? `${related.length} related page(s): ${related.map((r) => r.title).join(", ")}`
      : "No related pages.",
  );

  addSharedReadTool(server, searchWikiTool, authority, ({ hits }) =>
    hits.length
      ? hits
          .map(
            (h) =>
              `${h.pageTitle}${h.heading ? ` › ${h.heading}` : ""} (${h.slug}): ${h.passage}` +
              (h.missing.length ? ` [missing: ${h.missing.join(", ")}]` : ""),
          )
          .join("\n")
      : "No page prose matches this query.",
  );

  addTool(server, "get_code_graph",
    {
      title: "Import graph overview (load-bearing files, bridges, cycles)",
      description:
        "The repository's file-level import graph at a glance: how many " +
        "source files and import edges, the most load-bearing files (ranked " +
        "by distinct import relationships, barrels excluded — the same " +
        "ranking get_coverage's gaps use), bridge files that degree misses " +
        "(high betweenness: seams joining otherwise separate parts of the " +
        "code, often cross-cutting decisions worth a page), and the shortest " +
        "import cycles. " +
        "Orient here before a cross-cutting change or when deciding what " +
        "deserves a page; then get_file_imports for one file's neighborhood. " +
        "Tests, configs, generated and vendored code are not graph nodes.",
      inputSchema: {
        limit: limitSchema.describe("Max load-bearing files, bridges and cycles to return (default 10)"),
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
        bridges: z.array(
          z.object({
            file: z.string(),
            betweenness: z.number(),
            degree: z.number(),
          }),
        ),
        bridgesApproximate: z.boolean(),
        cycles: z.array(cycleShape),
        cyclesTruncated: z.boolean(),
      },
    },
    async ({ limit, cwd: callCwd }) =>
      guard(async () => {
        const summary = await codeGraphOp(await resolveAgentWikiTarget(callCwd), { limit, ...policy });
        const top = summary.loadBearing
          .map((n) => `${n.file} (in ${n.inDegree}, out ${n.outDegree})`)
          .join("\n");
        const bridges = summary.bridges
          .map((b) => `${b.file} (betweenness ${b.betweenness.toFixed(3)}, degree ${b.degree})`)
          .join("\n");
        const cycles = summary.cycles.map((c) => c.join(" → ")).join("\n");
        const text_ =
          `${summary.fileCount} source files, ${summary.edgeCount} import edges.` +
          (top ? `\nLoad-bearing:\n${top}` : "") +
          (bridges
            ? `\nBridges${summary.bridgesApproximate ? " (approximate)" : ""}:\n${bridges}`
            : "") +
          (cycles
            ? `\nImport cycles${summary.cyclesTruncated ? " (truncated)" : ""}:\n${cycles}`
            : "\nNo import cycles.");
        return {
          content: text(text_),
          structuredContent: summary,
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
        limit: limitSchema.describe("Max importers, imports and cycles to return (default 25)"),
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
        const result = await fileImportsOp(await resolveAgentWikiTarget(callCwd), path, { limit, ...policy });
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
          structuredContent: result,
        };
      }),
  );

  addSharedReadTool(server, capabilitySearchTool, authority, ({ capabilities }) =>
    capabilitySummary(capabilities),
  );

  addSharedReadTool(server, getPageTool, authority, (page) => {
    const notice = freshnessNotice(page.freshness);
    return `${notice ? `> ${notice}\n\n` : ""}# ${page.title}\n\n${page.body}`;
  });

  addSharedReadTool(server, getRoutingMapTool, authority, (map) => JSON.stringify(map, null, 2));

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
        const result = await getSourceOp(await resolveAgentWikiTarget(callCwd), {
          path,
          symbol,
          lines: parseLineRange(lines),
        });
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
        "titles). It also says when to record an External or a Connection " +
        "of the Workspace. A tool mirror of the codewiki://authoring-guide resource.",
      inputSchema: {},
    },
    async () =>
      guard(async () => ({ content: text(buildAuthoringGuide(authority)) })),
  );

  addTool(server, "get_feature_map",
    {
      title: "Read the Feature map, or one Feature in full",
      description:
        "The app's Feature map: what a user can do with the documented app. " +
        "Without `feature`: the revision, the app scope, the Feature domains and " +
        "every Feature by id, name, domain and goal. With `feature` (an id or the " +
        "exact name): that Feature in full, with its actor, outcome, boundary, " +
        "non-goals, Map evidence, Page and State chart links, the Features it " +
        "hands over to (another project's by Project id and Feature id, " +
        "`unverified` when nobody has checked that project's map, with those " +
        "the Workspace CODEWIKI_WORKSPACE_DIR names stores), the Features " +
        "of this map that hand over to it, and the Features related to it. " +
        "Pass the revision to edit_feature_map to change the map.",
      inputSchema: {
        feature: z.string().min(1).optional().describe("A Feature id or exact name; omit for the whole map"),
        cwd: z.string().optional(),
      },
      outputSchema: {
        status: z.enum(["ok"]),
        revision: z.string(),
        appScope: z.string().optional(),
        domains: z.array(z.unknown()).optional(),
        features: z.array(z.unknown()).optional(),
        unknowns: z.array(z.string()).optional(),
        feature: z.unknown().optional(),
      },
    },
    async ({ feature, cwd: callCwd }) =>
      guard(async (): Promise<ToolResult<{ status: "ok"; revision: string }>> => {
        const result = await featureMapOp(
          await resolveAgentWikiTarget(callCwd),
          feature === undefined ? {} : { feature },
        );
        if (result.status !== "ok") return errorResult(result.message);
        if ("feature" in result) {
          const detail = result.feature;
          const handsOver = detail.handsOverTo.map((entry) =>
            "name" in entry
              ? entry.name
              : `${entry.featureId} of project ${entry.projectId}${entry.unverified ? " (unverified)" : ""}`,
          );
          return {
            content: text(
              `${detail.name} (${detail.featureId}) — ${detail.userGoal}\n` +
                `Hands over to: ${handsOver.join("; ") || "nothing"}\n` +
                `Reached from: ${detail.reachedFrom.map((entry) => entry.name).join("; ") || "nothing"}\n` +
                `Map revision: ${result.revision}`,
            ),
            structuredContent: result,
          };
        }
        return {
          content: text(
            `${result.features.length} Features at map revision ${result.revision}:\n` +
              result.features.map((entry) => `${entry.featureId} ${entry.name}: ${entry.userGoal}`).join("\n"),
          ),
          structuredContent: result,
        };
      }),
  );
}
