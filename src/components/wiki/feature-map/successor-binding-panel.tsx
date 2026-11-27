"use client";

import { useState } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { describeFailure } from "@/lib/http/action-result";
import type { SuccessorLink, SuccessorPage } from "@/lib/wiki/map-integrator/successor-binding";
import { applySuccessorBind, previewSuccessorBind } from "@/lib/wiki/map-integrator/successor-binding-client";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";

/**
 * Bind a Feature's link to a dissolved Page to the successor the wiki
 * recorded. The review names the successor as the wiki holds it now and the
 * map revision it was read at; applying writes through the Map integrator only
 * against that revision. No Agent is called.
 */
export function SuccessorBindingPanel({
  featureId,
  link,
  what,
}: {
  featureId: string;
  link: SuccessorLink;
  /** "Page link" or "State chart link", for the button and the review. */
  what: string;
}) {
  const router = useRouter();
  const [review, setReview] = useState<{ revision: string; successor: SuccessorPage } | null>(null);
  const [done, setDone] = useState<{ state: "bound" | "unchanged"; successor: SuccessorPage } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const showReview = async () => {
    setBusy(true);
    setError(null);
    const result = await previewSuccessorBind(featureId, link);
    setBusy(false);
    if (!result.ok) {
      setError(describeFailure(result, "The binding"));
      return;
    }
    if (result.data.state === "unchanged") {
      setDone({ state: "unchanged", successor: result.data.successor });
      router.refresh();
      return;
    }
    setReview({ revision: result.data.revision, successor: result.data.successor });
  };

  const apply = async () => {
    if (!review) return;
    setBusy(true);
    setError(null);
    const result = await applySuccessorBind(featureId, link, review.revision);
    setBusy(false);
    if (!result.ok) {
      setReview(null);
      setError(describeFailure(result, "The binding"));
      return;
    }
    setDone({ state: result.data.state, successor: result.data.successor });
    setReview(null);
    router.refresh();
  };

  if (done) {
    return (
      <p role="status" className="mt-1 flex basis-full items-start gap-2 text-xs text-emerald-800 dark:text-emerald-200">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        {done.state === "bound"
          ? `The ${what} now leads to “${done.successor.title}”. The map is on disk and uncommitted.`
          : `The ${what} already leads to “${done.successor.title}”. Nothing was written.`}
      </p>
    );
  }

  return (
    <div className="mt-1 basis-full text-xs" data-successor-binding={review ? "review" : "offer"}>
      {review && (
        <p className="mb-1.5 text-muted-foreground">
          The {what} will lead to “{review.successor.title}” <code className="font-mono">{review.successor.pageId}</code>
          , the Page this wiki recorded as taking its place. Nothing else in the map changes.
        </p>
      )}
      {error && (
        <p role="alert" className="mb-1.5 flex items-start gap-2 text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {review ? (
          <>
            <Button size="sm" onClick={() => void apply()} disabled={busy}>
              {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              Bind to the successor
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setReview(null)} disabled={busy}>
              Cancel
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" onClick={() => void showReview()} disabled={busy}>
            {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Review the binding
          </Button>
        )}
      </div>
    </div>
  );
}
