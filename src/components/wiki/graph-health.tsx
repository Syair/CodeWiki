"use client";

import Link from "next/link";
import { Check, Link2Off, Waypoints } from "lucide-react";
import type { GraphHealth } from "@/lib/wiki/graph";

/**
 * "Graph health" section of the drift dashboard. Drift covers page→code
 * references; this covers page→page links — dangling CrossLinks (target
 * title matches no page) and orphans (no inbound links, unreachable by
 * graph navigation).
 */
export function GraphHealthSection({ graph }: { graph: GraphHealth }) {
  const { dangling, orphans } = graph;
  const healthy = dangling.length === 0 && orphans.length === 0;

  // Group dangling links by the missing target so a page everyone links to
  // shows once with its inbound list, instead of one near-identical row per
  // link (which read as repetitive noise).
  const byTarget = new Map<string, { fromSlug: string; fromTitle: string }[]>();
  for (const d of dangling) {
    const list = byTarget.get(d.target) ?? [];
    list.push({ fromSlug: d.fromSlug, fromTitle: d.fromTitle });
    byTarget.set(d.target, list);
  }
  const danglingGroups = [...byTarget.entries()];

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
          {dangling.length > 0 && (
            <div className="rounded-lg border border-rose-200 bg-rose-50/50 px-4 py-3 dark:border-rose-900 dark:bg-rose-950/20">
              <p className="flex items-center gap-1.5 text-xs font-medium text-rose-900 dark:text-rose-100">
                <Link2Off className="size-3.5" />
                {dangling.length} dangling cross-link
                {dangling.length === 1 ? "" : "s"} to {danglingGroups.length}{" "}
                missing page{danglingGroups.length === 1 ? "" : "s"} — rename the
                link or generate the target
              </p>
              <ul className="mt-2.5 space-y-2.5">
                {danglingGroups.map(([target, sources]) => (
                  <li key={target} className="text-xs">
                    <p className="text-rose-900 dark:text-rose-100">
                      Missing:{" "}
                      <span className="font-medium">
                        &ldquo;{target}&rdquo;
                      </span>
                    </p>
                    <p className="mt-0.5 text-rose-900/80 dark:text-rose-100/80">
                      linked from{" "}
                      {sources.map((s, i) => (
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
                  </li>
                ))}
              </ul>
            </div>
          )}

          {orphans.length > 0 && (
            <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
              <p className="text-xs font-medium">
                {orphans.length} orphan page{orphans.length === 1 ? "" : "s"} —
                no other page links here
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
                    <span className="capitalize">({o.type})</span> — reachable
                    only from the sidebar.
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
