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
                {dangling.length === 1 ? "" : "s"} — the target title matches
                no page
              </p>
              <ul className="mt-2 space-y-1">
                {dangling.map((d, i) => (
                  <li key={i} className="text-xs text-rose-900/90 dark:text-rose-100/90">
                    <Link
                      href={`/wiki/${d.fromSlug}`}
                      className="font-medium hover:underline"
                    >
                      {d.fromTitle}
                    </Link>{" "}
                    links to &ldquo;{d.target}&rdquo;, which doesn&rsquo;t
                    exist. Rename the link or generate that page.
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
