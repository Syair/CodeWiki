import { describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";

const P = "01M9WM0000000000000000000A";
const project = (path: string, name: string): Project => ({ path, canonicalPath: path, name, addedAt: "2026-12-01T00:00:00Z" });
const SELF = project("/repo/web", "web");
const ELSEWHERE = project("/repo/api", "api");
const NO_ID = project("/repo/docs", "docs");

vi.mock("@/lib/projects/workspaces", () => ({
  resolveWorkspaceMembers: async () => [
    { identity: "/repo/web", project: SELF },
    { identity: "/repo/api", project: ELSEWHERE },
    { identity: "/repo/docs", project: NO_ID },
    { identity: "/repo/gone", project: null },
  ],
}));
vi.mock("@/lib/wiki/workspace/project-checkouts", () => ({
  readProjectCheckouts: async () => [
    { project: SELF, wikiDir: "/repo/web/.codewiki", reading: { kind: "valid", id: P } },
    { project: ELSEWHERE, wikiDir: "/repo/api/.codewiki", reading: { kind: "valid", id: "01M9WM0000000000000000000B" } },
    { project: NO_ID, wikiDir: "/repo/docs/.codewiki", reading: { kind: "absent" } },
  ],
  projectIdOpenings: async () =>
    new Map([
      ["/repo/web", { kind: "self" }],
      ["/repo/api", { kind: "elsewhere", path: "/other/api" }],
    ]),
}));

import { readWorkspaceAskMembers, resolveWorkspaceAskCitation } from "./workspace-ask-members";
import { askMemberId } from "./workspace-scope";

describe("readWorkspaceAskMembers", () => {
  it("offers a member by its Project id only where that id opens its own checkout, and says why for every other", async () => {
    const members = await readWorkspaceAskMembers({ id: "w1", members: [] });
    expect(members.map(({ name, projectId }) => [name, projectId])).toEqual([
      ["web", P],
      ["api", null],
      ["docs", null],
      ["gone", null],
    ]);
    expect(members[0]!.note).toBeNull();
    expect(members[1]!.note).toContain("open another checkout");
    expect(members[2]!.note).toContain("no usable Project id");
    expect(members[3]!.note).toContain("Not registered on this machine");
    // The same opaque id a turn's coverage reports, so a conversation can name the member list it froze.
    expect(members[0]!.memberId).toBe(askMemberId("w1", "/repo/web"));
    expect(members[0]!.memberId).not.toBe(askMemberId("w2", "/repo/web"));
  });

  it("opens a citation only for the member that supplied it, under the id that opens that member now (COD-305 review)", async () => {
    const url = `/p/${P}/wiki/billing--01M9WM00000000000000000PG0`;
    const web = askMemberId("w1", "/repo/web");
    const api = askMemberId("w1", "/repo/api");
    const workspace = { id: "w1", members: [] };
    expect(await resolveWorkspaceAskCitation(workspace, { memberId: web, projectId: P, url })).toEqual({ kind: "open", url });
    // The same id cited from another member: its address would open web's checkout, not the one read.
    expect(await resolveWorkspaceAskCitation(workspace, { memberId: api, projectId: P, url })).toMatchObject({
      kind: "refused", reason: expect.stringContaining("would open another checkout"),
    });
    expect(await resolveWorkspaceAskCitation(workspace, { memberId: "gone", projectId: P, url })).toMatchObject({ kind: "refused" });
    // Only a Page address under the cited id is followed.
    for (const other of ["https://example.com/", `/p/${P}/wiki/features`, "/p/01M9WM0000000000000000000B/wiki/billing--01M9WM00000000000000000PG0"]) {
      expect(await resolveWorkspaceAskCitation(workspace, { memberId: web, projectId: P, url: other })).toMatchObject({ kind: "refused" });
    }
  });
});
