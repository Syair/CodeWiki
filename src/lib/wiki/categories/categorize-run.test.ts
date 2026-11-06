/**
 * Categorization as one core operation (COD-173).
 *
 * The recipe under test is short but order-dependent, and it used to be
 * maintained twice — once in the HTTP route, once in `pnpm categorize`, kept
 * in step by a comment. These pin the two things that recipe was for: the git
 * precondition refuses before anything is written, and the role migration runs
 * before the Agent sees the candidate set.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TIMED_OUT } from "@/lib/git-internal";
import { createFakeGit } from "@/test/fake-git";
import { createFakeAgent } from "@/test/agents";

const order: string[] = [];
const stubs = vi.hoisted(() => ({ ensureRoles: vi.fn(), rebalanceCategories: vi.fn() }));

vi.mock("@/lib/wiki/store/routing-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/store/routing-map")>()),
  ensureRoles: stubs.ensureRoles,
}));
vi.mock("./category-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./category-service")>()),
  rebalanceCategories: stubs.rebalanceCategories,
}));

const { runCategorization } = await import("./categorize-run");

const agent = createFakeAgent({ respond: [] });
const run = (git = createFakeGit({ headSha: "abc1234" })) =>
  runCategorization({ cwd: "/repo", wikiDir: "/repo/.codewiki", agent, authority: "human", git });

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  stubs.ensureRoles.mockImplementation(async () => {
    order.push("ensureRoles");
    return [{ slug: "platform", role: "area" }];
  });
  stubs.rebalanceCategories.mockImplementation(async () => {
    order.push("rebalance");
    return { ok: true, status: "applied", created: [], reused: [], dissolved: [] };
  });
});

describe("the categorization recipe", () => {
  it("stamps explicit Areas before the Agent sees the candidate set", async () => {
    const result = await run();

    expect(order).toEqual(["ensureRoles", "rebalance"]);
    expect(result).toMatchObject({ ok: true, stamped: [{ slug: "platform", role: "area" }] });
  });

  it("passes the source root the rebalance anchors its writes against", async () => {
    await run();

    expect(stubs.rebalanceCategories).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: "/repo", wikiDir: "/repo/.codewiki", agent }),
    );
  });

  it("refuses without a HEAD to anchor to, before writing or invoking anything", async () => {
    const result = await run(createFakeGit({}));

    expect(result).toMatchObject({ ok: false, reason: "no-git" });
    expect(result.ok || result.message).toContain("/repo has none");
    expect(stubs.ensureRoles).not.toHaveBeenCalled();
    expect(stubs.rebalanceCategories).not.toHaveBeenCalled();
  });

  it("words a git timeout as one, not as a repository with no HEAD", async () => {
    const result = await run({ ...createFakeGit({}), headSha: async () => GIT_TIMED_OUT });

    expect(result).toMatchObject({ ok: false, reason: "no-git" });
    expect(result.ok || result.message).toContain("did not answer in time");
    expect(result.ok || result.message).not.toContain("has none");
  });

  it("returns the engine's own failure rather than translating it", async () => {
    stubs.rebalanceCategories.mockResolvedValue({ ok: false, error: "agent returned nothing" });

    const result = await run();

    expect(result).toMatchObject({
      ok: true,
      rebalance: { ok: false, error: "agent returned nothing" },
    });
  });
});
