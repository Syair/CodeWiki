import { describe, expect, it } from "vitest";
import { sha256Hex, shortSha } from "./hash";

describe("sha256Hex", () => {
  // Persisted keys: the algorithm and the UTF-8 encoding are part of the
  // stored format, so this pins known digests rather than only their shape.
  it("is sha256 over the UTF-8 bytes", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    // Non-ASCII: a latin1 or UTF-16 digest of the same string differs.
    expect(sha256Hex("café")).toBe(
      "850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e",
    );
  });
});

describe("shortSha", () => {
  it("truncates the same digest, defaulting to 20 hex characters", () => {
    // sha256("payload") starts 239f59ed55e737c77147cf55…
    expect(shortSha("payload")).toBe("239f59ed55e737c77147");
    expect(shortSha("payload", 24)).toBe("239f59ed55e737c77147cf55");
  });
});
