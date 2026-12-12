"use client";

/**
 * **Workspace Ask** in the Workspace shell (COD-305): one conversation per
 * explicit scope, read by a panel over every Workspace screen and by the full
 * page at `/w/<id>/ask`, so promoting the panel keeps its turns, its scope and
 * a turn still pending.
 *
 * The scope is every member by default, or a subset the reader checks. A
 * Feature or Connection picked on the map is context, shown apart from the
 * scope and cleared on its own: it guides the answer and never narrows the
 * members searched. Changing the scope opens that scope's own conversation
 * and stops the turn of the one left; a turn keeps the scope it was asked in.
 *
 * Read-only and ephemeral like Project Ask: nothing here writes, and the
 * conversation lives in memory only.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Maximize2, MessageCircleQuestion, SendHorizontal, Square, TriangleAlert, X } from "lucide-react";
import type { WorkspaceAskContext, WorkspaceAskMemberOption } from "@/lib/wiki/ask/workspace-contract";
import { workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import {
  ASK_SHORTCUT_LABEL,
  OPEN_ASK_EVENT,
  askScopeKey,
  cancelAskTurn,
  cancelAskTurnsWhere,
  isAskShortcut,
  submitAskQuestion,
  useAskDraft,
  useAskConversation,
  type AskScope,
} from "./ask-store";
import { WorkspaceAskExchangeView } from "./workspace-ask-turns";
import { composing } from "./composition";
import { AgentModelBadge, AgentModelField } from "./agent-model-control";
import { useAgents, type AgentChoice } from "./use-agents";
import { Link, useRouter } from "@/components/wiki/project-link";
import type { MapSubject } from "@/components/wiki/workspace-map-panel";

const WRAP = "[overflow-wrap:anywhere]";
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type WorkspaceScope = Extract<AskScope, { kind: "workspace" }>;

// Only needed while Model setup replaces the shell. Never put a question,
// its scope or a map selection into the settings URL.
let setupResume: { scope: WorkspaceScope; focus: WorkspaceAskFocus | null } | null = null;

/** What the reader is looking at, carried into a question as context and a cue for it. */
export type WorkspaceAskFocus = {
  context: WorkspaceAskContext;
  /** Shown as the context chip. */
  label: string;
  /** The question field's cue: a prompt, never text sent as evidence. */
  cue: string;
};

type WorkspaceAskValue = {
  workspace: { id: string; name: string };
  /** Null while the Workspace's save location cannot be read: no member is known. */
  members: readonly WorkspaceAskMemberOption[] | null;
  /**
   * Each member by id, with the Project id that opens its own checkout here.
   * A citation links only when it names that member and that id: a Project
   * id shared by two checkouts opens one of them, never both.
   */
  opens: ReadonlyMap<string, string>;
  scope: WorkspaceScope;
  select: (projectIds: readonly string[] | null) => void;
  focus: WorkspaceAskFocus | null;
  setFocus: (focus: WorkspaceAskFocus | null) => void;
  /** The full page is on screen: it is the conversation, and the panel steps aside. */
  onAskPage: boolean;
  overlayOpen: boolean;
  openOverlay: () => void;
  closeOverlay: () => void;
};

const WorkspaceAskContext = createContext<WorkspaceAskValue | null>(null);

export function useWorkspaceAsk(): WorkspaceAskValue {
  const value = useContext(WorkspaceAskContext);
  if (!value) throw new Error("useWorkspaceAsk is used outside a WorkspaceAskProvider");
  return value;
}

/**
 * The Workspace's Ask state, held by its shell so every screen, the panel and
 * the full page share it. Leaving the Workspace, or reading it with another
 * member list, stops the turns of the scopes left behind.
 */
