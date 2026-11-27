import { compileMDX } from "next-mdx-remote/rsc";
import remarkGfm from "remark-gfm";
import type { ReactNode } from "react";
import { readExpressionsAsData } from "./expression-gate";
import { bodyAfterFrontmatter, requoteFrontmatter } from "./frontmatter";
import { expressionsOf, isJsxElement, someSyntax, type MdxTreeNode } from "./mdx-tree";
import { FrontmatterSchema, type Frontmatter } from "./schema";
import type { StateChartModel } from "./state-chart";
import { chartElements, readStateCharts } from "./state-chart-gate";

/**
 * A Page is prose plus the locked component vocabulary, not an arbitrary JS
 * module. A component attribute in braces is literal data (a Mermaid
 * template, a Citation line array, a Step number), which the expression gate
 * reads without evaluating it (`expression-gate.ts`). A bare expression in
 * prose is almost always an unescaped literal such as `{n}`, so it is refused
 * here with the way to write a brace.
 */
function rejectBareMdxExpressions() {
  return (tree: MdxTreeNode): void => {
    const visit = (node: MdxTreeNode, parent?: MdxTreeNode): void => {
      const isExpression =
        node.type === "mdxTextExpression" ||
        node.type === "mdxFlowExpression";
      const isCodeEmbedChild =
        parent !== undefined && isJsxElement(parent) && parent.name === "CodeEmbed";

      if (isExpression && !isCodeEmbedChild) {
        const expression =
          typeof node.value === "string" ? `{${node.value}}` : "an expression";
        const line = node.position?.start?.line;
        throw new Error(
          `Bare JavaScript expressions are not allowed in page content${line ? ` (line ${line})` : ""}: ${expression}. ` +
            "Use inline code or HTML entities such as &#123;n&#125; for literal braces.",
        );
      }
      for (const child of node.children ?? []) visit(child, node);
    };
    visit(tree);
  };
}

/**
 * A component is named by a plain name of the vocabulary. A property access
 * such as `<props.components.Note>` names whatever the compiled Page has in
 * scope instead, which no rule about a component would recognise as one.
 */
