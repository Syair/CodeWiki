import { describe, expect, it } from "vitest";

import { shouldOpenBrowser } from "./launch-environment.mjs";

describe("shouldOpenBrowser", () => {
  const desktop = { noOpenFlag: false, platform: "darwin" };

  it("opens on a desktop unless asked not to", () => {
    expect(shouldOpenBrowser({ ...desktop, env: {} })).toBe(true);
    expect(shouldOpenBrowser({ ...desktop, noOpenFlag: true, env: {} })).toBe(false);
    expect(shouldOpenBrowser({ ...desktop, env: { CODEWIKI_NO_OPEN: "1" } })).toBe(false);
  });

  it("reads CODEWIKI_NO_OPEN=0 as leaving the browser open, not as set", () => {
    expect(shouldOpenBrowser({ ...desktop, env: { CODEWIKI_NO_OPEN: "0" } })).toBe(true);
    expect(shouldOpenBrowser({ ...desktop, env: { CODEWIKI_NO_OPEN: "false" } })).toBe(true);
  });

  it("does not open on a Linux with no display", () => {
    expect(shouldOpenBrowser({ ...desktop, platform: "linux", env: {} })).toBe(false);
    expect(shouldOpenBrowser({ ...desktop, platform: "linux", env: { DISPLAY: ":0" } })).toBe(true);
  });
});
