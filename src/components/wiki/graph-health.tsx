"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Check,
  Link2Off,
  Loader2,
  Sparkles,
  Trash2,
  Waypoints,
  Wrench,
} from "lucide-react";
import type { GraphHealth, RepointSuggestion } from "@/lib/wiki/reader/page-graph";
import { repairCrossLink } from "@/lib/wiki/refresh/repair-client";
import { isRunInFlight } from "@/lib/runs/run-model";
import type { Agent } from "./use-agents";
import { useGeneration } from "./use-generation";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { AgentModelBadge } from "./agent-model-control";

type Source = { fromId: string | null; fromSlug: string; fromTitle: string };
type DanglingGroup = {
  target: string;
  suggestion: RepointSuggestion | null;
  sources: Source[];
};

/**
 * "Graph health" section of the drift dashboard. Drift covers page→code
 * references; this covers page→page links — dangling CrossLinks (target title
 * matches no page) and unlinked pages (no inbound links). Each dangling link is
 * actionable: re-point it to the page it almost certainly meant (most are mere
 * title drift), generate the missing target, or remove the link. Re-pointing a
 * link also connects its target to the Page graph.
 *
 * Generating a missing Page is the project's process-owned generation run
 * (COD-195): it survives leaving the dashboard, and the store runs one at a
 * time, so every Generate waits while one works.
 */
