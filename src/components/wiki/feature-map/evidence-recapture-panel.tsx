"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { describeFailure } from "@/lib/http/action-result";
import type { RecaptureFeature } from "@/lib/wiki/map-integrator/evidence-recapture";
import { applyRecapture, previewRecapture } from "@/lib/wiki/map-integrator/evidence-recapture-client";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";
import { plural } from "./plural";

type Review = { revision: string; head: string; features: RecaptureFeature[] };

/**
 * The Feature map's offer to capture again the Map evidence whose capture
 * names a commit off the Trunk's first-parent line, as a branch merged with a
 * merge commit leaves it. The review lists each Feature and what is done with
 * it: captured again at HEAD when its content is what was captured, or left
 * for a run to judge when it changed. Applying writes through the Map
 * integrator against the reviewed revision. No Agent is called.
 */
export function EvidenceRecapturePanel({ count }: { count: number }) {
  const router = useRouter();
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ recaptured: number; reported: number } | null>(null);

  const showReview = async () => {
    setBusy(true);
    setError(null);
    const result = await previewRecapture();
    setBusy(false);
    if (!result.ok) {
      setError(describeFailure(result, "The recapture"));
      return;
    }
    setReview(result.data);
  };

  const apply = async () => {
    if (!review) return;
    setBusy(true);
    setError(null);
    const result = await applyRecapture(review.revision);
    setBusy(false);
    if (!result.ok) {
      setReview(null);
      setError(describeFailure(result, "The recapture"));
      return;
    }
    setDone({ recaptured: result.data.recaptured.length, reported: result.data.reported.length });
    setReview(null);
    router.refresh();
  };

  if (done) {
    return (
      <p role="status" className="mb-4 flex items-start gap-2 text-xs text-emerald-800 dark:text-emerald-200">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        {plural(done.recaptured, "Feature")} captured again on the Trunk.
        {done.reported > 0 && ` ${done.reported} left for a Feature update: their code changed since.`} The map is on
        disk and uncommitted.
      </p>
    );
  }

  const recapture = review?.features.filter((feature) => feature.state === "recapture") ?? [];
  return (
    <div
      role="note"
      data-evidence-recapture={review ? "review" : "offer"}
      className={`mb-4 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm md:border-l-[3px] md:border-l-primary md:py-2.5 ${!review && !error ? "@3xl:flex @3xl:items-center @3xl:gap-4" : ""}`}
    >
      <p>
        {plural(count, "Feature")} {count === 1 ? "holds" : "hold"}{" "}
        Map evidence captured at a commit off the
        Trunk&apos;s first-parent line, as a branch merged with a merge commit leaves it. Such a capture does not say
        what the Trunk held.
      </p>
      {review && (
        <div className="mt-2" data-evidence-recapture-review>
          <p className="text-xs text-muted-foreground">
            Captured again at <code className="font-mono">{review.head}</code> only where the code is what was
            captured; a Feature whose code changed is left for a Feature update.
          </p>
          <ul className="mt-1.5 space-y-1 text-xs">
            {review.features.map((feature) => (
              <li key={feature.featureId} data-recapture-state={feature.state}>
                <span className="font-medium">{feature.name}</span>:{" "}
                {feature.state === "recapture" ? "captured again" : `left as it is. ${feature.reasons.join(" ")}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      <div className={`mt-2 flex flex-wrap items-center gap-2 ${!review && !error ? "@3xl:mt-0 @3xl:shrink-0" : ""}`}>
        {review ? (
          <>
            <Button size="sm" onClick={() => void apply()} disabled={busy || recapture.length === 0}>
              {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              Capture {plural(recapture.length, "Feature")} again
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setReview(null)} disabled={busy}>
              Cancel
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" onClick={() => void showReview()} disabled={busy}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Review capturing it again on the Trunk
          </Button>
        )}
      </div>
    </div>
  );
}
