"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/components/wiki/project-link";
import { activeUnknowns, reviewUnknowns, type UnknownReview } from "@/lib/wiki/feature-map/unknowns";
import { saveUnknownReviews } from "@/lib/wiki/map-generation/map-run-client";

export function UnknownEditor({ questions, value, onChange, disabled }: {
  questions: readonly string[];
  value: UnknownReview[];
  onChange: (reviews: UnknownReview[]) => void;
  disabled: boolean;
}) {
  const active = activeUnknowns(questions);
  if (!active.length) return null;
  const proposed = new Map(value.map((review) => [review.question, review]));
  const update = (question: string, next?: UnknownReview) => {
    if (next) proposed.set(question, next);
    else proposed.delete(question);
    onChange([...proposed.values()]);
  };
  const validation = value.some((review) => review.action === "merge" && !review.into)
    ? { ok: false, problem: "Choose the question to keep open." }
    : reviewUnknowns(active, [], value);
  const field = "w-full min-w-0 rounded-md border border-border bg-background p-2 text-xs disabled:opacity-50";
  return (
    <details className="mt-4 text-xs">
      <summary className="cursor-pointer font-medium">Review open questions ({active.length})</summary>
      <p className="my-2 text-muted-foreground">
        Only open questions inform later proposals. Merged and resolved questions keep their reasons in the Feature map.
      </p>
      <ul className="divide-y divide-border">
        {active.map((question) => {
          const review = proposed.get(question);
          const destinations = active.filter((other) => other !== question && !proposed.has(other));
          return (
            <li key={question} className="space-y-2 py-3 [overflow-wrap:anywhere]">
              <label className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_10rem]">
                {question}
                <select aria-label={question} className={field} disabled={disabled} value={review?.action ?? "keep"}
                  onChange={(event) => {
                    const reason = review?.reason ?? "";
                    const action = event.target.value;
                    update(question, action === "merge" ? { question, action, into: "", reason }
                      : action === "resolve" ? { question, action, reason } : undefined);
                  }}>
                  <option value="keep">Keep open</option>
                  <option value="resolve">Mark resolved</option>
                  {active.length > 1 && <option value="merge" disabled={!destinations.length}>Merge into…</option>}
                </select>
              </label>
              {review?.action === "merge" && (
                <select className={field} disabled={disabled} aria-label={`Keep open instead of ${question}`}
                  value={destinations.includes(review.into) ? review.into : ""}
                  onChange={(event) => update(question, { ...review, into: event.target.value })}>
                  <option value="">Choose the question to keep…</option>
                  {destinations.map((other) => <option key={other} value={other}>{other}</option>)}
                </select>
              )}
              {review && (
                <label className="block space-y-1">
                  <span>Reason for this decision</span>
                  <textarea aria-label={`Reason for ${question}`} className={field} disabled={disabled} maxLength={2000}
                    value={review.reason} onChange={(event) => update(question, { ...review, reason: event.target.value })} />
                </label>
              )}
            </li>
          );
        })}
      </ul>
      {!validation.ok && <p role="status" className="mt-2 text-amber-800 dark:text-amber-300">{validation.problem}</p>}
    </details>
  );
}

export function SavedUnknowns({ revision, active }: { revision: string; active: string[] }) {
  const [reviews, setReviews] = useState<UnknownReview[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  async function save() {
    if (saving) return;
    setSaving(true);
    setError(null);
    const result = await saveUnknownReviews(revision, reviews);
    if (result.ok) router.refresh();
    else {
      setError(result.error);
      setSaving(false);
    }
  }
  return (
    <div className="mt-4 border-t border-border">
      <UnknownEditor questions={active} value={reviews} onChange={setReviews} disabled={saving} />
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
      {reviews.length > 0 && (
        <Button className="mt-3" size="sm" disabled={saving || !reviewUnknowns(active, [], reviews).ok} onClick={() => void save()}>
          {saving ? "Saving…" : "Save question decisions"}
        </Button>
      )}
    </div>
  );
}
