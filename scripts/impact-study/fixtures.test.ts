import { describe, expect, it, vi } from "vitest";
import { TEST_STATE_DIR_ENV } from "@/lib/util/user-state";
import { summarizeWorkspaceImpactAt } from "@/lib/wiki/workspace-impact";
import { cases, materialize } from "./fixtures";
import { checkWitnesses, gold } from "./gold";
import { budgets } from "./impact";

describe("cross-member impact study", () => {
  for (const spec of cases) {
    it(`replays ${spec.id} and independently verifies every positive and negative`, { timeout: 45_000 }, async () => {
      const fixture = await materialize(spec);
      try {
        expect(fixture.diff).toContain(spec.file);
        expect(fixture.pins).toEqual(gold[spec.id].pins);
        await checkWitnesses(spec);

        vi.stubEnv(TEST_STATE_DIR_ENV, fixture.state);
        const base = fixture.pins[spec.repos[0].name];
        const input = spec.input === "commits" ? { kind: "commits", base, head: fixture.pins.change }
          : spec.input === "diff" ? { kind: "diff", base, source: "external", diff: fixture.diff }
          : { kind: "seeds", seeds: [{ kind: "file", path: spec.file }] };
        const result = await summarizeWorkspaceImpactAt(fixture.workspace, {
          version: 1, member: fixture.member, limits: budgets.pilot, input,
        });
        expect(result.context).toBeDefined();
        expect(result.omittedItems).toBe(0);
        expect(result.members).toHaveLength(spec.repos.length);
        if (spec.id === "catalog") {
          expect(result.items.some(i => i.reason === "http-observation")).toBe(true);
          expect(result.evidence.some(e => e.freshness === "stale")).toBe(true);
        } else if (spec.id === "fares") {
          expect(result.items.some(i => i.reason === "package-dependency")).toBe(true);
          expect(result.coverage.some(c => c.code === "requested-source-differs-from-current-checkout")).toBe(true);
        } else {
          expect(result.coverage.some(c => c.code === "feature-map-missing")).toBe(true);
        }
      } finally {
        vi.unstubAllEnvs();
        await fixture.dispose();
      }
    });
  }
});
