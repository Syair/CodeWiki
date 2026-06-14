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
});
