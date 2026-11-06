/**
 * The workbench's calls to /api/review. Every read names the session, so it
 * reads the pinned snapshot even after the checkout has moved; a 404 means
 * the session closed and the person has to start the comparison again.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type {
  ReviewAnswer,
  ReviewDiffWire,
  ReviewExplanation,
  ReviewPayload,
  ReviewRefs,
  ReviewSourceWire,
  ReviewTurn,
  ReviewWikiWire,
} from "@/lib/review/wire";

export class ReviewHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The session is gone (closed, evicted, idle, or the server restarted). */
export const isSessionGone = (err: unknown) => err instanceof ReviewHttpError && err.status === 404 && /no longer open/.test(err.message);

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new ReviewHttpError(res.status, body?.error ?? `Request failed (${res.status})`);
  return body as T;
}

const post = (body: unknown, signal?: AbortSignal): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
  ...(signal ? { signal } : {}),
});

/** The Agent fields of a request body, as `agentSelectionBody` encodes a picker selection. */
export type AgentChoice = ReturnType<typeof agentSelectionBody>;

export type ReviewRange = { comparison: "branch"; base: string; head: string } | { comparison: "commits"; before: string; head: string };

export const fetchRefs = () => call<ReviewRefs>("/api/review/refs");

export const openReview = (range: ReviewRange, signal?: AbortSignal) => call<ReviewPayload>("/api/review", post(range, signal));

export const closeReview = (session: string) =>
  fetch(`/api/review?session=${encodeURIComponent(session)}`, { method: "DELETE", keepalive: true }).catch(() => undefined);

export function fetchSource(session: string, side: "before" | "head", unit: { path: string; symbol: string | null; lines: [number, number] | null }, signal?: AbortSignal) {
  const q = new URLSearchParams({ session, side, path: unit.path });
  if (unit.lines) q.set("lines", `${unit.lines[0]}-${unit.lines[1]}`);
  else if (unit.symbol) q.set("symbol", unit.symbol);
  return call<ReviewSourceWire>(`/api/review/source?${q}`, { signal });
}

export const fetchDiff = (session: string, path: string, signal?: AbortSignal) =>
  call<ReviewDiffWire>(`/api/review/diff?${new URLSearchParams({ session, path })}`, { signal });

export const fetchWiki = (session: string, candidate: string, signal?: AbortSignal) =>
  call<ReviewWikiWire>(`/api/review/wiki?${new URLSearchParams({ session, candidate })}`, { signal });

export const requestExplanation = (session: string, candidate: string, agent: AgentChoice) =>
  call<ReviewExplanation>("/api/review/explain", post({ session, candidate, ...agent }));

export const cancelExplanation = (session: string, candidate: string) =>
  call<{ cancelled: number }>(`/api/review/explain?${new URLSearchParams({ session, candidate })}`, { method: "DELETE" });

export const askFollowUp = (session: string, candidate: string, question: string, transcript: ReviewTurn[], agent: AgentChoice, signal?: AbortSignal) =>
  call<ReviewAnswer>("/api/review/ask", post({ session, candidate, question, transcript, ...agent }, signal));
