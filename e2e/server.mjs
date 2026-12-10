import { TEST_STATE_DIR_ENV, TEST_STATE_TRACK_USERS_ENV, userStateDir } from "../bin/user-state.mjs";

if (process.env[TEST_STATE_TRACK_USERS_ENV] !== "1" || process.env[TEST_STATE_DIR_ENV] === undefined) {
  throw new Error("Start the e2e server through Playwright so it has a tracked test profile.");
}

// Hold the profile from launch, including before Next serves its first request.
// The Next process also registers if it uses CodeWiki state itself.
userStateDir();
await import("../scripts/dev.mjs");
