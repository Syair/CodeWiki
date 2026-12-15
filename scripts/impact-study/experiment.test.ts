import { describe, expect, it, vi } from "vitest";
import { TEST_STATE_DIR_ENV } from "@/lib/util/user-state";
import { MAX_IMPACT_TIME_MS } from "@/lib/wiki/workspace-impact/schema";
import {
  expandWorkspaceImpact, hintWorkspaceImpact, ImpactExpansionSchema, ImpactHintSchema,
} from "@/lib/wiki/workspace-impact";
import { offlineSignals, prepareScenario } from "./experiment-fixture";
import { checks, verifyScenario } from "./experiment-gold";
import { sourceSearch } from "./fallback";
import { checkPins } from "./offline";
import { scenarios } from "./scenarios";

describe("compact retrieval and independent source fallback", () => {
  for (const spec of scenarios) {
    it(spec.id + " checks affected and unaffected behavior before and after a reference fix", async () => {
      await verifyScenario(spec);
    }, 60_000);

    it(spec.id + " preserves scoped leads, verification obligations and discovery beyond the hint", async () => {
      const f = await prepareScenario(spec);
      try {
        vi.stubEnv(TEST_STATE_DIR_ENV, f.state);
        checkPins(spec, f);
        const signals = offlineSignals(spec, f.diff);
        const options = { workspaceLocation: f.workspace };
        // Check the contract under disk contention separately from the timed offline benchmark.
        const raw = { version: 1, mode: "auto", member: f.member, input: f.input, signals,
          limits: { depth: 2, timeMs: MAX_IMPACT_TIME_MS } };
        const hint = ImpactHintSchema.parse(await hintWorkspaceImpact(raw, options));
        expect(Buffer.byteLength(JSON.stringify(hint))).toBeLessThanOrEqual(3072);
        expect(hint.overflow).toBeUndefined();
        const member = (i: number) => hint.members[i].name;
        const fallback = sourceSearch(f.files, spec.repos[0].name, f.diff, hint);
        for (const check of checks[spec.id]) {
          if (check.reach !== "negative") expect(fallback.files).toContain(check.file);
        }
        if (spec.id === "local") {
          expect(hint.selected).toBe("independent");
          expect(hint.context).toBeNull();
          return;
        }
        expect(hint.context).not.toBeNull();
        expect(new Set(hint.candidates.flatMap(c => c.via))).toEqual(new Set(hint.reasons.keys()));
        expect(new Set(hint.members.map(m => m.id)).size).toBe(hint.members.length);
        expect(hint.next.traceDownstream).toBe(true);
        expect(hint.next.verify).toContain("report-unresolved-scope");
        const ids = hint.candidates.slice(0, 5).map(c => c.id);
        const result = ImpactExpansionSchema.parse(await expandWorkspaceImpact({
          version: 1, mode: "expand", context: hint.context, ids,
        }, options));
        expect(result.gaps).toEqual(hint.gaps);
        expect(result.items.length).toBeGreaterThan(0);
        expect(result.items.length + result.omitted.candidates).toBe(ids.length);
        if (spec.id === "dispatch" || spec.id === "shipments") {
          expect(hint.gaps.map(g => g.code)).toEqual(expect.arrayContaining(["feature-map-missing", "event-links-unmodeled"]));
          expect(hint.next.verify).toContain("topic-payload-subscribers-and-storage-keys");
          expect(hint.candidates.every(c => c.member === hint.origin)).toBe(true);
        } else if (spec.id === "catalog") {
          expect(hint.gaps.some(g => g.code === "stale-feature-reference")).toBe(true);
          expect(hint.candidates.some(c => member(c.member) === "checkout" && c.anchor?.path === "index.js")).toBe(true);
          expect(fallback.files).toContain("receipt/amount.js");
        } else if (spec.id === "fares") {
          expect(hint.candidates).toHaveLength(5);
          expect(hint.omitted.candidates).toBe(0);
          expect(hint.basis).toMatchObject({ kind: "diff", source: "external" });
          expect(hint.reasons.some(v => v.strength === "manifest-only")).toBe(true);
          expect(hint.next.verify).toContain("imports-symbols-and-reexports");
          expect(hint.gaps.some(g => g.code === "requested-source-differs-from-current-checkout")).toBe(true);
        } else if (spec.id === "routes") {
          const matches = hint.candidates.filter(c => c.via.some(i => hint.reasons[i].http));
          expect(matches.length).toBeGreaterThan(0);
          expect(matches.every(c => c.anchor?.path !== "write.js")).toBe(true);
          expect(hint.reasons.some(e => e.http && e.effect === "review-only")).toBe(true);
        } else if (spec.id === "fanout") {
          expect(hint.members).toHaveLength(12);
          expect(hint.candidates.length).toBeGreaterThan(1);
          expect(hint.omitted.candidates).toBeGreaterThan(0);
          expect(hint.omitted.unknown).toBe(true);
          expect(hint.gaps.some(g => g.code === "depth-limit")).toBe(true);
          expect(fallback.files).toContain("receipts/index.js");
        } else {
          expect(hint.gaps.map(g => g.code)).toEqual(expect.arrayContaining([
            "member-source-missing-or-moved", "current-evidence-includes-dirty-content", "feature-map-missing",
          ]));
          expect(hint.members.find(m => m.name === "backup")?.checkout).toBe("unavailable");
          expect(hint.gaps.filter(g => g.code === "ambiguous-package-publisher")).toHaveLength(2);
          expect(hint.next.verify).toContain("resolve-package-publisher");
          expect(fallback.files).not.toContain("backup/index.js");
        }
      } finally {
        vi.unstubAllEnvs();
        await f.dispose();
      }
    }, 90_000);
  }
});
