import { describe, expect, it } from "vitest";
import { validatePageCompleteness } from "./page-completeness";

describe("validatePageCompleteness", () => {
  it("rejects a final heading and an empty section between headings", () => {
    const result = validatePageCompleteness(
      "Intro.\n\n## Empty\n\n## Also empty\n",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain('Section "## Empty" has no content');
      expect(result.errors.join("\n")).toContain("ends with the heading");
    }
  });

  it("rejects terminal ASCII and full-width colons", () => {
    for (const body of ["Each row contains:", "字段如下："]) {
      const result = validatePageCompleteness(body);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join("\n")).toContain("trailing colon");
    }
  });

  it("looks through a closing wrapper tag to the final substantive prose", () => {
    const result = validatePageCompleteness(
      '<WorkedExample title="X">\nThe result is:\n</WorkedExample>',
    );
    expect(result.ok).toBe(false);
  });

  it("accepts legitimate list, table, component, citation, and code endings", () => {
    const valid = [
      "## Result\n\n- one\n- two",
      "## Fields\n\n| Field | Meaning |\n| --- | --- |\n| id | identity |",
      '<Note type="info">Complete thought.</Note>',
      '<CrossLink page="Complete topic" />',
      '<Citation path="src/a.ts" symbol="a" />',
      "The implementation is:\n\n```ts\nconst x = 1;\n```",
    ];
    for (const body of valid) {
      expect(validatePageCompleteness(body)).toEqual({ ok: true });
    }
  });
});
