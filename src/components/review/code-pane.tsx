"use client";

/**
 * The middle column: why a candidate is listed, the diff of the changed files
 * that reached it, and its own source at either side of the snapshot. With a
 * file picked from the full change list instead, just that file's diff.
 */

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { SourceView } from "@/components/wiki/citation-modal";
import { describeEvidence } from "@/lib/review/reasons";
import type { ReviewCandidate } from "@/lib/review/types";
import type { ReviewDiffWire, ReviewSourceWire } from "@/lib/review/wire";
import { SourceChip } from "./candidate-list";
import { fetchDiff, fetchSource } from "./review-client";

type Loaded<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "error"; message: string };

/** Fetch on key change, dropping a late answer for an earlier key. */
function useLoaded<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>, onError?: (err: unknown) => void): Loaded<T> | null {
  const [loaded, setLoaded] = useState<{ key: string; value: Loaded<T> } | null>(null);
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    load(controller.signal).then(
      (value) => setLoaded({ key, value: { state: "ready", value } }),
      (err: unknown) => {
        if (controller.signal.aborted) return;
        onError?.(err);
        setLoaded({ key, value: { state: "error", message: err instanceof Error ? err.message : String(err) } });
      },
    );
    return () => controller.abort();
    // `load` closes over exactly what `key` names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!key) return null;
  return loaded?.key === key ? loaded.value : { state: "loading" };
}

function Pending() {
  return (
    <div className="flex items-center gap-2 px-4 py-6 text-xs text-muted-foreground">
      <Loader2 className="size-3.5 animate-spin" /> Loading…
    </div>
  );
}

export function DiffView({ session, path, onError }: { session: string; path: string; onError(err: unknown): void }) {
  const diff = useLoaded<ReviewDiffWire>(`${session} ${path}`, (signal) => fetchDiff(session, path, signal), onError);
  if (!diff || diff.state === "loading") return <Pending />;
  if (diff.state === "error") return <p className="px-4 py-3 text-xs text-destructive">{diff.message}</p>;
  const lines = diff.value.diff.split("\n");
  return (
    <section aria-label={`Diff of ${path}`}>
    {/* Focusable so a keyboard can scroll a wide diff. */}
    <pre tabIndex={0} className="overflow-x-auto py-2 text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
      {lines.map((line, i) => {
        const tone = line.startsWith("@@")
          ? "bg-muted/60 text-muted-foreground"
          : line.startsWith("+") && !line.startsWith("+++")
            ? "bg-emerald-500/10 text-emerald-900 dark:text-emerald-200"
            : line.startsWith("-") && !line.startsWith("---")
              ? "bg-rose-500/10 text-rose-900 dark:text-rose-200"
              : "";
        return (
          <div key={i} className={`px-4 font-mono whitespace-pre ${tone}`}>
            {line || " "}
          </div>
        );
      })}
      {diff.value.truncated && <div className="px-4 pt-2 text-muted-foreground">Diff cut at its size limit.</div>}
    </pre>
    </section>
  );
}

function CandidateSource({ session, candidate, onError }: { session: string; candidate: ReviewCandidate; onError(err: unknown): void }) {
  const [side, setSide] = useState<"head" | "before">("head");
  const source = useLoaded<ReviewSourceWire>(`${session} ${candidate.id} ${side}`, (signal) => fetchSource(session, side, candidate.unit, signal), onError);
  return (
    <section aria-label="Candidate source">
      <div className="flex items-center gap-2 border-y border-border bg-muted/30 px-4 py-1.5">
        <h3 className="min-w-0 flex-1 truncate font-mono text-xs">{candidate.unit.key}</h3>
        <div role="group" aria-label="Snapshot side" className="flex rounded-md border border-border text-[11px]">
          {(["before", "head"] as const).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={side === s}
              onClick={() => setSide(s)}
              className={`px-2 py-0.5 first:rounded-l-md last:rounded-r-md ${side === s ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
            >
              {s}
            </button>
          ))}
        </div>
      </div>
      {!source || source.state === "loading" ? (
        <Pending />
      ) : source.state === "error" ? (
        <p className="px-4 py-3 text-xs text-destructive">{source.message}</p>
      ) : (
        <div tabIndex={0} role="region" aria-label={`Source of ${candidate.unit.key}`} className="overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
          <SourceView data={source.value} />
        </div>
      )}
    </section>
  );
}

export function CandidateCode({ session, candidate, onError }: { session: string; candidate: ReviewCandidate; onError(err: unknown): void }) {
  const files = [...new Set(candidate.triggers.map((t) => t.split("#")[0]))];
  const [file, setFile] = useState(files[0]);
  const shown = files.includes(file) ? file : files[0];
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <section aria-label="Why it is listed" className="px-4 py-3">
        <h3 className="mb-2 text-xs font-semibold">Why it is listed</h3>
        <ul className="space-y-1.5 text-xs">
          {candidate.evidence.map((e, i) => (
            <li key={i} className="flex items-start gap-2">
              <SourceChip source={e.source} />
              <span className="min-w-0 flex-1">
                {describeEvidence(e)}{" "}
                <span className="text-muted-foreground" title="How many candidates this same evidence listed. Shown, not used in the order.">
                  · listed {e.fanOut} {e.fanOut === 1 ? "candidate" : "candidates"}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-label="Changed code that reached it">
        <div className="flex flex-wrap items-center gap-1 border-y border-border bg-muted/30 px-4 py-1.5">
          <h3 className="mr-2 text-xs font-semibold">Diff</h3>
          {files.map((f) => (
            <button
              key={f}
              type="button"
              aria-pressed={f === shown}
              onClick={() => setFile(f)}
              className={`max-w-full truncate rounded px-1.5 py-0.5 font-mono text-[11px] ${f === shown ? "bg-background shadow-sm ring-1 ring-border" : "text-muted-foreground hover:text-foreground"}`}
            >
              {f}
            </button>
          ))}
        </div>
        {shown && <DiffView session={session} path={shown} onError={onError} />}
      </section>

      <CandidateSource key={candidate.id} session={session} candidate={candidate} onError={onError} />
    </div>
  );
}
