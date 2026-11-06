import { describe, expect, it } from "vitest";

import { readEnvFlag, readEnvInt } from "./env-flag.mjs";

describe("readEnvFlag", () => {
  const read = (raw: string | undefined, fallback: boolean, warnings: string[] = []) =>
    readEnvFlag("CODEWIKI_TEST_FLAG", raw, fallback, (message: string) => warnings.push(message));

  it("reads every on and off spelling, trimmed and in any case", () => {
    for (const on of ["1", "true", "yes", "on", " ON ", "True"]) expect(read(on, false)).toBe(true);
    for (const off of ["0", "false", "no", "off", " Off ", "FALSE"]) expect(read(off, true)).toBe(false);
  });

  it("takes the default for an unset, blank or unrecognized value, warning only on the last", () => {
    const warnings: string[] = [];
    expect(read(undefined, true, warnings)).toBe(true);
    expect(read("  ", false, warnings)).toBe(false);
    expect(warnings).toEqual([]);
    expect(read("maybe", true, warnings)).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("CODEWIKI_TEST_FLAG");
  });
});

describe("readEnvInt", () => {
  const read = (raw: string | undefined, min?: number) =>
    readEnvInt("CODEWIKI_TEST_INT", raw, { fallback: 7, min }, () => {});

  it("reads decimal digits only, at or above the minimum", () => {
    expect(read("5")).toBe(5);
    expect(read(" 12 ")).toBe(12);
    expect(read("5abc")).toBe(7);
    expect(read("-3")).toBe(7);
    expect(read("1.5")).toBe(7);
    expect(read("0")).toBe(7);
    expect(read("0", 0)).toBe(0);
    expect(read("999", 1_000)).toBe(7);
    expect(read(undefined)).toBe(7);
  });
});
