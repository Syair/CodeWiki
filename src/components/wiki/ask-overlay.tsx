"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Maximize2,
  MessageCircleQuestion,
  SendHorizontal,
  X,
} from "lucide-react";
import {
  ASK_SHORTCUT_LABEL,
  OPEN_ASK_EVENT,
  cancelAskTurn,
  isAskShortcut,
  submitAskQuestion,
  useAskConversation,
  type AskScope,
} from "./ask-store";
import { AskExchangeView } from "./ask-turns";
import { useAgents } from "./use-agents";
import { useProjectScope, useRouter } from "@/components/wiki/project-link";

/**
 * The **Ask** overlay: a read-only conversational surface over every reader
 * route. Synthesis only — the answer, its verbatim quotes, and its
 * Page links all come back validated from the route, so this component renders
 * grounding rather than deciding it.
 *
 * Project Ask asks the project the tab's URL names and no other: its
 * conversation is that project's, so another project's tab starts its own.
 * The conversation itself lives in the shared ask-store, so the ⛶ expand
 * action can promote the same transcript to the `/wiki/ask` full page and the
 * reader can move between the two without losing a turn. On that route the
 * overlay renders nothing — the page *is* the conversation.
 *
 * Deliberately *not* a modal: it mounts once in the wiki layout, so following
 * a Page link keeps the panel open with its history intact. That rules out
 * `useDialogPanel` — a focus trap and a focus restore would both fight the
 * reader navigating underneath. It sits at `z-30` (header level) rather than
 * above the `z-40`/`z-50` modal layer for the same reason: an open dialog must
 * cover Ask, not the reverse.
 */
export function AskOverlay() {
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const { projectId, wikiPath: pathname } = useProjectScope();
  const scope = useMemo<AskScope>(() => ({ kind: "project", projectId }), [projectId]);
  const { exchanges, pending } = useAskConversation(scope);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const router = useRouter();
  // Agents are only detected once the reader actually opens Ask — the panel is
  // collapsed on most page views and the scan is not free.
  const { selection } = useAgents({ profile: "ask", enabled: open });

  const close = useCallback(() => {
    setOpen(false);
    // An abandoned panel must not leave an Agent running: the route cancels
    // the turn on disconnect, so aborting the request is what stops it.
    cancelAskTurn(scope);
  }, [scope]);

  const expand = useCallback(() => {
    // The store carries the transcript; the panel just steps aside.
    setOpen(false);
    router.push("/wiki/ask");
  }, [router]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close]);

  // The ways in besides the floating button, for discoverability: the
  // keyboard chord, and the open event other chrome may fire.
  // Both are inert on `/wiki/ask`, where the page already *is* the
  // conversation and this component renders nothing.
  const onAskRoute = pathname === "/wiki/ask";
  useEffect(() => {
    if (onAskRoute) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isAskShortcut(e)) return;
      e.preventDefault();
      setOpen(true);
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_ASK_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_ASK_EVENT, onOpen);
    };
  }, [onAskRoute]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // Pin the newest turn into view as it arrives. Plain `useEffect`, not
  // layout: this component is server-rendered in its collapsed form on every
  // reader route, and a layout effect declared there warns on each one.
  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [exchanges]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const asked = question.trim();
    if (!asked || pending) return;
    setQuestion("");
    const outcome = await submitAskQuestion({ question: asked, agent: selection, scope });
    // A failed turn is worth re-sending as typed — put the question back
    // rather than making the reader retype it out of the transcript.
    if (!outcome.ok) setQuestion(outcome.question);
  };

  // The full page owns the conversation on its route; a second surface over
  // it would double-render the same store.
  if (onAskRoute) return null;

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Ask the wiki"
        title={`Ask the wiki (${ASK_SHORTCUT_LABEL})`}
        className="fixed bottom-4 right-4 z-30 flex size-11 [view-transition-name:ask-overlay] items-center justify-center rounded-full border border-border bg-background text-foreground shadow-lg transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <MessageCircleQuestion className="size-5" />
      </button>
    );
  }

  return (
    <div
      role="dialog"
      aria-label="Ask the wiki"
      className="fixed bottom-4 right-4 z-30 flex max-h-[70vh] [view-transition-name:ask-overlay] w-[380px] max-w-[calc(100vw-2rem)] origin-bottom-right animate-in fade-in-0 slide-in-from-bottom-2 zoom-in-95 duration-150 ease-out flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
        <MessageCircleQuestion className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 text-sm font-semibold">Ask</h2>
        <button
          onClick={expand}
          aria-label="Open as full page"
          title="Open as full page"
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Maximize2 className="size-3.5" />
        </button>
        <button
          onClick={close}
          aria-label="Close Ask"
          className="rounded p-1 hover:bg-muted"
        >
          <X className="size-4 text-muted-foreground" />
        </button>
      </header>

      <div
        ref={listRef}
        className="flex-1 space-y-4 overflow-y-auto px-4 py-3"
        aria-live="polite"
      >
        {exchanges.length === 0 ? (
          <p className="py-6 text-center text-xs leading-relaxed text-muted-foreground">
            Ask a question that spans several Pages. Answers quote the wiki and
            link to the Pages they came from.
          </p>
        ) : (
          exchanges.map((exchange) => (
            exchange.kind === "project" && <AskExchangeView key={exchange.key} exchange={exchange} />
          ))
        )}
      </div>

      <form
        onSubmit={submit}
        className="flex shrink-0 items-center gap-2 border-t border-border px-3 py-2"
      >
        <input
          ref={inputRef}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={pending}
          aria-label="Question"
          placeholder="Ask about this wiki…"
          className="h-9 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={pending || !question.trim()}
          aria-label="Send question"
          className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <SendHorizontal className="size-4" />
        </button>
      </form>
    </div>
  );
}
