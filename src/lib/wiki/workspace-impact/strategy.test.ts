import { expect, it } from "vitest";
import type { ImpactDecision, ImpactSignals } from "./hint-schema";
import { selectImpactStrategy } from "./strategy";

const local = { scope: "local", consumers: "known", risk: "low" } as const;
const routes: [ImpactSignals, ImpactDecision["selected"], ImpactDecision["reason"]][] = [
  [local, "independent", "known-local"],
  [{}, "hint", "unknown-risk"],
  [{ ...local, risk: "unknown" }, "hint", "unknown-risk"],
  [{ ...local, consumers: "unknown" }, "hint", "unknown-scope"],
  [{ ...local, consumers: "many" }, "hint", "fan-out"],
  [{ ...local, scope: "shared" }, "hint", "shared"],
  [{ ...local, risk: "http" }, "hint", "contract"],
  [{ ...local, risk: "export" }, "hint", "contract"],
  [{ ...local, risk: "event" }, "hint", "event"],
  [{ ...local, intent: "architecture-review" }, "full", "architecture-review"],
  [{ evidence: "stale" }, "source-fallback", "stale"],
  [{ evidence: "unavailable" }, "source-fallback", "unavailable"],
];
it.each(routes)("routes %j to %s with an observable reason", (signals, selected, reason) => {
  expect(selectImpactStrategy("auto", signals)).toEqual({ requested: "auto", selected, reason });
});

it("respects a small remaining budget and separates an explicit hint preference from auto", () => {
  expect(selectImpactStrategy("auto", { risk: "export" }, 5)).toMatchObject({ selected: "source-fallback", reason: "budget" });
  expect(selectImpactStrategy("hint", local)).toEqual({ requested: "hint", selected: "hint", reason: "explicit-hint" });
});
