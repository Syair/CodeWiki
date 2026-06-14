"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2, SearchX, Wrench } from "lucide-react";
import type { PageRepairs, RepairCandidate, RefRepair } from "@/lib/drift";
import type { Reference } from "@/lib/wiki/schema";

function refLabel(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path} # ${ref.symbol}`;
  if (ref.kind === "lines") return `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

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
 * The repair half of the [Investigate] surface. Proposals come from
 * /api/repair/propose — read-only tree search; nothing changes until the user
 * accepts a candidate, which re-points that one anchor and refreshes the
 * page so the drift check re-runs against the repaired frontmatter. An
 * accepted repair whose content drifted will resurface as Stale, where the
 * Regenerate flow takes over.
 */
export function RepairPanel({ slug }: { slug: string }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | { kind: "ok"; repairs: RefRepair[] }
  >({ kind: "loading" });
  const [applying, setApplying] = useState<string | null>(null);
  const [applied, setApplied] = useState<Set<number>>(new Set());
  const [applyError, setApplyError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/repair/propose?slug=${encodeURIComponent(slug)}`, {
      cache: "no-store",
    })
      .then(async (r) => {
        if (cancelled) return;
        if (!r.ok) {
          setState({ kind: "error", message: await r.text() });
          return;
        }
        const data = (await r.json()) as PageRepairs;
        setState({ kind: "ok", repairs: data.repairs });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const accept = async (repair: RefRepair, candidate: RepairCandidate) => {
    const key = `${repair.refIndex}:${refLabel(candidate.ref)}`;
    setApplying(key);
    setApplyError(null);
    try {
      const res = await fetch("/api/repair/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug,
          refIndex: repair.refIndex,
          original: repair.ref,
          replacement: candidate.ref,
        }),
      });
      if (!res.ok) {
        setApplyError(await res.text());
        return;
      }
      setApplied((s) => new Set(s).add(repair.refIndex));
      startTransition(() => {
        router.refresh();
      });
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : String(err));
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
      {applyError && (
        <p className="text-xs text-rose-700 dark:text-rose-300">{applyError}</p>
      )}
      {state.repairs.map((repair) => (
        <div key={repair.refIndex} className="text-xs">
          <p className="truncate font-mono" title={refLabel(repair.ref)}>
            {refLabel(repair.ref)}
          </p>
          {applied.has(repair.refIndex) ? (
            <p className="mt-1 flex items-center gap-1.5 opacity-80">
              <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
              Anchor updated — re-checking drift…
            </p>
          ) : repair.candidates.length === 0 ? (
            <p className="mt-1 flex items-center gap-1.5 opacity-75">
              <SearchX className="size-3" />
              Cited code not found anywhere in the tree — it was likely
              deleted. Edit the page or remove the reference by hand.
            </p>
          ) : (
            <ul className="mt-1 space-y-1.5">
              {repair.candidates.map((c) => {
                const key = `${repair.refIndex}:${refLabel(c.ref)}`;
                const badge = CONFIDENCE_BADGE[c.confidence];
                return (
                  <li
                    key={key}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-current/20 bg-background/50 px-2.5 py-1.5"
                  >
                    <span
                      className="min-w-0 flex-1 truncate font-mono"
                      title={refLabel(c.ref)}
                    >
                      → {refLabel(c.ref)}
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
          )}
        </div>
      ))}
    </div>
  );
}
