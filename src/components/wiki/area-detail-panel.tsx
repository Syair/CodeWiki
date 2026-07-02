"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2, Layers, ArrowRight } from "lucide-react";
import { readActionResponse } from "@/lib/http/action-result";

/**
 * Round-2 deepening affordance (ADR-0022, COD-40). Shown only on Area overview
 * pages: lets the reader generate the Area's detail pages on demand. POSTs to
 * /api/area/detail, which proposes pages scoped to the Area's files and
 * generates each as a child of this overview.
 */

type CreatedChild = { title: string; status: string; slug?: string; url?: string };

export function AreaDetailPanel({ slug }: { slug: string }) {
  const [state, setState] = useState<"idle" | "running" | "done" | "error">("idle");
  const [children, setChildren] = useState<CreatedChild[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setState("running");
    setError(null);
    try {
      const res = await fetch("/api/area/detail", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug }),
      });
      const result = await readActionResponse<{ created?: CreatedChild[] }>(res);
      if (!result.ok) {
        setError(result.error);
        setState("error");
        return;
      }
      setChildren(result.data.created ?? []);
      setState("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState("error");
    }
  }

  return (
    <section className="mt-6 rounded-lg border border-border bg-muted/30 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-start gap-2">
          <Layers className="mt-0.5 size-4 shrink-0 text-indigo-600 dark:text-indigo-300" />
          <div>
            <p className="text-sm font-medium">Detail pages for this area</p>
            <p className="text-xs text-muted-foreground">
              Generate the flows, modules, and reference pages under this
              subsystem — scoped to the files it cites.
            </p>
          </div>
        </div>
        <button
          onClick={run}
          disabled={state === "running"}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-60"
        >
          {state === "running" ? (
            <>
              <Loader2 className="size-3.5 animate-spin" /> Planning…
            </>
          ) : (
            <>Plan detail pages</>
          )}
        </button>
      </div>

      {state === "error" && error && (
        <p className="mt-3 rounded border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </p>
      )}

      {state === "done" && (
        <ul className="mt-3 space-y-1">
          {children.length === 0 && (
            <li className="text-xs text-muted-foreground">No pages were created.</li>
          )}
          {children.map((c) => (
            <li key={c.title}>
              {c.slug ? (
                <Link
                  href={`/wiki/${c.slug}`}
                  className="inline-flex items-center gap-1.5 text-sm text-indigo-700 hover:underline dark:text-indigo-300"
                >
                  <ArrowRight className="size-3" />
                  {c.title}
                  <span className="text-xs text-muted-foreground">({c.status})</span>
                </Link>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                  {c.title} <span className="text-xs">({c.status})</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
