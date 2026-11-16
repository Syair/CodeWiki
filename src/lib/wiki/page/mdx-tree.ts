/**
 * The parts of an MDX syntax tree the Page compile's rules read
 * (`compile-core.tsx`, `state-chart-gate.ts`): a JSX element, its attributes,
 * and the syntax tree MDX attaches to each expression.
 */

type Expression = { data?: { estree?: unknown } };

export type MdxAttribute = Expression & {
  type?: string;
  name?: unknown;
  value?: unknown;
};

export type MdxTreeNode = Expression & {
  type?: string;
  name?: unknown;
  value?: unknown;
  attributes?: MdxAttribute[];
  children?: MdxTreeNode[];
  position?: { start?: { line?: number } };
};

export function isJsxElement(node: MdxTreeNode): boolean {
  return node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement";
}

/**
 * The syntax tree of every expression `node` itself holds: its own, each
 * spread attribute's, and each attribute value's.
 */
export function expressionsOf(node: MdxTreeNode): unknown[] {
  return [
    node.data?.estree,
    ...(node.attributes ?? []).flatMap((attribute) => [
      attribute.data?.estree,
      (attribute.value as Expression | null | undefined)?.data?.estree,
    ]),
  ];
}

/** Whether any node of an expression's syntax tree satisfies `test`. */
export function someSyntax(
  syntax: unknown,
  test: (node: Record<string, unknown>) => boolean,
): boolean {
  if (Array.isArray(syntax)) return syntax.some((item) => someSyntax(item, test));
  if (typeof syntax !== "object" || syntax === null) return false;
  const node = syntax as Record<string, unknown>;
  return test(node) || Object.values(node).some((value) => someSyntax(value, test));
}
