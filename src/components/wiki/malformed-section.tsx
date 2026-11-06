"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileWarning, Loader2, ShieldCheck, Wrench } from "lucide-react";
import type { MalformedPage } from "@/lib/wiki/format-health";
import { isRunInFlight } from "@/lib/wiki/run-model";
import {
  confirmationFor,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/checkout-refusal";
import type { Agent } from "./use-agents";
import { pageUrl } from "@/lib/wiki/page-url";
import { AgentModelBadge } from "./agent-model-control";
import { MissingEvidenceStep } from "./missing-evidence-step";
import { confirmMissingEvidenceLabel } from "./vocab";
import { useGeneration } from "./use-generation";

/**
 * "Malformed pages" section of the drift dashboard. Drift covers page→code
 * references and Page graph covers page→page links; this covers the page
 * files themselves — pages that no longer parse as valid wiki MDX, usually
 * because an external agent edited them in place. Each is one click from a
 * reformat: an agent re-authors the page's format (frontmatter, components,
 * links) while preserving its content. Each reformat is the project's
 * process-owned generation run (COD-195), so it survives leaving the
 * dashboard, and the store runs one at a time: bulk runs are sequential, and
 * every row waits while one works.
 *
 * A reformat regenerates a Page on disk, so in a wiki repository Monotone
 * capture can refuse it as `evidence-missing` (ADR-0059). A malformed Page
 * never renders the freshness dialog, so each refused row turns into its own
 * confirm step here, which re-runs that Page's reformat carrying exactly the
 * refusal's values and read time. Reformat all stops at nothing: every Page
 * it could not write for missing evidence waits on its own confirmation.
 */
export function MalformedSection({
  malformed,
  agents,
  agentId,
  model,
  effort,
  disabled,
  trunk = null,
}: {
  malformed: MalformedPage[];
  agents: Agent[] | null;
  agentId: string;
  model: string;
  effort: string;
  /** True while the dashboard's bulk regen is running — don't compete. */
  disabled: boolean;
  /** The trunk a Missing-evidence confirmation names; null names "the trunk". */
  trunk?: string | null;
}) {
  const router = useRouter();
  const slugs = new Set(malformed.map((p) => p.slug));
  const generation = useGeneration({
    attach: (snapshot) =>
      snapshot.target.reformat &&
      snapshot.target.overwriteSlug !== null &&
      slugs.has(snapshot.target.overwriteSlug) &&
      isRunInFlight(snapshot.phase),
  });
  // A bulk reformat stops with the section: the run in flight carries on in
  // the store, but no further Page is started for a view nobody is watching.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Per Page, the `evidence-missing` refusal a human answers next; a second
  // refusal replaces it, read time and all.
  const [pending, setPending] = useState<Record<string, CheckoutRemedyRefusal | undefined>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const canReformat =
    !!agentId && (agents?.some((a) => a.available) ?? false) && !disabled;
  const activeSlug = generation.running
    ? (generation.target?.overwriteSlug ?? null)
    : null;

  if (malformed.length === 0) return null;

  const reformatOne = async (
    slug: string,
    confirmation?: MissingEvidenceConfirmation,
  ): Promise<boolean> => {
    setErrors((e) => ({ ...e, [slug]: "" }));
    const outcome = await generation.run({
      agent: { agentId, model, effort },
      overwriteSlug: slug,
      reformat: true,
      ...(confirmation ? { confirmation } : {}),
    });
    const refusal =
      !outcome.ok && outcome.refusal && confirmationFor(outcome.refusal)
        ? outcome.refusal
        : undefined;
    setPending((p) => ({ ...p, [slug]: refusal }));
    if (!outcome.ok && !outcome.cancelled && !refusal) {
      setErrors((e) => ({ ...e, [slug]: outcome.message }));
    }
    return outcome.ok;
  };

  const reformat = async (slug: string, confirmation?: MissingEvidenceConfirmation) => {
    if (await reformatOne(slug, confirmation)) router.refresh();
  };

  const reformatAll = async () => {
    setBulkBusy(true);
    try {
      let any = false;
      for (const p of malformed) {
        if (!mountedRef.current) return;
        if (await reformatOne(p.slug)) any = true;
      }
      if (any) router.refresh();
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-fuchsia-300 bg-fuchsia-50/50 px-4 py-3 dark:border-fuchsia-900 dark:bg-fuchsia-950/20">
      <div className="flex flex-wrap items-center gap-2">
        <p className="flex items-center gap-1.5 text-xs font-medium text-fuchsia-900 dark:text-fuchsia-100">
          <FileWarning className="size-3.5" />
          {malformed.length} malformed page{malformed.length === 1 ? "" : "s"} —
          the file{malformed.length === 1 ? "" : "s"} no longer parse
          {malformed.length === 1 ? "s" : ""} as wiki MDX
        </p>
        <span className="flex-1" />
        {canReformat ? (
          <AgentModelBadge
            agents={agents}
            agentId={agentId}
            model={model}
            effort={effort}
          />
        ) : null}
        {malformed.length > 1 && canReformat && (
          <button
            onClick={reformatAll}
            disabled={bulkBusy || generation.running}
            className="flex items-center gap-1.5 rounded-md bg-fuchsia-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-fuchsia-700 disabled:opacity-50 dark:bg-fuchsia-700 dark:hover:bg-fuchsia-600"
          >
            {bulkBusy ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Wrench className="size-3" />
            )}
            Reformat all {malformed.length}
          </button>
        )}
      </div>
      <p className="mt-1 text-[11px] text-fuchsia-900/80 dark:text-fuchsia-100/80">
        Usually the result of an edit outside CodeWiki. Reformat re-authors the
        page&rsquo;s structure — frontmatter, components, links — with an agent
        while preserving its content.
      </p>

      <ul className="mt-2.5 space-y-3">
        {malformed.map((p) => {
          const isBusy = activeSlug === p.slug;
          const blocked = !canReformat || generation.running || bulkBusy;
          const err = errors[p.slug];
          const refusal = pending[p.slug];
          return (
            <li key={p.slug} className="text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Link
                    href={pageUrl(p)}
                    className="font-medium text-fuchsia-900 underline-offset-2 hover:underline dark:text-fuchsia-100"
                  >
                    {p.title}
                  </Link>
                  <p className="font-mono text-[11px] text-fuchsia-900/70 dark:text-fuchsia-100/70">
                    .codewiki/{p.slug}.mdx
                  </p>
                </div>
                {/* A refused row's control is its confirmation, under the
                    step below: a plain reformat would meet the refusal anew. */}
                {!refusal && (
                  <button
                    onClick={() => reformat(p.slug)}
                    disabled={blocked}
                    className="flex items-center gap-1.5 rounded-md border border-fuchsia-300 bg-background px-2.5 py-1 text-xs font-medium text-fuchsia-900 hover:bg-fuchsia-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-fuchsia-800 dark:text-fuchsia-100 dark:hover:bg-fuchsia-950/40"
                  >
                    {isBusy ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <Wrench className="size-3" />
                    )}
                    {isBusy ? "Reformatting…" : "Reformat"}
                  </button>
                )}
              </div>
              <ul className="mt-1 space-y-0.5">
                {p.errors.map((e, i) => (
                  <li
                    key={i}
                    className="truncate font-mono text-[11px] text-fuchsia-900/80 dark:text-fuchsia-100/80"
                    title={e}
                  >
                    {e}
                  </li>
                ))}
              </ul>
              {err && (
                <p className="mt-1 text-fuchsia-700 dark:text-fuchsia-300">{err}</p>
              )}
              {refusal && (
                <div className="mt-2 space-y-2">
                  <MissingEvidenceStep refusal={refusal} trunk={trunk} />
                  <button
                    onClick={() => {
                      const confirmation = confirmationFor(refusal);
                      if (confirmation) void reformat(p.slug, confirmation);
                    }}
                    disabled={blocked}
                    className="flex items-center gap-1.5 rounded-md border border-fuchsia-300 bg-background px-2.5 py-1 text-xs font-medium text-fuchsia-900 hover:bg-fuchsia-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-fuchsia-800 dark:text-fuchsia-100 dark:hover:bg-fuchsia-950/40"
                  >
                    {isBusy ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <ShieldCheck className="size-3" />
                    )}
                    {isBusy
                      ? "Reformatting…"
                      : confirmMissingEvidenceLabel(trunk, refusal.values.length)}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
