"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { RefStatus } from "@/lib/drift/classify";
import { readDriftRollup } from "@/lib/wiki/freshness/drift-client";

type States = Record<string, RefStatus>;
type Reading = { revision: string; attempt: number; states: States | null };
type Freshness = { states: States; failed: boolean; retry: () => void };
const FreshnessContext = createContext<Freshness | null>(null);

/** A completed response describes exactly one checkout, corpus and attempt.
 * On a new revision hide old badges immediately, including during the
 * render before the new request starts. An error must never revive them. */
function useRollup(revision: string | null): Freshness {
  const [attempt, setAttempt] = useState(0);
  const [reading, setReading] = useState<Reading | null>(null);
  useEffect(() => {
    if (revision === null) return;
    let current = true;
    void readDriftRollup(revision).then(result => {
      if (current) setReading({ revision, attempt, states: result.ok ? result.data : null });
    });
    return () => { current = false; };
  }, [revision, attempt]);
  const settled = reading && reading.revision === revision && reading.attempt === attempt ? reading : null;
  return {
    states: settled?.states ?? {},
    failed: settled?.states === null,
    retry: () => setAttempt(n => n + 1),
  };
}

/** A retry from the sidebar or any linked Page refreshes all of them. */
export function CorpusRevision({ value, children }: { value: string; children: ReactNode }) {
  const freshness = useRollup(value);
  return <FreshnessContext value={freshness}>{children}</FreshnessContext>;
}

export function useCorpusFreshness(fallback = ""): Freshness {
  const shared = useContext(FreshnessContext);
  // Standalone sidebars and Feature views can be rendered without a layout.
  const standalone = useRollup(shared ? null : fallback);
  return shared ?? standalone;
}
