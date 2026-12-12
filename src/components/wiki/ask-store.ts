"use client";

/**
 * The **Ask** conversation store: the client-side conversations the overlays
 * and the full pages read, so promoting a panel to a page carries the same
 * transcript, scope and pending turn rather than starting a second chat.
 *
 * One conversation per scope (COD-305): a project, or a Workspace with its
 * member list and the explicit member selection. A scope reads and sends only
 * its own turns, so changing scope starts an empty conversation or returns to
 * that exact scope's, and no turn of one scope is ever sent in another's
 * transcript. Each turn is frozen to the scope it was asked in: its answer
 * lands only in that conversation, and only while that turn is still the
 * conversation's live one, so a late answer to a cancelled, cleared or
 * superseded turn is dropped instead of being applied somewhere it was not asked.
 *
 * A module singleton read through `useSyncExternalStore`, with no persistence:
 * Ask output is conversational and evaporates by design (storing it was
 * rejected), so nothing here touches storage and a hard reload starts fresh.
 */

import { useCallback, useSyncExternalStore, type SetStateAction } from "react";
import { tabCheckout } from "@/lib/http/project-header";
import { ASK_TRANSCRIPT_WINDOW, type AskTurn } from "@/lib/wiki/ask/project-transcript";
import type { AgentSelection } from "@/lib/agents/preferences";
import { askQuestion } from "@/lib/wiki/ask/ask-client";
import type { AskResponse } from "@/lib/wiki/ask/ask";
import type {
  WorkspaceAskContext,
  WorkspaceAskResponse,
  WorkspaceAskTurn,
} from "@/lib/wiki/ask/workspace-contract";

/**
 * Event other chrome may fire to raise the Ask overlay (the palette's Ask
 * row navigates to `/wiki/ask` instead). It lives here rather than in the
 * overlay so a caller can open Ask without importing the component — the same
 * seam the palette exposes as `OPEN_SEARCH_EVENT`.
 */
export const OPEN_ASK_EVENT = "codewiki:open-ask";

/**
 * The keyboard shortcut that raises Ask, in one place so the overlay binds it
 * and the palette can document it without the two drifting apart. Cmd/Ctrl-K
 * is search (Ask stays distinct from recall), so Ask takes the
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

/**
 * Who a conversation asks. A project is the one its reader URL names (null on
 * the legacy tree). A Workspace is named by its id, its member list as the
 * surface last read it (`members`: each opaque member id with the Project id
 * that opens its own checkout, null for none), and the explicit member
 * selection, null for every member. A changed member list, or a Project id
 * now opening another member's checkout, is another scope, so evidence read
 * under the old one never enters a new turn.
 */
export type AskScope =
  | { kind: "project"; projectId: string | null }
  | {
      kind: "workspace";
      workspaceId: string;
      members: readonly AskScopeMember[];
      projectIds: readonly string[] | null;
      /**
       * The authority the server read these members' checkouts under when the
       * surface read them, so a conversation's first question is refused, as
       * a follow-up is, once a member or a binding moved; null when unread.
       */
      authority?: string | null;
    };

export type AskScopeMember = { memberId: string; projectId: string | null };

const LEGACY_PROJECT: AskScope = { kind: "project", projectId: null };

/** The one key a scope's conversation is held under. Member order does not matter. */
export function askScopeKey(scope: AskScope): string {
  return scope.kind === "project"
    ? JSON.stringify(["project", scope.projectId])
    : JSON.stringify([
        "workspace",
        scope.workspaceId,
        scope.members
          .map(({ memberId, projectId }) => [memberId, projectId] as const)
          .sort(([a], [b]) => a.localeCompare(b)),
        scope.projectIds ? [...new Set(scope.projectIds)].sort() : null,
        scope.authority ?? null,
      ]);
}

type ExchangeBase = {
  key: number;
  question: string;
  /** Set once the turn failed or was set aside; exactly one of it and the answer is set once the turn settles. */
  error: string | null;
};

/** One question and whatever came back for it. `answer === null && error === null` is the in-flight state. */
export type ProjectAskExchange = ExchangeBase & { kind: "project"; answer: AskResponse | null };

