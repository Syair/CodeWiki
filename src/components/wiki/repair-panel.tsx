"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2, SearchX, ShieldCheck, Wrench } from "lucide-react";
import type { PageRepairs, RepairCandidate, RefRepair } from "@/lib/drift/repair";
import { readActionResponse } from "@/lib/http/action-result";
import {
  confirmationFor,
  readCheckoutRefusal,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/publish/checkout-refusal";
import { confirmMissingEvidenceLabel, refLabel } from "./vocab";
import { MissingEvidenceStep } from "./missing-evidence-step";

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
 * What one accepted repair came back as, read from `/api/repair/apply`.
 *
 * - `applied`: the anchor was re-pointed. In a Wiki repository the repaired
 *   Reference was also stamped with a Location commit (ADR-0059:94), which
 *   `locatedAt` names; null in the in-repo shape, which stamps none.
 * - `confirm`: an `evidence-missing` refusal (409), which a human answers
 *   with a Missing-evidence confirmation.
 * - `refused`: anything else that wrote nothing, in the one message the
 *   server worded: a Checkout refusal that asks the checkout to move (409,
 *   pull or fetch full history), a Location commit that could not be stamped
 *   (409: off-trunk, configuration, or a retry), a forbidden authority
 *   (403), or a plain failure.
 */
export type RepairApplyOutcome =
  | { kind: "applied"; locatedAt: string | null }
  | { kind: "confirm"; refusal: CheckoutRemedyRefusal }
  | { kind: "refused"; message: string };

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Read a repair's response, structured bodies included. The route answers
 * every refusal with `error`, the one message every surface prints, and puts
 * a Checkout refusal's fields beside it (ADR-0059), so the confirm step can
 * re-send the values and read time without parsing words. A body that holds
 * no refusal of a known shape is read by its `error` alone, as the shared
 * action reader reads any failure, so nothing reads as a success and nothing
 * is left unworded.
 */
export async function readRepairApply(res: Response): Promise<RepairApplyOutcome> {
  if (res.ok) {
    const body = safeJson(await res.text());
    const locatedAt =
      typeof body === "object" && body !== null && "locatedAt" in body
        ? (body as { locatedAt: unknown }).locatedAt
        : null;
    return { kind: "applied", locatedAt: typeof locatedAt === "string" ? locatedAt : null };
  }
  const body = safeJson(await res.clone().text());
  if (typeof body === "object" && body !== null) {
    const { kind, message } = body as { kind?: unknown; message?: unknown };
    if (kind === "needs-checkout-remedy") {
      const refusal = readCheckoutRefusal(body);
      if (refusal && confirmationFor(refusal)) return { kind: "confirm", refusal };
      if (refusal) return { kind: "refused", message: refusal.message };
    }
    if ((kind === "refused" || kind === "forbidden") && typeof message === "string" && message) {
      return { kind: "refused", message };
    }
  }
  const result = await readActionResponse(res);
  return {
    kind: "refused",
    message: result.ok ? `Repair failed (${res.status})` : result.error,
  };
}

/** Where one Reference's repair stands. */
type RepairStatus =
  | { kind: "applied"; locatedAt: string | null }
  | { kind: "confirm"; candidate: RepairCandidate; refusal: CheckoutRemedyRefusal }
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
 * one becomes a confirm step, which re-sends exactly the refusal's values and
 * read time with the same proposal, and a second refusal replaces it.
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
    fetch(`/api/repair/propose?slug=${encodeURIComponent(slug)}`, {
      cache: "no-store",
    })
      .then((r) => readActionResponse<PageRepairs>(r))
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setState({ kind: "error", message: result.error });
          return;
        }
        setState({ kind: "ok", repairs: result.data.repairs });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const settle = (refIndex: number, next: RepairStatus) =>
    setStatus((current) => new Map(current).set(refIndex, next));

  const accept = async (
    repair: RefRepair,
    candidate: RepairCandidate,
    confirmation?: MissingEvidenceConfirmation,
  ) => {
    const key = `${repair.refIndex}:${refLabel(candidate.ref)}`;
    setApplying(key);
    try {
      const res = await fetch("/api/repair/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug,
          refIndex: repair.refIndex,
          original: repair.ref,
          replacement: candidate.ref,
          ...(confirmation ? { confirmation } : {}),
        }),
      });
      const outcome = await readRepairApply(res);
      switch (outcome.kind) {
        case "applied":
          settle(repair.refIndex, outcome);
          startTransition(() => {
            router.refresh();
          });
          return;
        case "confirm":
          settle(repair.refIndex, { kind: "confirm", candidate, refusal: outcome.refusal });
          return;
        case "refused":
          settle(repair.refIndex, outcome);
          return;
      }
    } catch (err) {
      settle(repair.refIndex, {
        kind: "refused",
        message: err instanceof Error ? err.message : String(err),
      });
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
        return (
          <div key={repair.refIndex} className="text-xs">
            <p className="truncate font-mono" title={refLabel(repair.ref)}>
              {refLabel(repair.ref)}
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
            ) : current?.kind === "confirm" ? (
              <div className="mt-2 space-y-2">
                <MissingEvidenceStep refusal={current.refusal} trunk={trunk} />
                <p className="truncate font-mono opacity-80" title={refLabel(current.candidate.ref)}>
                  → {refLabel(current.candidate.ref)}
                </p>
                <button
                  onClick={() => {
                    const confirmation = confirmationFor(current.refusal);
                    if (confirmation) void accept(repair, current.candidate, confirmation);
                  }}
                  disabled={applying !== null}
                  className="flex items-center gap-1.5 rounded border border-current/30 px-2 py-1 text-[11px] font-medium hover:bg-background disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {applying !== null ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <ShieldCheck className="size-3" />
                  )}
                  {confirmMissingEvidenceLabel(trunk, current.refusal.values.length)}
                </button>
              </div>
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
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
