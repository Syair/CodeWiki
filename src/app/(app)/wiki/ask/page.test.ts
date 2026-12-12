import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/wiki/ask-page", () => ({ AskPage: () => null }));
vi.mock("@/lib/wiki/workspace/reader-scope", () => ({
  resolveReaderScope: async () => ({ kind: "served", projectId: null, target: { cwd: "/repo/legacy", wikiDir: "/repo/legacy/.codewiki" } }),
}));
const held = vi.hoisted(() => ({ workspaces: [] as { id: string; name: string }[] }));
vi.mock("@/lib/wiki/workspace/hand-overs", () => ({
  workspacesOf: async () => ({ identity: "/repo/legacy", workspaces: held.workspaces }),
}));

import * as legacy from "./page";
import * as canonical from "@/app/(app)/p/[projectId]/wiki/ask/page";

describe("Project Ask's route (COD-305 review)", () => {
  it("is rendered per request on both trees, so a production build never serves build-time Workspaces", () => {
    expect(legacy.dynamic).toBe("force-dynamic");
    expect(canonical.dynamic).toBe("force-dynamic");
  });

  it("offers the Workspaces that hold the current project as each request finds them", async () => {
    const params = Promise.resolve({});
    const before = (await legacy.default({ params }))?.props.children as { props: { workspaces: unknown[] } };
    expect(before.props.workspaces).toEqual([]);
    held.workspaces = [{ id: "w1", name: "Shop" }];
    const after = (await legacy.default({ params }))?.props.children as { props: { workspaces: unknown[] } };
    expect(after.props.workspaces).toEqual([{ id: "w1", name: "Shop" }]);
  });
});
