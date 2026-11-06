"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2, SearchX, Wrench } from "lucide-react";
import type { RepairCandidate, RefRepair } from "@/lib/drift/repair";
import type { MissingEvidenceConfirmation } from "@/lib/wiki/placement/checkout-refusal";
import { applyRepair, proposeRepairs } from "@/lib/wiki/refresh/repair-client";
import { referenceDisplayLabel } from "@/lib/wiki/page/schema";
import { MissingEvidenceConfirm } from "./missing-evidence-step";
import { useConfirmableAction } from "./use-confirmable-action";

const CONFIDENCE_BADGE: Record<RepairCandidate["confidence"], { label: string; cls: string }> = {
  exact: {
    label: "moved intact",
    cls: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  },
  signature: {
    label: "signature intact",
    cls: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  },
  rename: {
    label: "file renamed",
    cls: "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-100",
  },
  name: {
    label: "name match",
    cls: "bg-muted text-muted-foreground",
  },
};

/**
 * Where one Reference's repair stands. A `confirm` one waits on the
 * Missing-evidence step `useConfirmableAction` holds for it.
 */
type RepairStatus =
  | { kind: "applied"; locatedAt: string | null }
  | { kind: "confirm"; candidate: RepairCandidate }
  | { kind: "refused"; message: string };

/**
 * The repair half of the [Investigate] surface. Proposals come from
 * /api/repair/propose — read-only tree search; nothing changes until the user
 * accepts a candidate, which re-points that one anchor and refreshes the
 * page so the drift check re-runs against the repaired frontmatter. An
 * accepted repair whose content drifted will resurface as Stale, where the
 * Regenerate flow takes over.
 *
 * In a Wiki repository accepting a repair also stamps a Location commit
 * (ADR-0059:94), so it can be refused for the checkout's sake. Each refusal
 * shows its own message under the Reference it concerns; an `evidence-missing`
 * one becomes a confirm step, which re-sends the same proposal with the
 * confirmation.
 */
