import { z } from "zod";
import { normalizedText as key } from "@/lib/util/text-fold";

const question = z.string().regex(/\S/, "Choose an open question.");
const reason = z.string().trim().min(1, "Explain the decision.").max(2000);
export const UnknownReviewSchema = z.discriminatedUnion("action", [
  z.strictObject({ question, action: z.literal("resolve"), reason }),
  z.strictObject({ question, action: z.literal("merge"), into: question, reason }),
]);
export type UnknownReview = z.infer<typeof UnknownReviewSchema>;

/** Rewind each decision. A merge must point to a question that was open at that time. */
export function invalidReviewIndex(questions: readonly string[], history: readonly UnknownReview[]): number | null {
  const open = new Set(questions.map(key));
  for (let index = history.length - 1; index >= 0; index--) {
    const review = history[index]!;
    const name = key(review.question);
    if (open.has(name) || (review.action === "merge" && !open.has(key(review.into)))) return index;
    open.add(name);
  }
  return null;
}

/** Suppress an answered question even when a later proposal changes its casing. */
export function activeUnknowns(questions: readonly string[], history: readonly UnknownReview[] = []) {
  const seen = new Set(history.map((review) => key(review.question)));
  return questions.filter((question) => {
    const normalized = key(question);
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

export function reviewUnknowns(
  questions: readonly string[],
  history: readonly UnknownReview[],
  decisions: readonly UnknownReview[],
): { ok: true; unknowns: string[]; unknownReviews?: UnknownReview[] } | { ok: false; problem: string } {
  if (decisions.length === 0) {
    return { ok: true, unknowns: [...questions], ...(history.length && { unknownReviews: [...history] }) };
  }
  const parsed = z.array(UnknownReviewSchema).safeParse(decisions);
  if (!parsed.success) return { ok: false, problem: "Choose an action and explain each decision in 1–2,000 characters." };
  const active = new Set(activeUnknowns(questions, history));
  const reviewed = new Set<string>();
  for (const review of parsed.data) {
    if (!active.has(review.question) || reviewed.has(review.question)) {
      return { ok: false, problem: "Review each open question only once. Reload if the questions changed." };
    }
    reviewed.add(review.question);
  }
  for (const review of parsed.data) {
    if (review.action === "merge" && (!active.has(review.into) || reviewed.has(review.into))) {
      return { ok: false, problem: "Merge into a different question that stays open." };
    }
  }
  const unknownReviews = [...history, ...parsed.data];
  return {
    ok: true,
    unknowns: activeUnknowns(questions, unknownReviews),
    ...(unknownReviews.length > 0 && { unknownReviews }),
  };
}
