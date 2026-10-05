import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { compilePage } from "./render";

function page(body: string): string {
  return `---\ntitle: Test\ntype: module\ngenerated_at_sha: abc123\n---\n\n${body}`;
}

describe("compilePage", () => {
  it("preserves a template-literal chart prop on <Mermaid>", async () => {
    // Regression for the "Empty or non-string chart prop" error: next-mdx-remote
    // defaults to stripping every JSX expression attribute, which deleted the
    // chart prop and made valid diagram pages render as an error.
    const source = page(
      "Intro prose.\n\n" +
        "<Mermaid chart={`stateDiagram-v2\n  [*] --> idle\n  idle --> done`} />\n",
    );
    const { content } = await compilePage(source);
    const html = renderToStaticMarkup(content);

    expect(html).not.toContain("Mermaid error");
    // The chart survived: the client component shows its pre-render placeholder
    // (mermaid.render only runs in a browser effect, never during SSR).
    expect(html).toContain("Rendering diagram");
  });

  it("renders Mermaid title and caption while preserving chart-only compatibility", async () => {
    const source = page(
      '<Mermaid title="Request path" caption="The adapter keeps transport outside the domain." chart={`flowchart LR\nA-->B`} />\n',
    );
    const { content } = await compilePage(source);
    const html = renderToStaticMarkup(content);
    expect(html).toContain("<figure");
    expect(html).toContain("Request path");
    expect(html).toContain("<figcaption");
    expect(html).toContain("The adapter keeps transport outside the domain.");
  });

  it("renders the three comprehension components through real MDX", async () => {
    const source = page(`
<AtAGlance purpose="Orient the reader" inputs="Source" outputs="Page" guarantees="Fresh citations" boundary="No deployment" />

<WorkedExample title="Select one" takeaway="Area A wins">

1. Start with \`A = 3\` and \`B = 2\`.
   - Compare their concrete scores.
2. Choose **A**.

</WorkedExample>

<DataShape name="CoverageGap" description="A ranked missing file.">

| Field | Type | Meaning | Example |
| --- | --- | --- | --- |
| \`path\` | \`string\` | Source file | \`src/a.ts\` |

</DataShape>
`);
    const { content } = await compilePage(source);
    const html = renderToStaticMarkup(content);
    expect(html).toContain("At a glance");
    expect(html).toContain("Orient the reader");
    expect(html).toContain("sm:col-span-2");
    expect(html).toContain("Worked example");
    expect(html).toContain("Takeaway:");
    expect(html).toContain("Data shape");
    expect(html).toContain("<table>");
    expect(html).toContain("CoverageGap");
    expect(html).toContain("overflow-x-auto");
    expect(html).toContain("Compare their concrete scores.");
  });

  it("omits optional AtAGlance and DataShape fields cleanly", async () => {
    const source = page(
      '<AtAGlance purpose="Only purpose" />\n\n<WorkedExample title="No takeaway">Complete.</WorkedExample>\n\n<DataShape name="Empty shape">Body.</DataShape>\n',
    );
    const { content } = await compilePage(source);
    const html = renderToStaticMarkup(content);
    expect(html).toContain("Only purpose");
    expect(html).not.toContain(">Inputs<");
    expect(html).not.toContain("undefined");
    expect(html).not.toContain("Takeaway:");
  });

  it("preserves an array expression prop on <Screenshot>", async () => {
    const source = page(
      '<Screenshot src="/x.png" alt="x" annotations={[{ x: 10, y: 20, marker: "1", label: "here" }]} />\n',
    );
    const { content } = await compilePage(source);
    const html = renderToStaticMarkup(content);
    // The label lives inside the array prop (surfaces as the marker's
    // aria-label) — if expressions were stripped it would be gone entirely.
    expect(html).toContain("here");
  });

  it("renders prose and literal-attribute components without a provider", async () => {
    const source = page('Hello.\n\n<Citation path="src/a.ts" symbol="foo" />\n');
    const { content } = await compilePage(source);
    const html = renderToStaticMarkup(content);
    expect(html).toContain("Hello.");
    expect(html).toContain("foo");
  });

  it("still refuses dangerous JS expressions", async () => {
    const source = page("<Note>{eval('1+1')}</Note>\n");
    await expect(compilePage(source)).rejects.toThrow(/eval/i);
  });

  it("reads a sha YAML would take for a number as a string, as every other read does", async () => {
    // Unquoted, both parse as numbers; drift and get_page requote them, so
    // the reader must too, or it shows a Page they accept as malformed.
    const source = [
      "---",
      "title: Test",
      "type: module",
      "generated_at_sha: 1234567",
      "references:",
      "  - kind: file",
      "    path: src/a.ts",
      "    located_at: 1234e5678901",
      "---",
      "",
      "Prose.",
      "",
    ].join("\r\n");
    const { frontmatter, content } = await compilePage(source);

    expect(frontmatter.generated_at_sha).toBe("1234567");
    expect(frontmatter.references[0]?.located_at).toBe("1234e5678901");
    expect(renderToStaticMarkup(content)).toContain("Prose.");
  });
});
