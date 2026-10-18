import { resolve } from "node:path";
import {
  resolveAgentWikiTarget,
  WikiNotGeneratedError,
  type WikiTarget,
} from "@/lib/wiki/runtime/target";
import { stringFlag, type FlagSpec, type ParsedArgs } from "./args";
import { CliError, EXIT, type CliIo } from "./io";

/** The target flags every command that reads a wiki accepts. */
export const TARGET_FLAGS: FlagSpec = { source: "string", wiki: "string" };

/**
 * The WikiTarget of a headless run: the agent adapter, never the GUI's
 * project registry (P6). `--source`/`--wiki` are CODEWIKI_TARGET/
 * CODEWIKI_WIKI_DIR by another name and take precedence over them. Both are
 * resolved here, against the shell's cwd, because the adapter's pair rule
 * wants absolute paths and its own last fallback is the process cwd; a
 * refusal names whichever of flag, variable or cwd supplied each.
 */
export async function resolveCliTarget(args: ParsedArgs, io: CliIo): Promise<WikiTarget> {
  const sourceFlag = stringFlag(args, "source");
  const wikiFlag = stringFlag(args, "wiki");
  const source = sourceFlag ?? io.env.CODEWIKI_TARGET ?? ".";
  const wiki = wikiFlag ?? io.env.CODEWIKI_WIKI_DIR;
  try {
    return await resolveAgentWikiTarget(undefined, {
      target: resolve(io.cwd, source),
      ...(wiki !== undefined ? { wikiDir: wiki.trim() ? resolve(io.cwd, wiki) : wiki } : {}),
      names: {
        target:
          sourceFlag !== undefined
            ? "--source"
            : io.env.CODEWIKI_TARGET !== undefined
              ? "CODEWIKI_TARGET"
              : "the current directory",
        wikiDir: wikiFlag !== undefined ? "--wiki" : "CODEWIKI_WIKI_DIR",
      },
    });
  } catch (err) {
    if (err instanceof WikiNotGeneratedError) throw new CliError(err.message, EXIT.config);
    throw err;
  }
}
