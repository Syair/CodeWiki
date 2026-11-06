/**
 * The on/off and whole-number readers every other `CODEWIKI_*` setting takes
 * its value through, under one spelling rule; dependency-free in bin/ so the
 * launcher reads `CODEWIKI_NO_OPEN` the same way.
 */
export { FLAG_SPELLINGS, readEnvFlag, readEnvInt } from "../../../bin/env-flag.mjs";

/**
 * Read an environment variable that gates a privilege, failing closed: a
 * blank or unset variable takes its `unset` reading, a recognized spelling
 * (trimmed, case-insensitive) its value, and anything else the `closed`
 * reading with one warning naming the variable and what the process does
 * instead. A value nobody can read is a caller who meant to say something
 * about the gate, and the safe reading of an ambiguous instruction about a
 * write gate keeps the gate closed (ADR-0059).
 *
 * The one parse behind `CODEWIKI_MCP_AUTHORITY`, `CODEWIKI_MCP_READONLY` and
 * `CODEWIKI_AUTHORITY`, so the three cannot read the same spelling three ways;
 * an on/off gate accepts {@link FLAG_SPELLINGS}, as every flag does.
 */
export function readFailClosedEnv<V>(
  name: string,
  raw: string | undefined,
  spec: {
    /** Each accepted spelling, lowercase, and the value it means. */
    accepts: Readonly<Record<string, V>>;
    /** The reading of an unset or blank variable. */
    unset: V;
    /** The reading of an unrecognized value, and how the warning says what it means. */
    closed: { value: V; means: string };
    /**
     * Why one unrecognized spelling in particular is refused, where there is
     * more to say than that it is not recognized; undefined otherwise.
     */
    refusal?: (value: string) => string | undefined;
  },
  warn: (message: string) => void,
): V {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") return spec.unset;
  if (Object.hasOwn(spec.accepts, value)) return spec.accepts[value]!;
  const why =
    spec.refusal?.(value) ??
    `is not a recognized value (${Object.keys(spec.accepts).join(", ")})`;
  warn(`codewiki: ${name}=${JSON.stringify(raw)} ${why}; ${spec.closed.means}.`);
  return spec.closed.value;
}
