"use client";

/**
 * The **Ask** conversation store (ADR-0052): one client-side conversation
 * shared by the overlay and the `/wiki/ask` full page, so promoting the panel
 * to a page carries the same transcript rather than starting a second chat.
 *
 * A module singleton read through `useSyncExternalStore` — the same shape as
 * the agent-preferences store, minus persistence: Ask output is conversational
 * and evaporates by design (ADR-0052 rejected storing it), so nothing here
 * touches storage and a hard reload starts fresh.
 */

import { useSyncExternalStore } from "react";
import type { AskAnswer, AskTurn } from "@/lib/wiki/search/ask";
import { readActionResponse } from "@/lib/http/action-result";

/**
 * Turns resent as the conversation window. The route re-bounds whatever
 * arrives; keeping the client's own window smaller is the cost control, since
 * every turn is re-sent in full on each invocation (ADR-0052 — Ask is a
 * stateless resend, not a resumed session).
 */
const TRANSCRIPT_WINDOW = 6;

/**
 * Event any other chrome fires to raise the Ask overlay (the palette's Ask
 * command, a future toolbar action). It lives here rather than in the overlay
 * so a caller can open Ask without importing the component — the same seam
 * the palette already exposes as `OPEN_SEARCH_EVENT`.
 */
export const OPEN_ASK_EVENT = "codewiki:open-ask";

/**
 * The keyboard shortcut that raises Ask, in one place so the overlay binds it
 * and the palette can document it without the two drifting apart. Cmd/Ctrl-K
 * is search (ADR-0052 keeps Ask distinct from recall), so Ask takes the
 * Shift-A chord.
 */
export const ASK_SHORTCUT_LABEL = "⇧⌘A";

/** True for the Ask chord on either platform. */
export function isAskShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    event.shiftKey &&
    event.key.toLowerCase() === "a"
  );
}

/** The wire shape of a successful `POST /api/ask`. */
export type AskResponse = AskAnswer & {
  agent: { id: string; model: string };
};

/**
 * One question and whatever came back for it. `answer === null && error ===
 * null` is the in-flight state; exactly one of the two is set once the turn
 * settles.
 */
export type AskExchange = {
  key: number;
  question: string;
  answer: AskResponse | null;
  error: string | null;
};

export type AskConversation = {
  exchanges: readonly AskExchange[];
  pending: boolean;
};

let state: AskConversation = { exchanges: [], pending: false };
let abortController: AbortController | null = null;
let nextKey = 0;
const listeners = new Set<() => void>();

function setState(next: AskConversation): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The bounded window, built from settled turns only. */
function transcriptWindow(exchanges: readonly AskExchange[]): AskTurn[] {
  return exchanges
    .filter((e): e is AskExchange & { answer: AskResponse } => e.answer !== null)
    .slice(-TRANSCRIPT_WINDOW)
    .map(({ question, answer }) => ({
      question,
      answer: answer.answer,
      pageSlugs: answer.pages.map((page) => page.slug),
    }));
}

function patchExchange(key: number, patch: Partial<AskExchange>): void {
  setState({
    ...state,
    exchanges: state.exchanges.map((exchange) =>
      exchange.key === key ? { ...exchange, ...patch } : exchange,
    ),
  });
}

export type AskSubmitOutcome = { ok: true } | { ok: false; question: string };

/**
 * Send one question. Resolves once the turn settles; on failure the outcome
 * hands the question back so the caller can restore it to its input — a
 * failed turn is worth re-sending as typed. Only one turn runs at a time.
 */
export async function submitAskQuestion(input: {
  question: string;
  agentId?: string;
  model?: string;
  effort?: string;
}): Promise<AskSubmitOutcome> {
  const asked = input.question.trim();
  if (!asked || state.pending) return { ok: true };

  const controller = new AbortController();
  abortController = controller;
  const transcript = transcriptWindow(state.exchanges);
  const key = nextKey++;
  setState({
    pending: true,
    exchanges: [...state.exchanges, { key, question: asked, answer: null, error: null }],
  });

  try {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: asked,
        transcript,
        agentId: input.agentId || undefined,
        model: input.model || undefined,
        effort: input.effort || undefined,
      }),
      signal: controller.signal,
    });
    const result = await readActionResponse<AskResponse>(res);
    if (result.ok) {
      patchExchange(key, { answer: result.data });
      return { ok: true };
    }
    patchExchange(key, { error: result.error });
    return { ok: false, question: asked };
  } catch (error) {
    if (controller.signal.aborted) {
      // Cancelled (panel closed / page left): drop the turn that never
      // happened and hand the question back so it can be re-sent as typed.
      setState({
        ...state,
        exchanges: state.exchanges.filter((exchange) => exchange.key !== key),
      });
      return { ok: false, question: asked };
    }
    patchExchange(key, { error: String(error) });
    return { ok: false, question: asked };
  } finally {
    if (abortController === controller) abortController = null;
    setState({ ...state, pending: false });
  }
}

/** Abort the in-flight turn, if any. The route cancels the Agent on
 * disconnect, so dropping the request here is what stops it. */
export function cancelAskTurn(): void {
  abortController?.abort();
}

export function clearAskConversation(): void {
  cancelAskTurn();
  setState({ exchanges: [], pending: false });
}

export function useAskConversation(): AskConversation {
  return useSyncExternalStore(
    subscribe,
    () => state,
    // Server snapshot: the empty conversation — the overlay renders collapsed
    // and the full page renders its empty state, both hydration-stable.
    () => EMPTY,
  );
}

const EMPTY: AskConversation = { exchanges: [], pending: false };

/** Test-only reset so specs don't leak turns into each other. */
export function _resetAskConversation(): void {
  abortController = null;
  nextKey = 0;
  state = { exchanges: [], pending: false };
  for (const listener of listeners) listener();
}
