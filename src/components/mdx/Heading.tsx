import { Children, isValidElement, type ReactNode } from "react";
import { headingSlug } from "@/lib/wiki/render/heading-anchor";

/** The visible text of rendered children, for deriving a heading's id. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return Children.toArray(node.props.children).map(textOf).join("");
  }
  return "";
}

/**
 * `##` headings, with an id.
 *
 * This is the only base-element override in the vocabulary map, and it is here
 * so that a heading can be *addressed*: the "On this page" rail is now real
 * anchors rather than buttons that scroll (AUD-011), and a page's section can be
 * linked to from outside. Server-rendered, so arriving at `/wiki/page#section`
 * scrolls without waiting for JavaScript.
 *
 * The id comes from the rendered text, and the rail derives the same id from the
 * markdown source — see `heading-anchor.ts` for why those agree.
 */
export function H2({ children, ...rest }: { children?: ReactNode }) {
  return (
    <h2 id={headingSlug(textOf(children))} {...rest}>
      {children}
    </h2>
  );
}
