import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256Hex, shortSha } from "./hash";

describe("sha256Hex", () => {
  // Persisted keys: the algorithm and the UTF-8 encoding are part of the
  // stored format, so this pins the digest rather than only its shape.
  it("is sha256 over the UTF-8 bytes", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("café")).toBe(
      createHash("sha256").update("café", "utf8").digest("hex"),
    );
    expect(sha256Hex("a")).not.toBe(sha256Hex("b"));
  });
});

describe("shortSha", () => {
  it("truncates the same digest, defaulting to 20 hex characters", () => {
    expect(shortSha("payload")).toBe(sha256Hex("payload").slice(0, 20));
    expect(shortSha("payload")).toHaveLength(20);
    expect(shortSha("payload", 24)).toBe(sha256Hex("payload").slice(0, 24));
    expect(shortSha("payload", 24)).toHaveLength(24);
  });
});
