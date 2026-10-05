import { CliError, EXIT } from "./io";

/** The flags one command accepts: a boolean switch or a flag taking one value. */
export type FlagSpec = Record<string, "boolean" | "string">;

export type ParsedArgs = {
  positionals: string[];
  flags: Record<string, string | boolean>;
};

/**
 * `--name`, `--name value` and `--name=value`, nothing more: no short
 * options, no repeated flags. A flag the command does not declare is a usage
 * error rather than ignored, so a typo never runs a command with a default
 * the caller did not mean.
 */
export function parseArgs(argv: readonly string[], spec: FlagSpec): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      if (arg.startsWith("-") && arg !== "-") {
        throw new CliError(`unknown flag ${arg} (try --help)`, EXIT.usage);
      }
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const kind = spec[name];
    if (!kind) throw new CliError(`unknown flag --${name} (try --help)`, EXIT.usage);
    if (name in flags) throw new CliError(`--${name} given twice`, EXIT.usage);
    if (kind === "boolean") {
      if (eq !== -1) throw new CliError(`--${name} takes no value`, EXIT.usage);
      flags[name] = true;
      continue;
    }
    const value = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined || value === "" || (eq === -1 && value.startsWith("--"))) {
      throw new CliError(`--${name} expects a value`, EXIT.usage);
    }
    flags[name] = value;
  }
  return { positionals, flags };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}

export function booleanFlag(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true;
}
