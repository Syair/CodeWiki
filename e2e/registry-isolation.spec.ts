import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

test("the server and a worker's Node child share the test state directory", async ({ request }) => {
  const profile = process.env.CODEWIKI_TEST_STATE_DIR;
  expect(profile, "the runner provides a test state directory").toBeTruthy();

  const childProfile = execFileSync(process.execPath, [
    "--input-type=module",
    "--eval",
    'import { userStateDir } from "./bin/user-state.mjs"; console.log(userStateDir());',
  ], { cwd: join(__dirname, ".."), encoding: "utf8" }).trim();
  expect(childProfile).toBe(profile);

  const response = await request.get("/api/projects");
  expect(response.ok()).toBe(true);
  const stored = JSON.parse(await readFile(join(childProfile, "config.json"), "utf8"));
  expect(stored.currentPath).toBe(join(__dirname, ".."));
  expect((await response.json()).currentPath).toBe(stored.currentPath);
});
