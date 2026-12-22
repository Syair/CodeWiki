"use client";

import type { RefObject } from "react";
import { SendHorizontal, Square } from "lucide-react";
import { cancelAskTurn, submitAskQuestion, useAskConversation, useAskDraft, type AskScope } from "./ask-store";
import { composing } from "./composition";
import { Link } from "./project-link";
import type { AgentChoice } from "./use-agents";

export function ProjectAskComposer({ scope, choice, inputRef, compact = false, onSetup }: {
  scope: AskScope;
  choice: AgentChoice;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  compact?: boolean;
  onSetup?: () => void;
}) {
  const { pending, exchanges } = useAskConversation(scope);
  const [question, setQuestion] = useAskDraft(scope);
  const { selection, canRun, agents, unavailableReason } = choice;
  const last = exchanges.at(-1);
  const retry = last?.error && last.question === question.trim();
  const submit = async () => {
    if (!question.trim() || pending || !canRun) return;
    setQuestion("");
    const result = await submitAskQuestion({ question, agent: selection, scope });
    if (!result.ok) setQuestion(typed => typed || question);
  };

  return (
    <div className={compact ? "shrink-0 border-t border-border" : "mx-auto max-w-2xl"}>
      {!canRun && agents !== null && (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          {unavailableReason}{" "}
          <Link href="/wiki/models" setupReturnTo={compact ? "/wiki/ask" : undefined} onClick={onSetup} className="font-medium text-primary underline">
            Set up an Agent for Ask
          </Link>
        </p>
      )}
      <form
        onSubmit={e => { e.preventDefault(); void submit(); }}
        className={`flex items-end gap-2 px-3 py-2 ${compact ? "" : "rounded-xl border border-border bg-background shadow-sm"}`}
      >
        <textarea
          ref={inputRef}
          value={question}
          onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => {
            if (composing(e.nativeEvent) || e.key !== "Enter" || e.shiftKey) return;
            e.preventDefault();
            void submit();
          }}
          disabled={pending}
          rows={Math.min(4, question.split("\n").length)}
          aria-label="Question"
          placeholder={exchanges.length === 0 ? "Ask about this wiki…" : "Ask a follow-up…"}
          className="max-h-32 w-full min-w-0 resize-none bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground disabled:opacity-60"
        />
        {pending ? (
          <button type="button" aria-label="Stop this answer" onClick={() => cancelAskTurn(scope)}
            className="rounded p-1.5 text-muted-foreground hover:bg-muted">
            <Square className="size-4" />
          </button>
        ) : (
          <button type="submit" disabled={!canRun || !question.trim()} aria-label="Send question"
            className="rounded p-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40">
            {retry ? "Retry" : <SendHorizontal className="size-4" />}
          </button>
        )}
      </form>
    </div>
  );
}
