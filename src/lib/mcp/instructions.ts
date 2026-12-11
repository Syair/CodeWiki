/**
 * The Live endpoint's standing rules, sent once on initialize to every MCP
 * client (`instructions`).
 *
 * They are the workflow judgments no single tool description can carry: what
 * must never be written by hand, which writes belong to a human, when to
 * sweep, and how to treat a refusal. They used to reach only an Agent that had
 * installed the shipped skills (skills/), which is not every client. Worded by
 * authority like every other text the server publishes, so server.test.ts's
 * surface-text checks cover them: an Unattended endpoint never sends an Agent
 * to `revalidate_page` or to a `save_page` update.
 */

import type { McpAuthority } from "@/lib/mcp/authority";

export function serverInstructions(authority: McpAuthority, readOnly: boolean): string {
  const lines = [
    "This server reads and writes a CodeWiki wiki: MDX Pages that cite the code they describe. Prefer it to re-deriving the architecture, and treat a Page that is not fresh as unverified until you check its changed citations.",
    "Pages, index.json, feature-map.json and workspace-map.json change only through CodeWiki (these tools, its CLI or its app), never by hand, wherever the wiki dir lives: a hand edit desyncs the identity, provenance and drift hashes CodeWiki stamps.",
    "Re-parenting, merging and deleting Pages belong to Consolidation, which a human runs in the app.",
  ];
  if (readOnly) {
    lines.push("This endpoint is read-only: report what a change would need written instead of writing it.");
  } else if (authority === "direct") {
    lines.push(
      "After changing code, run check_drift once, where the unit of work completes (before a commit, not after each edit), and repair the Pages it lists in the same session: revalidate_page when nothing a Page says became wrong, otherwise rewrite only what your change invalidated with save_page and the Page's id.",
      "Freshness stamps come only from a commit on the first-parent line of origin/<trunk>. On a feature branch, run check_drift and prepare the repairs; they land in the sweep after the merge, where check_drift takes the merged change's paths.",
    );
  } else {
    lines.push(
      "This endpoint runs Unattended: save_page creates Pages but refuses every update, and nothing here Revalidates. Report the Pages a change made stale instead of repairing them.",
    );
  }
  lines.push("When a tool refuses, or names a step only a human can take, report it as worded. Never retry it unchanged or work around it.");
  return lines.join("\n");
}
