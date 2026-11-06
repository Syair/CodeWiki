import type { NextConfig } from "next";
import { securityHeaders } from "./src/lib/http/security-headers";

const nextConfig: NextConfig = {
  // `X-Powered-By: Next.js` tells a caller the framework and nothing the app
  // needs. Drop it.
  poweredByHeader: false,
  // One declaration so pages, API routes, and static assets are all covered —
  // see src/lib/http/security-headers.ts for what the policy allows and why.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders(process.env.NODE_ENV !== "production"),
      },
    ];
  },
  // ADR-0008: ship as `npx codewiki` — the published artifact is the
  // standalone server bundle assembled into dist/ by scripts/prepare-standalone.mjs.
  output: "standalone",
  // The reader ships one image — public/logo.svg, which Next serves as-is —
  // so the optimizer only ever contributes `sharp`, whose platform-native
  // prebuild is chosen by whichever machine runs the build (ADR-0008 publishes
  // a prebuilt dist/). Turning it off keeps the tarball platform-independent.
  images: { unoptimized: true },
  // web-tree-sitter is an emscripten module that locates its WASM at runtime
  // via fs — it must stay external to the server bundle (see lib/drift).
  // Mermaid and its DOM adapter must resolve from the same node_modules
  // singletons on the server. renderability.ts binds the external DOMPurify
  // export to a private JSDOM Window before dynamically importing Mermaid;
  // bundling either package separately recreates the `addHook is not a
  // function` failure in a standalone build.
  serverExternalPackages: ["web-tree-sitter", "mermaid", "dompurify", "jsdom"],
  // The generation pipeline does fs work against dynamic paths, which makes
  // file tracing sweep the whole project root into the standalone output.
  // None of these are needed by the running server — and .codewiki/docs/src
  // must not leak into the published package.
  outputFileTracingExcludes: {
    "*": [
      "./.agents/**",
      "./.claude/**",
      "./.codewiki/**",
      "./.playwright-cli/**",
      "./bin/**",
      "./dist/**",
      "./docs/**",
      // e2e specs, their generated review screenshots, and Playwright's own
      // run artefacts (traces, HTML report) — none of it ships (ADR-0008);
      // see scripts/packaging.test.ts for the tarball-contents assertion.
      "./e2e/**",
      "./screenshots/**",
      "./test-results/**",
      "./playwright-report/**",
      "./playwright.config.ts",
      "./scripts/**",
      "./skills/**",
      "./src/**",
      "./AGENTS.md",
      "./CLAUDE.md",
      "./CONTEXT.md",
      "./README.md",
      "./VISION.md",
      "./LICENSE",
      "./bash.exe.stackdump",
      "./components.json",
      "./eslint.config.mjs",
      "./postcss.config.mjs",
      "./next.config.ts",
      "./tsconfig.json",
      "./tsconfig.tsbuildinfo",
      "./vitest.config.ts",
      "./pnpm-lock.yaml",
      "./pnpm-workspace.yaml",
    ],
  },
  // The grammar WASM binaries are read with fs at runtime (never imported),
  // so file tracing can't discover them — they have to be forced into the
  // standalone output for every route that resolves symbols.
  //
  // One `"*"` key rather than a route list: 34 of the 41 route entry points
  // reach src/lib/drift/treesitter.ts, most of them transitively — every API
  // route that resolves a project pulls in src/app/api/preamble.ts, which
  // reaches the agents barrel and its repository tools; the reader routes
  // arrive via @/lib/drift,
  // @/lib/wiki/publication (capture), @/lib/source/window, and
  // @/lib/wiki/coverage. An enumerated list went stale the moment a route
  // imported one of those helpers, and over-including is free: the standalone
  // build unions the per-route trace sets and copies each traced file once, so
  // naming the seven routes that don't resolve symbols costs no bytes.
  // scripts/tracing-includes.test.ts re-walks the imports and fails if any
  // treesitter-reaching entry point stops being covered by these keys.
  outputFileTracingIncludes: {
    "*": [
      "node_modules/web-tree-sitter/*.wasm",
      "node_modules/dompurify/**",
      "node_modules/jsdom/**",
      "node_modules/mermaid/**",
      "node_modules/tree-sitter-typescript/*.wasm",
      "node_modules/tree-sitter-javascript/*.wasm",
      "node_modules/tree-sitter-python/*.wasm",
      "node_modules/tree-sitter-go/*.wasm",
      "node_modules/tree-sitter-rust/*.wasm",
      "node_modules/tree-sitter-java/*.wasm",
    ],
  },
};

export default nextConfig;
