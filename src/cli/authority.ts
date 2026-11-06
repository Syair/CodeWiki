import { readFailClosedEnv } from "@/lib/util/fail-closed-env";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import type { CliIo } from "./io";

/**
 * Who a CLI run acts for (ADR-0059:98). Authority fails closed: the CLI has
 * human authority only on an interactive terminal (stdin a TTY) without
 * `--unattended`, so a script, a pipe or CI runs Unattended with no setting
 * at all. `CODEWIKI_AUTHORITY` can only take authority away: `unattended`
 * does, `human` changes nothing (a variable cannot prove a person is
 * there), and anything else reads as unattended with a warning, as the Live
 * endpoint reads CODEWIKI_MCP_AUTHORITY.
 */
export function cliAuthority(io: CliIo, opts: { unattended: boolean }): CallerAuthority {
  const asked = readFailClosedEnv<CallerAuthority>(
    "CODEWIKI_AUTHORITY",
    io.env.CODEWIKI_AUTHORITY,
    {
      accepts: { human: "human", unattended: "unattended" },
      unset: "human",
      closed: { value: "unattended", means: "running Unattended" },
    },
    (message) => io.stderr(`${message}\n`),
  );
  if (opts.unattended || asked === "unattended" || !io.interactive) return "unattended";
  return "human";
}
