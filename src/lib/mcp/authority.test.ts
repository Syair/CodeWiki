import { beforeEach, describe, expect, it } from "vitest";
import { parseMcpAuthorityEnv } from "./authority";

describe("parseMcpAuthorityEnv (ADR-0059)", () => {
  const warnings: string[] = [];
  const parse = (raw: string | undefined, ci: string | undefined) =>
    parseMcpAuthorityEnv(raw, ci, (message) => {
      warnings.push(message);
    });
  beforeEach(() => {
    warnings.length = 0;
  });

  it("defaults to direct when neither the variable nor CI is set", () => {
    for (const raw of [undefined, "", "   "]) {
      for (const ci of [undefined, "", "  "]) {
        expect(parse(raw, ci), `${String(raw)}/${String(ci)}`).toBe("direct");
      }
    }
    expect(warnings).toEqual([]);
  });

  it("runs Unattended under any non-blank CI when the variable is unset or blank", () => {
    // GitHub Actions sets CI=true; `CI=false` is no clearer an instruction
    // about a write gate, so it keeps the gate closed too.
    for (const raw of [undefined, "", " \t "]) {
      for (const ci of ["true", "1", "false", " yes "]) {
        expect(parse(raw, ci), `${String(raw)}/${ci}`).toBe("unattended");
      }
    }
    expect(warnings).toEqual([]);
  });

  it("takes direct and unattended as given, trimmed and case-insensitive, whatever CI says", () => {
    for (const ci of [undefined, "true"]) {
      for (const raw of ["direct", "DIRECT", " Direct ", "\tdIrEcT\n"]) {
        expect(parse(raw, ci), `${raw}/${String(ci)}`).toBe("direct");
      }
      for (const raw of ["unattended", "UNATTENDED", "  Unattended "]) {
        expect(parse(raw, ci), `${raw}/${String(ci)}`).toBe("unattended");
      }
    }
    expect(warnings).toEqual([]);
  });

  it("never grants human authority: `human` runs Unattended with exactly one warning", () => {
    for (const raw of ["human", " HUMAN "]) {
      warnings.length = 0;
      // Without CI too: the fallback for an unreadable value is never direct.
      expect(parse(raw, undefined), raw).toBe("unattended");
      expect(warnings, raw).toHaveLength(1);
      expect(warnings[0]).toContain("CODEWIKI_MCP_AUTHORITY");
      expect(warnings[0]).toMatch(/never holds human authority/);
    }
  });

  it("runs Unattended with exactly one warning on an unrecognized value", () => {
    for (const raw of ["yes", "directly", "0", "admin"]) {
      warnings.length = 0;
      expect(parse(raw, undefined), raw).toBe("unattended");
      expect(warnings, raw).toHaveLength(1);
      expect(warnings[0]).toContain(`CODEWIKI_MCP_AUTHORITY="${raw}"`);
    }
  });
});
