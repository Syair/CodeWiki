"use client";

/**
 * The two static panels around the Coverage Map canvas: the wiki-wide tier
 * stats in the header, and the inspector that opens on a leaf file.
 *
 * The inspector is the map's whole payoff — a file dot is only interesting if
 * it can say which Pages document it and offer the action that would close the
 * gap, so its footer is Plan / Open Area / Refresh Areas, not a dead end.
 */

import { ExternalLink, FileCode2, RefreshCw, Sparkles, X } from "lucide-react";
import type { CoverageMapNode, CoverageMapTier } from "@/lib/wiki/coverage/coverage-map";
import { pct } from "@/lib/format";
import { tierOf } from "./coverage-map-theme";
import { TIER_STYLE as TIER } from "../vocab";
import { Link } from "@/components/wiki/project-link";

export function Stat({
  tier,
  count,
  total,
}: {
  tier: CoverageMapTier;
  count: number;
  total: number;
}) {
  const info = TIER[tier];
  return (
    <div className="flex min-w-32 items-center gap-3 rounded-lg border border-border bg-background px-3 py-2">
      <span className={`size-2.5 rounded-full ${info.dotBg}`} />
      <div>
        <p className="text-[10px] text-muted-foreground">{info.label}</p>
        <p className="text-sm font-semibold tabular-nums">
          {count} <span className={`ml-1 text-[10px] font-medium ${info.text}`}>{pct(count, total)}</span>
        </p>
      </div>
    </div>
  );
}

export function FileInspector({
  node,
  onClose,
}: {
  node: CoverageMapNode;
  onClose: () => void;
}) {
  const info = TIER[tierOf(node)];
  return (
    <aside className="w-80 shrink-0 overflow-y-auto border-l border-border bg-background p-5">
      <div className="flex items-start gap-3">
        <FileCode2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="break-all font-mono text-sm font-semibold">{node.path}</p>
          <span className={`mt-2 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${info.chip}`}>
            {info.label}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Close file details"
        >
          <X className="size-4" />
        </button>
      </div>

      <dl className="mt-6 space-y-4 text-xs">
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Import degree</dt>
          <dd className="font-mono font-medium tabular-nums">{node.degree}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Area</dt>
          <dd className="max-w-40 text-right font-medium">{node.areaTitle ?? "No Area"}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Documented by</dt>
          <dd className="font-medium tabular-nums">{node.documentedBy.length} page{node.documentedBy.length === 1 ? "" : "s"}</dd>
        </div>
      </dl>

      {node.documentedBy.length > 0 ? (
        <section className="mt-6 border-t border-border pt-4">
          <h3 className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Covering pages
          </h3>
          <ul className="mt-2 space-y-1.5">
            {node.documentedBy.slice(0, 5).map((page) => (
              <li key={page.url}>
                <Link href={page.url} className="flex items-center gap-1.5 text-xs hover:underline">
                  <span className="min-w-0 flex-1 truncate">{page.title}</span>
                  <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="mt-7 space-y-2">
        {node.planUrl ? (
          <Link
            href={node.planUrl}
            className="flex w-full items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Sparkles className="size-3.5" />
            {node.areaTitle ? "Plan this Area" : "Plan this coverage gap"}
          </Link>
        ) : null}
        {node.areaUrl ? (
          <Link
            href={node.areaUrl}
            className="flex w-full items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs font-medium hover:bg-muted"
          >
            <ExternalLink className="size-3.5" />
            Open Area overview
          </Link>
        ) : (
          <Link
            href="/wiki/consolidate"
            className="flex w-full items-center justify-center gap-2 rounded-md border border-border px-3 py-2 text-xs font-medium hover:bg-muted"
          >
            <RefreshCw className="size-3.5" />
            Refresh Areas
          </Link>
        )}
      </div>
    </aside>
  );
}
