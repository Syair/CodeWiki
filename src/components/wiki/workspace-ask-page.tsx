"use client";

/**
 * `/w/<id>/ask`: the conversation the Workspace's Ask panel holds, at reading
 * width (COD-305). The shell's Ask state is read here, so a panel promoted to
 * this page keeps its turns, its scope, its context and a turn still pending.
 * Beside it, every Page the conversation has cited, grouped by the project it
 * belongs to, so two Pages of one title stay apart.
 */

import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { FolderGit2, MessageCircleQuestion, Trash2 } from "lucide-react";
import type { WorkspaceAskPage as CitedPage } from "@/lib/wiki/ask/workspace-contract";
import { clearAskConversation, useAskConversation, type AskExchange } from "./ask-store";
import {
  WorkspaceAskComposer,
  WorkspaceAskScopeBar,
  WorkspaceAskThread,
  useWorkspaceAsk,
} from "./workspace-ask";
import { citationHref, memberNames } from "./workspace-ask-turns";

const WRAP = "[overflow-wrap:anywhere]";

type RailGroup = { project: string; memberId: string; pages: { page: CitedPage; count: number }[] };

/**
 * Every Page the conversation has cited, by the member that supplied it, most
 * cited first. By member, not by Project id: two checkouts can hold one id.
 */
function citedPages(exchanges: readonly AskExchange[]): RailGroup[] {
  const groups = new Map<string, RailGroup>();
  for (const exchange of exchanges) {
    if (exchange.kind !== "workspace" || exchange.answer?.status !== "answered") continue;
    const names = memberNames(exchange.answer.coverage);
    for (const page of exchange.answer.pages) {
      const group = groups.get(page.memberId) ?? {
        project: names.get(page.memberId) ?? page.projectId,
        memberId: page.memberId,
        pages: [],
      };
      groups.set(page.memberId, group);
      const entry = group.pages.find(
        ({ page: seen }) => seen.pageId === page.pageId && seen.projectId === page.projectId,
      );
      if (entry) entry.count += 1;
      else group.pages.push({ page, count: 1 });
    }
  }
  return [...groups.values()].map((group) => ({ ...group, pages: group.pages.sort((a, b) => b.count - a.count) }));
}

export function WorkspaceAskPage({ gap }: { gap: ReactNode }) {
  const { workspace, scope, opens } = useWorkspaceAsk();
  const { exchanges } = useAskConversation(scope);
  const rail = useMemo(() => citedPages(exchanges), [exchanges]);
  const links = useMemo(() => ({ workspaceId: workspace.id, opens }), [workspace.id, opens]);
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Arriving here — typed, or promoted from the panel — puts the reader in the
  // question field, or on the heading when the field cannot take input yet.
  useEffect(() => {
    inputRef.current?.focus();
    if (document.activeElement !== inputRef.current) headingRef.current?.focus();
  }, []);

  useEffect(() => {
    const thread = threadRef.current;
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, [exchanges]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-border bg-muted/30 px-4 py-2.5 md:px-6">
        <p className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
          <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
          <span className={WRAP}>{workspace.name}</span>
        </p>
        <div className="mt-1 flex items-center gap-2">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="flex min-w-0 flex-1 items-center gap-2 text-lg font-semibold outline-none"
          >
            <MessageCircleQuestion className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            Ask
          </h1>
          {/* The rail, with its own Clear, is off screen below lg. */}
          {exchanges.length > 0 && (
            <button
              type="button"
              onClick={() => clearAskConversation(scope)}
              className="inline-flex items-center gap-1 rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
            >
              <Trash2 className="size-3" aria-hidden="true" />
              Clear conversation
            </button>
          )}
        </div>
      </header>

      {gap ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-24 pt-6 md:px-10">
          <div className="mx-auto max-w-2xl">{gap}</div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="shrink-0 px-4 pt-3 md:px-10">
              <div className="mx-auto max-w-2xl">
                <WorkspaceAskScopeBar />
              </div>
            </div>
            <div
              ref={threadRef}
              role="region"
              aria-label="Conversation"
              tabIndex={0}
              aria-live="polite"
              className="min-h-0 flex-1 overflow-y-auto px-4 py-6 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:px-10"
            >
              <div className="mx-auto max-w-2xl space-y-6">
                <WorkspaceAskThread quotesDefaultOpen />
              </div>
            </div>
            <div className="shrink-0 px-4 pb-4 md:px-10">
              <div className="mx-auto max-w-2xl">
                <WorkspaceAskComposer variant="page" inputRef={inputRef} />
              </div>
            </div>
          </div>

          <aside
            aria-labelledby="workspace-ask-rail"
            className="hidden w-64 shrink-0 flex-col gap-3 overflow-y-auto border-l border-border bg-muted/20 px-4 py-5 lg:flex"
          >
            <h2 id="workspace-ask-rail" className="font-mono text-[10px] tracking-widest text-muted-foreground uppercase">
              Pages in this conversation
            </h2>
            {rail.length === 0 ? (
              <p className="text-xs text-muted-foreground">Cited Pages collect here by project as you ask.</p>
            ) : (
              rail.map((group) => (
                <section key={group.memberId} aria-label={`Cited in ${group.project}`}>
                  <h3 className={`text-xs font-semibold ${WRAP}`}>{group.project}</h3>
                  <ul className="mt-1 space-y-1.5">
                    {group.pages.map(({ page, count }) => {
                      const body = (
                        <>
                          <span className={`block text-xs font-medium ${WRAP}`}>{page.title}</span>
                          <span className="text-[11px] text-muted-foreground">
                            cited in {count} answer{count === 1 ? "" : "s"}
                          </span>
                        </>
                      );
                      const href = citationHref(page, links);
                      return (
                        <li key={`${page.projectId}:${page.pageId}`}>
                          {href ? (
                            // Loaded in full: the member's reader holds its own header and sidebar state.
                            <a
                              href={href}
                              className="block rounded-lg border border-border bg-background px-3 py-2 hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {body}
                            </a>
                          ) : (
                            <div className="rounded-lg border border-dashed border-border px-3 py-2">{body}</div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))
            )}
            {exchanges.length > 0 && (
              <button
                type="button"
                onClick={() => clearAskConversation(scope)}
                className="mt-auto flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Trash2 className="size-3" aria-hidden="true" />
                Clear conversation
              </button>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
