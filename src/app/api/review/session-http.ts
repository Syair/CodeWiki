/**
 * What every /api/review route shares: the session a request names, and the
 * payload a session answers with. Kept out of route.ts, which Next.js lets
 * export only handlers and route config.
 */

import { HttpError } from "@/app/api/http-errors";
import { getReviewSession, type ReviewSession } from "@/lib/review/session";
import type { ReviewPayload } from "@/lib/review/wire";

export function reviewPayload(session: ReviewSession): ReviewPayload {
  return { session: session.id, ...session.discovery };
}

/** The session a request names, or a 404 that tells the client to start over. */
export async function requireReviewSession(id: string | null): Promise<ReviewSession> {
  const session = id ? await getReviewSession(id) : null;
  if (!session) throw new HttpError(404, "This review is no longer open. Start the comparison again.");
  return session;
}

/** A candidate of the session by id, or a 404. */
export function requireCandidate(session: ReviewSession, id: string | null) {
  const candidate = id ? session.discovery.candidates.find((c) => c.id === id) : undefined;
  if (!candidate) throw new HttpError(404, "No such candidate in this review.");
  return candidate;
}
