/**
 * The Live endpoint's authority (ADR-0059, "Unattended runs and the CLI").
 *
 * The Live endpoint never holds human authority: it keeps direct authority
 * for the Agent that spawns it, the change-author writing about its own edit
 * (ADR-0027, ADR-0039), and runs Unattended otherwise. Unattended, it drops
 * `revalidate_page` and refuses `save_page` updates; creates remain.
 */

import type { CallerAuthority } from "@/lib/wiki/caller-authority";

export type McpAuthority = Extract<CallerAuthority, "direct" | "unattended">;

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
