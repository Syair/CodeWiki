import { checkRoutingMap, writeRoutingMap } from "@/lib/wiki/store/routing-map";
import { booleanFlag, parseArgs } from "./args";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

export const INDEX_USAGE = `Usage: codewiki index rebuild [--source <dir>] [--wiki <dir>]
       codewiki index --check [--source <dir>] [--wiki <dir>]

The Routing map (index.json) is a cache the Pages determine (ADR-0013).

  rebuild   rebuild it from the Pages, writing only when it changes. This is
            how an index.json merge conflict is resolved: resolve the Pages,
            then rebuild; never hand-merge the map.
  --check   exit 1 when the committed map is not the one its Pages build,
            writing nothing
`;

export async function indexCommand(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const args = parseArgs(argv, { ...TARGET_FLAGS, check: "boolean", help: "boolean" });
  if (booleanFlag(args, "help")) {
    io.stdout(INDEX_USAGE);
    return EXIT.ok;
  }
  const check = booleanFlag(args, "check");
  const [action, ...extra] = args.positionals;
  if (extra.length > 0 || (check ? action !== undefined : action !== "rebuild")) {
    throw new CliError(
      check
        ? "codewiki index --check takes no other argument"
        : "codewiki index expects `rebuild` or `--check` (try --help)",
      EXIT.usage,
    );
  }
  const { wikiDir } = await resolveCliTarget(args, io);

  if (check) {
    const result = await checkRoutingMap(wikiDir);
    if (result.state === "current") {
      io.stdout(`index.json is current (${pageCount(result.pages)}).\n`);
      return EXIT.ok;
    }
    io.stderr(
      result.state === "missing"
        ? `index.json is missing; run \`codewiki index rebuild\`.\n`
        : `index.json is not the map its ${pageCount(result.pages)} build; ` +
            "run `codewiki index rebuild` and commit the result.\n",
    );
    return EXIT.failure;
  }

  const before = await checkRoutingMap(wikiDir);
  const map = await writeRoutingMap(wikiDir);
  io.stdout(
    before.state === "current"
      ? `index.json was already current (${pageCount(map.pages.length)}).\n`
      : `index.json rebuilt (${pageCount(map.pages.length)}).\n`,
  );
  return EXIT.ok;
}

function pageCount(pages: number): string {
  return `${pages} Page${pages === 1 ? "" : "s"}`;
}
