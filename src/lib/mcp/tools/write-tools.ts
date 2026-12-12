import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { repairCrossLinkOp, revalidatePageOp, savePageOp } from "@/lib/wiki/operations/operations";
import { diffLines, editFeatureMapOp } from "@/lib/wiki/operations/feature-map-ops";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";
import {
  crossLinkRepairOutcome,
  type CrossLinkRepairResult,
} from "@/lib/wiki/refresh/crosslink-repair";
import type { RevalidatePageResult } from "@/lib/wiki/refresh/page-refresh";
import { NO_MAIN_CHECKOUT_FETCH } from "@/lib/wiki/placement/placement-summary";
import {
  checkoutRefusalMessage,
  revalidationOutcome,
  WIKI_WRITE_BUSY,
} from "@/lib/wiki/refresh/refresh-failure";
import { CapabilityWireSchema, CheckoutRefusalFieldsShape, PageRefSchema } from "@/lib/wiki/operations/wire-schemas";
import type { SavePageOutcome } from "@/lib/wiki/generation/save-page";
import { unattendedAuthorityCause, type McpAuthority } from "@/lib/mcp/authority";
import { resolveAgentWikiTarget } from "@/lib/wiki/store/target";
import { addTool, errorResult, guard, text } from "@/lib/mcp/tool-registration";

/**
 * The statuses each write tool returns as a branchable result; every other
 * status of the operation's result is a refusal reported as `isError`. One
 * list per tool feeds both its output schema's enum and its handler, so a
 * status cannot be published as branchable and then come back as an error
 * (the SDK fails a result whose status its schema does not list), or the
 * other way round.
 */
const REVALIDATE_RESULTS = [
  "revalidated",
  "invalid",
  "conflict",
  "busy",
  "needs-checkout-remedy",
] as const satisfies readonly RevalidatePageResult["status"][];
/** Only a Page that does not exist (`not-found`) is a could-not-complete. */
const CROSSLINK_RESULTS = [
  "repaired",
  "invalid",
  "no-such-target",
  "no-such-link",
] as const satisfies readonly CrossLinkRepairResult["status"][];
/** save_page returns every status as branchable. */
const SAVE_PAGE_RESULTS = [
  "created",
  "updated",
  "duplicate",
  "invalid",
  "busy",
  "forbidden",
  "needs-checkout-remedy",
] as const satisfies readonly SavePageOutcome["status"][];

function branchable<T extends { status: string }, S extends T["status"]>(
  list: readonly S[],
  result: T,
): result is Extract<T, { status: S }> {
  return (list as readonly string[]).includes(result.status);
}

/**
 * What an Agent does with an `evidence-missing` refusal: hand it on. Only a
 * human may give a Missing-evidence confirmation, and no MCP
 * schema accepts one, so an Agent that retried, or read the refusal's fetch
 * instruction as its own to follow, would only be refused again. It follows
 * the refusal's message, which names the one fetch that counts for this
 * clone (`monotone-capture.ts`: the main checkout by its path, or
 * `git --git-dir=<common dir> fetch` where there is none), so it points at
 * that fetch rather than wording a second, layout-blind one.
 */
const MISSING_EVIDENCE_HAND_OFF =
  "A direct Agent cannot confirm missing evidence; ask a human to run the fetch this " +
  "refusal names and confirm in CodeWiki.";

/**
 * How a human clears missing evidence, as the tool descriptions word it: the
 * fetch has to run in the main checkout, or through the git common dir where
 * the clone has none, since a linked worktree's FETCH_HEAD never validates a
 * confirmation (the user's decision of 2026-09-25), and an Agent relaying a
 * description that dropped the condition would send the human somewhere
 * their fetch cannot count. A description sees no clone, so it words every
 * layout, and defers to the message, which names the one command.
 */
const HUMAN_CLEARS_MISSING_EVIDENCE =
  "by fetching in the code repository's main checkout " +
  `(or ${NO_MAIN_CHECKOUT_FETCH}), as its message says, and confirming in CodeWiki`;

/**
 * Register the write tools for a server holding `authority`.
 *
 * An Unattended run never Revalidates, so `revalidate_page` is registered for
 * direct authority only: the tool an Unattended Agent may not use is not on
 * its list at all. `save_page` stays under either authority, and refuses an
 * Unattended update with `status: "forbidden"`.
 */
