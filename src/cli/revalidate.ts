import { systemGit, type GitPort } from "@/lib/git";
import { confirmationFor, type MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { revalidatePage } from "@/lib/wiki/refresh/page-refresh";
import { isValidSlug } from "@/lib/wiki/store/read";
import { revalidationFailureMessage } from "@/lib/wiki/refresh/refresh-failure";
import { readMissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { booleanFlag, parseArgs, stringFlag } from "./args";
import { cliAuthority } from "./authority";
import { CliError, EXIT, type CliIo, type ExitCode } from "./io";
import { resolveCliTarget, TARGET_FLAGS } from "./target";

export const REVALIDATE_USAGE = `Usage: codewiki revalidate <slug> [--source <dir>] [--wiki <dir>]
       codewiki revalidate <slug> --confirm-missing <sha,…> --read-at <ms>

Attest that a Page is still accurate and re-stamp its evidence at this
checkout, without rewriting its prose (ADR-0039). Only a person may: it
needs an interactive terminal and is refused with --unattended, in a pipe,
or under CODEWIKI_AUTHORITY=unattended.

  --confirm-missing <sha,…>  answer an evidence-missing refusal (ADR-0059):
                             after the fetch it names, confirm these
                             commits were never on the trunk
  --read-at <ms>             the read time that refusal printed
  --unattended               run without human authority (always refused)
`;

export async function revalidateCommand(
  argv: readonly string[],
  io: CliIo,
  deps: { revalidatePage: typeof revalidatePage; git: GitPort } = {
    revalidatePage,
    git: systemGit,
  },
): Promise<ExitCode> {
  const args = parseArgs(argv, {
    ...TARGET_FLAGS,
    "confirm-missing": "string",
    "read-at": "string",
    unattended: "boolean",
    help: "boolean",
  });
  if (booleanFlag(args, "help")) {
    io.stdout(REVALIDATE_USAGE);
    return EXIT.ok;
  }
  const [slug, ...extra] = args.positionals;
  if (slug === undefined || extra.length > 0 || !isValidSlug(slug)) {
    throw new CliError("codewiki revalidate expects one Page slug (try --help)", EXIT.usage);
  }
  const confirmation = parseConfirmation(
    stringFlag(args, "confirm-missing"),
    stringFlag(args, "read-at"),
  );
  const target = await resolveCliTarget(args, io);
  const authority = cliAuthority(io, { unattended: booleanFlag(args, "unattended") });
  // revalidatePage refuses an Unattended caller itself; answering here first
  // keeps a script from taking the Page's lock only to be told no.
  if (authority === "unattended") {
    io.stderr(
      "codewiki revalidate: only a person may Revalidate a Page (ADR-0039, ADR-0059). " +
        "Run it from an interactive terminal without --unattended.\n",
    );
    return EXIT.refused;
  }

  const result = await deps.revalidatePage({
    slug,
    authority,
    cwd: target.cwd,
    wikiDir: target.wikiDir,
    git: deps.git,
    ...(confirmation ? { confirmation } : {}),
  });
  if (result.status === "revalidated") {
    io.stdout(
      `Revalidated ${slug} at ${result.verifiedAtSha}` +
        (result.sourceClean ? " from a committed-clean source snapshot.\n" : " using current source hashes.\n"),
    );
    return EXIT.ok;
  }
  // The refusal names the fetch; the confirmation answers this read, so the
  // command to run after it carries the refusal's own values and read time.
  const next = result.status === "needs-checkout-remedy" ? confirmationFor(result) : null;
  const confirmHint = next
    ? "After that fetch, if the commits are still missing, confirm with:\n" +
      `  codewiki revalidate ${slug} --confirm-missing ${next.shas.join(",")} --read-at ${next.readAt}`
    : undefined;
  io.stderr(`codewiki revalidate: ${revalidationFailureMessage(result, confirmHint)}\n`);
  if (result.status === "needs-checkout-remedy") return EXIT.refused;
  return result.status === "not-found" || result.status === "invalid" ? EXIT.failure : EXIT.refused;
}

/**
 * The flags as a Missing-evidence confirmation, read by the rules the web
 * app reads one by (`MissingEvidenceConfirmationSchema`); this only splits
 * the two flags into its shape.
 */
function parseConfirmation(
  shas: string | undefined,
  readAt: string | undefined,
): MissingEvidenceConfirmation | null {
  if (shas === undefined && readAt === undefined) return null;
  if (shas === undefined || readAt === undefined) {
    throw new CliError("--confirm-missing and --read-at go together", EXIT.usage);
  }
  if (!/^\d+$/.test(readAt)) {
    throw new CliError("--read-at expects the refusal's read time, in epoch ms", EXIT.usage);
  }
  const read = readMissingEvidenceConfirmation({
    shas: shas.split(",").map((sha) => sha.trim()).filter(Boolean),
    readAt: Number(readAt),
  });
  if (!read.ok) {
    throw new CliError(
      read.field === "readAt"
        ? `--read-at expects the refusal's read time, in epoch ms: ${read.why}`
        : `--confirm-missing expects commit shas, comma-separated: ${read.why}`,
      EXIT.usage,
    );
  }
  return read.confirmation;
}
