import { describe, expect, it } from "vitest";
import { absoluteTime, relativeTime } from "./catchup-view";

describe("relativeTime", () => {
  const iso = "2026-07-20T12:00:00.000Z";
  const then = Date.parse(iso);

  it("takes the clock as an argument, so two renders of the same instant agree", () => {
    // The Catch up view is server-rendered and then hydrated. Reading
    // Date.now() inside made the two renders disagree across a boundary; with
    // `now` passed in, the server's value can be replayed on the client.
    expect(relativeTime(iso, then + 59_000)).toBe(relativeTime(iso, then + 59_000));
  });

  it("still phrases each unit the way it always did", () => {
    expect(relativeTime(iso, then + 10_000)).toBe("just now");
    expect(relativeTime(iso, then + 60_000)).toBe("1 minute ago");
    expect(relativeTime(iso, then + 120_000)).toBe("2 minutes ago");
    expect(relativeTime(iso, then + 3_600_000)).toBe("1 hour ago");
    expect(relativeTime(iso, then + 3 * 86_400_000)).toBe("3 days ago");
  });

  it("never goes negative for a stamp in the future", () => {
    expect(relativeTime(iso, then - 90_000)).toBe("just now");
  });

  it("degrades for an unparseable stamp", () => {
    expect(relativeTime("not-a-date", then)).toBe("recently");
  });
});

describe("absoluteTime", () => {
  it("reads the date straight out of the ISO string, with no locale or timezone", () => {
    // Anything derived from the runtime's locale/timezone would differ between
    // the server render and hydration — the mismatch this replaces.
    expect(absoluteTime("2026-07-20T12:00:00.000Z")).toBe("2026-07-20");
    expect(absoluteTime("2026-07-20T23:59:59.999+09:00")).toBe("2026-07-20");
  });

  it("degrades for an unparseable stamp", () => {
    expect(absoluteTime("nope")).toBe("recently");
  });
});
