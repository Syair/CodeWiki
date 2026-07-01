"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Check,
  Combine,
  Link2Off,
  Loader2,
  Sparkles,
  Trash2,
  Waypoints,
  Wrench,
} from "lucide-react";
import type { GraphHealth, RepointSuggestion } from "@/lib/wiki/page-graph";

type Agent = { id: string; name: string; available: boolean };

type Source = { fromSlug: string; fromTitle: string };
type DanglingGroup = {
  target: string;
  suggestion: RepointSuggestion | null;
  sources: Source[];
};

/**
 * "Graph health" section of the drift dashboard. Drift covers page→code
 * references; this covers page→page links — dangling CrossLinks (target title
 * matches no page) and orphans (no inbound links). Each dangling link is
 * actionable: re-point it to the page it almost certainly meant (most are mere
 * title drift), generate the missing target, or remove the link. Re-pointing a
 * link also de-orphans its target.
 */
export function GraphHealthSection({
  graph,
  agents,
  agentId,
}: {
  graph: GraphHealth;
  agents: Agent[] | null;
  agentId: string;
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
    g.sources.push({ fromSlug: d.fromSlug, fromTitle: d.fromTitle });
    byTarget.set(d.target, g);
  }
  const groups = [...byTarget.values()];
  const confidentGroups = groups.filter((g) => g.suggestion?.confident);

  const post = (slug: string, from: string, to: string | null) =>
    fetch("/api/repair/crosslink", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug, from, to }),
    });

  /** Apply `to` (re-point) or null (remove) to every source of a target. */
  const applyGroup = async (g: DanglingGroup, to: string | null) => {
    setBusy((b) => ({ ...b, [g.target]: true }));
    setErrors((e) => ({ ...e, [g.target]: "" }));
    try {
      for (const s of g.sources) {
        const res = await post(s.fromSlug, g.target, to);
        if (!res.ok) {
          const text = await res.text();
          setErrors((e) => ({ ...e, [g.target]: text }));
          return false;
        }
      }
      return true;
    } catch (err) {
      setErrors((e) => ({
        ...e,
        [g.target]: err instanceof Error ? err.message : String(err),
      }));
      return false;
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

  /** Stream a generate of the missing target page to completion. */
  const generate = async (g: DanglingGroup) => {
    setBusy((b) => ({ ...b, [g.target]: true }));
    setErrors((e) => ({ ...e, [g.target]: "" }));
    try {
      const res = await fetch("/api/generate/page", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId, topic: g.target }),
      });
      if (!res.ok || !res.body) {
        const text = res.ok ? "No response body" : await res.text();
        setErrors((e) => ({ ...e, [g.target]: text }));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let failure: string | null = null;
      let done = false;
      while (true) {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line) as {
              kind: string;
              message?: string;
              errors?: string[];
              phase?: string;
            };
            if (ev.kind === "done") done = true;
            if (ev.kind === "error")
              failure = ev.message || ev.errors?.join("; ") || `Failed in ${ev.phase}`;
          } catch {
            // skip malformed frames
          }
        }
      }
      if (!done && failure) setErrors((e) => ({ ...e, [g.target]: failure! }));
      if (done) router.refresh();
    } catch (err) {
      setErrors((e) => ({
        ...e,
        [g.target]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setBusy((b) => ({ ...b, [g.target]: false }));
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
                  const isBusy = busy[g.target] || bulkBusy;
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
                              href={`/wiki/${s.fromSlug}`}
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
                              disabled={isBusy}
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
                  {orphans.length} orphan page{orphans.length === 1 ? "" : "s"} — no
                  other page links here
                </p>
                <span className="flex-1" />
                <Link
                  href="/wiki/consolidate"
                  className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-muted"
                >
                  <Combine className="size-3" />
                  File in Consolidate
                </Link>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                Many resolve once the dangling links above are re-pointed — those
                links are what should reach these pages.
              </p>
              <ul className="mt-2 space-y-1">
                {orphans.map((o) => (
                  <li key={o.slug} className="text-xs text-muted-foreground">
                    <Link
                      href={`/wiki/${o.slug}`}
                      className="font-medium text-foreground hover:underline"
                    >
                      {o.title}
                    </Link>{" "}
                    <span className="capitalize">({o.type})</span> — reachable only
                    from the sidebar.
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
