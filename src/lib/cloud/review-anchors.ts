import { parseSafeHostedMdx, type SafeNode, type SafeValue } from "./safe-mdx";

export type ReviewAnchor = {
  type: "page" | "heading" | "citation";
  key: string;
  label: string;
};

function nodeText(node: SafeNode): string {
  if (node.value) return node.value;
  return (node.children ?? []).map(nodeText).join("");
}

function stringProp(props: Record<string, SafeValue>, name: string): string | null {
  const value = props[name];
  return typeof value === "string" ? value : null;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function reviewAnchors(mdx: string, pageTitle: string): ReviewAnchor[] {
  const result: ReviewAnchor[] = [{ type: "page", key: "page", label: pageTitle }];
  const seen = new Set(["page:page"]);
  const visit = (node: SafeNode) => {
    let anchor: ReviewAnchor | null = null;
    if (node.type === "heading") {
      const label = nodeText(node).trim();
      if (label) anchor = { type: "heading", key: slug(label), label };
    } else if (node.type === "component" && node.name === "Citation") {
      const props = node.props ?? {};
      const path = stringProp(props, "path") ?? "unknown source";
      const symbol = stringProp(props, "symbol");
      const lines = props.lines;
      const suffix = symbol
        ? `#${symbol}`
        : Array.isArray(lines)
          ? `:${lines.join("-")}`
          : "";
      anchor = { type: "citation", key: `${path}${suffix}`, label: `${path}${suffix}` };
    }
    if (anchor && !seen.has(`${anchor.type}:${anchor.key}`)) {
      seen.add(`${anchor.type}:${anchor.key}`);
      result.push(anchor);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(parseSafeHostedMdx(mdx));
  return result;
}
