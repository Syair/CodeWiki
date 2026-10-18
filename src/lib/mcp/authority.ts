/**
 * The Live endpoint's authority (ADR-0059, "Unattended runs and the CLI").
 *
 * The Live endpoint never holds human authority: it keeps direct authority
 * for the Agent that spawns it, the change-author writing about its own edit
 * (ADR-0027, ADR-0039), and runs Unattended otherwise. Unattended, it drops
 * `revalidate_page` and refuses `save_page` updates; creates remain.
 */

import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";

export type McpAuthority = Extract<CallerAuthority, "direct" | "unattended">;

/**
 * Why an Unattended endpoint routes an Agent to no Page-rewriting tool, in
 * one wording for every tool text that would otherwise name one (ADR-0059,
 * amending ADR-0041's tool mapping for unattended mode). It claims no create
 * either way, so it also holds on a read-only server, which lists no write
 * tool at all. It names the one write an Unattended run may still make to an
 * existing Page, `repair_crosslink`'s link fix (a carry, ADR-0059), so no
 * two tool texts contradict each other.
 */
export const UNATTENDED_NO_REWRITE =
  "this endpoint runs Unattended, so it cannot update or Revalidate an existing Page, save " +
  "for repair_crosslink's link fixes (ADR-0059)";

/**
 * Parse `CODEWIKI_MCP_AUTHORITY`, with `CI` deciding the default.
 *
 * Mirrors `parseReadOnlyEnv`: authority fails closed (ADR-0059). With no
 * authority variable the endpoint is direct, unless `CI` says nobody spawned
 * it interactively; any non-blank `CI` counts, since `CI=false` is as
 * ambiguous as any other spelling and the safe reading of an ambiguous
 * instruction about a write gate keeps the gate closed. A value we cannot
 * read, `human` included (the endpoint never holds it), is a caller who meant
 * to say something about authority, so it runs Unattended with a warning on
 * stderr rather than falling back to direct.
 *
 * The CI default only fails closed when the MCP host passes `CI` on to the
 * server. Hosts need not: the MCP SDK's stdio client spawns with a short
 * allowlist of inherited variables (HOME, PATH, USER and the like, or their
 * Windows counterparts) plus the server entry's own `env`, so a CI job's
 * endpoint spawned that way sees no `CI` and keeps direct authority. An
 * unattended pipeline therefore sets `CODEWIKI_MCP_AUTHORITY=unattended` in
 * the server entry's `env`, as Ask does (`writeAskMcpConfig`), rather than
 * relying on `CI`.
 */
export function parseMcpAuthorityEnv(
  raw: string | undefined,
  ci: string | undefined,
  warn: (message: string) => void = (message) => console.warn(message),
): McpAuthority {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "direct" || value === "unattended") return value;
  if (value === "") return (ci?.trim() ?? "") === "" ? "direct" : "unattended";
  warn(
    value === "human"
      ? `codewiki: CODEWIKI_MCP_AUTHORITY="${raw}": the Live endpoint never holds ` +
          `human authority (direct or unattended only); running Unattended.`
      : `codewiki: CODEWIKI_MCP_AUTHORITY="${raw}" is not a recognized authority ` +
          `(direct, unattended); running Unattended.`,
  );
  return "unattended";
}
