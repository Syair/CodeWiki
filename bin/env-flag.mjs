#!/usr/bin/env node
/**
 * How every `CODEWIKI_*` on/off flag and whole-number setting is read from
 * the environment, so no two variables read the same spelling two ways.
 *
 * The spelling rule: a value is trimmed and read case-insensitively. `1`,
 * `true`, `yes` and `on` mean on; `0`, `false`, `no` and `off` mean off. An
 * unset or blank variable takes the flag's default, and so does any other
 * value, with one warning naming the variable. `Boolean(env)` is the mistake
 * this replaces: `=0` and `=off` are what a person writes to turn a flag
 * off, and every one of them is a non-empty string.
 *
 * A variable that gates a privilege is not a flag: it fails closed instead of
 * taking a default (`readFailClosedEnv`, src/lib/util/fail-closed-env.ts),
 * over the same {@link FLAG_SPELLINGS}.
 *
 * Dependency-free, like every module here: the launcher imports it first,
 * and src/lib re-exports it.
 */

/**
 * Each accepted spelling of an on/off value, lowercase, and what it means.
 * @type {Readonly<Record<string, boolean>>}
 */
export const FLAG_SPELLINGS = Object.freeze({
  1: true,
  true: true,
  yes: true,
  on: true,
  0: false,
  false: false,
  no: false,
  off: false,
});

/**
 * Settings are read per call, so a changed variable is honoured; one warning
 * per variable and value keeps a misspelling from flooding the log.
 */
const warned = new Set();

/**
 * @param {string} name
 * @param {string | undefined} raw
 * @param {string} why
 * @param {(message: string) => void} warn
 */
function warnOnce(name, raw, why, warn) {
  const key = `${name}=${raw}`;
  if (warned.has(key)) return;
  warned.add(key);
  warn(`codewiki: ${name}=${JSON.stringify(raw)} ${why}.`);
}

/**
 * Read an on/off flag under the spelling rule above.
 *
 * @param {string} name The variable, for the warning.
 * @param {string | undefined} raw Its value.
 * @param {boolean} fallback The reading of an unset, blank or unrecognized value.
 * @param {(message: string) => void} [warn]
 * @returns {boolean}
 */
export function readEnvFlag(name, raw, fallback, warn = console.warn) {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "") return fallback;
  if (Object.hasOwn(FLAG_SPELLINGS, value)) return FLAG_SPELLINGS[value];
  warnOnce(
    name,
    raw,
    `is not a recognized on/off value (${Object.keys(FLAG_SPELLINGS).join(", ")}); ` +
      `using the default, ${fallback ? "on" : "off"}`,
    warn,
  );
  return fallback;
}

/**
 * Read a whole-number setting: decimal digits only (so `5abc` is not 5), a
 * safe integer, and at least `min`. An unset or blank variable takes
 * `fallback`, and so does any other value, with one warning.
 *
 * @param {string} name The variable, for the warning.
 * @param {string | undefined} raw Its value.
 * @param {{ fallback: number, min?: number }} spec `min` defaults to 1.
 * @param {(message: string) => void} [warn]
 * @returns {number}
 */
export function readEnvInt(name, raw, { fallback, min = 1 }, warn = console.warn) {
  const value = raw?.trim() ?? "";
  if (value === "") return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (Number.isSafeInteger(parsed) && parsed >= min) return parsed;
  warnOnce(name, raw, `is not a whole number of at least ${min}; using the default, ${fallback}`, warn);
  return fallback;
}
