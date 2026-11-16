import { describe, expect, it } from "vitest";
import { stateChartPage } from "@/test/state-chart-page";
import { validateAuthorableComponents, validateComponents } from "./validate";

function page(body: string): string {
  return `---\ntitle: Test\ntype: flow\ngenerated_at_sha: abc123\n---\n\n${body}`;
}

describe("validateComponents", () => {
  it("accepts plain markdown", () => {
    expect(validateComponents(page("# Heading\n\nSome prose."))).toEqual({
      ok: true,
    });
  });

  it("accepts every locked component", () => {
    const body = [
      '<AtAGlance purpose="orient" />',
      '<Citation path="src/a.ts" symbol="foo" />',
      '<CrossLink slug="other-page">Other</CrossLink>',
      '<DataShape name="Result">fields</DataShape>',
      "<Mermaid>graph TD; A-->B</Mermaid>",
      '<Note kind="info">hi</Note>',
      "<StepList><Step>one</Step></StepList>",
      '<Tabs><Tab label="a">x</Tab></Tabs>',
      '<CodeEmbed path="src/a.ts" />',
      '<Screenshot src="a.png" />',
      '<WorkedExample title="Choice">walkthrough</WorkedExample>',
    ].join("\n\n");
    expect(validateComponents(page(body))).toEqual({ ok: true });
  });

  it("rejects a component outside the allowlist", () => {
    const result = validateComponents(page("<Marquee>nope</Marquee>"));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('"<Marquee>"');
      expect(result.errors[0]).toContain("Allowed:");
    }
  });

  it("accepts a render-only component, and never names one in a refusal an Agent retries on", () => {
    expect(validateComponents(stateChartPage())).toEqual({ ok: true });
    const result = validateComponents(page("<Marquee>nope</Marquee>"));
    expect(!result.ok && result.errors[0]).toContain("Allowed: AtAGlance, Citation,");
    expect(!result.ok && result.errors[0]).not.toContain("StateChart");
  });

  it("reports each disallowed component once", () => {
    const result = validateComponents(
      page("<Foo />\n<Bar />\n<Foo>again</Foo>"),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(2);
    }
  });

  it("ignores tag-like text inside fenced code blocks", () => {
    const body = "```tsx\n<NotAComponent />\n```\n\nprose";
    expect(validateComponents(page(body))).toEqual({ ok: true });
  });

  it("ignores tag-like text inside inline code", () => {
    expect(validateComponents(page("Use `<Whatever>` in JSX."))).toEqual({
      ok: true,
    });
  });

  it("ignores tag-like text inside frontmatter", () => {
    const source = `---\ntitle: About <Generic> types\ntype: flow\ngenerated_at_sha: abc\n---\n\nbody`;
    expect(validateComponents(source)).toEqual({ ok: true });
  });

  it("ignores lowercase intrinsic html", () => {
    expect(validateComponents(page("<div>hi</div><br/>"))).toEqual({
      ok: true,
    });
  });

  it("flags disallowed tags outside fences even when fences are present", () => {
    const body = "```\n<SafeInside />\n```\n\n<Outside />";
    const result = validateComponents(page(body));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]).toContain("Outside");
    }
  });
});

describe("validateAuthorableComponents", () => {
  it("refuses a render-only component by name", () => {
    const result = validateAuthorableComponents(stateChartPage());
    expect(result).toEqual({
      ok: false,
      errors: [expect.stringContaining('"<StateChart>" is a render-only component')],
    });
  });

  it("accepts a render-only component shown as code", () => {
    expect(
      validateAuthorableComponents(page("Charts are written as `<StateChart model={{}} />`.")),
    ).toEqual({ ok: true });
  });

  it("leaves the authorable vocabulary and unknown names to the renderability gate", () => {
    expect(
      validateAuthorableComponents(page('<Note type="info">fine</Note>\n\n<Marquee />')),
    ).toEqual({ ok: true });
  });
});