export function GraphHealthSection({
  graph,
  agents,
  agentId,
  model,
  effort,
}: {
  graph: GraphHealth;
  agents: Agent[] | null;
  agentId: string;
  model: string;
  effort: string;
}) {
  const router = useRouter();
  const { dangling, orphans } = graph;
  const healthy = dangling.length === 0 && orphans.length === 0;
  const canGenerate = !!agentId && (agents?.some((a) => a.available) ?? false);

  // `busy` keys a single in-flight action by its target; `errors` keys the last
  // failure the same way so it renders next to the row it came from.
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [bulkBusy, setBulkBusy] = useState(false);

  // Group dangling links by missing target — a page everyone links to shows
  // once with its inbound list and one set of actions.
  const byTarget = new Map<string, DanglingGroup>();
  for (const d of dangling) {
    const g =
      byTarget.get(d.target) ??
      ({ target: d.target, suggestion: d.suggestion, sources: [] } as DanglingGroup);
    g.sources.push({
      fromId: d.fromId,
      fromSlug: d.fromSlug,
      fromTitle: d.fromTitle,
    });
    byTarget.set(d.target, g);
  }
  const groups = [...byTarget.values()];
  const confidentGroups = groups.filter((g) => g.suggestion?.confident);

  const generation = useGeneration({
    // Adopt only a create of one of this section's missing Pages.
    attach: (snapshot) =>
      snapshot.target.overwriteSlug === null &&
      byTarget.has(snapshot.target.topic) &&
      isRunInFlight(snapshot.phase),
  });
  const generatingTarget = generation.running
    ? (generation.target?.topic ?? null)
    : null;

  /** Apply `to` (re-point) or null (remove) to every source of a target. */
  const applyGroup = async (g: DanglingGroup, to: string | null) => {
    setBusy((b) => ({ ...b, [g.target]: true }));
    setErrors((e) => ({ ...e, [g.target]: "" }));
    try {
      for (const s of g.sources) {
        const result = await repairCrossLink({ slug: s.fromSlug, from: g.target, to });
        if (!result.ok) {
          setErrors((e) => ({ ...e, [g.target]: result.error }));
          return false;
        }
      }
      return true;
    } finally {
      setBusy((b) => ({ ...b, [g.target]: false }));
    }
  };

  const repoint = async (g: DanglingGroup) => {
    if (!g.suggestion) return;
    if (await applyGroup(g, g.suggestion.title)) router.refresh();
  };
  const remove = async (g: DanglingGroup) => {
    if (await applyGroup(g, null)) router.refresh();
  };

  /** Generate the missing target page and wait for the run to finish. */
  const generate = async (g: DanglingGroup) => {
    if (generation.running) return;
    setErrors((e) => ({ ...e, [g.target]: "" }));
    const outcome = await generation.run({
      agent: { agentId, model, effort },
      topic: g.target,
    });
    if (outcome.ok) router.refresh();
    else if (!outcome.cancelled) {
      setErrors((e) => ({ ...e, [g.target]: outcome.message }));
    }
  };

  const repointAllConfident = async () => {
    setBulkBusy(true);
    try {
      let any = false;
      for (const g of confidentGroups) {
        if (g.suggestion && (await applyGroup(g, g.suggestion.title))) any = true;
      }
      if (any) router.refresh();
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <section className="mt-8">
      <div className="flex items-center gap-2">
        <Waypoints className="size-4 text-muted-foreground" />
        <h2 className="text-lg font-semibold tracking-tight">Page graph</h2>
        <span className="flex-1" />
        {canGenerate ? (
          <AgentModelBadge
            agents={agents}
            agentId={agentId}
            model={model}
            effort={effort}
          />
        ) : null}
      </div>

      {healthy ? (
        <p className="mt-2 flex items-center gap-1.5 text-sm text-muted-foreground">
          <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
          All cross-links resolve and every page is reachable.
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          {groups.length > 0 && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/50 px-4 py-3 dark:border-rose-900 dark:bg-rose-950/20">
              <div className="flex flex-wrap items-center gap-2">
                <p className="flex items-center gap-1.5 text-xs font-medium text-rose-900 dark:text-rose-100">
                  <Link2Off className="size-3.5" />
                  {dangling.length} dangling cross-link
                  {dangling.length === 1 ? "" : "s"} to {groups.length} missing
                  page{groups.length === 1 ? "" : "s"}
                </p>
                <span className="flex-1" />
                {confidentGroups.length > 0 && (
                  <button
                    onClick={repointAllConfident}
                    disabled={bulkBusy}
                    className="flex items-center gap-1.5 rounded-md bg-rose-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 dark:bg-rose-700 dark:hover:bg-rose-600"
                  >
                    {bulkBusy ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <Wrench className="size-3" />
                    )}
                    Re-point {confidentGroups.length} exact match
                    {confidentGroups.length === 1 ? "" : "es"}
                  </button>
                )}
              </div>

              <ul className="mt-2.5 space-y-3">
                {groups.map((g) => {
                  const isBusy =
                    busy[g.target] || bulkBusy || generatingTarget === g.target;
                  const err = errors[g.target];
                  return (
                    <li key={g.target} className="text-xs">
                      <p className="text-rose-900 dark:text-rose-100">
                        Missing:{" "}
                        <span className="font-medium">&ldquo;{g.target}&rdquo;</span>
                      </p>
                      <p className="mt-0.5 text-rose-900/80 dark:text-rose-100/80">
                        linked from{" "}
                        {g.sources.map((s, i) => (
                          <span key={`${s.fromSlug}-${i}`}>
                            {i > 0 && ", "}
                            <Link
                              href={pageUrl({
                                id: s.fromId,
                                slug: s.fromSlug,
                                title: s.fromTitle,
                              })}
                              className="font-medium underline-offset-2 hover:underline"
                            >
                              {s.fromTitle}
                            </Link>
                          </span>
                        ))}
                      </p>

                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        {g.suggestion ? (
                          <button
                            onClick={() => repoint(g)}
                            disabled={isBusy}
                            className="flex items-center gap-1.5 rounded-md border border-rose-300 bg-background px-2.5 py-1 text-xs font-medium text-rose-900 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:text-rose-100 dark:hover:bg-rose-950/40"
                          >
                            {isBusy ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              <ArrowRight className="size-3" />
                            )}
                            Re-point to &ldquo;{g.suggestion.title}&rdquo;
                            {!g.suggestion.confident && (
                              <span className="text-rose-700/70 dark:text-rose-300/70">
                                · review
                              </span>
                            )}
                          </button>
                        ) : (
                          canGenerate && (
                            <button
                              onClick={() => generate(g)}
                              disabled={isBusy || generation.running}
                              className="flex items-center gap-1.5 rounded-md border border-rose-300 bg-background px-2.5 py-1 text-xs font-medium text-rose-900 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:text-rose-100 dark:hover:bg-rose-950/40"
                            >
                              {isBusy ? (
                                <Loader2 className="size-3 animate-spin" />
                              ) : (
                                <Sparkles className="size-3" />
                              )}
                              Generate this page
                            </button>
                          )
                        )}
                        <button
                          onClick={() => remove(g)}
                          disabled={isBusy}
                          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-rose-900/70 hover:bg-rose-100/60 disabled:opacity-50 dark:text-rose-100/70 dark:hover:bg-rose-950/40"
                        >
                          <Trash2 className="size-3" />
                          Remove link{g.sources.length === 1 ? "" : "s"}
                        </button>
                      </div>
                      {err && (
                        <p className="mt-1 text-rose-700 dark:text-rose-300">{err}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {orphans.length > 0 && (
            <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs font-medium">
                  {orphans.length} unlinked page{orphans.length === 1 ? "" : "s"} —
                  no other page links here
                </p>
                <span className="flex-1" />
                <Link
                  href="/wiki/graph"
                  className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
                >
                  <Waypoints className="size-3" />
                  View in Graph
                </Link>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {orphans.length === 1 ? "This page is" : "These pages are"} already
                filed in the sidebar. Link from a related page to connect{" "}
                {orphans.length === 1 ? "it" : "them"} to the Page graph.
              </p>
              <ul className="mt-2 space-y-1">
                {orphans.map((o) => (
                  <li key={o.slug} className="text-xs text-muted-foreground">
                    <Link
                      href={pageUrl(o)}
                      className="font-medium text-foreground hover:underline"
                    >
                      {o.title}
                    </Link>{" "}
                    <span className="capitalize">({o.type})</span> — no inbound page
                    link.
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