export type WorkspaceAskExchange = ExchangeBase & {
  kind: "workspace";
  /** The context the turn was asked with, frozen with it: clearing it later does not rewrite the turn. */
  context: WorkspaceAskContext | null;
  answer: WorkspaceAskResponse | null;
  /** The Workspace changed under this turn: it and every turn before it stay on screen and are sent no more. */
  restarts?: boolean;
};

export type AskExchange = ProjectAskExchange | WorkspaceAskExchange;

export type AskConversation = {
  scope: AskScope;
  exchanges: readonly AskExchange[];
  pending: boolean;
};

type Held = {
  conversation: AskConversation;
  /** The live turn: its exchange key and how to stop it. Null when nothing is pending. */
  live: { key: number; controller: AbortController } | null;
  /** The first exchange key a transcript may carry: the Workspace changed before it. */
  since: number;
  /**
   * What the conversation's last answer was read under (`authority`), sent
   * back with each follow-up so the server refuses it once the members or
   * their checkouts changed. Null before an answer, and after a change.
   */
  authority: string | null;
};

/** Said on a Workspace turn whose answer was read under a member list the conversation was not asked with. */
export const MEMBERSHIP_CHANGED_MESSAGE =
  "The Workspace's members changed since this conversation began, so this answer was set aside rather than mixed into it. The members are read again: ask again to continue without the earlier turns.";

const held = new Map<string, Held>();
let nextKey = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emptyConversation(scope: AskScope): AskConversation {
  return { scope, exchanges: [], pending: false };
}

// Like the transcript, an unsent question lives only in this tab's memory.
// Switching surfaces (including Model setup) should leave it in its scope.
const drafts = new Map<string, string>();

export function useAskDraft(scope: AskScope, context?: WorkspaceAskContext | null) {
  const key = JSON.stringify([
    askScopeKey(scope), scope.kind === "project" ? tabCheckout() : null, context ?? null,
  ]);
  const text = useSyncExternalStore(subscribe, () => drafts.get(key) ?? "", () => "");
  const set = useCallback((next: SetStateAction<string>) => {
    const value = typeof next === "function" ? next(drafts.get(key) ?? "") : next;
    if (value) drafts.set(key, value);
    else drafts.delete(key);
    notify();
  }, [key]);
  return [text, set] as const;
}

function update(key: string, change: (entry: Held) => Held): void {
  const entry = held.get(key);
  if (!entry) return;
  held.set(key, change(entry));
  notify();
}

function patchExchange(scopeKey: string, key: number, patch: Partial<AskExchange>): void {
  update(scopeKey, (entry) => ({
    ...entry,
    conversation: {
      ...entry.conversation,
      exchanges: entry.conversation.exchanges.map((exchange) =>
        exchange.key === key ? ({ ...exchange, ...patch } as AskExchange) : exchange,
      ),
    },
  }));
}

/**
 * The Workspace changed under the turn `key`: it and every earlier turn stay
 * on screen and are sent no more, and the next turn carries no authority.
 */
function restart(scopeKey: string, key: number): void {
  update(scopeKey, (entry) => ({
    ...entry,
    since: key + 1,
    authority: null,
    conversation: {
      ...entry.conversation,
      exchanges: entry.conversation.exchanges.map((e) =>
        e.key === key && e.kind === "workspace" ? { ...e, restarts: true } : e,
      ),
    },
  }));
}

/** The bounded Project window, built from settled turns only. */
function projectTranscript(exchanges: readonly AskExchange[]): AskTurn[] {
  return exchanges
    .flatMap((e) =>
      e.kind === "project" && e.answer?.status === "answered" && !e.answer.gaps && e.answer.pages.length
        ? [{ question: e.question, answer: e.answer }]
        : [],
    )
    .slice(-ASK_TRANSCRIPT_WINDOW)
    .map(({ question, answer }) => ({
      question,
      answer: answer.answer,
      pageSlugs: answer.pages.map((page) => page.slug),
    }));
}

/** The bounded Workspace window: answered turns only, each with its namespaced Page references. */
function workspaceTranscript(exchanges: readonly AskExchange[]): WorkspaceAskTurn[] {
  return exchanges
    .flatMap((e) =>
      e.kind === "workspace" && e.answer?.status === "answered"
        ? [
            {
              question: e.question,
              answer: e.answer.answer,
              pages: e.answer.pages.map(({ projectId, pageId }) => ({ projectId, pageId })),
            },
          ]
        : [],
    )
    .slice(-ASK_TRANSCRIPT_WINDOW);
}

