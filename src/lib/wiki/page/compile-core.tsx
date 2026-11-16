import { compileMDX } from "next-mdx-remote/rsc";
import remarkGfm from "remark-gfm";
import type { ReactNode } from "react";
import { requoteFrontmatter } from "./frontmatter";
import { expressionsOf, isJsxElement, someSyntax, type MdxTreeNode } from "./mdx-tree";
import { FrontmatterSchema, type Frontmatter } from "./schema";
import type { StateChartModel } from "./state-chart";
import { readStateCharts } from "./state-chart-gate";

/**
 * A Page is prose plus the locked component vocabulary, not an arbitrary JS
 * module. Expression-valued component attributes remain supported (Mermaid
 * templates, Citation line arrays, Screenshot annotations) and run when the
 * Page renders; `<StateChart>` alone has its attribute read as static data
 * and taken out of the tree (`state-chart-gate.ts`). A bare expression in
 * prose is almost always an unescaped literal such as `{n}`. It otherwise
 * compiles successfully and throws only when React renders it.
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
 * call with any other props comes from a Page expression (which has `props`,
 * and so every component, in scope) and is refused.
 *
 * `render` is called, never returned as an element: an element would carry
 * the renderer as its `type`, which a Page expression could then call with a
 * model of its own.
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
      blockJS: false,
      blockDangerousJS: true,
      mdxOptions: {
        remarkPlugins: [
          remarkGfm,
          rejectBareMdxExpressions,
          rejectMemberComponentNames,
          // The State chart gate sits here because this is the one compile
          // the reader, renderability and format health all go through, and a
          // remark plugin sees the parsed tree before any code is generated
          // from it: a chart it refuses has no expression left to run, and a
          // chart it accepts has none either.
          () => (tree: MdxTreeNode) => {
            for (const model of readStateCharts(tree, source)) charts.set(model.id, model);
          },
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
