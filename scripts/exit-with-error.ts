/** Report an unhandled benchmark-command failure using the CLI's existing format. */
export function exitWithError(err: unknown): never {
  console.error(err instanceof Error ? `error: ${err.message}` : err);
  process.exit(1);
}