export function RepairPanel({ slug, trunk = null }: { slug: string; trunk?: string | null }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "ok"; repairs: RefRepair[] }
  >({ kind: "loading" });
  const [applying, setApplying] = useState<string | null>(null);
  const [status, setStatus] = useState<ReadonlyMap<number, RepairStatus>>(new Map());

  useEffect(() => {
    let cancelled = false;
    void proposeRepairs(slug).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setState({ kind: "error", message: result.error });
        return;
      }
      setState({ kind: "ok", repairs: result.data.repairs });
    });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const settle = (refIndex: number, next: RepairStatus) =>
    setStatus((current) => new Map(current).set(refIndex, next));
  const confirmable = useConfirmableAction<number>();

  const accept = async (
    repair: RefRepair,
    candidate: RepairCandidate,
    confirmation?: MissingEvidenceConfirmation,
  ) => {
    const key = `${repair.refIndex}:${referenceDisplayLabel(candidate.ref)}`;
    setApplying(key);
    try {
      const outcome = await applyRepair({
        slug,
        refIndex: repair.refIndex,
        original: repair.ref,
        replacement: candidate.ref,
        ...(confirmation ? { confirmation } : {}),
      });
      switch (outcome.kind) {
        case "applied":
          confirmable.settle(repair.refIndex, null);
          settle(repair.refIndex, outcome);
          startTransition(() => {
            router.refresh();
          });
          return;
        case "confirm":
          settle(
            repair.refIndex,
            confirmable.settle(repair.refIndex, outcome.refusal)
              ? { kind: "confirm", candidate }
              : { kind: "refused", message: outcome.refusal.message },
          );
          return;
        case "refused":
          confirmable.settle(repair.refIndex, null);
          settle(repair.refIndex, outcome);
          return;
      }
    } finally {
      setApplying(null);
    }
  };

  if (state.kind === "loading") {
    return (
      <p className="mt-3 flex items-center gap-2 border-t border-current/15 pt-3 text-xs opacity-80">
        <Loader2 className="size-3 animate-spin" />
        Searching the tree for where the cited code went…
      </p>
    );
  }
  if (state.kind === "error") {
    return (
      <p className="mt-3 border-t border-current/15 pt-3 text-xs opacity-80">
        Repair search failed: {state.message}
      </p>
    );
  }

  return (
    <div className="mt-1 space-y-3 rounded-md border border-current/25 bg-background/50 p-3">
      <div>
        <p className="flex items-center gap-1.5 text-xs font-semibold">
          <Wrench className="size-3.5" />
          Proposed repairs
        </p>
        <p className="mt-0.5 text-[11px] opacity-70">
          Where each broken citation likely moved, found by searching the
          current tree. Accepting one re-points the page&apos;s anchor — it
          rewrites the frontmatter reference, not the prose.
        </p>
      </div>
      {state.repairs.map((repair) => {
        const current = status.get(repair.refIndex);
        const step = confirmable.refusalFor(repair.refIndex);
        return (
          <div key={repair.refIndex} className="text-xs">
            <p className="truncate font-mono" title={referenceDisplayLabel(repair.ref)}>
              {referenceDisplayLabel(repair.ref)}
            </p>
            {current?.kind === "applied" ? (
              <p className="mt-1 flex items-start gap-1.5 opacity-80">
                <Check className="mt-0.5 size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                {current.locatedAt ? (
                  // A Wiki repository records where the repaired Reference
                  // was found (ADR-0059:94); CodeWiki stamped it, not this
                  // panel, which only names it.
                  <span>
                    Anchor updated and stamped with Location commit{" "}
                    <span className="font-mono">{current.locatedAt}</span>, where this wiki
                    repository records the code was found — re-checking drift…
                  </span>
                ) : (
                  "Anchor updated — re-checking drift…"
                )}
              </p>
            ) : current?.kind === "confirm" && step ? (
              <MissingEvidenceConfirm
                refusal={step}
                trunk={trunk}
                onConfirm={() =>
                  confirmable.confirm(repair.refIndex, (confirmation) =>
                    void accept(repair, current.candidate, confirmation),
                  )
                }
                disabled={applying !== null}
                busy={applying !== null}
                className="flex items-center gap-1.5 rounded border border-current/30 px-2 py-1 text-[11px] font-medium hover:bg-background disabled:cursor-not-allowed disabled:opacity-50"
              >
                <p className="truncate font-mono opacity-80" title={referenceDisplayLabel(current.candidate.ref)}>
                  → {referenceDisplayLabel(current.candidate.ref)}
                </p>
              </MissingEvidenceConfirm>
            ) : repair.candidates.length === 0 ? (
              <p className="mt-1 flex items-center gap-1.5 opacity-75">
                <SearchX className="size-3" />
                Cited code not found anywhere in the tree — it was likely
                deleted. Edit the page or remove the reference by hand.
              </p>
            ) : (
              <>
                {current?.kind === "refused" && (
                  <p role="alert" className="mt-1 text-xs text-rose-700 dark:text-rose-300">
                    {current.message}
                  </p>
                )}
                <ul className="mt-1 space-y-1.5">
                  {repair.candidates.map((c) => {
                    const key = `${repair.refIndex}:${referenceDisplayLabel(c.ref)}`;
                    const badge = CONFIDENCE_BADGE[c.confidence];
                    return (
                      <li
                        key={key}
                        className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-current/20 bg-background/50 px-2.5 py-1.5"
                      >
                        <span
                          className="min-w-0 flex-1 truncate font-mono"
                          title={referenceDisplayLabel(c.ref)}
                        >
                          → {referenceDisplayLabel(c.ref)}
                        </span>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                        <button
                          onClick={() => accept(repair, c)}
                          disabled={applying !== null}
                          className="flex items-center gap-1 rounded border border-current/30 px-2 py-0.5 text-[11px] font-medium hover:bg-background disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {applying === key ? (
                            <Loader2 className="size-3 animate-spin" />
                          ) : (
                            <Check className="size-3" />
                          )}
                          Accept repair
                        </button>
                        <p className="w-full text-[11px] opacity-70">{c.reason}</p>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