/**
 * Whether a Workspace answer was read under the member list its scope froze:
 * a member the scope did not know is in it, or, when every member was asked,
 * a member the scope knew is missing from it.
 */
function sameMembership(scope: Extract<AskScope, { kind: "workspace" }>, answer: WorkspaceAskResponse): boolean {
  const known = new Set(scope.members.map(({ memberId }) => memberId));
  const read = answer.coverage.members.map(({ memberId }) => memberId);
  // A turn refused before its members were read names none, and says why itself.
  if (read.length === 0) return true;
  if (read.some((id) => !known.has(id))) return false;
  if (scope.projectIds !== null) return true;
  const seen = new Set(read);
  return [...known].every((id) => seen.has(id));
}

/**
 * Whether every Page an answer cites came from the member whose own checkout
 * its Project id opened in the scope the turn froze. A shared id rebound to
 * another member's checkout would otherwise answer from it under the same id.
 */
function sameOwners(scope: Extract<AskScope, { kind: "workspace" }>, answer: WorkspaceAskResponse): boolean {
  if (answer.status !== "answered") return true;
  const opens = new Map(scope.members.map(({ memberId, projectId }) => [memberId, projectId]));
  return answer.pages.every((page) => opens.get(page.memberId) === page.projectId);
}

/**
 * A failed turn hands its question back. `scopeChanged`: the Workspace's
 * members or checkouts changed, so the surface reads them again before the
 * question is asked again.
 */
type AskSubmitOutcome = { ok: true } | { ok: false; question: string; scopeChanged?: true };

/**
 * Send one question in `scope`'s conversation. Resolves once the turn settles;
 * on failure the outcome hands the question back so the caller can restore it
 * to its input — a failed turn is worth re-sending as typed. Only one turn runs
 * at a time in a scope, and only that scope's own turns go in its transcript.
 */
export async function submitAskQuestion(input: {
  question: string;
  agent: AgentSelection;
  scope?: AskScope;
  /** Workspace scope only: the navigation context, which guides the answer and never narrows the members asked. */
  context?: WorkspaceAskContext | null;
}): Promise<AskSubmitOutcome> {
  const asked = input.question.trim();
  // Frozen here: whatever the surface selects next, this turn stays in this scope.
  const scope = input.scope ?? LEGACY_PROJECT;
  const scopeKey = askScopeKey(scope);
  const current: Held = held.get(scopeKey) ?? {
    conversation: emptyConversation(scope),
    live: null,
    since: 0,
    authority: null,
  };
  if (!asked || current.conversation.pending) return { ok: true };

  const controller = new AbortController();
  const key = nextKey++;
  const context = scope.kind === "workspace" ? (input.context ?? null) : null;
  const exchanges = current.conversation.exchanges;
  const sendable = exchanges.filter((e) => e.key >= current.since);
  // The last answer's authority, or, before one, the roster's the surface read.
  const authority = current.authority ?? (scope.kind === "workspace" ? (scope.authority ?? null) : null);
  const exchange: AskExchange =
    scope.kind === "workspace"
      ? { kind: "workspace", key, question: asked, context, answer: null, error: null }
      : { kind: "project", key, question: asked, answer: null, error: null };
  held.set(scopeKey, {
    ...current,
    conversation: { scope, pending: true, exchanges: [...exchanges, exchange] },
    live: { key, controller },
  });
  notify();

  // Is this still the turn the conversation waits on? Cancelled, cleared and
  // superseded turns are not, and their late answers are dropped.
  const live = () => held.get(scopeKey)?.live?.key === key;
  const settle = () => {
    if (!live()) return;
    update(scopeKey, (entry) => ({ ...entry, live: null, conversation: { ...entry.conversation, pending: false } }));
  };

  try {
    const result =
      scope.kind === "workspace"
        ? await askQuestion(
            {
              question: asked,
              agent: input.agent,
              scope: {
                kind: "workspace",
                workspaceId: scope.workspaceId,
                ...(scope.projectIds && { projectIds: [...scope.projectIds] }),
                // Frozen with the turn: the server refuses it if the members or checkouts moved since.
                ...(authority && { authority }),
              },
              transcript: workspaceTranscript(sendable),
              ...(context && { context }),
            },
            controller.signal,
          )
        : await askQuestion(
            { question: asked, transcript: projectTranscript(sendable), agent: input.agent },
            controller.signal,
          );
    if (!live()) return { ok: false, question: asked };
    // Stopped is stopped, even when the answer had already left the server.
    if (controller.signal.aborted) {
      // Cancelled (panel closed / scope left): drop the turn that never
      // happened and hand the question back so it can be re-sent as typed.
      update(scopeKey, (entry) => ({
        ...entry,
        conversation: {
          ...entry.conversation,
          exchanges: entry.conversation.exchanges.filter((e) => e.key !== key),
        },
      }));
      return { ok: false, question: asked };
    }
    if (result.ok && scope.kind === "workspace") {
      const answer = result.data as WorkspaceAskResponse;
      if (answer.status === "failed" && answer.reason === "scope-changed") {
        patchExchange(scopeKey, key, { answer });
        restart(scopeKey, key);
        return { ok: false, question: asked, scopeChanged: true };
      }
      // Read under other members or checkouts than this conversation's: the
      // server refuses such a follow-up, and it is set aside here either way.
      if (
        !sameMembership(scope, answer) ||
        !sameOwners(scope, answer) ||
        // A digest the server computed and that differs; a null one (the scope
        // could not be read) says nothing changed, and its failure is shown as it is.
        (authority !== null && (answer.authority ?? null) !== null && answer.authority !== authority)
      ) {
        patchExchange(scopeKey, key, { error: MEMBERSHIP_CHANGED_MESSAGE });
        restart(scopeKey, key);
        return { ok: false, question: asked, scopeChanged: true };
      }
      patchExchange(scopeKey, key, { answer });
      if (answer.status === "answered" && answer.authority) {
        const read = answer.authority;
        update(scopeKey, (entry) => ({ ...entry, authority: read }));
      }
      return { ok: true };
    }
    if (result.ok) {
      patchExchange(scopeKey, key, { answer: result.data } as Partial<AskExchange>);
      return { ok: true };
    }
    patchExchange(scopeKey, key, { error: result.error });
    return { ok: false, question: asked };
  } finally {
    settle();
  }
}

