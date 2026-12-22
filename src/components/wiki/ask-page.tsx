"use client";

/**
 * The `/wiki/ask` full page: the same conversation the overlay holds, at
 * reading width. Renders through the shared ask-store and the
 * shared turn components, plus what only a page has room for — sources open
 * by default, a rail of every Page the conversation has cited, and the
 * agent/model label so a slow turn is explainable.
 */

import { useEffect, useMemo, useRef } from "react";
import {
  ArrowLeft,
  FolderGit2,
  MessageCircleQuestion,
  Trash2,
} from "lucide-react";
import type { AskPageRef } from "@/lib/wiki/ask/ask";
import {
  clearAskConversation,
  useAskConversation,
  useAskDraft,
  type AskExchange,
  type AskScope,
} from "./ask-store";
import { AskExchangeView } from "./ask-turns";
import { ProjectAskComposer } from "./project-ask-composer";
import { useAgents } from "./use-agents";
import { AgentModelBadge } from "./agent-model-control";
import { Link, useProjectScope } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";
import { workspaceUrl } from "@/lib/wiki/workspace/workspace-url";

/** Every Page the conversation has landed on, with how often. */
function citedPages(
  exchanges: readonly AskExchange[],
): { page: AskPageRef; count: number }[] {
  const byId = new Map<string, { page: AskPageRef; count: number }>();
  for (const exchange of exchanges) {
    if (exchange.kind !== "project" || exchange.answer?.status !== "answered") continue;
    for (const page of exchange.answer.pages) {
      const entry = byId.get(page.id);
      if (entry) entry.count += 1;
      else byId.set(page.id, { page, count: 1 });
    }
  }
  return [...byId.values()].sort((a, b) => b.count - a.count);
}

/**
 * Project Ask asks this project only. A Workspace the project belongs to is
 * offered as a separate, explicit choice — every one of them when there are
 * several, none guessed — and opens that Workspace's own Ask with its own
 * conversation: nothing asked here is carried into it.
 */
function WorkspaceChoice({ workspaces }: { workspaces: readonly { id: string; name: string }[] }) {
  if (workspaces.length === 0) return null;
  return (
    <nav
      aria-label="Ask across a Workspace"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-4 py-1.5 text-xs text-muted-foreground md:px-6"
    >
      <span>
        Scope: <span className="font-medium text-foreground">this project</span>.
      </span>
      <span>{workspaces.length === 1 ? "It is also in a Workspace:" : "It is also in these Workspaces:"}</span>
      {workspaces.map((workspace) => (
        <a
          key={workspace.id}
          href={workspaceUrl(workspace.id, "ask")}
          className="inline-flex min-w-0 items-center gap-1 rounded font-medium text-primary underline-offset-2 [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <FolderGit2 className="size-3 shrink-0" aria-hidden="true" />
          Ask across {workspace.name}
        </a>
      ))}
    </nav>
  );
}

export function AskPage({ workspaces = [], topics = [] }: {
  workspaces?: readonly { id: string; name: string }[];
  /** Areas an empty conversation offers a first question about. */
  topics?: readonly string[];
}) {
  const { projectId } = useProjectScope();
  const scope = useMemo<AskScope>(() => ({ kind: "project", projectId }), [projectId]);
  const { exchanges } = useAskConversation(scope);
  const [, setDraft] = useAskDraft(scope);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const choice = useAgents({ profile: "ask" });
  const { agents, selection, canRun } = choice;
  const rail = useMemo(() => citedPages(exchanges), [exchanges]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [exchanges]);

  // Leaving the page is abandonment only if the overlay isn't about to pick
  // the turn up — it is, via the same store, so no cancel here on unmount.

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-border bg-muted/30 px-4 py-2.5 md:px-6">
        <Link
          href={PROJECT_HOME_URL}
          aria-label="Back to the wiki"
          className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
        </Link>
        <MessageCircleQuestion className="size-4 shrink-0 text-muted-foreground" />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">Ask</h1>
        {canRun && (
          <AgentModelBadge
            agents={agents}
            selection={selection}
            framed={false}
            className="hidden sm:inline-flex"
          />
        )}
      </header>
      <WorkspaceChoice workspaces={workspaces} />

      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div
            ref={threadRef}
            className="flex-1 overflow-y-auto px-4 py-6 md:px-10"
            aria-live="polite"
          >
            <div className="mx-auto max-w-2xl space-y-6">
              {exchanges.length === 0 ? (
                <div className="py-16 text-center text-sm text-muted-foreground">
                  <p className="mx-auto max-w-md leading-relaxed">
                    Ask a question that spans several Pages. Answers quote the
                    wiki verbatim and link to the Pages they came from — the
                    conversation is not stored and clears on reload.
                  </p>
                  {topics.length > 0 && (
                    <ul aria-label="Questions to start from" className="mx-auto mt-6 max-w-md space-y-2 text-left">
                      {topics.map((topic) => {
                        const question = `How does “${topic}” work?`;
                        return (
                          <li key={topic}>
                            {/* Fills the field and stops there: an answer spends
                                model quota, so sending stays the reader's act. */}
                            <button
                              type="button"
                              onClick={() => {
                                setDraft(question);
                                inputRef.current?.focus();
                              }}
                              className="w-full rounded-lg border border-border bg-card px-3.5 py-2.5 text-left text-sm text-foreground transition-colors hover:border-foreground/30 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {question}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              ) : (
                exchanges.map((exchange) => exchange.kind === "project" && (
                  <AskExchangeView
                    key={exchange.key}
                    exchange={exchange}
                    quotesDefaultOpen
                  />
                ))
              )}
            </div>
          </div>

          <div className="shrink-0 px-4 pb-4 md:px-10">
            <ProjectAskComposer scope={scope} choice={choice} inputRef={inputRef} />
          </div>
        </div>

        <aside className="hidden w-60 shrink-0 flex-col gap-3 overflow-y-auto border-l border-border bg-muted/20 px-4 py-5 lg:flex">
          <h2 className="font-mono text-[10px] tracking-widest text-muted-foreground uppercase">
            Pages in this conversation
          </h2>
          {rail.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Cited Pages collect here as you ask.
            </p>
          ) : (
            <ul className="space-y-2">
              {rail.map(({ page, count }) => (
                <li key={page.id}>
                  <Link
                    href={page.url}
                    className="block rounded-lg border border-border bg-background px-3 py-2 hover:border-foreground/30"
                  >
                    <span className="block truncate text-xs font-medium">
                      {page.title}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      cited in {count} answer{count === 1 ? "" : "s"}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {exchanges.length > 0 && (
            <button
              onClick={() => clearAskConversation(scope)}
              className="mt-auto flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <Trash2 className="size-3" />
              Clear conversation
            </button>
          )}
        </aside>
      </div>
    </div>
  );
}
