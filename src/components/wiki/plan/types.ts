/**
 * Client-side type aliases mirroring the OutlineState shapes the server
 * returns. Defined here so client components can import without pulling in
 * any node:* code paths.
 */

import type { PageType } from "@/lib/wiki/schema";

export type OutlinePhase =
  | "idle"
  | "surveying"
  | "outlining"
  | "review"
  | "batching"
  | "summary"
  | "error";

export type CandidateReference =
  | { kind: "symbol"; path: string; symbol: string }
  | { kind: "lines"; path: string; lines: [number, number] }
  | { kind: "file"; path: string };

export type DraftPage = {
  id: string;
  origin: "agent" | "user";
  title: string;
  type: PageType;
  purpose: string;
  topic: string;
  candidate_references: CandidateReference[];
};

export type BatchPageStatus = "queued" | "running" | "done" | "failed";

export type BatchPageState = {
  id: string;
  title: string;
  type: PageType;
  topic: string;
  status: BatchPageStatus;
  stdout: string;
  error?: string;
  errors?: string[];
  slug?: string;
  path?: string;
  url?: string;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
};

export type ExistingPageSummary = {
  slug: string;
  title: string;
  type: PageType;
};

export type OutlineStateSnapshot = {
  projectPath: string;
  phase: OutlinePhase;
  startedAt: string;
  updatedAt: string;
  surveyMarkdown: string;
  surveyDone: boolean;
  outlineStdout: string;
  outlineAttempt: number;
  outlineErrors: string[];
  existingPages: ExistingPageSummary[];
  draftPages: DraftPage[];
  batch: BatchPageState[];
  doneRedirectSlug?: string;
  errorMessage?: string;
};

export type Agent = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path?: string | null;
  version?: string | null;
};

export const PAGE_TYPE_LABEL: Record<PageType, string> = {
  flow: "Flow",
  overview: "Overview",
  module: "Module",
  glossary: "Glossary",
};

export const PAGE_TYPE_ORDER: PageType[] = [
  "flow",
  "overview",
  "module",
  "glossary",
];

export function formatReference(ref: CandidateReference): string {
  if (ref.kind === "symbol") return `${ref.path}#${ref.symbol}`;
  if (ref.kind === "lines")
    return `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

export function isTerminalPhase(phase: OutlinePhase): boolean {
  return phase === "idle" || phase === "summary" || phase === "error";
}