/**
 * Abort `scope`'s in-flight turn, if any, and no other scope's. The route
 * cancels the Agent on disconnect, so dropping the request is what stops it.
 */
export function cancelAskTurn(scope: AskScope = LEGACY_PROJECT): void {
  held.get(askScopeKey(scope))?.live?.controller.abort();
}

/**
 * Cancel every in-flight turn whose scope `where` picks: a Workspace scope the
 * reader moved away from (another selection, another member list, another
 * Workspace) is superseded, and its Agent should not keep running for an
 * answer nobody is shown. Its late answer would be dropped anyway.
 */
export function cancelAskTurnsWhere(where: (scope: AskScope) => boolean): void {
  for (const entry of held.values()) {
    if (entry.live && where(entry.conversation.scope)) entry.live.controller.abort();
  }
}

/** Empty `scope`'s conversation, stopping its live turn; other scopes keep theirs. */
export function clearAskConversation(scope: AskScope = LEGACY_PROJECT): void {
  const key = askScopeKey(scope);
  const entry = held.get(key);
  if (!entry) return;
  entry.live?.controller.abort();
  held.delete(key);
  notify();
}

/** `scope`'s conversation; an empty one for a scope nothing was asked in yet. */
export function useAskConversation(scope: AskScope = LEGACY_PROJECT): AskConversation {
  const key = askScopeKey(scope);
  const conversation = useSyncExternalStore(
    subscribe,
    () => held.get(key)?.conversation ?? null,
    // Server snapshot: no conversation — the overlay renders collapsed and
    // the full page its empty state, both hydration-stable.
    () => null,
  );
  return conversation ?? emptyFor(key, scope);
}

/** One stable empty conversation per key, so a render with nothing asked keeps its snapshot. */
const empties = new Map<string, AskConversation>();
function emptyFor(key: string, scope: AskScope): AskConversation {
  let empty = empties.get(key);
  if (!empty) {
    empty = emptyConversation(scope);
    empties.set(key, empty);
  }
  return empty;
}

/** Test-only reset so specs don't leak turns into each other. */
export function _resetAskConversation(): void {
  for (const entry of held.values()) entry.live?.controller.abort();
  held.clear();
  drafts.clear();
  empties.clear();
  nextKey = 0;
  notify();
}
