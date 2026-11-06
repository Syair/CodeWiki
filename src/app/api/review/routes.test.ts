import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Agent } from "@/lib/agents/agent";
import { createFakeAgent } from "@/test/agents";
import { _closeAllReviewSessions } from "@/lib/review/session";
import { removeRepos, sessionRepo, SLOW } from "@/lib/review/test-repo";
import type { ReviewAnswer, ReviewDiffWire, ReviewExplanation, ReviewPayload, ReviewRefs, ReviewSourceWire, ReviewWikiWire } from "@/lib/review/wire";

// The routes resolve the project through the registry and the Agent through
// detection; neither is under test, so both point at this file's fixtures.
let projectRoot = "";
let agent: Agent = createFakeAgent({ respond: "{}" });
vi.mock("@/app/api/preamble", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/api/preamble")>()),
  requireProjectTarget: async () => ({ cwd: projectRoot, wikiDir: join(projectRoot, ".codewiki"), project: { cwd: projectRoot } }),
}));
vi.mock("@/lib/wiki/operations/project-agent", () => ({ requireProjectAgent: async () => agent }));

const review = await import("./route");
const refs = await import("./refs/route");
const source = await import("./source/route");
const diff = await import("./diff/route");
const wiki = await import("./wiki/route");
const explain = await import("./explain/route");
const ask = await import("./ask/route");

afterEach(async () => {
  await _closeAllReviewSessions();
  await removeRepos();
});

const post = (body: unknown) => new Request("http://localhost/api/review", { method: "POST", body: JSON.stringify(body) });
const get = (path: string) => new Request(`http://localhost${path}`);

async function json<T>(res: Response, status = 200): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return (await res.json()) as T;
}

describe("/api/review", () => {
  it(
    "opens a review, reads around a candidate, explains and answers, and changes nothing the person owns",
    async () => {
      const r = await sessionRepo();
      projectRoot = r.root;
      // An uncommitted edit in the checkout must survive and stay out of the review.
      await r.write({ "src/renewal.ts": "export const INTERVAL = 99;\n" });
      const owned = async () => ({
        status: await r.git("status", "--porcelain"),
        branches: await r.git("for-each-ref", "--format=%(refname)", "refs/heads"),
        head: await r.git("rev-parse", "HEAD"),
        wiki: (await readdir(join(r.root, ".codewiki"))).sort(),
      });
      const ownedBefore = await owned();

      const listing = await json<ReviewRefs>(await refs.GET());
      expect(listing).toMatchObject({ current: "main", defaultBase: "main", branches: ["main"] });
      expect(listing.recent.map((c) => c.sha)).toEqual([r.head, r.before]);

      const payload = await json<ReviewPayload>(await review.POST(post({ comparison: "commits", before: r.before, head: r.head })));
      expect(payload.snapshot).toMatchObject({ before: r.before, head: r.head, comparison: "commits", policy: "review-1" });
      const interval = payload.candidates.find((c) => c.unit.key === "src/renewal.ts#INTERVAL")!;
      expect(interval.sources).toEqual(["shared-page"]);
      const q = `session=${payload.session}`;

      const head = await json<ReviewSourceWire>(await source.GET(get(`/api/review/source?${q}&side=head&path=src/renewal.ts&symbol=INTERVAL`)));
      expect(head.body).toContain("INTERVAL = 25");
      expect(head.linesHtml).not.toBeNull();
      const changed = await json<ReviewDiffWire>(await diff.GET(get(`/api/review/diff?${q}&path=src/session.ts`)));
      expect(changed.diff).toContain("+  return { user, expiresAt: 15 };");
      await json(await diff.GET(get(`/api/review/diff?${q}&path=src/renewal.ts`)), 404);
      const pages = await json<ReviewWikiWire>(await wiki.GET(get(`/api/review/wiki?${q}&candidate=${interval.id}`)));
      expect(pages.pages.map((p) => p.slug)).toEqual(["session-lifecycle"]);

      agent = createFakeAgent({
        respond: JSON.stringify({ verdict: "no-question-yet", question: null, impact: "Only a Page links them.", supporting: [], against: [], unknowns: [] }),
      });
      const explainBody = { session: payload.session, candidate: interval.id };
      const explained = await json<ReviewExplanation>(await explain.POST(post(explainBody)));
      expect(explained).toMatchObject({ status: "explained", verdict: "no-question-yet", channel: "api" });
      // A second request joins the kept explanation rather than paying again.
      await json(await explain.POST(post(explainBody)));
      expect((agent as ReturnType<typeof createFakeAgent>).calls).toHaveLength(1);

      agent = createFakeAgent({ respond: JSON.stringify({ answer: "Every 25.", evidence: [], unknowns: [] }) });
      const answer = await json<ReviewAnswer>(await ask.POST(post({ ...explainBody, question: "How often?" })));
      expect(answer).toMatchObject({ status: "answered", answer: "Every 25." });
      await json(await ask.POST(post({ ...explainBody, question: " " })), 400);

      expect(await json(await review.DELETE(new Request(`http://localhost/api/review?${q}`, { method: "DELETE" })))).toEqual({ closed: true });
      await json(await review.GET(get(`/api/review?${q}`)), 404);
      expect(await owned()).toEqual(ownedBefore);
    },
    SLOW * 2,
  );

  it(
    "answers a bad request or an unknown revision with its own status",
    async () => {
      const r = await sessionRepo();
      projectRoot = r.root;
      await json(await review.POST(post({ comparison: "sideways" })), 400);
      await json(await review.POST(post({ comparison: "commits", before: r.before, head: "no-such-ref" })), 400);
      await json(await review.GET(get("/api/review?session=missing")), 404);
      await json(await explain.POST(post({ session: "missing", candidate: "x" })), 404);
    },
    SLOW,
  );
});
