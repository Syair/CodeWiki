/**
 * The State chart gate: every `<StateChart>` in a parsed Page body is read as
 * static data and judged before the Page is turned into code.
 *
 * It works on the MDX syntax tree, never on the body's text. The tag scanners
 * (`jsx-tags.ts`) stop at the first `>`, which a chart's own strings may hold,
 * and only the tree says which attribute is an expression.
 */

import { bodyAfterFrontmatter } from "./frontmatter";
import { deriveReferences } from "./citation-references";
import { referenceUnitKey } from "./schema";
import { readStateChart } from "./state-chart";
import { readStaticData } from "./static-data";

type Expression = { data?: { estree?: unknown } };

type MdxAttribute = Expression & {
  type?: string;
  name?: unknown;
  value?: unknown;
};

export type MdxTreeNode = Expression & {
  type?: string;
  name?: unknown;
  attributes?: MdxAttribute[];
  children?: MdxTreeNode[];
};

const FORM = "Write it as <StateChart model={{ version: 1, … }} /> on lines of its own.";

function isChartElement(node: MdxTreeNode): boolean {
  const isElement = node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement";
  return isElement && node.name === "StateChart";
}

function chartElements(tree: MdxTreeNode): MdxTreeNode[] {
  const found: MdxTreeNode[] = [];
  const visit = (node: MdxTreeNode): void => {
    if (isChartElement(node)) found.push(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return found;
}

function namesChart(syntax: unknown): boolean {
  if (Array.isArray(syntax)) return syntax.some(namesChart);
  if (typeof syntax !== "object" || syntax === null) return false;
  const node = syntax as Record<string, unknown>;
  if (node.type === "JSXIdentifier" && node.name === "StateChart") return true;
  return Object.values(node).some(namesChart);
}

/**
 * Whether a `<StateChart>` is written as JSX inside an expression, such as
 * another component's attribute. There it is part of that expression's code
 * and no element of the tree, so the gate could not read its model; the
 * reader would still render it.
 */
function chartInsideExpression(tree: MdxTreeNode): boolean {
  const visit = (node: MdxTreeNode): boolean => {
    if (namesChart(node.data?.estree)) return true;
    const attributes = isChartElement(node) ? [] : (node.attributes ?? []);
    const inAttribute = attributes.some(
      (attribute) =>
        namesChart(attribute.data?.estree) ||
        namesChart((attribute.value as Expression | null | undefined)?.data?.estree),
    );
    return inAttribute || (node.children ?? []).some(visit);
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

type ChartVerdict = { id: string | null; errors: string[] };

function judgeChart(node: MdxTreeNode, referenceKeys: ReadonlySet<string>): ChartVerdict {
  if (node.type !== "mdxJsxFlowElement") {
    return { id: null, errors: [`it sits inside a line of text. ${FORM}`] };
  }
  if ((node.children ?? []).length > 0) {
    return { id: null, errors: [`it takes no content between its tags. ${FORM}`] };
  }
  // Exactly one attribute is accepted, so every attribute that will run has
  // been read: a second `model`, which JSX lets win, or a spread, would
  // otherwise execute unread beside a valid first one.
  const [model, ...rest] = node.attributes ?? [];
  if (!model || rest.length > 0 || model.type !== "mdxJsxAttribute" || model.name !== "model") {
    return { id: null, errors: [`it takes exactly one attribute, \`model\`, and no spread. ${FORM}`] };
  }
  const expression = model.value as { type?: string; data?: { estree?: unknown } } | null;
  if (expression?.type !== "mdxJsxAttributeValueExpression") {
    return { id: null, errors: [`\`model\` must be an object literal in braces. ${FORM}`] };
  }
  const data = readStaticData(expression.data?.estree, "model");
  if (!data.ok) return { id: null, errors: [data.error] };

  const value = data.value;
  const id =
    typeof value === "object" && value !== null && !Array.isArray(value) && typeof value.id === "string"
      ? value.id
      : null;
  const chart = readStateChart(value, referenceKeys);
  return { id, errors: chart.ok ? [] : chart.errors };
}

/**
 * Throw unless every State chart in `tree` is valid static data for the Page
 * whose full source is `source`. One error names every problem, each under
 * the chart it belongs to.
 */
export function assertStateCharts(tree: MdxTreeNode, source: string): void {
  if (chartInsideExpression(tree)) {
    throw new Error(`<StateChart>: it sits inside an expression, where it cannot be read as static data. ${FORM}`);
  }
  const elements = chartElements(tree);
  if (elements.length === 0) return;

  const referenceKeys = referenceKeysOf(source);
  const seen = new Set<string>();
  const errors: string[] = [];
  elements.forEach((element, index) => {
    const verdict = judgeChart(element, referenceKeys);
    const label =
      verdict.id === null ? `<StateChart> #${index + 1}` : `<StateChart "${verdict.id}">`;
    errors.push(...verdict.errors.map((error) => `${label}: ${error}`));
    if (verdict.id === null) return;
    // The owner Page's id plus the chart id is the chart's identity.
    if (seen.has(verdict.id)) {
      errors.push(`${label}: another State chart on this Page already has this id.`);
    }
    seen.add(verdict.id);
  });
  if (errors.length > 0) throw new Error(errors.join("\n"));
}
