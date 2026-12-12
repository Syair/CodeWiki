import type { PageType } from "@/lib/wiki/page/schema";
import type { DraftPage } from "@/lib/wiki/planning/outline-state";

export type ReviewEditField = "title" | "purpose" | "topic";

type ReviewState = {
  pickedId: string | null;
  deselected: Set<string>;
  collapsed: Set<PageType>;
  editing: ReviewEditField | null;
  editDraft: string;
  newConcept: string;
  matchedPageId: string;
  busy: boolean;
};

export const INITIAL_REVIEW_STATE: ReviewState = {
  pickedId: null,
  deselected: new Set(),
  collapsed: new Set(),
  editing: null,
  editDraft: "",
  newConcept: "",
  matchedPageId: "",
  busy: false,
};

export function restoreReview({ key, revision }: { key: string; revision?: string }): ReviewState {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (revision && saved?.revision === revision && Array.isArray(saved.excluded) &&
        saved.excluded.every((id: unknown) => typeof id === "string")) {
      return { ...INITIAL_REVIEW_STATE, deselected: new Set<string>(saved.excluded) };
    }
  } catch { /* A private tab may block storage. */ }
  return INITIAL_REVIEW_STATE;
}

export function draftChanges(before: DraftPage[], after: DraftPage[]): string[] {
  const old = new Map(before.map(p => [p.id, p]));
  const changes: string[] = [];
  for (const page of after) {
    const previous = old.get(page.id);
    old.delete(page.id);
    if (!previous) {
      changes.push(`Added “${page.title}”`);
      continue;
    }
    if (previous.title !== page.title) changes.push(`${previous.title} → ${page.title}`);
    for (const field of ["type", "purpose", "topic"] as const) {
      if (page[field] !== previous[field]) {
        changes.push(`${page.title} (${field}) — ${previous[field] || "empty"} → ${page[field] || "empty"}`);
      }
    }
    const details = (p: DraftPage) => JSON.stringify([p.evidence, p.candidate_references, p.area_files, p.features, p.origin]);
    if (details(previous) !== details(page)) changes.push(`Evidence or Feature links changed for “${page.title}”`);
  }
  for (const removed of old.values()) changes.push(`Removed “${removed.title}”`);
  return changes.length ? changes : ["The run, order or scope changed."];
}

export type ReviewAction =
  | { type: "select"; id: string }
  | { type: "toggle-page"; id: string }
  | { type: "toggle-group"; pageType: PageType }
  | { type: "begin-edit"; field: ReviewEditField; value: string }
  | { type: "change-edit"; value: string }
  | { type: "finish-edit" }
  | { type: "change-new-concept"; value: string }
  | { type: "change-match"; value: string }
  | { type: "set-busy"; value: boolean };

/**
 * One interaction state machine for Planning review. Keeping transitions here
 * prevents the tree, editor, and action bar from each inventing their own
 * synchronization effects as proposals are added, deleted, or regenerated.
 */
export function reviewReducer(
  state: ReviewState,
  action: ReviewAction,
): ReviewState {
  switch (action.type) {
    case "select":
      return { ...state, pickedId: action.id };
    case "toggle-page": {
      const deselected = new Set(state.deselected);
      if (deselected.has(action.id)) deselected.delete(action.id);
      else deselected.add(action.id);
      return { ...state, deselected };
    }
    case "toggle-group": {
      const collapsed = new Set(state.collapsed);
      if (collapsed.has(action.pageType)) collapsed.delete(action.pageType);
      else collapsed.add(action.pageType);
      return { ...state, collapsed };
    }
    case "begin-edit":
      return { ...state, editing: action.field, editDraft: action.value };
    case "change-edit":
      return { ...state, editDraft: action.value };
    case "finish-edit":
      return { ...state, editing: null };
    case "change-new-concept":
      return { ...state, newConcept: action.value };
    case "change-match":
      return { ...state, matchedPageId: action.value };
    case "set-busy":
      return { ...state, busy: action.value };
  }
}
