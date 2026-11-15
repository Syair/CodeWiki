import { describe, expect, it } from "vitest";

import type { AskPageRef, AskResult } from "@/lib/wiki/ask/ask";
import type { GenerateExecutionResult } from "@/lib/wiki/generation/generate-page";
import type { RefreshPageResult } from "@/lib/wiki/refresh/page-refresh";
import type { Reference } from "@/lib/wiki/page/schema";

import { diffOutputOf, flowOutputOf, qaOutputOf, symbolRefsOf } from "./outputs";

const symbolRef = (path: string, symbol: string): Reference => ({
  kind: "symbol",
  path,
  symbol,
});

describe("symbolRefsOf", () => {
  it("keeps symbol References and drops the kinds gold cannot match", () => {
    const refs: Reference[] = [
      symbolRef("src/a.ts", "alpha"),
      { kind: "file", path: "src/b.ts" },
      { kind: "lines", path: "src/c.ts", lines: [5, 13] },
      symbolRef("src/d.ts", "delta"),
    ];

    expect(symbolRefsOf(refs)).toEqual([
      { path: "src/a.ts", symbol: "alpha" },
      { path: "src/d.ts", symbol: "delta" },
    ]);
  });

  it("strips the drift hashes, which are not part of a citation's identity", () => {
    const refs: Reference[] = [
      { kind: "symbol", path: "src/a.ts", symbol: "alpha", body_hash: "abc", signature_hash: "def" },
    ];

    expect(symbolRefsOf(refs)).toEqual([{ path: "src/a.ts", symbol: "alpha" }]);
  });

  it("is empty for a Page that cites no symbols", () => {
    expect(symbolRefsOf([{ kind: "file", path: "src/a.ts" }])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */

const askPage = (id: string, slug: string): AskPageRef => ({
  id,
  slug,
  title: slug,
  url: `/wiki/${slug}`,
});

describe("qaOutputOf", () => {
  const answered: AskResult = {
    status: "answered",
    answer: "The pool bounds concurrent invocations.",
    pages: [askPage("PAGE_A", "agent-capacity-pool"), askPage("PAGE_B", "agent-execution")],
    quotes: [
      { quote: "one", page: askPage("PAGE_A", "agent-capacity-pool"), verified: true },
      { quote: "two", page: askPage("PAGE_A", "agent-capacity-pool"), verified: false },
    ],
    degraded: false,
  };

  it("cites Pages by their immutable id, not their slug", () => {
    expect(qaOutputOf(answered)?.pages).toEqual(["PAGE_A", "PAGE_B"]);
  });

  it("counts verified against total quotes", () => {
    const out = qaOutputOf(answered);

    expect(out?.quotesVerified).toBe(1);
    expect(out?.quotesTotal).toBe(2);
  });

  it("carries the degraded flag so a no-tool-channel run is never compared blind", () => {
    expect(qaOutputOf({ ...answered, degraded: true })?.degraded).toBe(true);
  });

  it("returns null on failure — the runner decides whether that is a scored zero", () => {
    expect(qaOutputOf({ status: "failed", message: "provider unreachable" })).toBeNull();
  });

  it("reports no quotes as fully verified rather than as a failure", () => {
    const out = qaOutputOf({ ...answered, quotes: [] });

    expect(out?.quotesVerified).toBe(0);
    expect(out?.quotesTotal).toBe(0);
  });
});

/* ------------------------------------------------------------------ */

describe("flowOutputOf", () => {
  const published: GenerateExecutionResult = {
    ok: true,
    slug: "agent-capacity-pool",
    path: "/w/agent-capacity-pool.mdx",
    url: "/wiki/agent-capacity-pool",
    attempts: 1,
  };

  it("reduces a published Page to its symbol References", () => {
    const out = flowOutputOf(published, [
      symbolRef("src/lib/agents/capacity.ts", "poolFor"),
      { kind: "file", path: "src/lib/agents/capacity.ts" },
    ]);

    expect(out.references).toEqual([
      { path: "src/lib/agents/capacity.ts", symbol: "poolFor" },
    ]);
    expect(out.validationPassed).toBe(true);
  });

  it("reports a scoreable zero when validation failed, not a missing sample", () => {
    const out = flowOutputOf(
      { ok: false, phase: "validation", errors: ["title"], attempts: 2 },
      [],
    );

    expect(out.validationPassed).toBe(false);
    expect(out.references).toEqual([]);
  });

  it("collapses the attempt count onto the single validation retry", () => {
    expect(flowOutputOf({ ...published, attempts: 1 }, []).validationAttempt).toBe(1);
    expect(flowOutputOf({ ...published, attempts: 2 }, []).validationAttempt).toBe(2);
  });

  it("handles a deferred publication, which reports success before it writes", () => {
    const deferred: GenerateExecutionResult = {
      ok: true,
      attempts: 1,
      publication: async () => {
        throw new Error("a deferred publication lands only inside its batch");
      },
    };

    expect(flowOutputOf(deferred, []).validationPassed).toBe(true);
  });
});

/* ------------------------------------------------------------------ */

describe("diffOutputOf", () => {
  const ids = new Map([
    ["alpha", "PAGE_A"],
    ["beta", "PAGE_B"],
    ["gamma", "PAGE_C"],
    ["delta", "PAGE_D"],
    ["epsilon", "PAGE_E"],
    ["zeta", "PAGE_F"],
  ]);

  const page = (slug: string, result: RefreshPageResult) => ({ slug, result });
  const anchor = { sha: "abc1234abcde", trunk: "main", ref: "origin/main" };

  it("flags every status that means the Page no longer matches its sources", () => {
    const out = diffOutputOf(
      [
        page("alpha", { status: "updated", slug: "alpha", url: "/a", attempts: 1, editsApplied: 2, anchor }),
        page("beta", { status: "revalidation-required", slug: "beta", attempts: 1 }),
        page("gamma", { status: "needs-full-repair", slug: "gamma", attempts: 1, errors: [] }),
      ],
      [],
      ids,
    );

    expect(out.flaggedPages).toEqual(["PAGE_A", "PAGE_B", "PAGE_C"]);
  });

  it("does not flag a Page refresh failed to decide about", () => {
    const out = diffOutputOf(
      [
        page("alpha", { status: "updated", slug: "alpha", url: "/a", attempts: 1, editsApplied: 1, anchor }),
        page("beta", { status: "busy" }),
        page("gamma", { status: "cancelled" }),
        page("delta", { status: "not-found", slug: "delta" }),
        page("epsilon", {
          status: "needs-clean-source",
          slug: "epsilon",
          paths: ["src/a.ts"],
          message: "src/a.ts has uncommitted changes.",
        }),
        // A checkout behind the Page says nothing about the diff under test.
        page("zeta", {
          status: "needs-checkout-remedy",
          slug: "zeta",
          remedy: "pull",
          code: "checkout-behind",
          values: ["c0ffee1"],
          readAt: null,
          message: "Pull main in the code repository before any write on this Page.",
        }),
      ],
      [],
      ids,
    );

    // Counting a failure as a flag would score a broken run as a cautious one.
    expect(out.flaggedPages).toEqual(["PAGE_A"]);
  });

  it("drops a slug with no known Page id rather than inventing one", () => {
    const out = diffOutputOf(
      [page("unknown", { status: "updated", slug: "unknown", url: "/u", attempts: 1, editsApplied: 1, anchor })],
      [],
      ids,
    );

    expect(out.flaggedPages).toEqual([]);
  });

  it("takes referencesAfter as the union across Pages, symbols only", () => {
    const out = diffOutputOf(
      [],
      [symbolRef("src/lib/wiki/run.ts", "claimRun"), { kind: "file", path: "src/lib/wiki/run.ts" }],
      ids,
    );

    expect(out.referencesAfter).toEqual([
      { path: "src/lib/wiki/run.ts", symbol: "claimRun" },
    ]);
  });
});
