import { describe, expect, it } from "vitest";
import { parseSafeHostedMdx, type SafeNode } from "./safe-mdx";

function page(body: string) {
  return `---\nid: safe-page\ntitle: Safe Page\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\n${body}\n`;
}

function components(node: SafeNode): string[] {
  return [
    ...(node.type === "component" && node.name ? [node.name] : []),
    ...(node.children ?? []).flatMap(components),
  ];
}

describe("safe hosted MDX parser", () => {
  it("has an explicit non-evaluating representation for the locked vocabulary", () => {
    const document = parseSafeHostedMdx(page(`
<Note type="info" title="Safe"><Citation path="src/a.ts" lines={[1, 2]} /></Note>
<CrossLink id="page-b" page="Page B" />
<Mermaid chart={\`flowchart LR\n  A --> B\`} />
<CodeEmbed path="src/a.ts" language="ts" highlight={[1]}>const a = 1</CodeEmbed>
<Screenshot src="images/a.png" alt="A" caption="Caption"><ScreenshotAnnotation x={10} y={20} marker="1" label="Point" /></Screenshot>
<StepList><Step number={1} title="First">Do it.</Step></StepList>
<Tabs><Tab id="a" label="A">Tab body.</Tab></Tabs>
`));
    expect(new Set(components(document))).toEqual(new Set([
      "Note", "Citation", "CrossLink", "Mermaid", "CodeEmbed",
      "Screenshot", "ScreenshotAnnotation", "StepList", "Step", "Tabs", "Tab",
    ]));
  });

  it.each([
    ["imports", "import x from 'evil'\n\n# Hi"],
    ["exports", "export const x = 1\n\n# Hi"],
    ["free expressions", "{globalThis.compromised = true}"],
    ["event handlers", '<Note type="info" onClick={() => alert(1)}>x</Note>'],
    ["spread props", "<Note {...dangerous}>x</Note>"],
    ["raw HTML", '<script>alert("x")</script>'],
    ["unsupported components", "<iframe src=\"https://example.test\" />"],
    ["template interpolation", "<Mermaid chart={`A ${globalThis.x}`} />"],
  ])("rejects %s", (_label, body) => {
    expect(() => parseSafeHostedMdx(page(body))).toThrow();
  });

  it("rejects script URLs without invoking them", () => {
    expect(() => parseSafeHostedMdx(page("[click](javascript:alert(1))"))).toThrow(/Unsafe link/);
    expect((globalThis as { compromised?: boolean }).compromised).toBeUndefined();
  });
});
