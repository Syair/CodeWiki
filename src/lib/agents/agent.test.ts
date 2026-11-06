import { describe, expect, it } from "vitest";
import { repositoryAccessPreamble } from "./agent";

describe("repositoryAccessPreamble", () => {
  it("returns null for full or omitted policies so prompts stay byte-identical", () => {
    expect(repositoryAccessPreamble(undefined)).toBeNull();
    expect(repositoryAccessPreamble({ mode: "full" })).toBeNull();
  });

  it("instructs a self-contained run under none", () => {
    const p = repositoryAccessPreamble({ mode: "none" });
    expect(p).toContain("Repository access policy: none.");
    expect(p).toContain("answer only from the prompt content");
  });

  it("lists the allowlist under scoped", () => {
    const p = repositoryAccessPreamble({
      mode: "scoped",
      paths: ["src/a.ts", "src/auth"],
    });
    expect(p).toContain("Repository access policy: scoped.");
    expect(p).toContain("- src/a.ts");
    expect(p).toContain("- src/auth");
    expect(p).toContain("Do not read repository files outside this list.");
  });
});
