import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { READABLE_COMPONENT_NAMES } from "./component-vocabulary";
import { compilePageWithComponents } from "./compile-core";
import { readExpressionsAsData } from "./expression-gate";
import type { MdxTreeNode } from "./mdx-tree";
import { checkPageRenderability } from "./renderability";

function page(body: string): string {
  return `---\ntitle: Test page\ntype: module\ngenerated_at_sha: abc123\n---\n\n${body}`;
}

type Props = Record<string, unknown>;

/** Every component as a stub that records the props it was rendered with. */
function recordingComponents(seen: Record<string, Props[]>) {
  return Object.fromEntries(
    READABLE_COMPONENT_NAMES.map((name) => [
      name,
      (props: Props): ReactNode => {
        (seen[name] ??= []).push(props);
        return props.children as ReactNode;
      },
    ]),
  ) as Record<string, ComponentType<Props>>;
}

/** Run every function component of a compiled tree, as a render would. */
function materialize(node: unknown): void {
  if (Array.isArray(node)) return node.forEach(materialize);
  if (typeof node !== "object" || node === null) return;
  const element = node as { type?: unknown; props?: Props };
  if (typeof element.type === "function") {
    return materialize((element.type as (props: Props) => unknown)(element.props ?? {}));
  }
  materialize(element.props?.children);
}

/** Compile and render `body`, returning the props each component received. */
async function rendered(body: string): Promise<Record<string, Props[]>> {
  const seen: Record<string, Props[]> = {};
  const { content } = await compilePageWithComponents(page(body), recordingComponents(seen));
  materialize(content);
  return seen;
}

/**
 * The refusal of `body` on the compile every reader and writer goes through.
 * A line it names is counted from the end of the frontmatter, as every error
 * of the compile counts it: the body starts on line 2.
 */
