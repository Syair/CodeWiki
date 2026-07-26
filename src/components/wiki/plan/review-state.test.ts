import { describe, expect, it } from "vitest";
import { INITIAL_REVIEW_STATE, reviewReducer } from "./review-state";

describe("reviewReducer", () => {
  it("keeps page and group toggles immutable", () => {
    const deselected = reviewReducer(INITIAL_REVIEW_STATE, {
      type: "toggle-page",
      id: "page-a",
    });
    const collapsed = reviewReducer(deselected, {
      type: "toggle-group",
      pageType: "flow",
    });

    expect(INITIAL_REVIEW_STATE.deselected).toEqual(new Set());
    expect(INITIAL_REVIEW_STATE.collapsed).toEqual(new Set());
    expect(deselected.deselected).toEqual(new Set(["page-a"]));
    expect(collapsed.collapsed).toEqual(new Set(["flow"]));
  });

  it("models the editor as one mutually-exclusive state", () => {
    const title = reviewReducer(INITIAL_REVIEW_STATE, {
      type: "begin-edit",
      field: "title",
      value: "Old title",
    });
    const purpose = reviewReducer(title, {
      type: "begin-edit",
      field: "purpose",
      value: "Purpose",
    });

    expect(purpose).toMatchObject({
      editing: "purpose",
      editDraft: "Purpose",
    });
    expect(
      reviewReducer(purpose, { type: "finish-edit" }).editing,
    ).toBeNull();
  });
});
