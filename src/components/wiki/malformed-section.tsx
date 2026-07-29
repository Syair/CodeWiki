"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FileWarning, Loader2, Wrench } from "lucide-react";
import type { MalformedPage } from "@/lib/wiki/format-health";
import { runGeneration } from "@/lib/wiki/gen-events";
import type { Agent } from "./use-agents";
import { pageUrl } from "@/lib/wiki/page-url";
import { AgentModelBadge } from "./agent-model-control";

/**
 * "Malformed pages" section of the drift dashboard. Drift covers page→code
 * references and Page graph covers page→page links; this covers the page
 * files themselves — pages that no longer parse as valid wiki MDX, usually
 * because an external agent edited them in place. Each is one click from a
 * reformat: an agent re-authors the page's format (frontmatter, components,
 * links) while preserving its content. Bulk runs are sequential — one agent
 * at a time keeps the machine usable, same as bulk regen.
 */
export function MalformedSection({
  malformed,
  agents,
  agentId,
  model,
  effort,
  disabled,
}: {
  malformed: MalformedPage[];
  agents: Agent[] | null;
  agentId: string;
  model: string;
  effort: string;
  /** True while the dashboard's bulk regen is running — don't compete. */
  disabled: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const canReformat =
    !!agentId && (agents?.some((a) => a.available) ?? false) && !disabled;

  if (malformed.length === 0) return null;

  const reformatOne = async (slug: string): Promise<boolean> => {
    setBusy((b) => ({ ...b, [slug]: true }));
    setErrors((e) => ({ ...e, [slug]: "" }));
    try {
      const outcome = await runGeneration({
        agentId,
        profile: "maintenance",
        model,
        effort,
        overwriteSlug: slug,
        reformat: true,
      });
      if (!outcome.ok && !outcome.cancelled) {
        setErrors((e) => ({ ...e, [slug]: outcome.message }));
      }
      return outcome.ok;
    } finally {
      setBusy((b) => ({ ...b, [slug]: false }));
    }
  };

  const reformat = async (slug: string) => {
    if (await reformatOne(slug)) router.refresh();
  };

  const reformatAll = async () => {
    setBulkBusy(true);
    try {
      let any = false;
      for (const p of malformed) {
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
            disabled={bulkBusy}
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
          const isBusy = busy[p.slug] || bulkBusy;
          const err = errors[p.slug];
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
                <button
                  onClick={() => reformat(p.slug)}
                  disabled={!canReformat || isBusy}
                  className="flex items-center gap-1.5 rounded-md border border-fuchsia-300 bg-background px-2.5 py-1 text-xs font-medium text-fuchsia-900 hover:bg-fuchsia-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-fuchsia-800 dark:text-fuchsia-100 dark:hover:bg-fuchsia-950/40"
                >
                  {isBusy ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <Wrench className="size-3" />
                  )}
                  {isBusy ? "Reformatting…" : "Reformat"}
                </button>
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
            </li>
          );
        })}
      </ul>
    </div>
  );
}
