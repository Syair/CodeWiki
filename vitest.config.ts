import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // An explicit include replaces vitest's default glob, so anything the
    // patterns miss is silently never collected — a `.test.tsx` next to the
    // component it covers, or a test for the build scripts, would report the
    // same green summary as if it had passed.
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
  },
});
