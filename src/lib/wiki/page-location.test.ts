import { describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import { pageFileLabel } from "./page-location";
import { effectiveWikiLabelBase } from "./page-location-server";

describe("effective page locations", () => {
  it("uses the default project-relative wiki directory", () => {
    const cwd = resolve("/projects/app");
    const base = effectiveWikiLabelBase(cwd, join(cwd, ".codewiki"));
    expect(pageFileLabel("auth", base)).toBe(".codewiki/auth.mdx");
  });

  it("shows a custom wiki directory inside the project relatively", () => {
    const cwd = resolve("/projects/app");
    const base = effectiveWikiLabelBase(cwd, join(cwd, "docs", "wiki"));
    expect(pageFileLabel("auth", base)).toBe("docs/wiki/auth.mdx");
  });

  it("uses a portable neutral label for an external output directory", () => {
    const cwd = resolve("/projects/app");
    const external = resolve("/external/wikis/app");
    const base = effectiveWikiLabelBase(cwd, external);
    const label = pageFileLabel("auth", base);
    expect(label).toBe("[external wiki]/auth.mdx");
    expect(label).not.toContain(external);
  });
});
