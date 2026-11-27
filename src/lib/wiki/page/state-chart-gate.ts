/**
 * The State chart gate: every `<StateChart>` in a parsed Page body is read as
 * static data and judged before the Page is turned into code, and the element
 * is then rewritten to name its chart by id alone. The model the gate read is
 * the only one the compile can render (`compile-core.tsx`), and no expression
 * of a chart is left in the tree to run.
 *
 * It works on the MDX syntax tree, never on the body's text. The tag scanners
 * (`jsx-tags.ts`) stop at the first `>`, which a chart's own strings may hold,
 * and only the tree says which attribute is an expression.
 */

import { bodyAfterFrontmatter } from "./frontmatter";
import { deriveReferences } from "./citation-references";
import { expressionsOf, isJsxElement, someSyntax, type MdxTreeNode } from "./mdx-tree";
import { referenceUnitKey } from "./schema";
import { readStateChart, type StateChartModel } from "./state-chart";
import { readStaticData } from "./static-data";

const FORM = "Write it as <StateChart model={{ version: 1, … }} /> on lines of its own.";

function isChartElement(node: MdxTreeNode): boolean {
  return isJsxElement(node) && node.name === "StateChart";
}

/** Every `<StateChart>` element of `tree`, in body order. */
export function chartElements(tree: MdxTreeNode): MdxTreeNode[] {
  const found: MdxTreeNode[] = [];
  const visit = (node: MdxTreeNode): void => {
    if (isChartElement(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return found;
}

/**
 * Whether a `<StateChart>` is written as JSX inside an expression, such as
 * another component's attribute. There it is part of that expression's code
 * and no element of the tree, so the gate could not read its model.
 */
function chartInsideExpression(tree: MdxTreeNode): boolean {
  const namesChart = (part: Record<string, unknown>) =>
    part.type === "JSXIdentifier" && part.name === "StateChart";
  const visit = (node: MdxTreeNode): boolean => {
    // A chart element's own attribute is its model, which `judgeChart` reads.
    const expressions = isChartElement(node) ? [node.data?.estree] : expressionsOf(node);
    return (
      expressions.some((syntax) => someSyntax(syntax, namesChart)) ||
      (node.children ?? []).some(visit)
    );
  };
  return visit(tree);
}

/**
 * The keys a transition may name as evidence: the Page's References, derived
 * from its visible Citations by the derivation a write stamps `references:`
 * from, so a chart's evidence is always a Reference the Page tracks.
 */
function referenceKeysOf(source: string): ReadonlySet<string> {
  const { references } = deriveReferences(bodyAfterFrontmatter(source));
  return new Set(references.map(referenceUnitKey));
}

type ChartVerdict =
  | { ok: true; model: StateChartModel }
  | { ok: false; id: string | null; errors: string[] };

function judgeChart(node: MdxTreeNode, referenceKeys: ReadonlySet<string>): ChartVerdict {
  const refused = (error: string): ChartVerdict => ({ ok: false, id: null, errors: [error] });
  if (node.type !== "mdxJsxFlowElement") {
    return refused(`it sits inside a line of text. ${FORM}`);
  }
  if ((node.children ?? []).length > 0) {
    return refused(`it takes no content between its tags. ${FORM}`);
  }
  // Exactly one attribute is accepted, so every attribute has been read: a
  // second `model`, which JSX lets win, or a spread, would otherwise sit
  // unread beside a valid first one.
  const [model, ...rest] = node.attributes ?? [];
  if (!model || rest.length > 0 || model.type !== "mdxJsxAttribute" || model.name !== "model") {
    return refused(`it takes exactly one attribute, \`model\`, and no spread. ${FORM}`);
  }
  const expression = model.value as { type?: string; data?: { estree?: unknown } } | null;
  if (expression?.type !== "mdxJsxAttributeValueExpression") {
    return refused(`\`model\` must be an object literal in braces. ${FORM}`);
  }
  const data = readStaticData(expression.data?.estree, "model");
  if (!data.ok) return refused(data.error);

  const value = data.value;
  const chart = readStateChart(value, referenceKeys);
  if (chart.ok) return chart;
  const id =
    typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.id === "string"
      ? value.id
      : null;
  return { ok: false, id, errors: chart.errors };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/**
 * Read every State chart in `tree` as static data of the Page whose full
 * source is `source`, and return the models in body order. Throws unless all
 * are valid; one error names every problem, each under the chart it belongs
 * to.
 *
 * Each chart element is left as `<StateChart chart="its-id" />`: the model
 * expression is gone from the tree, so none of it becomes code, and the id is
 * the key the compile renders the returned model under. That form is
 * internal. An author who writes it is refused like any chart with no `model`.
 *
 * The models are frozen. A renderer may hand a part of one to code a Page
 * expression can reach, and the model that was judged must stay the model
 * that renders.
 */
export function readStateCharts(tree: MdxTreeNode, source: string): StateChartModel[] {
  if (chartInsideExpression(tree)) {
    throw new Error(`<StateChart>: it sits inside an expression, where it cannot be read as static data. ${FORM}`);
  }
  const elements = chartElements(tree);
  if (elements.length === 0) return [];

  const referenceKeys = referenceKeysOf(source);
  const models: StateChartModel[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  elements.forEach((element, index) => {
    const verdict = judgeChart(element, referenceKeys);
    const id = verdict.ok ? verdict.model.id : verdict.id;
    const label = id === null ? `<StateChart> #${index + 1}` : `<StateChart "${id}">`;
    if (!verdict.ok) errors.push(...verdict.errors.map((error) => `${label}: ${error}`));
    if (id === null) return;
    // The owner Page's id plus the chart id is the chart's identity.
    if (seen.has(id)) {
      errors.push(`${label}: another State chart on this Page already has this id.`);
    }
    seen.add(id);
    if (verdict.ok) {
      models.push(deepFreeze(verdict.model));
      element.attributes = [{ type: "mdxJsxAttribute", name: "chart", value: id }];
    }
  });
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return models;
}
