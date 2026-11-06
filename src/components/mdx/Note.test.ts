import { describe, expect, it } from "vitest";
import { NOTE_TYPES } from "@/lib/wiki/page/component-vocabulary";
import { noteStyle } from "./Note";

describe("noteStyle", () => {
  it("returns a usable style for an off-vocabulary type instead of undefined", () => {
    // "caution" is the standard admonition name in GitHub/Docusaurus, so it is
    // a likely agent output. Rendering used to read `.border` off undefined.
    const s = noteStyle("caution");
    expect(s).toBe(noteStyle("info"));
    expect(s.border).toBeTruthy();
    expect(s.Icon).toBeTruthy();
  });

  it("falls back for a missing type", () => {
    expect(noteStyle(undefined)).toBe(noteStyle("info"));
  });

  it("does not treat inherited Object properties as note types", () => {
    expect(noteStyle("toString")).toBe(noteStyle("info"));
    expect(noteStyle("constructor")).toBe(noteStyle("info"));
  });

  it("keeps every type the vocabulary allows distinct", () => {
    const labels = NOTE_TYPES.map((t) => noteStyle(t).label);
    expect(new Set(labels).size).toBe(NOTE_TYPES.length);
  });
});
