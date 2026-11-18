import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { stubAgentChoice } from "@/test/agent-choice";
import { GraphHealthSection } from "./graph-health";

vi.mock("next/navigation", () => ({
  usePathname: () => "/wiki",
  useRouter: () => ({ refresh: vi.fn() }),
}));

describe("GraphHealthSection", () => {
  it("distinguishes pages without inbound links from Consolidation roots", () => {
    const html = renderToStaticMarkup(
      createElement(GraphHealthSection, {
        graph: {
          dangling: [],
          orphans: [
            {
              id: "page-1",
              slug: "already-filed",
              title: "Already filed",
              type: "module",
            },
          ],
        },
        choice: stubAgentChoice({ agents: null, selection: { agentId: "" } }),
      }),
    );

    expect(html).toContain("1 unlinked page");
    expect(html).toContain("already filed in the sidebar");
    expect(html).not.toContain('href="/wiki/graph"');
    expect(html).not.toContain("File in Consolidate");
    expect(html).not.toContain('href="/wiki/consolidate"');
  });
});
