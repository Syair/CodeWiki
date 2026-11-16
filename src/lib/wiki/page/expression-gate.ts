/**
 * The expression gate: every expression a parsed Page body holds is read as
 * literal data before the Page is turned into code, and none is evaluated.
 *
 * MDX turns `prop={…}` into JavaScript that runs when the Page renders, on a
 * read and on every write that checks renderability. A Page is prose plus the
 * component vocabulary, and no component takes a computed value, so the gate
 * reads each expression's syntax tree with `readStaticData` and refuses one
 * that is anything but data. It names no forbidden construct: what the reader
 * does not list is refused, including syntax it has never heard of.
 *
 * An expression that is accepted is replaced by syntax built from the value
 * that was read, so the code generated for a Page comes from data this file
 * wrote and never from the syntax the Page's author wrote. Whatever else in
 * the tree still carries a syntax tree after that is refused, so a place for
 * an expression that this file does not know about is closed too.
 *
 * It works on the MDX syntax tree, as `state-chart-gate.ts` does and for the
 * same reason: only the tree says what is an expression.
 */

import { isJsxElement, type MdxAttribute, type MdxTreeNode } from "./mdx-tree";
import { readStaticData, type StaticData } from "./static-data";

const FORM =
  'Write an attribute as a quoted string, or as literal data in braces such as lines={[12, 40]}, number={1} or chart={`…`}.';

type Syntax = { type: string; [field: string]: unknown };

function syntaxOf(value: StaticData): Syntax {
  if (Array.isArray(value)) {
    return { type: "ArrayExpression", elements: value.map(syntaxOf) };
  }
  if (typeof value === "object" && value !== null) {
    return {
      type: "ObjectExpression",
      properties: Object.keys(value).map((key) => ({
        type: "Property",
        kind: "init",
        method: false,
        shorthand: false,
        computed: false,
        // A string key, so that no key is ever written as a name.
        key: { type: "Literal", value: key },
        value: syntaxOf(value[key]),
      })),
    };
  }
  return { type: "Literal", value };
}

/** The syntax tree of one expression that evaluates to `value` and does nothing else. */
function programOf(value: StaticData): Syntax {
  return {
    type: "Program",
    sourceType: "module",
    body: [{ type: "ExpressionStatement", expression: syntaxOf(value) }],
    comments: [],
  };
}

function at(node: MdxTreeNode): string {
  const line = node.position?.start?.line;
  return line ? ` (line ${line})` : "";
}

function elementLabel(node: MdxTreeNode): string {
  return `<${typeof node.name === "string" ? node.name : ""}>`;
}

/**
 * Read every expression in `tree` as literal data, in place. Throws unless
 * all are; one error names every refusal by component, attribute and line.
 *
 * In the Page compile it runs after the State chart gate, which reads `model`
 * itself and leaves no expression behind.
 */
export function readExpressionsAsData(tree: MdxTreeNode): void {
  const errors: string[] = [];
  // The syntax trees this pass built. Any other one left in the tree is code
  // the Page's author wrote.
  const built = new WeakSet<object>();

  const replace = (holder: { value?: unknown; data?: { estree?: unknown } }, value: StaticData): void => {
    const program = programOf(value);
    built.add(program);
    holder.data = { estree: program };
    holder.value = JSON.stringify(value);
  };

  const readAttribute = (element: MdxTreeNode, attribute: MdxAttribute): void => {
    const owner = `${elementLabel(element)}${at(element)}`;
    if (attribute.type !== "mdxJsxAttribute" || typeof attribute.name !== "string") {
      errors.push(`${owner}: a spread attribute is an expression, which is not literal data. ${FORM}`);
      return;
    }
    const value = attribute.value;
    // No value (`<Tab open>`) and a quoted string are not expressions.
    if (value === null || value === undefined || typeof value === "string") return;
    const expression = value as MdxTreeNode;
    if (expression.type !== "mdxJsxAttributeValueExpression") {
      errors.push(`${owner}: \`${attribute.name}\` is neither a quoted string nor literal data in braces. ${FORM}`);
      return;
    }
    const data = readStaticData(expression.data?.estree, attribute.name);
    if (!data.ok) {
      errors.push(`${owner}: ${data.error} ${FORM}`);
      return;
    }
    replace(expression, data.value);
  };

  const visit = (node: MdxTreeNode, parent?: MdxTreeNode): void => {
    if (node.type === "mdxjsEsm") {
      errors.push(
        `An import or export statement${at(node)} is code, which a Page does not hold. ` +
          "Start the line with other words, or put the statement in a code fence.",
      );
      return;
    }
    if (node.type === "mdxFlowExpression" || node.type === "mdxTextExpression") {
      // The one expression a Page may hold between tags: the source a
      // <CodeEmbed> shows, written as a string so that MDX leaves it alone.
      if (!parent || !isJsxElement(parent) || parent.name !== "CodeEmbed") {
        errors.push(
          `An expression in braces${at(node)} is code, which a Page does not hold. ` +
            "Use inline code or HTML entities such as &#123;n&#125; for literal braces.",
        );
        return;
      }
      const owner = `<CodeEmbed>${at(node)}`;
      const data = readStaticData(node.data?.estree, "The content in braces");
      if (!data.ok) errors.push(`${owner}: ${data.error} Write the source as {\`…\`}.`);
      else if (typeof data.value !== "string") {
        errors.push(`${owner}: The content in braces is not a string. Write the source as {\`…\`}.`);
      } else replace(node, data.value);
      return;
    }
    if (isJsxElement(node)) {
      for (const attribute of node.attributes ?? []) readAttribute(node, attribute);
    }
    for (const child of node.children ?? []) visit(child, node);
  };
  visit(tree);

  if (errors.length === 0) refuseUnreadSyntax(tree, built, errors);
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

/**
 * Refuse a syntax tree anywhere in `tree` that the gate did not build. The
 * walk follows every field of every node, not only the ones the gate reads,
 * so it holds for a node kind or a field added to MDX after this was written.
 */
function refuseUnreadSyntax(tree: MdxTreeNode, built: WeakSet<object>, errors: string[]): void {
  const visit = (value: unknown, line: number | undefined): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, line);
      return;
    }
    if (typeof value !== "object" || value === null || built.has(value)) return;
    const node = value as MdxTreeNode & Record<string, unknown>;
    const here = node.position?.start?.line ?? line;
    const syntax = node.data?.estree;
    if (syntax !== undefined && syntax !== null && !built.has(syntax as object)) {
      errors.push(
        `Page content holds an expression${here ? ` (line ${here})` : ""} that was not read as literal data` +
          `${typeof node.type === "string" ? ` (${node.type})` : ""}. ${FORM}`,
      );
      return;
    }
    for (const [field, child] of Object.entries(node)) {
      if (field !== "position") visit(child, here);
    }
  };
  visit(tree, undefined);
}
