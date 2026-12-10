/** The Project Ask transcript limits apply on both sides of the HTTP request. */
export const ASK_TRANSCRIPT_WINDOW = 6;
export const MAX_ANSWER_PAGES = 8;
const MAX_TURN_CHARS = 8_000;

export type AskTurn = {
  question: string;
  answer: string;
  /** Slugs the answer landed on. References resolve again on the server. */
  pageSlugs: string[];
};

/** Bound client-held history and drop malformed turns. */
export function parseAskTranscript(value: unknown): AskTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: AskTurn[] = [];
  for (const item of value.slice(-ASK_TRANSCRIPT_WINDOW)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.question !== "string" || typeof record.answer !== "string") continue;
    const pageSlugs = Array.isArray(record.pageSlugs)
      ? record.pageSlugs.filter((s): s is string => typeof s === "string").slice(0, MAX_ANSWER_PAGES)
      : [];
    turns.push({
      question: record.question.slice(0, MAX_TURN_CHARS),
      answer: record.answer.slice(0, MAX_TURN_CHARS),
      pageSlugs,
    });
  }
  return turns;
}
