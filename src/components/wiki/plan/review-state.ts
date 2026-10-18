import type { PageType } from "@/lib/wiki/page/schema";

export type ReviewEditField = "title" | "purpose" | "topic";

export type ReviewState = {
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
