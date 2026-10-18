import type { CallerAuthority } from "@/lib/wiki/publish/caller-authority";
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
  const raw = io.env.CODEWIKI_AUTHORITY?.trim().toLowerCase() ?? "";
  if (raw !== "" && raw !== "human" && raw !== "unattended") {
    io.stderr(
      `codewiki: CODEWIKI_AUTHORITY=${JSON.stringify(io.env.CODEWIKI_AUTHORITY)} is not ` +
        "`human` or `unattended`; running Unattended.\n",
    );
    return "unattended";
  }
  if (opts.unattended || raw === "unattended" || !io.interactive) return "unattended";
  return "human";
}