export function WorkspaceAskProvider({
  workspace,
  members,
  authority = null,
  onAskPage,
  children,
}: {
  workspace: { id: string; name: string };
  members: readonly WorkspaceAskMemberOption[] | null;
  /** What the server read these members' checkouts under when the shell read them; sent with a first question. */
  authority?: string | null;
  onAskPage: boolean;
  children: ReactNode;
}) {
  const [overlayOpen, setOverlayOpen] = useState(false);
  const opens = useMemo(
    () =>
      new Map((members ?? []).flatMap((m) => (m.projectId && m.note === null ? [[m.memberId, m.projectId] as const] : []))),
    [members],
  );
  // Each member with the id that opens it: a rebinding of a shared id is another scope.
  const scopeMembers = useMemo(
    () => (members ?? []).map((m) => ({ memberId: m.memberId, projectId: opens.get(m.memberId) ?? null })),
    [members, opens],
  );
  const [resume] = useState(() => {
    if (!setupResume || !authority) return null;
    const { scope } = setupResume;
    return askScopeKey(scope) === askScopeKey({ ...scope, workspaceId: workspace.id, members: scopeMembers, authority })
      ? setupResume
      : null;
  });
  useEffect(() => { setupResume = null; }, []);
  const [selection, setSelection] = useState<readonly string[] | null>(resume?.scope.projectIds ?? null);
  const [focus, setFocus] = useState<WorkspaceAskFocus | null>(resume?.focus ?? null);
  // A checked member that is no longer searchable here is taken out of the
  // subset; the subset is never widened to every member behind the reader's back.
  const projectIds = useMemo(() => {
    const searchable = new Set(opens.values());
    return selection?.filter((id) => searchable.has(id)) ?? null;
  }, [selection, opens]);
  const scope = useMemo<WorkspaceScope>(
    () => ({ kind: "workspace", workspaceId: workspace.id, members: scopeMembers, projectIds, authority }),
    [workspace.id, scopeMembers, projectIds, authority],
  );
  const scopeKey = askScopeKey(scope);

  // The page is the conversation: a panel left open steps aside for it, and
  // stays closed when the reader moves on.
  const [onPage, setOnPage] = useState(onAskPage);
  if (onPage !== onAskPage) {
    setOnPage(onAskPage);
    if (onAskPage) setOverlayOpen(false);
  }

  // One live turn per Workspace: the scope just left is superseded.
  useEffect(() => {
    cancelAskTurnsWhere((other) => other.kind === "workspace" && other.workspaceId === workspace.id && askScopeKey(other) !== scopeKey);
  }, [workspace.id, scopeKey]);
  useEffect(
    () => () => cancelAskTurnsWhere((other) => other.kind === "workspace" && other.workspaceId === workspace.id),
    [workspace.id],
  );

  const select = useCallback((ids: readonly string[] | null) => setSelection(ids && [...new Set(ids)].sort()), []);
  const openOverlay = useCallback(() => setOverlayOpen(true), []);
  const closeOverlay = useCallback(() => setOverlayOpen(false), []);
  const value = useMemo<WorkspaceAskValue>(
    () => ({ workspace, members, opens, scope, select, focus, setFocus, onAskPage, overlayOpen, openOverlay, closeOverlay }),
    [workspace, members, opens, scope, select, focus, onAskPage, overlayOpen, openOverlay, closeOverlay],
  );
  return <WorkspaceAskContext.Provider value={value}>{children}</WorkspaceAskContext.Provider>;
}