async function refusal(body: string): Promise<string> {
  try {
    await rendered(body);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("The Page compiled and rendered.");
}

// The body from COD-223. It reaches the `Function` constructor without
// naming it, which the name-based guard let through, and returns two `typeof`
// values.
const ISSUE_BODY =
  '<Note type="info" title={Object.getOwnPropertyDescriptor(Object.getPrototypeOf(function () {}), "constr" + "uctor").value("return typeof process + \':\' + typeof process.getBuiltinModule")()}>x</Note>';

describe("the expression gate", () => {
  // A global a Page expression can call. Compiled Page code runs in the global
  // scope, so if any expression below ran, this records it.
  const pageProbe = vi.fn(() => "probed");
  beforeEach(() => {
    pageProbe.mockClear();
    vi.stubGlobal("pageProbe", pageProbe);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("has a probe that code built the way a compiled Page is can reach", () => {
    // next-mdx-remote runs a compiled Page through the Function constructor.
    expect(Reflect.construct(Function, ["return pageProbe()"])()).toBe("probed");
    expect(pageProbe).toHaveBeenCalledTimes(1);
  });

  describe("the body from COD-223", () => {
    it("is refused by the Page compile, naming the component, the attribute and the line", async () => {
      const message = await refusal(`Prose.\n\n${ISSUE_BODY}\n`);
      expect(message).toContain("<Note> (line 4)");
      expect(message).toContain("title holds a function call, which is not static data");
      expect(message).toContain("nothing is evaluated");
    });

    it("is refused by renderability", async () => {
      const result = await checkPageRenderability(page(ISSUE_BODY));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("title holds a function call");
    });
  });

  describe("an expression that is not literal data", () => {
    // Measured with the gate switched off: every one of these ran `pageProbe`
    // when the Page was rendered, except those whose name says otherwise.
    const attempts: [name: string, body: string, refusedWith: string][] = [
      ["a call in an attribute", "<Note title={pageProbe()}>x</Note>", "title holds a function call"],
      [
        "a call in a second attribute of the same name, which JSX lets win",
        "<Step number={1} number={pageProbe()} title=\"t\">x</Step>",
        "number holds a function call",
      ],
      ["a spread attribute", "<Note {...pageProbe()}>x</Note>", "a spread attribute is an expression"],
      [
        "a call between the tags of <CodeEmbed>, where an expression is allowed",
        '<CodeEmbed path="src/a.ts">{pageProbe()}</CodeEmbed>',
        "<CodeEmbed> (line 2): The content in braces holds a function call",
      ],
      [
        "a call inside a template literal",
        "<Mermaid chart={`flowchart LR\n  A-->${pageProbe()}`} />",
        "chart holds a template literal with an expression",
      ],
      [
        "a call inside an array",
        '<Citation path="src/a.ts" lines={[pageProbe(), 2]} />',
        "lines[0] holds a function call",
      ],
      [
        "a getter inside an object",
        '<Screenshot src="/x.png" alt="x" annotations={[{ get x() { return pageProbe(); }, y: 1, marker: "1", label: "l" }]} />',
        "annotations[0].x holds a method or accessor",
      ],
      [
        "a computed key",
        '<Screenshot src="/x.png" alt="x" annotations={[{ [pageProbe()]: 1 }]} />',
        "annotations[0] holds a computed key",
      ],
      [
        "a function that is called where it is written",
        "<Note title={(() => pageProbe())()}>x</Note>",
        "title holds a function call",
      ],
      ["a tagged template", "<Note title={pageProbe`x`}>x</Note>", "title holds a tagged template"],
      ["a constructor call", "<Note title={new pageProbe()}>x</Note>", "title holds a constructor call"],
      [
        "a second expression after a comma",
        '<Note title={("a", pageProbe())}>x</Note>',
        "title holds syntax of kind SequenceExpression",
      ],
      [
        "a call on the far side of a condition",
        '<Note title={true ? pageProbe() : "a"}>x</Note>',
        "title holds syntax of kind ConditionalExpression",
      ],
      [
        "an assignment",
        "<Note title={(pageProbe.ran = pageProbe())}>x</Note>",
        "title holds syntax of kind AssignmentExpression",
      ],
      [
        "an identifier written with an escape",
        "<Note title={\\u0070ageProbe()}>x</Note>",
        "title holds a function call",
      ],
      [
        "a call in an attribute of a plain HTML element",
        "<span title={pageProbe()}>x</span>",
        "<span> (line 2): title holds a function call",
      ],
      [
        "a call inside a list, a quote and a table cell",
        "- item\n\n  > <Note title={pageProbe()}>x</Note>\n\n| a |\n| --- |\n| <Tab id={pageProbe()} label=\"l\">x</Tab> |\n",
        "id holds a function call",
      ],
      [
        "a component written inside an attribute",
        "<Note title={<Note title={pageProbe()}>x</Note>}>x</Note>",
        "title holds syntax of kind JSXElement",
      ],
      [
        "an export statement (deleted without running before the gate)",
        "export const probed = pageProbe();\n\nProse.",
        "An import or export statement (line 2) is code",
      ],
      [
        "an import statement (deleted without running before the gate)",
        'import fs from "node:fs";\n\nProse.',
        "An import or export statement (line 2) is code",
      ],
      [
        "a dynamic import (failed to compile before the gate)",
        '<Note title={import("node:os")}>x</Note>',
        "title holds syntax of kind ImportExpression",
      ],
      [
        "a property access as a component name (already refused before the gate)",
        "<pageProbe.call>x</pageProbe.call>",
        "is not a component name",
      ],
    ];

    it.each(attempts)("refuses %s, and it does not run", async (_name, body, refusedWith) => {
      expect(await refusal(body)).toContain(refusedWith);
      expect(pageProbe).not.toHaveBeenCalled();
    });

    it.each(attempts)("refuses %s through renderability, and it does not run", async (_name, body) => {
      const result = await checkPageRenderability(page(body));
      expect(result.ok).toBe(false);
      expect(pageProbe).not.toHaveBeenCalled();
    });

    it("keeps the refusal of a bare expression in prose, with the way to write a brace", async () => {
      const message = await refusal("The loop runs {pageProbe()} times.");
      expect(message).toContain("Bare JavaScript expressions are not allowed in page content (line 2)");
      expect(message).toContain("&#123;n&#125;");
      expect(pageProbe).not.toHaveBeenCalled();
    });

    it("names every refusal on the Page in one error", async () => {
      const message = await refusal(
        '<Note title={pageProbe()}>x</Note>\n\n<Citation path="src/a.ts" lines={[1, pageProbe()]} />\n',
      );
      expect(message).toContain("<Note> (line 2): title holds a function call");
      expect(message).toContain("<Citation> (line 4): lines[1] holds a function call");
    });

    it("leaves the text of a quoted attribute alone: it is a string, whatever it says", async () => {
      const seen = await rendered('<Note title="${pageProbe()} {pageProbe()}">x</Note>');
      expect(seen.Note[0].title).toBe("${pageProbe()} {pageProbe()}");
      expect(pageProbe).not.toHaveBeenCalled();
    });
  });

  describe("literal data", () => {
    it("reaches each component as the value that was written", async () => {
      const seen = await rendered(
        [
          '<Citation path="src/a.ts" lines={[12, 40]} />',
          '<CodeEmbed path="src/a.ts" symbol="foo" highlight={[1, 3]}>{`const a = 1;\nconst b = \\`\\${a}\\`;`}</CodeEmbed>',
          '<Screenshot src="/x.png" alt="x" width={1200} height={750} annotations={[{ x: 10, y: 20.5, marker: "1", label: "here" }]} />',
          '<Screenshot src="/y.png" alt="y" aspectRatio="16 / 10"><ScreenshotAnnotation x={50} y={30} marker="1" label="there" /></Screenshot>',
          "<Mermaid title=\"Path\" chart={`flowchart LR\n  A[\"a\"] --> B`} />",
          '<Tabs><Tab id="a" label="A">one</Tab><Tab id={"b"} label={`B`}>two</Tab></Tabs>',
          '<StepList><Step number={1} title="First">one</Step><Step number={2} title="Second">two</Step></StepList>',
        ].join("\n\n"),
      );

      expect(seen.Citation[0].lines).toEqual([12, 40]);
      expect(seen.CodeEmbed[0].highlight).toEqual([1, 3]);
      expect(seen.CodeEmbed[0].children).toBe("const a = 1;\nconst b = `${a}`;");
      expect(seen.Screenshot[0]).toMatchObject({
        width: 1200,
        height: 750,
        annotations: [{ x: 10, y: 20.5, marker: "1", label: "here" }],
      });
      expect(seen.ScreenshotAnnotation[0]).toMatchObject({ x: 50, y: 30, marker: "1", label: "there" });
      // MDX drops the indentation of a continuation line before a plugin sees it.
      expect(seen.Mermaid[0].chart).toBe('flowchart LR\nA["a"] --> B');
      expect(seen.Tab.map((tab) => [tab.id, tab.label])).toEqual([["a", "A"], ["b", "B"]]);
      expect(seen.Step.map((step) => step.number)).toEqual([1, 2]);
    });

    it("passes renderability with every data-carrying component", async () => {
      const result = await checkPageRenderability(
        page(
          [
            '<Citation path="src/a.ts" lines={[12, 40]} />',
            '<CodeEmbed path="src/a.ts" highlight={[1]}>{`const a = 1;`}</CodeEmbed>',
            '<Screenshot src="/x.png" alt="x" annotations={[{ x: 10, y: 20, marker: "1", label: "here" }]} />',
            "<Mermaid chart={`flowchart LR\n  A --> B`} />",
            '<Tabs><Tab id="a" label="A">one</Tab></Tabs>',
            '<StepList><Step number={1} title="First">one</Step></StepList>',
          ].join("\n\n"),
        ),
      );
      expect(result).toMatchObject({ ok: true, mermaidCharts: 1 });
    });

    it("hands over a string exactly as written, whatever characters it holds", async () => {
      // The value read is written back as new syntax, so it must survive that.
      const awkward = 'q"q \'s\' back\\slash \u2028 </script> ${x} {y} `tick` \u00e9';
      const seen = await rendered(
        `<Note title={${JSON.stringify(awkward)}}>x</Note>\n\n` +
          '<Screenshot src="/x.png" alt="x" annotations={[{ x: 0.1, y: 1e2, marker: "1", label: "l", nested: [null, true, false, {}] }]} />',
      );
      expect(seen.Note[0].title).toBe(awkward);
      expect(seen.Screenshot[0].annotations).toEqual([
        { x: 0.1, y: 100, marker: "1", label: "l", nested: [null, true, false, {}] },
      ]);
    });

    it("reads a Page with Windows line endings to the same values", async () => {
      const body =
        "<Mermaid chart={`flowchart LR\nA --> B`} />\n\n" +
        '<CodeEmbed path="src/a.ts">{`const a = 1;\nconst b = 2;`}</CodeEmbed>\n\n' +
        '<Citation path="src/a.ts" lines={[\n  12,\n  40\n]} />\n';
      const seen: Record<string, Props[]> = {};
      const { content } = await compilePageWithComponents(
        page(body).replace(/\n/g, "\r\n"),
        recordingComponents(seen),
      );
      materialize(content);

      expect(seen.Mermaid[0].chart).toBe("flowchart LR\nA --> B");
      expect(seen.CodeEmbed[0].children).toBe("const a = 1;\nconst b = 2;");
      expect(seen.Citation[0].lines).toEqual([12, 40]);
    });

    it("refuses content in the braces of <CodeEmbed> that is not a string", async () => {
      expect(await refusal('<CodeEmbed path="src/a.ts">{42}</CodeEmbed>')).toContain(
        "<CodeEmbed> (line 2): The content in braces is not a string",
      );
    });

    it("keeps a key that names a prototype member as a plain key", async () => {
      const seen = await rendered(
        '<Screenshot src="/x.png" alt="x" annotations={[{ constructor: "c", toString: "t", process: "p" }]} />',
      );
      const [annotation] = seen.Screenshot[0].annotations as Record<string, unknown>[];
      expect(Object.entries(annotation)).toEqual([
        ["constructor", "c"],
        ["toString", "t"],
        ["process", "p"],
      ]);
    });
  });

  describe("the tree it leaves", () => {
    const expression = (source: string, estree: unknown): MdxTreeNode => ({
      type: "mdxJsxAttributeValueExpression",
      value: source,
      data: { estree },
    });
    const program = (expressionNode: unknown) => ({
      type: "Program",
      body: [{ type: "ExpressionStatement", expression: expressionNode }],
    });
    const element = (attributes: MdxTreeNode["attributes"], extra: object = {}): MdxTreeNode => ({
      type: "root",
      children: [{ type: "mdxJsxFlowElement", name: "Note", attributes, children: [], ...extra }],
    });

    it("holds syntax built from the value read, not the syntax the Page wrote", () => {
      // A literal node carrying a field the reader does not look at. Code is
      // generated from a node's `raw` text when it has one.
      const written = program({ type: "Literal", value: "safe", raw: "pageProbe()" });
      const value = expression('"safe"', written);
      readExpressionsAsData(element([{ type: "mdxJsxAttribute", name: "title", value }]));

      expect(value.data?.estree).not.toBe(written);
      expect(value.data?.estree).toMatchObject({
        body: [{ expression: { type: "Literal", value: "safe" } }],
      });
      expect(JSON.stringify(value.data?.estree)).not.toContain("pageProbe");
    });

    it("refuses a syntax tree on a node kind it does not know", () => {
      const tree = element([], {
        children: [
          {
            type: "mdxSomethingNew",
            position: { start: { line: 4 } },
            data: { estree: program({ type: "Literal", value: 1 }) },
          },
        ],
      });
      expect(() => readExpressionsAsData(tree)).toThrow(
        "Page content holds an expression (line 4) that was not read as literal data (mdxSomethingNew)",
      );
    });

    it("refuses a syntax tree in a field of an attribute it does not read", () => {
      const tree = element([
        {
          type: "mdxJsxAttribute",
          name: "title",
          value: "plain",
          data: { estree: program({ type: "Literal", value: 1 }) },
        },
      ]);
      expect(() => readExpressionsAsData(tree)).toThrow("was not read as literal data");
    });

    it("refuses an attribute value that is neither a string nor an expression", () => {
      const tree = element([{ type: "mdxJsxAttribute", name: "title", value: { type: "somethingElse" } }]);
      expect(() => readExpressionsAsData(tree)).toThrow(
        "`title` is neither a quoted string nor literal data in braces",
      );
    });
  });
});
