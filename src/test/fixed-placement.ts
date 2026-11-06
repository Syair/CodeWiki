import type { CloneFacts, EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import type { Placement } from "@/lib/wiki/placement/placement-summary";

const FIXED_FACTS: CloneFacts = {
  cwd: "",
  commonDir: null,
  head: null,
  shallow: false,
  shallowKey: "full",
  partialFilters: [],
  filtersFailure: null,
  gitVersion: null,
  history: { trees: true, blobs: true },
  shape: { kind: "unknown", why: "fixed placement", cause: "git" },
  trunk: null,
  trunkDetected: false,
  configError: null,
  trunkNotFound: false,
  tipsFailure: null,
  trunkProbeFailure: null,
  tracking: null,
  local: null,
  basis: null,
  codeRoot: { state: "n/a" },
  identityError: null,
};

/** The shape placement asks git about: hex, 4 to 64 characters. */
const SHA_SHAPED = /^[0-9a-f]{4,64}$/;

function fixedClass(value: string): Placement {
  return SHA_SHAPED.test(value.toLowerCase())
    ? { class: "line", full: value, line: "local" }
    : { class: "unknown", cause: "malformed" };
}

/**
 * A placement that asks git nothing, for tests of its consumers. By default
 * every well-formed value is on the local line and contained, with `full` the
 * value itself, and the facts describe a clone with full history reads, no
 * HEAD and no basis (so `sweepCacheBasisKey` declines to cache).
 */
export function fixedPlacement(
  classify: (value: string) => Placement = fixedClass,
  facts: Partial<CloneFacts> = {},
): EvidencePlacement {
  const fixed: CloneFacts = { ...FIXED_FACTS, ...facts };
  const zero: EvidencePlacement["cost"] = {
    gitCalls: 0,
    lineWalks: 0,
    mergeBases: 0,
    ancestorChecks: 0,
    reachabilityWalks: 0,
    ms: 0,
  };
  return {
    facts: fixed,
    get cost() {
      return { ...zero };
    },
    async place(values) {
      return new Map(values.map((value) => [value, classify(value)] as const));
    },
    async membership(full) {
      const placement = classify(full);
      const line =
        placement.class === "line" || placement.class === "newer" ? placement.line : null;
      return { ok: true, value: { tracking: line === "tracking", local: line === "local" } };
    },
    // No line was walked, so no depth is known: Lag walks to its own bound.
    async basisPositions() {
      return new Map();
    },
  };
}
