import { describe, expect, it } from "vitest";

import { REDACTED, redactSecrets, renderTranscript, runsToPrune } from "./transcript";

describe("redactSecrets", () => {
  it("removes a known credential value wherever it appears", () => {
    const key = "plainkeywithnoshape123";
    expect(redactSecrets(`auth failed for ${key}; retry ${key}`, [key])).toBe(
      `auth failed for ${REDACTED}; retry ${REDACTED}`,
    );
  });

  it("removes provider-key and bearer shapes it was not told about", () => {
    const text = "key sk-abcdefghijklmnop1234 header Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123";
    const out = redactSecrets(text, []);
    expect(out).not.toContain("sk-abcdefghijklmnop1234");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
  });

  it("leaves ordinary text and short known values alone", () => {
    const text = "const task = 1; // sk-short";
    expect(redactSecrets(text, ["task"])).toBe(text);
  });

  it("treats a known value as literal text, not a pattern", () => {
    const key = "a.b+c*d?e(f)g";
    expect(redactSecrets(`x ${key} aXbbcdde`, [key])).toBe(`x ${REDACTED} aXbbcdde`);
  });

  it("replaces a longer secret whole when it contains a shorter one", () => {
    expect(redactSecrets("token-abcdefgh-suffix", ["abcdefgh", "token-abcdefgh-suffix"])).toBe(REDACTED);
  });
});

describe("renderTranscript", () => {
  it("keeps prompt, stdout and stderr, redacted", () => {
    const key = "sk-livekey000000000000";
    const text = renderTranscript(
      [{ prompt: "explain", result: { code: 1, stdout: "", stderr: `401 for key ${key}` } }],
      [key],
    );
    expect(text).toContain("=== invocation 1 · exit 1 ===");
    expect(text).toContain("explain");
    expect(text).toContain(`401 for key ${REDACTED}`);
    expect(text).not.toContain(key);
  });
});

describe("runsToPrune", () => {
  it("keeps the newest runs and returns the rest oldest first", () => {
    const runs = [
      { name: "b", mtimeMs: 2 },
      { name: "d", mtimeMs: 4 },
      { name: "a", mtimeMs: 1 },
      { name: "c", mtimeMs: 3 },
    ];
    expect(runsToPrune(runs, 2)).toEqual(["a", "b"]);
  });

  it("prunes nothing within the limit", () => {
    expect(runsToPrune([{ name: "a", mtimeMs: 1 }], 20)).toEqual([]);
  });
});
