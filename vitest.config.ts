import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const alias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };

// Hosted Windows workers share one disk. A full-history clone running
// beside several Git and file-lock suites can stall even a small rename.
const windowsCI = process.platform === "win32" && !!process.env.CI;

// An explicit include replaces vitest's default glob, so anything the patterns
// miss is never collected — a test for the build scripts, or a `.test.tsx`
// next to the component it covers, would report the same green summary as if
// it had passed. `codewiki/uncollected-test` (eslint.config.mjs) reports such a
// file, and scripts/agent-rules.test.ts holds its globs to these. That is why the split below is by *extension*
// rather than by directory: a component test lands in the DOM project by being
// named `.test.tsx`, with nothing to remember and nowhere to put it wrong.
export default defineConfig({
  resolve: { alias },
  test: {
    ...(windowsCI && { maxWorkers: 2 }),
    projects: [
      {
        resolve: { alias },
        test: {
          name: "node",
          environment: "node",
          ...(windowsCI && { testTimeout: 15_000, hookTimeout: 30_000 }),
          include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "bin/**/*.test.ts"],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "dom",
          environment: "jsdom",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["./src/test/setup-dom.ts"],
        },
      },
    ],
  },
});
