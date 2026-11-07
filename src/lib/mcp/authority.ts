/**
 * The Live endpoint's authority (ADR-0059, "Unattended runs and the CLI").
 *
 * The Live endpoint never holds human authority: it keeps direct authority
 * for the Agent that spawns it, the change-author writing about its own edit
 * (ADR-0027, ADR-0039), and runs Unattended otherwise. Unattended, it drops
 * `revalidate_page` and refuses `save_page` updates; creates remain.
 */

import { readFailClosedEnv } from "@/lib/util/fail-closed-env";
import type { AgentAuthority } from "@/lib/wiki/publication/caller-authority";

export type McpAuthority = AgentAuthority;

/**
 * Parse `CODEWIKI_MCP_AUTHORITY`, with `CI` deciding the default.
 *
 * Authority fails closed (ADR-0059, `readFailClosedEnv`). With no authority
 * variable the endpoint is direct, unless `CI` says nobody spawned it
 * interactively; any non-blank `CI` counts, since `CI=false` is as ambiguous
 * as any other spelling. A value it cannot read, `human` included (the
 * endpoint never holds it), runs Unattended with a warning on stderr rather
 * than falling back to direct.
 *
 * The CI default only fails closed when the MCP host passes `CI` on to the
 * server. Hosts need not: the MCP SDK's stdio client spawns with a short
 * allowlist of inherited variables (HOME, PATH, USER and the like, or their
 * Windows counterparts) plus the server entry's own `env`, so a CI job's
 * endpoint spawned that way sees no `CI` and keeps direct authority. An
 * unattended pipeline therefore sets `CODEWIKI_MCP_AUTHORITY=unattended` in
 * the server entry's `env`, as Ask does (`writeReadOnlyMcpConfig`), rather than
 * relying on `CI`.
 */
export function parseMcpAuthorityEnv(
  raw: string | undefined,
  ci: string | undefined,
  warn: (message: string) => void = (message) => console.warn(message),
): McpAuthority {
  return readFailClosedEnv<McpAuthority>(
    "CODEWIKI_MCP_AUTHORITY",
    raw,
    {
      accepts: { direct: "direct", unattended: "unattended" },
      unset: (ci?.trim() ?? "") === "" ? "direct" : "unattended",
      closed: { value: "unattended", means: "running Unattended" },
      refusal: (value) =>
        value === "human"
          ? "asks for human authority, but the Live endpoint never holds human authority (direct or unattended only)"
          : undefined,
    },
    warn,
  );
}

/**
 * Why an endpoint built from the environment runs Unattended, as a refusal
 * names the cause: every reading {@link parseMcpAuthorityEnv} gives other
 * than direct. Worded here, beside the parse it explains, so the two change
 * together.
 */
export function unattendedAuthorityCause(): string {
  return (
    'CODEWIKI_MCP_AUTHORITY is not "direct" (unset while CI is set, "unattended", ' +
    'or a value it does not recognize, "human" included)'
  );
}
