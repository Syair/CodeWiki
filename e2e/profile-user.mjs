import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_STATE_DIR_ENV, userStateDir } from "../bin/user-state.mjs";

// Children preload this before running any server or test code. Next forks
// its own server, so recording only the Playwright command's PID is too early.
if (process.env[TEST_STATE_DIR_ENV] === undefined) {
  throw new Error(`The e2e process is missing ${TEST_STATE_DIR_ENV}.`);
}
const users = join(userStateDir(), ".users");
writeFileSync(join(users, String(process.pid)), "", { flag: "a" });
// A reaper can rename the directory during registration. In that case the
// process must fail before it can use a profile being removed.
if (!existsSync(users)) throw new Error("The e2e profile is closing.");
