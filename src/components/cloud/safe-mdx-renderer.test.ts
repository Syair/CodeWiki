import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { RoutingMap } from "@/lib/wiki/routing-map";
import { SafeMdxRenderer } from "./safe-mdx-renderer";

const routingMap: RoutingMap = {
  version: 4,
  pages: [],
  byFile: {},
  bySymbol: {},
};

const page = (body: string) =>
  `---\nid: page-a\ntitle: A\ntype: flow\ngenerated_at_sha: abc1234\nreferences: []\n---\n\n${body}\n`;

describe("SafeMdxRenderer", () => {
  it("isolates a malformed executable Page into an actionable error panel", () => {
    const html = renderToStaticMarkup(createElement(SafeMdxRenderer, {
      mdx: page("import x from 'evil'"),
      cloudProjectId: "project-a",
      routingMap,
    }));
    expect(html).toContain("This Page cannot be rendered safely");
    expect(html).toContain("Other Pages");
  });

  it("renders allowed content without raw HTML injection", () => {
    const html = renderToStaticMarkup(createElement(SafeMdxRenderer, {
      mdx: page('<Note type="info" title="Safe">Hello</Note>'),
      cloudProjectId: "project-a",
      routingMap,
    }));
    expect(html).toContain("Safe");
    expect(html).toContain("Hello");
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });
});
