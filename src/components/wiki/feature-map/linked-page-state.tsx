"use client";

import { useContext, useEffect, useState } from "react";
import { CorpusRevision } from "../corpus-revision";
import type { RefStatus } from "@/lib/drift/classify";
import { readDriftRollup } from "@/lib/wiki/freshness/drift-client";
import { STATE_DOT } from "@/components/wiki/vocab";

const STATE_WORD: Record<RefStatus, string> = {
  fresh: "Fresh",
  stale: "Stale",
  broken: "Broken",
  unknown: "Unknown",
};

/**
 * Every Page's freshness, from the rollup the sidebar already reads: one
 * shared request, answered by its ETag when nothing changed. Null until it
 * answers, and when it cannot.
 */
function usePageStates(): Record<string, RefStatus> | null {
  const revision = useContext(CorpusRevision);
  const [states, setStates] = useState<Record<string, RefStatus> | null>(null);
  useEffect(() => {
    let live = true;
    void readDriftRollup(revision).then((result) => {
      if (live && result.ok) setStates(result.data);
    });
    return () => {
      live = false;
    };
  }, [revision]);
  return states;
}

/**
 * The freshness of a Page a Feature links, judged on the Page's own evidence.
 * Shown beside the link and apart from the Feature's Map evidence: a Feature
 * whose code is unchanged can link a Page that has gone Stale, and the other
 * way round. Says nothing until the rollup has answered for this Page.
 */
export function LinkedPageState({
  slug,
  label = "Page",
}: {
  slug: string | undefined;
  /** What the Page is to the link: the Page itself, or a State chart's owner. */
  label?: "Page" | "Owner Page";
}) {
  const states = usePageStates();
  const state = slug ? states?.[slug] : undefined;
  if (!state) return null;
  return (
    <span
      data-linked-page-state={state}
      title="Judged on the Page's own citations, apart from this Feature's Map evidence."
      className="inline-flex items-center gap-1 text-xs text-muted-foreground"
    >
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${STATE_DOT[state]}`} />
      {label} {STATE_WORD[state]}
    </span>
  );
}