export function registerWriteTools(
  server: McpServer,
  { authority }: { authority: McpAuthority },
): void {
  if (authority === "direct") {
    addTool(server, "revalidate_page",
      {
        title: "Revalidate an unchanged wiki Page",
        description:
          "Assert that an existing Page still accurately describes the code " +
          "you just changed, without rewriting its prose or spawning another " +
          "Agent. Use only when you are the direct change-author " +
          "and have inspected the Page. CodeWiki strictly resolves every " +
          "Reference, recaptures hashes, and records verification separately " +
          'from generation. status "invalid" means evidence could not be ' +
          'resolved; status "conflict" means source changed during the check; ' +
          'status "needs-checkout-remedy" means the Page holds evidence this ' +
          "checkout cannot stamp past, or this clone is shallow and cannot " +
          "verify that it is the code repository the wiki records (fetch full " +
          "history), so the code repository has to move " +
          "first (its message says how); with code \"evidence-missing\" only a " +
          `human can clear it, ${HUMAN_CLEARS_MISSING_EVIDENCE}, so hand the ` +
          "values to one; " +
          'status "busy" means another wiki write holds the lock.',
        inputSchema: {
          ref: z
            .string()
            .min(1)
            .describe("Existing Page slug or immutable Page id"),
          cwd: z.string().optional(),
        },
        outputSchema: {
          status: z.enum(REVALIDATE_RESULTS),
          slug: z.string().optional(),
          url: z.string().optional(),
          verifiedAtSha: z.string().optional(),
          sourceClean: z.boolean().optional(),
          errors: z.array(z.string()).optional(),
          target: z.enum(["source", "page"]).optional(),
          message: z.string().optional(),
          ...CheckoutRefusalFieldsShape,
        },
      },
      async ({ ref, cwd: callCwd }) =>
        guard(async () => {
          // Always direct: this tool is registered on a direct-authority
          // server only, since an Unattended run never Revalidates.
          const outcome = await revalidatePageOp(await resolveAgentWikiTarget(callCwd), ref, {
            authority: "direct",
          });
          const { message } = revalidationOutcome(outcome, MISSING_EVIDENCE_HAND_OFF);
          if (!branchable(REVALIDATE_RESULTS, outcome)) {
            return errorResult(
              outcome.status === "not-found"
                ? `${message} Inspect get_page or the routing map for its slug or id.`
                : message,
            );
          }
          const summary =
            outcome.status === "invalid"
              ? `Could not Revalidate:\n${outcome.errors.map((error) => `- ${error}`).join("\n")}`
              : message;
          return {
            content: text(summary),
            structuredContent: outcome,
          };
        }),
    );
  }

  if (authority === "direct") {
    addTool(server, "edit_feature_map",
      {
        title: "Edit the Feature map",
        description:
          "Change the Feature map against the revision get_feature_map returned. " +
          "`change` lists Features the map holds by `featureId`, each with only " +
          "the fields that change (name, userGoal, actor, expectedOutcome, " +
          "boundary, nonGoals, domain, evidence, handsOverTo; a field given " +
          "replaces the whole field). `add` lists new Features by a `key` " +
          "(lowercase words joined by hyphens) with name, userGoal, actor, " +
          "expectedOutcome, boundary and at least one evidence Reference " +
          '(`{ "path", "symbol" }` or `{ "path", "lines": [start, end] }`). ' +
          "`remove` lists Feature ids. A hand-over names the Feature the user " +
          'goes on with: `{ "feature": "<Feature id or added key>" }`, or ' +
          '`{ "project": "<Project id>", "feature": "<Feature id>" }` for ' +
          "another Workspace member's Feature, which is stored unverified in " +
          "the workspace-map.json of the Workspace CODEWIKI_WORKSPACE_DIR names, " +
          "and refused when that is not set; a Feature's `handsOverTo` given " +
          "removes the unverified ones stored there that it leaves out. Only " +
          "a hand-over the source shows counts, never a Feature that is merely " +
          "named. CodeWiki resolves and captures every Reference and writes " +
          "through the Map integrator; `dryRun: true` returns the review diff " +
          "and writes nothing. Use only as the direct change-author, for the " +
          "Features your change touches.",
        inputSchema: {
          edit: z
            .record(z.string(), z.unknown())
            .describe("{ baseRevision, change?, add?, remove? } as described"),
          dryRun: z.boolean().optional(),
          cwd: z.string().optional(),
        },
        outputSchema: {
          status: z.enum(["written", "preview"]),
          revision: z.string(),
          changed: z.boolean().optional(),
          minted: z.record(z.string(), z.string()).optional(),
          diff: z.unknown(),
          crossMemberProblem: z.string().optional(),
        },
      },
      async ({ edit, dryRun, cwd: callCwd }) =>
        guard(async () => {
          const result = await editFeatureMapOp(await resolveAgentWikiTarget(callCwd), edit, {
            authority: "direct",
            ...(dryRun ? { dryRun: true } : {}),
          });
          if (result.status === "refused") {
            return errorResult(
              result.problems
                ? `${result.message}\n${result.problems.map((problem) => `- ${problem}`).join("\n")}`
                : result.message,
            );
          }
          const head =
            result.status === "preview"
              ? "Dry run: nothing was written. The edit would make these changes:"
              : result.changed
                ? `Written. The map is at revision ${result.revision}.`
                : "Nothing to write: the map already reads as the edit says.";
          // The map was written either way; what the Workspace did not take is said, never dropped.
          const problem = result.status === "written" && result.crossMemberProblem ? [result.crossMemberProblem] : [];
          return {
            content: text([head, ...problem, ...diffLines(result.diff)].join("\n")),
            structuredContent: result,
          };
        }),
    );
  }

    addTool(server, "repair_crosslink",
      {
        title: "Repair a dangling CrossLink",
        description:
          "Fix one broken <CrossLink> on a Page: pass `to` with an existing " +
          "Page title to re-point every link that names `from` at it (the " +
          "link is then bound to that Page's id, so it survives renames), or " +
          "pass `to: null` to unwrap the links to plain text when the target " +
          "genuinely does not exist. CodeWiki rewrites the Page and puts it " +
          "through the same validation as any other write — a repair that no " +
          'longer compiles is not a repair. status "no-such-target" means no ' +
          'Page carries that title; "no-such-link" means the Page no longer ' +
          "contains a link to `from` (re-read it before retrying).",
        inputSchema: {
          slug: z.string().min(1).describe("Slug of the Page holding the broken link"),
          from: z.string().min(1).describe("Title the broken CrossLink currently names"),
          to: z
            .string()
            .min(1)
            .nullable()
            .describe("Existing Page title to re-point at, or null to unwrap to text"),
          cwd: z.string().optional(),
        },
        outputSchema: {
          status: z.enum(CROSSLINK_RESULTS),
          count: z.number().optional(),
          errors: z.array(z.string()).optional(),
          /** no-such-target: the title no Page carries. */
          title: z.string().optional(),
          /** no-such-link: the title the Page no longer links to. */
          from: z.string().optional(),
        },
      },
      async ({ slug, from, to, cwd: callCwd }) =>
        guard(async () => {
          const outcome = await repairCrossLinkOp(
            await resolveAgentWikiTarget(callCwd),
            { slug, from, to },
            authority,
          );
          const { message } = crossLinkRepairOutcome(outcome, { slug, to });
          if (!branchable(CROSSLINK_RESULTS, outcome)) return errorResult(message);
          const summary =
            outcome.status === "invalid"
              ? `Could not repair:\n${outcome.errors.map((error) => `- ${error}`).join("\n")}`
              : outcome.status === "no-such-target"
                ? `${message} Check the routing map for the exact title, or pass to:null to unwrap.`
                : message;
          return {
            content: text(summary),
            structuredContent: outcome,
          };
        }),
    );

    addTool(server, "save_page",
      {
        title: "Save a wiki page (Direct authoring)",
        description:
          "Create a wiki page you authored yourself. Submit " +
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
          (authority === "direct"
            ? "covered (dedup-at-source): update the returned page (save_page " +
              "with its id) instead of retitling to force a create. status " +
              '"forbidden" means this endpoint runs Unattended: an Unattended ' +
              "run may create Pages but never update one. status "
            : // The direct wording's update advice would only
              // earn a "forbidden" here, so this server says so up front.
              "covered (dedup-at-source): report the returned page instead " +
              "of retitling to force a create. This endpoint runs Unattended, " +
              "and an Unattended run may create Pages but never update one " +
              ': a call with an id returns status "forbidden". status ') +
          '"needs-checkout-remedy" means the Page on disk holds evidence this ' +
          "checkout cannot stamp past, or (on a create as well) that this " +
          "clone is shallow and cannot verify that it is the code repository " +
          "the wiki records (fetch full history), so the code repository has to move " +
          'first (its message says how); nothing was written. With code "evidence-missing" ' +
          `only a human can clear it, ${HUMAN_CLEARS_MISSING_EVIDENCE}, so hand ` +
          "the values to one. status " +
          '"busy" means another write holds the lock; retry shortly. Call ' +
          "check_dedup before authoring to avoid wasted work, and read " +
          "the authoring guide (get_authoring_guide / " +
          "codewiki://authoring-guide) before your first save.",
        inputSchema: {
          id: z
            .string()
            .optional()
            .describe(
              authority === "direct"
                ? "Existing page's immutable id to UPDATE in place (full content replacement; parent may not change). Omit to create."
                : // Kept in the schema so an id comes back as a branchable
                  // "forbidden" rather than a schema error.
                  'Omit: this endpoint runs Unattended and only creates Pages, so any id is refused with status "forbidden".',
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
              CapabilityWireSchema.extend({
                purpose: CapabilityWireSchema.shape.purpose.describe(
                  "What it does, in the words a searcher would type",
                ),
              }),
            )
            .optional()
            .describe(
              "Reusable functions this page documents — symbol-anchored, validated strictly. A content field: on update the list fully replaces the existing one (absent = none).",
            ),
          removedStateCharts: z
            .array(z.string())
            .optional()
            .describe(
              "Update only: chart ids of State charts this update removes from the Page on purpose. An update keeps every State chart the Page holds; a body that leaves one out without naming it here is invalid.",
            ),
          // Same per-call targeting the read tools take. Without it a
          // write always resolves to CODEWIKI_TARGET ?? process.cwd() — so an
          // agent that read one repo could author into another.
          cwd: z.string().optional(),
        },
        outputSchema: {
          // Every status savePage can return: the handler's outcome is held
          // to this shape at compile time (addTool), since the SDK throws on
          // an output enum miss.
          status: z.enum(SAVE_PAGE_RESULTS),
          page: PageRefSchema.optional(),
          score: z.number().optional(),
          errors: z.array(z.string()).optional(),
          warnings: z.array(z.string()).optional(),
          message: z.string().optional(),
          ...CheckoutRefusalFieldsShape,
        },
      },
      async ({ id, title, type, parentId, body, capabilities, removedStateCharts, cwd: callCwd }) =>
        guard(async () => {
          const outcome = await savePageOp(
            await resolveAgentWikiTarget(callCwd),
            {
              id,
              title,
              type,
              parentId,
              body,
              capabilities,
              removedStateCharts,
            },
            authority,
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
                  ? `Already covered by "${outcome.page.title}" (${outcome.page.url}) — ` +
                    (authority === "direct"
                      ? `update it via save_page with id "${outcome.page.id}" instead.`
                      : // The usual advice would only earn a "forbidden".
                        "this Live endpoint runs Unattended, so leave its update to a direct or human session.")
                  : outcome.status === "invalid"
                    ? `Invalid page — fix and resubmit:\n${outcome.errors
                        .map((e) => `- ${e}`)
                        .join("\n")}`
                    : outcome.status === "forbidden"
                      ? "Not updated: an Unattended run may create Pages but never " +
                        `update one, and this Live endpoint runs Unattended because ${unattendedAuthorityCause()}. ` +
                        "Nothing was written."
                      : outcome.status === "needs-checkout-remedy"
                        ? checkoutRefusalMessage(outcome, MISSING_EVIDENCE_HAND_OFF)
                        : WIKI_WRITE_BUSY;
          return { content: text(summary), structuredContent: outcome };
        }),
    );


}
