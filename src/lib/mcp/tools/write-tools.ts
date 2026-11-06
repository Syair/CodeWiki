import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { repairCrossLinkOp, revalidatePageOp, savePageOp } from "@/lib/wiki/operations/operations";
import { PAGE_TYPES } from "@/lib/wiki/page/schema";
import {
  crossLinkRepairOutcome,
  type CrossLinkRepairResult,
} from "@/lib/wiki/refresh/crosslink-repair";
import type { RevalidatePageResult } from "@/lib/wiki/refresh/page-refresh";
import { NO_MAIN_CHECKOUT_FETCH } from "@/lib/wiki/placement/placement-summary";
import {
  checkoutRefusalMessage,
  revalidationFailureMessage,
  WIKI_WRITE_BUSY,
  type RevalidationFailure,
} from "@/lib/wiki/refresh/refresh-failure";
import { CheckoutRefusalFieldsShape } from "@/lib/wiki/operations/wire-schemas";
import { unattendedAuthorityCause, type McpAuthority } from "@/lib/mcp/authority";
import { addTool, callTarget, errorResult, guard, text } from "@/lib/mcp/tool-registration";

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
const CROSSLINK_RESULTS = ["repaired", "invalid"] as const satisfies readonly CrossLinkRepairResult["status"][];

function branchable<S extends string>(list: readonly S[], status: string): status is S {
  return (list as readonly string[]).includes(status);
}

/**
 * What an Agent does with an `evidence-missing` refusal: hand it on. Only a
 * human may give a Missing-evidence confirmation (ADR-0059), and no MCP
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
 * Register the write tools for a server holding `authority` (ADR-0059).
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
          "Agent (ADR-0039). Use only when you are the direct change-author " +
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
          target: z.enum(["source"]).optional(),
          message: z.string().optional(),
          ...CheckoutRefusalFieldsShape,
        },
      },
      async ({ ref, cwd: callCwd }) =>
        guard(async () => {
          // Always direct: this tool is registered on a direct-authority
          // server only, since an Unattended run never Revalidates (ADR-0059).
          const outcome = await revalidatePageOp(await callTarget(callCwd), ref, {
            authority: "direct",
          });
          if (!branchable(REVALIDATE_RESULTS, outcome.status)) {
            // Not branchable, so not "revalidated": a refusal, in its one wording.
            const refused = revalidationFailureMessage(outcome as RevalidationFailure);
            return errorResult(
              outcome.status === "not-found"
                ? `${refused} Inspect get_page or the routing map for its slug or id.`
                : refused,
            );
          }
          const summary =
            outcome.status === "revalidated"
              ? `Revalidated "${outcome.slug}" at ${outcome.verifiedAtSha} without changing Page prose.`
              : outcome.status === "invalid"
                ? `Could not Revalidate:\n${outcome.errors.map((error) => `- ${error}`).join("\n")}`
                : revalidationFailureMessage(outcome, MISSING_EVIDENCE_HAND_OFF);
          return {
            content: text(summary),
            structuredContent: { ...outcome },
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
        },
      },
      async ({ slug, from, to, cwd: callCwd }) =>
        guard(async () => {
          const outcome = await repairCrossLinkOp(
            await callTarget(callCwd),
            { slug, from, to },
            authority,
          );
          const { message } = crossLinkRepairOutcome(outcome, { slug, to });
          if (!branchable(CROSSLINK_RESULTS, outcome.status)) {
            return errorResult(
              outcome.status === "no-such-target"
                ? `${message} Check the routing map for the exact title, or pass to:null to unwrap.`
                : message,
            );
          }
          const summary =
            outcome.status === "invalid"
              ? `Could not repair:\n${outcome.errors.map((error) => `- ${error}`).join("\n")}`
              : message;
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
          (authority === "direct"
            ? "covered (dedup-at-source): update the returned page (save_page " +
              "with its id) instead of retitling to force a create. status " +
              '"forbidden" means this endpoint runs Unattended: an Unattended ' +
              "run may create Pages but never update one. status "
            : // ADR-0059: the direct wording's update advice would only
              // earn a "forbidden" here, so this server says so up front.
              "covered (dedup-at-source): report the returned page instead " +
              "of retitling to force a create. This endpoint runs Unattended, " +
              "and an Unattended run may create Pages but never update one " +
              '(ADR-0059): a call with an id returns status "forbidden". status ') +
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
                  // "forbidden" rather than a schema error (ADR-0020).
                  'Omit: this endpoint runs Unattended and only creates Pages, so any id is refused with status "forbidden" (ADR-0059).',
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
          // Additive only: the SDK throws on an output enum miss, so every
          // status savePage can return is listed here.
          status: z.enum([
            "created",
            "updated",
            "duplicate",
            "invalid",
            "busy",
            "forbidden",
            "needs-checkout-remedy",
          ]),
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
          message: z.string().optional(),
          ...CheckoutRefusalFieldsShape,
        },
      },
      async ({ id, title, type, parentId, body, capabilities, cwd: callCwd }) =>
        guard(async () => {
          const outcome = await savePageOp(
            await callTarget(callCwd),
            {
              id,
              title,
              type,
              parentId,
              body,
              capabilities,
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
          if (outcome.status === "forbidden") structured.message = outcome.message;
          if (outcome.status === "needs-checkout-remedy") {
            structured.code = outcome.code;
            structured.remedy = outcome.remedy;
            structured.values = outcome.values;
            structured.readAt = outcome.readAt;
            structured.message = outcome.message;
          }
          return { content: text(summary), structuredContent: structured };
        }),
    );


}