/** Whether the Ask profile's Agent can run Workspace Ask: only an API Agent keeps to its read boundary. */
export function useWorkspaceAskAgent(enabled = true): {
  choice: AgentChoice;
  blocked: string | null;
  /** An API Agent is set up: the reader can switch the Ask profile to it. */
  switchable: boolean;
} {
  const choice = useAgents({ profile: "workspaceAsk", enabled });
  const { agents, selection } = choice;
  if (agents === null) return { choice, blocked: null, switchable: false };
  const selected = agents.find((agent) => agent.id === selection.agentId);
  const anyApi = agents.some((agent) => agent.transport === "api" && agent.available);
  if (selected?.transport === "api" && selected.available) return { choice, blocked: null, switchable: false };
  const using = selected?.transport === "cli" ? `${selected.name} is a CLI Agent and cannot keep to the Workspace's read boundary.` : "";
  return {
    choice,
    switchable: anyApi,
    blocked: anyApi
      ? `Workspace Ask needs an API Agent. ${using} Choose an API Agent for Workspace Ask in Model setup.`.replace(/\s+/g, " ")
      : `Workspace Ask needs an API Agent, and none is set up. ${using} Save an API key in Model setup.`.replace(/\s+/g, " "),
  };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** What the scope names, in a few words. */
function scopeSummary(members: readonly WorkspaceAskMemberOption[], projectIds: readonly string[] | null): string {
  if (projectIds === null) return "All projects";
  const names = members.filter((m) => m.projectId && projectIds.includes(m.projectId)).map((m) => m.name);
  return names.length === 1 ? names[0]! : `${names.length} of ${plural(members.length, "project")}`;
}

/**
 * Why nothing can be asked in this Workspace now, or null when something can:
 * its save location cannot be read, it has no members, or no member's wiki can
 * be searched here.
 */
export function workspaceAskBlocked(members: readonly WorkspaceAskMemberOption[] | null): string | null {
  if (members === null) return "This Workspace's save location cannot be read, so its projects are not known and nothing can be asked.";
  if (members.length === 0) return "This Workspace has no projects yet. Add projects to it to ask across their wikis.";
  if (members.every((m) => m.note !== null)) return "None of this Workspace's projects can be searched on this machine. Each project below says why.";
  return null;
}

/**
 * The scope (which members are searched) and, apart from it, the context
 * (what the reader is looking at). The scope opens as a group of choices:
 * every member, or only the checked ones; a member that cannot be searched is
 * listed with why and cannot be checked.
 */
export function WorkspaceAskScopeBar({ compact = false }: { compact?: boolean }) {
  const { members, scope, select, focus, setFocus } = useWorkspaceAsk();
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const id = useId();
  if (members === null) return null;
  const searchable = members.filter((m) => m.projectId && m.note === null);
  const unavailable = members.length - searchable.length;
  const chosen = scope.projectIds;
  const toggle = (projectId: string, checked: boolean) => {
    const current = chosen ?? searchable.map((m) => m.projectId!);
    const next = checked ? [...current, projectId] : current.filter((id) => id !== projectId);
    if (next.length === 0) {
      setHint("Keep at least one project, or choose All projects.");
      return;
    }
    setHint(null);
    select(next);
  };
  return (
    <div className={`space-y-1.5 text-xs ${compact ? "" : "rounded-lg border border-border bg-muted/20 px-3 py-2"}`} data-ask-scope>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-muted-foreground">Scope:</span>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-scope`}
          onClick={() => setOpen((was) => !was)}
          disabled={searchable.length === 0}
          className={`rounded-md border border-border bg-background px-2 py-0.5 font-medium ${WRAP} hover:border-foreground/40 disabled:opacity-60 ${FOCUS}`}
        >
          {scopeSummary(members, chosen)}
          <span className="sr-only">, change the projects searched</span>
        </button>
        {unavailable > 0 && (
          <span className="text-muted-foreground">{plural(unavailable, "project")} cannot be searched</span>
        )}
      </div>
      {open && (
        <fieldset id={`${id}-scope`} className="space-y-1 rounded-md border border-border bg-background px-2.5 py-2">
          <legend className="px-1 font-medium">Projects to search</legend>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name={`${id}-mode`}
              checked={chosen === null}
              onChange={() => {
                setHint(null);
                select(null);
              }}
              className="mt-0.5 accent-primary"
            />
            <span>All projects — every member&rsquo;s wiki that can be searched</span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="radio"
              name={`${id}-mode`}
              checked={chosen !== null}
              disabled={searchable.length === 0}
              onChange={() => select(searchable.map((m) => m.projectId!))}
              className="mt-0.5 accent-primary"
            />
            <span>Only the projects checked below</span>
          </label>
          {/* Bounded and scrolled on its own: twelve members with long names and notes
              would otherwise push the question field out of a phone-sized panel. */}
          <ul
            aria-label="Projects"
            tabIndex={0}
            data-ask-scope-members
            className={`ml-5 max-h-[min(35vh,14rem)] space-y-1 overflow-y-auto rounded pr-1 ${FOCUS}`}
          >
            {members.map((member) => {
              const selectable = member.projectId !== null && member.note === null;
              const checked = selectable && (chosen === null || chosen.includes(member.projectId!));
              return (
                <li key={member.memberId}>
                  <label className={`flex items-start gap-2 ${selectable ? "" : "text-muted-foreground"}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!selectable || chosen === null}
                      onChange={(e) => toggle(member.projectId!, e.target.checked)}
                      className="mt-0.5 accent-primary"
                    />
                    <span className={`min-w-0 ${WRAP}`}>
                      {member.name}
                      {member.note && <span className="block">{member.note}</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {hint && (
            <p role="status" className="text-amber-800 dark:text-amber-300">
              {hint}
            </p>
          )}
          <p className="text-muted-foreground">
            Each scope keeps its own conversation: changing it starts a new one or returns to that scope&rsquo;s.
          </p>
        </fieldset>
      )}
      {focus && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-ask-context>
          <span className="text-muted-foreground">Context:</span>
          <span className={`min-w-0 rounded-md bg-muted px-2 py-0.5 ${WRAP}`}>{focus.label}</span>
          <button
            type="button"
            onClick={() => setFocus(null)}
            aria-label="Clear context"
            className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground ${FOCUS}`}
          >
            <X className="size-3" aria-hidden="true" />
            Clear
          </button>
        </div>
      )}
    </div>
  );
}

/** Why nothing can be asked, said in place of an empty conversation. */
export function WorkspaceAskBlockedNote({ reason, members }: { reason: string; members: readonly WorkspaceAskMemberOption[] | null }) {
  return (
    <div role="status" className="space-y-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs" data-ask-blocked>
      <p className="flex items-start gap-2">
        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        <span className={WRAP}>{reason}</span>
      </p>
      {members && members.some((m) => m.note) && (
        <ul className="ml-5 list-disc space-y-0.5">
          {members.map((m) =>
            m.note ? (
              <li key={m.memberId} className={WRAP}>
                {m.name}: {m.note}
              </li>
            ) : null,
          )}
        </ul>
      )}
    </div>
  );
}

/**
 * The question field and its Send, or its Stop while this scope's turn runs.
 * Stop and Send act on this scope's conversation and on no other.
 */
export function WorkspaceAskComposer({
  variant,
  inputRef,
}: {
  variant: "panel" | "page";
  inputRef?: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
}) {
  const { members, scope, focus } = useWorkspaceAsk();
  const { pending } = useAskConversation(scope);
  const { choice, blocked: agentBlocked, switchable } = useWorkspaceAskAgent();
  const [question, setQuestion] = useAskDraft(scope, focus?.context);
  // Every checked member stopped being searchable: an empty subset asks nothing, and is not widened to all.
  const emptySubset =
    scope.projectIds !== null && scope.projectIds.length === 0
      ? "None of the checked projects can be searched now. Check another, or choose All projects."
      : null;
  // A question is asked only under the checkouts the shell read with its members.
  const unchecked =
    (scope.authority ?? null) === null
      ? "This Workspace's checkouts could not be checked just now, so nothing can be asked yet. Read them again to continue."
      : null;
  const blocked = workspaceAskBlocked(members) ?? emptySubset ?? unchecked ?? agentBlocked;
  const router = useRouter();
  const [changed, setChanged] = useState<string | null>(null);

  const submit = async () => {
    const asked = question.trim();
    if (!asked || pending || blocked || !choice.canRun) return;
    setQuestion("");
    setChanged(null);
    const outcome = await submitAskQuestion({
      question: asked,
      agent: choice.selection,
      scope,
      context: focus?.context ?? null,
    });
    // A turn that did not answer is worth re-sending as typed.
    if (!outcome.ok) setQuestion((typed) => typed || question);
    // The Workspace changed under the conversation: its members are read
    // again before the question, handed back, is asked again.
    if (!outcome.ok && outcome.scopeChanged) {
      setChanged(question);
      router.refresh();
    }
  };
  const placeholder = focus ? focus.cue : variant === "page" ? "Ask across this Workspace's wikis…" : "Ask this Workspace…";
  const field = {
    value: question,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setQuestion(e.target.value),
    disabled: pending || (blocked !== null && blocked !== agentBlocked),
    "aria-label": "Question",
    placeholder,
    className:
      "w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:opacity-60",
  };
  return (
    <div className="space-y-2">
      {agentBlocked && workspaceAskBlocked(members) === null && (
        <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300" data-ask-agent-blocked>
          {agentBlocked}{" "}
          <Link
            href="/wiki/models"
            setupReturnTo={variant === "panel" ? workspaceUrl(scope.workspaceId, "ask") : undefined}
            onClick={() => { setupResume = { scope, focus }; }}
            className="font-medium underline underline-offset-2"
          >
            Open Model setup
          </Link>
        </p>
      )}
      {/* Workspace Ask keeps an independent API-only preference. */}
      {agentBlocked && switchable && variant === "page" && workspaceAskBlocked(members) === null && (
        <AgentModelField choice={choice} label="Workspace Ask" availableOnly />
      )}
      {unchecked && workspaceAskBlocked(members) === null && (
        <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300" data-ask-unchecked>
          {unchecked}{" "}
          <button type="button" onClick={() => router.refresh()} className="font-medium underline underline-offset-2">
            Read the checkouts again
          </button>
        </p>
      )}
      {emptySubset && workspaceAskBlocked(members) === null && (
        <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300">
          {emptySubset}
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className={
          variant === "page"
            ? "flex items-end gap-2 rounded-xl border border-border bg-background px-3 py-2 shadow-sm"
            : "flex items-center gap-2"
        }
      >
          <textarea
            {...field}
            ref={inputRef as RefObject<HTMLTextAreaElement>}
            rows={Math.min(4, Math.max(1, question.split("\n").length))}
            onKeyDown={(e) => {
              // Enter sends; Shift+Enter makes room for a longer question.
              if (!composing(e.nativeEvent) && e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            className={`${field.className} max-h-32 resize-none py-1`}
          />
        {pending ? (
          <button
            type="button"
            onClick={() => cancelAskTurn(scope)}
            aria-label="Stop this answer"
            className={`rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground ${FOCUS}`}
          >
            <Square className="size-4" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!question.trim() || blocked !== null || !choice.canRun}
            aria-label="Send question"
            className={`rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 ${FOCUS}`}
          >
            <SendHorizontal className="size-4" />
          </button>
        )}
      </form>
      {choice.canRun && agentBlocked === null && variant === "page" && (
        <AgentModelBadge agents={choice.agents} selection={choice.selection} framed={false} />
      )}
      {changed && (
        <p role="status" className="text-xs text-muted-foreground" data-ask-scope-changed>
          Members or checkouts changed. Check the new scope before asking again. Earlier turns will stay out of the request.{" "}
          {!question && (
            <button type="button" className="underline" onClick={() => { setQuestion(changed); setChanged(null); }}>
              Restore previous question
            </button>
          )}
        </p>
      )}
    </div>
  );
}

/** The conversation of the current scope, or what to do when it is empty. */
export function WorkspaceAskThread({ quotesDefaultOpen = false }: { quotesDefaultOpen?: boolean }) {
  const { workspace, members, scope, opens } = useWorkspaceAsk();
  const { exchanges } = useAskConversation(scope);
  const links = useMemo(() => ({ workspaceId: workspace.id, opens }), [workspace.id, opens]);
  const blocked = workspaceAskBlocked(members);
  if (exchanges.length === 0) {
    if (blocked) return <WorkspaceAskBlockedNote reason={blocked} members={members} />;
    return (
      <p className="py-6 text-center text-xs leading-relaxed text-muted-foreground">
        Ask a question across this Workspace&rsquo;s wikis. Answers quote the members&rsquo; Pages, name the project each
        came from, and say which projects were searched. Nothing is stored: a reload starts afresh.
      </p>
    );
  }
  return (
    <>
      {exchanges.map((exchange) =>
        exchange.kind === "workspace" ? (
          <WorkspaceAskExchangeView
            key={exchange.key}
            exchange={exchange}
            links={links}
            quotesDefaultOpen={quotesDefaultOpen}
          />
        ) : null,
      )}
    </>
  );
}

/**
 * The Ask panel over every Workspace screen but its Ask page, where the page
 * is the conversation. Not a modal, like Project Ask's: the reader keeps
 * exploring the map under it. Opening moves focus to its heading; closing
 * returns it to what opened it, or to the Ask button when that is gone.
 */
export function WorkspaceAskOverlay() {
  const { workspace, scope, onAskPage, overlayOpen: open, openOverlay, closeOverlay } = useWorkspaceAsk();
  const { exchanges } = useAskConversation(scope);
  const router = useRouter();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const restore = useRef(true);
  const shown = useRef(open);

  const close = useCallback(() => {
    // An abandoned panel must not leave an Agent running for this scope.
    cancelAskTurn(scope);
    closeOverlay();
  }, [scope, closeOverlay]);

  // Focus follows the panel, once per change as production React runs it.
  useEffect(() => {
    if (shown.current === open) return;
    shown.current = open;
    if (open) {
      const active = document.activeElement;
      opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      headingRef.current?.focus();
      return;
    }
    const back = opener.current;
    opener.current = null;
    if (!restore.current) {
      restore.current = true;
      return;
    }
    back?.focus();
    if (!back || !back.isConnected || document.activeElement !== back) buttonRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close]);

  useEffect(() => {
    if (onAskPage) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isAskShortcut(e)) return;
      e.preventDefault();
      openOverlay();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_ASK_EVENT, openOverlay);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_ASK_EVENT, openOverlay);
    };
  }, [onAskPage, openOverlay]);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [exchanges]);

  const expand = () => {
    // The store carries the conversation, pending turn included; the panel steps aside.
    restore.current = false;
    closeOverlay();
    router.push(workspaceUrl(workspace.id, "ask"));
  };

  if (onAskPage) return null;

  if (!open) {
    return (
      <button
        ref={buttonRef}
        type="button"
        onClick={openOverlay}
        aria-label="Ask this Workspace"
        title={`Ask this Workspace (${ASK_SHORTCUT_LABEL})`}
        className={`fixed bottom-4 right-4 z-30 flex size-11 items-center justify-center rounded-full border border-border bg-background text-foreground shadow-lg transition-colors motion-reduce:transition-none hover:bg-muted ${FOCUS}`}
      >
        <MessageCircleQuestion className="size-5" />
      </button>
    );
  }

  return (
    <section
      aria-labelledby="workspace-ask-panel-title"
      data-workspace-ask-panel
      className="fixed bottom-4 right-4 z-30 flex max-h-[75vh] w-[400px] max-w-[calc(100vw-2rem)] origin-bottom-right animate-in slide-in-from-bottom-2 zoom-in-95 duration-150 ease-out motion-reduce:animate-none flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
        <MessageCircleQuestion className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <h2
          id="workspace-ask-panel-title"
          ref={headingRef}
          tabIndex={-1}
          className={`min-w-0 flex-1 text-sm font-semibold outline-none ${WRAP}`}
        >
          Ask {workspace.name}
        </h2>
        <button
          type="button"
          onClick={expand}
          aria-label="Open as full page"
          title="Open as full page"
          className={`rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground ${FOCUS}`}
        >
          <Maximize2 className="size-3.5" />
        </button>
        <button type="button" onClick={close} aria-label="Close Ask" className={`rounded p-1 hover:bg-muted ${FOCUS}`}>
          <X className="size-4 text-muted-foreground" />
        </button>
      </header>
      <div className="shrink-0 border-b border-border px-4 py-2">
        <WorkspaceAskScopeBar compact />
      </div>
      <div ref={listRef} data-ask-thread className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3" aria-live="polite">
        <WorkspaceAskThread />
      </div>
      <div className="shrink-0 border-t border-border px-3 py-2">
        <WorkspaceAskComposer variant="panel" />
      </div>
    </section>
  );
}

/** The context and cue a map selection gives a question; null for one Ask cannot name a project for. */
export function mapSubjectFocus(subject: MapSubject): WorkspaceAskFocus | null {
  switch (subject.kind) {
    case "feature": {
      const label = `Feature “${subject.name}” in ${subject.memberName}`;
      return {
        context: { projectId: subject.projectId, featureId: subject.featureId, label: label.slice(0, 160) },
        label,
        cue: `Ask about “${subject.name}”…`,
      };
    }
    case "connection": {
      // A Connection is named by the Feature it reaches; its sentence is a label, not evidence.
      const [end] = subject.features;
      if (!end) return null;
      const label = `Connection: ${subject.sentence}`;
      return {
        context: { projectId: end.projectId, featureId: end.featureId, label: label.slice(0, 160) },
        label,
        cue: "Ask about this Connection…",
      };
    }
    case "external":
      return null;
  }
}

/**
 * "Ask about this" for a selection on the Workspace Feature map (COD-303's
 * `subjectActions`): it opens the panel with the selection as context. It is
 * offered only where Ask can name a member for it, so an External alone has none.
 */
export function AskAboutThis({ subject }: { subject: MapSubject }) {
  const { setFocus, openOverlay } = useWorkspaceAsk();
  const focus = mapSubjectFocus(subject);
  if (!focus) return null;
  return (
    <button
      type="button"
      onClick={() => {
        setFocus(focus);
        openOverlay();
      }}
      className={`inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs font-medium hover:bg-muted ${FOCUS}`}
    >
      <MessageCircleQuestion className="size-3.5" aria-hidden="true" />
      Ask about this
    </button>
  );
}
