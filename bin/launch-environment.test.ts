import { describe, expect, it } from "vitest";

import { join, resolve } from "node:path";

import { insideGitWorkTree, launchTarget, shouldOpenBrowser } from "./launch-environment.mjs";

describe("launcher target", () => {
  const cwd = resolve("start");
  it.each([
    ["argument", "environment", "argument", "path"],
    [null, "environment", "environment", "CODEWIKI_TARGET"],
    [null, undefined, ".", "cwd"],
    [null, "   ", ".", "cwd"],
  ] as const)("resolves %s and %s from the launch directory", (argument, env, expected, source) => {
    expect(launchTarget(argument, env, cwd)).toEqual({ target: resolve(cwd, expected), source });
  });
});

describe("insideGitWorkTree", () => {
  const root = resolve("/repo");
  const only =
    (...repositories: string[]) =>
    (path: string) =>
      repositories.some((dir) => path === join(dir, ".git"));

  it("finds the repository from a package below its top level", () => {
    expect(insideGitWorkTree(join(root, "packages", "app"), only(root))).toBe(true);
    expect(insideGitWorkTree(root, only(root))).toBe(true);
  });

  it("is false when no ancestor holds a .git", () => {
    expect(insideGitWorkTree(join(root, "packages", "app"), only())).toBe(false);
  });
});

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
