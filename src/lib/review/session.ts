/**
 * Review sessions (ADR-0070 "State"): one open snapshot, its discovery and
 * the Agent work done on it, held in this process's memory and nowhere else.
 * A session owns its worktrees until it is closed, evicted or idles out;
 * every read a route makes goes through the session, so a request can never
 * swap in the active project or the current HEAD.
 */

import { randomUUID } from "node:crypto";

import type { WikiTarget } from "@/lib/wiki/store/target";
import { discoverCandidates } from "./discover";
import { openReviewSnapshot, type OpenReviewSnapshot } from "./snapshot";
import type { ReviewDiscovery, ReviewRequest } from "./types";

/** Sessions kept at once; opening one more closes the least recently used. */
export const MAX_REVIEW_SESSIONS = 3;
/** A session nobody has read for this long is closed on the next access. */
export const REVIEW_IDLE_MS = 30 * 60_000;

export type ReviewSession = {
  id: string;
  /**
   * The project the session was opened for: the person's own clone. Only Lag
   * reads it, on that clone's Trunk basis; everything else reads the snapshot.
   */
  target: WikiTarget;
  open: OpenReviewSnapshot;
  discovery: ReviewDiscovery;
  lastUsed: number;
  /** Agent work in flight for this session; closing the session aborts it. */
  controllers: Set<AbortController>;
  /** Per-session memo for whatever the routes want to keep (explanations, follow-ups). */
  memo: Map<string, unknown>;
};

type Store = { sessions: Map<string, ReviewSession> };
// One store per process, kept on globalThis so a dev-server module reload
// does not orphan worktrees an older module instance opened.
const store: Store = ((globalThis as { __codewikiReview?: Store }).__codewikiReview ??= { sessions: new Map() });

async function close(session: ReviewSession): Promise<void> {
  store.sessions.delete(session.id);
  for (const controller of session.controllers) controller.abort();
  session.controllers.clear();
  await session.open.release();
}

async function sweep(now = Date.now()): Promise<void> {
  const idle = [...store.sessions.values()].filter((s) => now - s.lastUsed > REVIEW_IDLE_MS);
  await Promise.allSettled(idle.map(close));
}

/** Open a snapshot, discover its candidates and keep both as a new session. */
export async function createReviewSession(target: WikiTarget, request: ReviewRequest, opts: { signal?: AbortSignal } = {}): Promise<ReviewSession> {
  await sweep();
  const open = await openReviewSnapshot(target, request, opts);
  let discovery: ReviewDiscovery;
  try {
    discovery = await discoverCandidates(open, { signal: opts.signal });
  } catch (err) {
    await open.release();
    throw err;
  }
  const session: ReviewSession = {
    id: randomUUID(),
    target,
    open,
    discovery,
    lastUsed: Date.now(),
    controllers: new Set(),
    memo: new Map(),
  };
  store.sessions.set(session.id, session);
  const byAge = [...store.sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed);
  await Promise.allSettled(byAge.slice(0, Math.max(0, byAge.length - MAX_REVIEW_SESSIONS)).map(close));
  return session;
}

/** The live session with this id, touched; null once closed, evicted or idle. */
export async function getReviewSession(id: string): Promise<ReviewSession | null> {
  await sweep();
  const session = store.sessions.get(id) ?? null;
  if (session) session.lastUsed = Date.now();
  return session;
}

export async function closeReviewSession(id: string): Promise<boolean> {
  const session = store.sessions.get(id);
  if (!session) return false;
  await close(session);
  return true;
}

/**
 * An AbortController owned by the session: aborted when the session closes,
 * and dropped from it when `done` runs. Agent work for a session takes one, so
 * a closed or replaced session's late answer has nowhere to land.
 */
export function sessionWork(session: ReviewSession, upstream?: AbortSignal): { signal: AbortSignal; done(): void } {
  const controller = new AbortController();
  session.controllers.add(controller);
  const signal = upstream ? AbortSignal.any([controller.signal, upstream]) : controller.signal;
  return { signal, done: () => session.controllers.delete(controller) };
}

/** Test seam: close everything. */
export async function _closeAllReviewSessions(): Promise<void> {
  await Promise.allSettled([...store.sessions.values()].map(close));
}
