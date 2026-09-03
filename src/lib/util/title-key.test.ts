import { describe, expect, it } from "vitest";
import {
  exactTitleIdentity,
  foldTitleCase,
  normalizeTitleKey,
  typedTitleKey,
} from "./title-key";

describe("normalizeTitleKey", () => {
  // These outputs are a *data format*: Planning decision keys in the registry
  // and Proposal backlog ids under `.cache` are hashed from them, so a change
  // here silently detaches every recorded decision from its proposal and
  // re-mints every backlog entry as new work. Pinned, not merely exercised.
  it("pins the persisted key for punctuation, spacing, and non-ASCII", () => {
    expect(normalizeTitleKey("Login flow")).toBe("login flow");
    expect(normalizeTitleKey("  Login   flow  ")).toBe("login flow");
    expect(normalizeTitleKey("Login flow (v2)")).toBe("login flow v2");
    expect(normalizeTitleKey("Auth/Session — handling!")).toBe("auth session handling");
    expect(normalizeTitleKey("Café résumé")).toBe("caf r sum");
    expect(normalizeTitleKey("日本語")).toBe("");
    expect(normalizeTitleKey("HTTP 404s")).toBe("http 404s");
  });

  it("folds punctuation differences together, unlike exact identity", () => {
    expect(normalizeTitleKey("Login flow (v2)")).toBe(normalizeTitleKey("Login flow v2"));
    expect(exactTitleIdentity("Login flow (v2)")).not.toBe(exactTitleIdentity("Login flow v2"));
  });
});

describe("exactTitleIdentity", () => {
  it("ignores case and repeated whitespace only", () => {
    expect(exactTitleIdentity("  Login   Handling ")).toBe("login handling");
    expect(exactTitleIdentity("Login\tHandling")).toBe("login handling");
    expect(exactTitleIdentity("Login")).not.toBe(exactTitleIdentity("Logins"));
    expect(exactTitleIdentity("Café")).toBe("café");
  });
});

describe("foldTitleCase", () => {
  it("trims and lowercases without touching interior spacing", () => {
    expect(foldTitleCase("  Login   Handling ")).toBe("login   handling");
  });
});

describe("typedTitleKey", () => {
  it("separates type from title so the title half can be recovered", () => {
    const key = typedTitleKey("flow", "  Login   Handling ");
    expect(key).toBe("flow::login handling");
    // `planMerge` recovers the title by slicing past the separator.
    const [type] = key.split("::");
    expect(key.slice(type.length + 2)).toBe("login handling");
  });

  it("keeps two types with one title distinct", () => {
    expect(typedTitleKey("flow", "Auth")).not.toBe(typedTitleKey("module", "Auth"));
  });
});
