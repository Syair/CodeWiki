import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";
import { securityHeaders } from "./src/lib/http/security-headers";
import { TREE_SITTER_RUNTIME_PACKAGE, TREE_SITTER_WASM_GLOBS } from "./src/lib/code/grammars.mjs";
import { MERMAID_RENDER_PACKAGES } from "./scripts/mermaid-runtime-packages.mjs";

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
  // `bin/codewiki.mjs` runs the standalone server bundle that
  // scripts/prepare-standalone.mjs assembles into dist/.
  output: "standalone",
  // A lockfile above a nested worktree would otherwise move server.js
  // below a second copy of the checkout path in .next/standalone.
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
  // The reader ships one image — public/logo.svg, which Next serves as-is —
  // so the optimizer only ever contributes `sharp`, whose platform-native
  // prebuild is chosen by whichever machine runs the build. Turning it off
  // keeps dist/ platform-independent.
  images: { unoptimized: true },
  // web-tree-sitter is an emscripten module that locates its WASM at runtime
  // via fs — it must stay external to the server bundle (see lib/code). The
  // grammar packages hold nothing but WASM and are never imported, so only the
  // runtime needs naming here.
  serverExternalPackages: [TREE_SITTER_RUNTIME_PACKAGE, ...MERMAID_RENDER_PACKAGES],
  // The generation pipeline does fs work against dynamic paths, which makes
  // file tracing sweep the whole project root into the standalone output.
  // scripts/prepare-standalone.mjs keeps only the runtime's top-level entries
  // in dist/, so .codewiki/, docs/, src/ and the rest never reach the package.
  //
  // Name nothing here that a dependency could also contain. Turbopack matches
  // each pattern anywhere in a traced path, not from the project root, so
  // "./dist/**" also dropped node_modules/next/dist (the route runtime every
  // /api route loads) and "./src/**" dropped estree-walker/src, which MDX
  // compilation imports (COD-328). The dot-directories below are large, and no
  // package ships one; scripts/packaging.test.ts holds the list to that rule.
  outputFileTracingExcludes: {
    "*": [
      "./.agents/**",
      "./.claude/**",
      "./.codewiki/**",
      "./.playwright-cli/**",
      // prepare-standalone forwards Turbopack's aliases to npm's installed
      // dependencies. Traced package fragments can shadow that tree and
      // omit files from conditional exports.
      ...MERMAID_RENDER_PACKAGES.map((pkg) => `./node_modules/${pkg}/**`),
    ],
  },
  // The grammar WASM binaries are read with fs at runtime (never imported),
  // so file tracing can't discover them — they have to be forced into the
  // standalone output for every route that resolves symbols.
  //
  // One `"*"` key rather than a route list: most route entry points reach
  // src/lib/code/treesitter.ts, mostly transitively — through the shared ops
  // (@/lib/wiki/operations), @/lib/drift, @/lib/wiki/publication (capture),
  // @/lib/source/window, the Agents' repository tools, and
  // @/lib/wiki/coverage. An enumerated list went stale the moment a route
  // imported one of those helpers, and over-including is free: the standalone
  // build unions the per-route trace sets and copies each traced file once, so
  // naming the routes that don't resolve symbols costs no bytes.
  // scripts/tracing-includes.test.ts re-walks the imports and fails if any
  // treesitter-reaching entry point stops being covered by these keys.
  outputFileTracingIncludes: {
    "*": [...TREE_SITTER_WASM_GLOBS],
  },
};

// Only the development server can honour the e2e profile's model endpoint
// (src/lib/agents/test-endpoint.ts). Every build compiles the seam away.
export default function config(phase: string): NextConfig {
  return {
    ...nextConfig,
    experimental: {
      // A local reader usually opens one project. Loading every API and
      // Workspace route up front competes with its first request.
      preloadEntriesOnStart: false,
      // Reusing Next 16.2's development cache on Windows can drop nested routes
      // after a restart, including the State chart opened from a Project's Feature map.
      ...(phase === PHASE_DEVELOPMENT_SERVER && process.platform === "win32"
        ? { turbopackFileSystemCacheForDev: false }
        : {}),
    },
    // A boolean, not code: Next JSON-encodes each value, so "false" would be a truthy string.
    compiler: { defineServer: { __CODEWIKI_TEST_ENDPOINTS__: phase === PHASE_DEVELOPMENT_SERVER } },
  };
}