function rejectMemberComponentNames() {
  return (tree: MdxTreeNode): void => {
    const refuse = (name: string, node: MdxTreeNode): never => {
      const line = node.position?.start?.line;
      throw new Error(
        `${name} is not a component name${line ? ` (line ${line})` : ""}: ` +
          "a component is written by its plain name, never as a property access.",
      );
    };
    const visit = (node: MdxTreeNode): void => {
      if (isJsxElement(node) && typeof node.name === "string" && node.name.includes(".")) {
        refuse(`<${node.name}>`, node);
      }
      const inExpression = expressionsOf(node).some((syntax) =>
        someSyntax(syntax, (part) => part.type === "JSXMemberExpression"),
      );
      if (inExpression) refuse("A property access inside an expression", node);
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

/** The map form of MDX's components: only a map has a `StateChart` to bind. */
type MdxComponentMap = Exclude<
  NonNullable<Parameters<typeof compileMDX>[0]["components"]>,
  (...args: never[]) => unknown
>;

/**
 * `StateChart` as one compile binds it: it renders a model this compile's
 * gate read, named by its chart id, and nothing else. The tree reaches it
 * only as `<StateChart chart="id" />`, the form the gate leaves behind, so a
 * call with any other props did not come from the tree and is refused. No
 * Page expression runs to make one (`expression-gate.ts`); this holds if one
 * ever does.
 *
 * `render` is called, never returned as an element: an element would carry
 * the renderer as its `type`, which code that got hold of the element could
 * call with a model of its own.
 */
function bindStateChart(render: unknown, charts: ReadonlyMap<string, StateChartModel>) {
  return function StateChart(props: unknown): ReactNode {
    const entries = typeof props === "object" && props !== null ? Object.entries(props) : [];
    const [name, id] = entries.length === 1 ? entries[0] : [];
    const model = name === "chart" && typeof id === "string" ? charts.get(id) : undefined;
    if (model === undefined || typeof render !== "function") {
      throw new Error(
        "<StateChart>: it was called from an expression, with a model the Page compile did not read as static data. " +
          "Write it as <StateChart model={{ version: 1, … }} /> on lines of its own.",
      );
    }
    return (render as (props: { model: StateChartModel }) => ReactNode)({ model });
  };
}

export type CompiledPage = {
  content: ReactNode;
  frontmatter: Frontmatter;
  /** The State charts the Page holds, in body order, as the gate read them. */
  stateCharts: readonly StateChartModel[];
};

/** Compile with a caller-provided vocabulary so headless validation can use
 * lightweight stubs while the reader supplies the real UI components. Each
 * component's own prop type is the caller's to check (`MDX_COMPONENTS`): MDX
 * passes whatever the file authored. `StateChart` is the exception. The
 * caller's renderer is bound to the models this compile read
 * ({@link bindStateChart}) and is always passed one of them. */
export async function compilePageWithComponents(
  source: string,
  components: MdxComponentMap,
): Promise<CompiledPage> {
  const charts = new Map<string, StateChartModel>();
  const { content, frontmatter } = await compileMDX<Record<string, unknown>>({
    // Its own YAML parse reads the frontmatter, so it is requoted first as
    // every other read requotes it: a sha YAML would take for a number must
    // reach the schema as the string it is, here as on get_page and drift.
    source: requoteFrontmatter(source),
    components: { ...components, StateChart: bindStateChart(components.StateChart, charts) },
    options: {
      parseFrontmatter: true,
      // `blockJS` deletes every expression, the literal ones a component
      // needs included (`number={1}`, `chart={`…`}`), so it stays off and the
      // expression gate below is what keeps code out. `blockDangerousJS`
      // matches names, which a computed name gets past; it is left on as a
      // second check and is not what the compile relies on.
      blockJS: false,
      blockDangerousJS: true,
      mdxOptions: {
        remarkPlugins: [
          remarkGfm,
          rejectBareMdxExpressions,
          rejectMemberComponentNames,
          // The two gates sit here because this is the one compile the
          // reader, renderability and format health all go through, and a
          // remark plugin sees the parsed tree before any code is generated
          // from it: a chart or an expression a gate refuses is never turned
          // into code, and what a gate accepts is data it read.
          () => (tree: MdxTreeNode) => {
            for (const model of readStateCharts(tree, source)) charts.set(model.id, model);
          },
          // Last of the passes that change the tree, so that it reads the
          // tree as it will be compiled.
          () => readExpressionsAsData,
        ],
      },
    },
  });

  const parsed = FrontmatterSchema.safeParse(frontmatter);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid page frontmatter — ${issues}`);
  }

  return { content, frontmatter: parsed.data, stateCharts: [...charts.values()] };
}

/**
 * The State chart gate alone, over a Page's bytes: the charts it holds, or
 * what the gate refuses about them.
 *
 * For a write that does not run the whole renderability gate, because it may
 * act on a Page that is Malformed for another reason (a Reference repair, a
 * move in the forest). Such a write still may not put a chart on disk that
 * the gate refuses. The compile stops as soon as the gate has read the tree,
 * so nothing is generated from the Page and no other rule is applied.
 *
 * A body MDX cannot parse has no tree to read a chart from and renders
 * nothing, so it holds none.
 */
export async function readPageStateCharts(
  source: string,
): Promise<{ ok: true; charts: readonly StateChartModel[] } | { ok: false; errors: string[] }> {
  // A chart element is spelled with its name, which JSX cannot escape.
  if (!source.includes("StateChart")) return { ok: true, charts: [] };
  // What the gate said, kept here and not read off the error the compile
  // rejects with: the compile wraps what a plugin throws.
  const gate: { charts?: readonly StateChartModel[]; refusal?: string } = {};
  try {
    await compileMDX({
      source: requoteFrontmatter(source),
      components: {},
      options: {
        parseFrontmatter: true,
        blockJS: false,
        blockDangerousJS: true,
        mdxOptions: {
          remarkPlugins: [
            remarkGfm,
            () => (tree: MdxTreeNode) => {
              try {
                gate.charts = readStateCharts(tree, source);
              } catch (error) {
                gate.refusal = error instanceof Error ? error.message : String(error);
              }
              throw new Error("The State chart gate has read the Page.");
            },
          ],
        },
      },
    });
  } catch {
    // Either the stop above, or MDX could not parse the body.
  }
  if (gate.refusal !== undefined) return { ok: false, errors: gate.refusal.split("\n") };
  return { ok: true, charts: gate.charts ?? [] };
}

/** One State chart of a Page body, and the exact text it is written as there. */
export type LocatedStateChart = { model: StateChartModel; text: string };

/**
 * The State charts a Page holds, each with the exact text of its element in
 * the body, in body order. For a change that moves a chart to another Page
 * as it was written, such as a Consolidation merge: the text is cut at the
 * offsets the MDX tree gives the element, never found by a scan of the body,
 * since a chart's own strings may hold anything a scan would look for.
 *
 * The models are the gate's, judged against the References of `source`; a
 * chart the gate refuses fails the whole read, as it fails a write.
 */
export async function locatePageStateCharts(
  source: string,
): Promise<{ ok: true; charts: readonly LocatedStateChart[] } | { ok: false; errors: string[] }> {
  if (!source.includes("StateChart")) return { ok: true, charts: [] };
  const body = bodyAfterFrontmatter(source);
  const read: { spans?: { start: number; end: number }[]; charts?: readonly StateChartModel[]; refusal?: string } = {};
  try {
    await compileMDX({
      source: body,
      components: {},
      options: {
        parseFrontmatter: false,
        blockJS: false,
        blockDangerousJS: true,
        mdxOptions: {
          remarkPlugins: [
            remarkGfm,
            () => (tree: MdxTreeNode) => {
              read.spans = chartElements(tree).map((element) => {
                const position = (element as { position?: { start?: { offset?: number }; end?: { offset?: number } } })
                  .position;
                return { start: position?.start?.offset ?? -1, end: position?.end?.offset ?? -1 };
              });
              try {
                read.charts = readStateCharts(tree, source);
              } catch (error) {
                read.refusal = error instanceof Error ? error.message : String(error);
              }
              throw new Error("The State chart gate has read the Page.");
            },
          ],
        },
      },
    });
  } catch {
    // Either the stop above, or MDX could not parse the body.
  }
  if (read.refusal !== undefined) return { ok: false, errors: read.refusal.split("\n") };
  const charts = read.charts ?? [];
  const spans = read.spans ?? [];
  if (spans.length !== charts.length || spans.some(({ start, end }) => start < 0 || end <= start)) {
    return { ok: false, errors: ["The State charts of this Page could not be located in its body."] };
  }
  return { ok: true, charts: charts.map((model, index) => ({ model, text: body.slice(spans[index]!.start, spans[index]!.end) })) };
}
