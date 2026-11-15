import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  checkDedupOp,
  checkDriftOp,
  coverageOp,
  type OpsPolicy,
} from "@/lib/wiki/operations/operations";
import { resolveAgentWikiTarget } from "@/lib/wiki/store/target";
import { bridgeGaps } from "@/lib/wiki/coverage/coverage";
import { addTool, guard, text } from "@/lib/mcp/tool-registration";
import { limitSchema } from "@/lib/wiki/operations/wiki-read-tools";
import { PageRefSchema, RefStatusSchema } from "@/lib/wiki/operations/wire-schemas";
import type { McpAuthority } from "@/lib/mcp/authority";
import { UNATTENDED_NO_REWRITE } from "@/lib/wiki/operations/wiki-read-tools";

/**
 * Register the health reads. `authority` only words the advice that would
 * otherwise send an Agent to a Page update: an Unattended endpoint refuses
 * every `save_page` update and lists no `revalidate_page`, so
 * there the advice is to report, never to rewrite. It gates no read.
 */
export function registerHealthTools(
  server: McpServer,
  policy: OpsPolicy,
  { authority }: { authority: McpAuthority },
): void {
  const direct = authority === "direct";
  addTool(server, "check_dedup",
    {
      title: "Dedup check (duplicate-page precheck)",
      description:
        "Would this page duplicate an existing one? Call this BEFORE " +
        "authoring a page with save_page, so you don't spend the work on " +
        "content that will be turned away as a duplicate. Advisory only — " +
        "save_page re-runs the authoritative check under the write lock. " +
        "duplicate=true returns the existing page: read it with get_page and " +
        (direct
          ? "update it (save_page with its id) instead of creating a " +
            "near-duplicate. "
          : "report it instead of creating a near-duplicate; " +
            `${UNATTENDED_NO_REWRITE}. `) +
        "(For what the wiki does and doesn't cover " +
        "codebase-wide, use get_coverage instead.) First time authoring? " +
        "Read the guide: get_authoring_guide.",
      inputSchema: {
        concept: z.string().min(1).describe("The topic you intend to write about"),
        limit: limitSchema,
        cwd: z.string().optional(),
      },
      outputSchema: {
        duplicate: z.boolean(),
        page: PageRefSchema.optional(),
        score: z.number().optional(),
        matches: z.array(
          z.object({
            page: PageRefSchema,
            score: z.number(),
          }),
        ),
      },
    },
    async ({ concept, limit, cwd: callCwd }) =>
      guard(async () => {
        const result = await checkDedupOp(await resolveAgentWikiTarget(callCwd), concept, { limit });
        const summary = result.duplicate
          ? `Duplicate of "${result.page.title}" (${result.page.url}) — ` +
            (direct
              ? "update that page instead of creating a new one."
              : // save_page's duplicate summary words the same hand-off.
                "do not create a new one; this Live endpoint runs Unattended, so leave its update to a direct or human session.")
          : `No duplicate — authoring a new page is appropriate.`;
        return {
          content: text(summary),
          structuredContent: result,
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
        "of it rather than guessing. bridgeGaps lists the gaps that are " +
        "bridges (high betweenness: seams joining otherwise separate parts " +
        "of the code), strongest first and never truncated — cross-cutting " +
        "page candidates the degree order can bury. Distinct from check_dedup, which asks " +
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
            overview: PageRefSchema,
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
            betweenness: z.number(),
            bridge: z.boolean(),
            area: PageRefSchema.nullable(),
          }),
        ),
        gapsTruncated: z.boolean(),
        bridgeGaps: z.array(
          z.object({
            path: z.string(),
            tier: z.enum(["unmapped", "mapped"]),
            degree: z.number(),
            betweenness: z.number(),
            bridge: z.boolean(),
            area: PageRefSchema.nullable(),
          }),
        ),
      },
    },
    async ({ limit, cwd: callCwd }) =>
      guard(async () => {
        const report = await coverageOp(await resolveAgentWikiTarget(callCwd), policy);
        const max = limit ?? 50;
        const gaps = report.gaps.slice(0, max);
        const { totals } = report;
        const top = gaps
          .slice(0, 10)
          .map((g) => `${g.path} (degree ${g.degree}, ${g.tier}${g.bridge ? ", bridge" : ""})`)
          .join("\n");
        const bridges = bridgeGaps(report);
        // The text names the strongest few; structuredContent carries them all.
        const bridgeLines = bridges
          .slice(0, 10)
          .map((g) => `${g.path} (betweenness ${g.betweenness.toFixed(3)}, degree ${g.degree}, ${g.tier})`)
          .join("\n");
        const summary =
          `${totals.documented}/${totals.files} files documented, ` +
          `${totals.mapped} mapped, ${totals.unmapped} unmapped.` +
          (gaps.length ? `\nTop gaps:\n${top}` : "\nNo gaps — fully documented.") +
          (bridges.length
            ? `\nBridge gaps (cross-cutting seams):\n${bridgeLines}` +
              (bridges.length > 10 ? `\n… ${bridges.length - 10} more in bridgeGaps` : "")
            : "");
        return {
          content: text(summary),
          // The per-file classification list is dropped from the wire (like
          // slimRoutingMap): an agent acts on the gaps, not the inventory.
          structuredContent: {
            totals,
            areas: report.areas,
            gaps,
            gapsTruncated: report.gaps.length > gaps.length,
            bridgeGaps: bridges,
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
        "per-reference verdict + reason. " +
        (direct
          ? "stale = cited content changed " +
            "(rewrite the page via save_page); broken = a cited symbol/range no " +
            "longer resolves (you likely renamed or moved it — you know where it " +
            "went, so repair the citations too). "
          : "stale = cited content changed; broken = a cited symbol/range no " +
            "longer resolves (you likely renamed or moved it, and know where it " +
            "went). Report those pages, and where their code went, rather " +
            `than repairing them: ${UNATTENDED_NO_REWRITE}. `) +
        "An empty pages list with " +
        "checkoutBehind 0 means no page cites the changed code. " +
        "checkoutBehind counts the pages citing it " +
        "whose evidence is newer than this checkout: they are not listed, " +
        "because this working tree is older than the code they describe; a " +
        "listed reference with notCompared was left uncompared for the same " +
        "reason.",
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
            state: RefStatusSchema,
            refs: z.array(
              z.object({
                kind: z.enum(["symbol", "lines", "file"]),
                path: z.string(),
                symbol: z.string().optional(),
                lines: z.tuple([z.number(), z.number()]).optional(),
                status: RefStatusSchema,
                reason: z.string(),
                notCompared: z
                  .object({
                    cause: z.literal("checkout-behind"),
                    value: z.enum(["evidence", "location"]),
                    commit: z.string(),
                  })
                  .optional(),
              }),
            ),
          }),
        ),
        checkoutBehind: z.number().int().nonnegative(),
      },
    },
    async ({ paths, cwd: callCwd }) =>
      guard(async () => {
        const result = await checkDriftOp(await resolveAgentWikiTarget(callCwd), paths);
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
            ...(r.notCompared ? { notCompared: r.notCompared } : {}),
          })),
        }));
        const behind = result.checkoutBehind;
        const behindLine =
          behind > 0
            ? `${behind} Page${behind === 1 ? " holds" : "s hold"} evidence newer than this checkout.`
            : null;
        const listed =
          pages.length === 0
            ? behindLine
              ? null
              : result.paths.length === 0
                ? "Working tree is clean — nothing to check."
                : `No page cites the ${result.paths.length} checked file(s).`
            : pages
                .map((p) => `${p.slug}: ${p.state} — ${p.title}`)
                .join("\n");
        const summary = [listed, behindLine].filter((line) => line !== null).join("\n");
        return {
          content: text(summary),
          structuredContent: { paths: result.paths, pages, checkoutBehind: behind },
        };
      }),
  );
}
