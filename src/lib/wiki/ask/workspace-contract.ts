/** Wire types shared by the Workspace Ask core and its browser client. */
export type ProjectAskScope = { kind: "project" };

export type WorkspaceAskScope = {
  kind: "workspace";
  workspaceId: string;
  /** Omit to include every member. When supplied, this must be a nonempty subset. */
  projectIds?: readonly string[];
  /**
   * The `authority` an earlier answer in this conversation returned. When it no
   * longer matches the members and checkouts this scope resolves to, the turn
   * returns `scope-changed` before the transcript or an Agent is used. Omit on
   * a conversation's first turn.
   */
  authority?: string;
};

export type WorkspaceAskContext = {
  projectId: string;
  featureId?: string;
  label?: string;
};

/**
 * A member as the Workspace Ask surfaces offer it before a turn: selectable by
 * its Project id only where that id opens this very checkout, otherwise named
 * with why it cannot be searched. A turn's coverage stays the authority.
 */
export type WorkspaceAskMemberOption = {
  memberId: string;
  name: string;
  projectId: string | null;
  /** Why the member cannot be searched or cited; null when it can. */
  note: string | null;
};

export type WorkspaceAskReference = { projectId: string; pageId: string };

export type WorkspaceAskPage = WorkspaceAskReference & {
  /** The member whose checkout supplied the Page: two members can hold one Project id. */
  memberId: string;
  /**
   * The opaque token of the checkout the Page was read from (source and wiki
   * directory identities). Following the citation opens the Page only from
   * that same checkout, never from one that replaced it at the member's path.
   */
  checkout: string;
  slug: string;
  title: string;
  /** Canonical URL under the Project id of the checkout that supplied the Page. */
  url: string;
};

export type WorkspaceAskTurn = {
  question: string;
  answer?: string;
  pages: readonly WorkspaceAskReference[];
};

export type WorkspaceAskRequest = {
  scope: WorkspaceAskScope;
  question: string;
  transcript?: readonly WorkspaceAskTurn[];
  context?: WorkspaceAskContext;
  agentId?: string;
  model?: string;
  effort?: string;
};

export type WorkspaceAskGap =
  | "not-registered"
  | "source-missing"
  | "checkout-changed"
  | "wiki-missing"
  | "unsafe-wiki"
  | "project-id-unavailable"
  | "canonical-checkout-unverified"
  | "ambiguous-checkout"
  | "opens-elsewhere"
  | "directory-unreadable"
  | "directory-limit"
  | "page-read-failure"
  | "page-without-id"
  | "ambiguous-page-id"
  | "canonical-page-unverified"
  | "page-size-limit"
  | "scan-limit"
  | "removed"
  | "changed";

export type WorkspaceAskMember = {
  /** Opaque key so gaps can identify members with no Project id or a shared one. */
  memberId: string;
  projectId: string | null;
  name: string;
  search: "unavailable" | "not-searched" | "no-matches" | "matched";
  gaps: WorkspaceAskGap[];
  pagesListed: number | null;
  pagesRead: number;
  /** Largest bounded candidate count observed for any query in this turn. */
  matches: number;
  passagesSent: number;
  truncated: boolean;
};

export type WorkspaceAskLimits = {
  timeoutMs: number;
  scanEntries: number;
  scanFiles: number;
  scanBytes: number;
  pageBytes: number;
  toolCalls: number;
  evidenceChars: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
};

export type WorkspaceAskCoverage = {
  members: WorkspaceAskMember[];
  limits: Readonly<WorkspaceAskLimits>;
  filesAttempted: number;
  scanBytesCharged: number;
  toolCalls: number;
  evidenceChars: number;
  requests: number;
  discardedReferences: number;
  partial: boolean;
};

export type WorkspaceAskFailureReason =
  | "unsupported-agent"
  | "agent-unavailable"
  | "agent-failed"
  | "cancelled"
  | "timeout"
  | "budget-exhausted"
  | "scope-changed"
  | "scope-unavailable"
  | "ungrounded";

type ResponseBase = {
  scope: WorkspaceAskScope;
  /**
   * Which checkout each member in scope was read from and under which Project
   * id, as an opaque digest; null when the turn ended before its members were
   * read. A follow-up sends it back as `scope.authority`.
   */
  authority: string | null;
  coverage: WorkspaceAskCoverage;
  agent: { id: string; model: string | null; effort: string | null } | null;
};

export type WorkspaceAskResponse = ResponseBase & (
  | {
      status: "answered";
      answer: string;
      pages: WorkspaceAskPage[];
      quotes: { page: WorkspaceAskPage; quote: string; verified: boolean }[];
    }
  | { status: "insufficient-evidence"; message: string }
  | { status: "failed"; reason: WorkspaceAskFailureReason; message: string }
);
