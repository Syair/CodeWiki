/**
 * The tree-sitter WASM binaries CodeWiki ships (ADR-0001/0002), in one place.
 *
 * Plain dependency-free ESM, because build code that runs before anything is
 * compiled reads it too: `lib/code/treesitter.ts` loads these files, the
 * esbuild bundles keep these packages external and vendor them
 * (`scripts/node-bundle.mjs`), and `next.config.ts` forces their `.wasm` into
 * the standalone output, since `fs` reads are invisible to file tracing.
 * Adding a language is one entry here, plus its node knowledge in
 * `languages.ts`, which the `LangId` type makes the compiler ask for, and its
 * extensions in `extensions.ts`.
 *
 * Each path is `<package>/<file>.wasm`, relative to a `node_modules`.
 */

/** The emscripten runtime every grammar is loaded into. */
export const TREE_SITTER_RUNTIME_WASM = "web-tree-sitter/web-tree-sitter.wasm";

/** The runtime's package: the one of these a bundler ever sees imported. */
export const TREE_SITTER_RUNTIME_PACKAGE = packageOf(TREE_SITTER_RUNTIME_WASM);

/** The grammar each language id parses with. */
export const GRAMMAR_WASM = /** @type {const} */ ({
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  python: "tree-sitter-python/tree-sitter-python.wasm",
  go: "tree-sitter-go/tree-sitter-go.wasm",
  rust: "tree-sitter-rust/tree-sitter-rust.wasm",
  java: "tree-sitter-java/tree-sitter-java.wasm",
});

/** @param {string} wasm */
function packageOf(wasm) {
  return wasm.slice(0, wasm.indexOf("/"));
}

/**
 * The grammar packages, each once. They are never imported as modules — only
 * their package-root `.wasm` is read — which is why they can vendor as
 * `package.json` + `*.wasm` alone.
 * @type {readonly string[]}
 */
export const GRAMMAR_PACKAGES = [...new Set(Object.values(GRAMMAR_WASM).map(packageOf))];

/**
 * Every package a `.wasm` above lives in: the runtime first, then the grammars.
 * @type {readonly string[]}
 */
export const TREE_SITTER_PACKAGES = [TREE_SITTER_RUNTIME_PACKAGE, ...GRAMMAR_PACKAGES];

/**
 * The project-relative globs that ship every package's `.wasm` (Next's
 * `outputFileTracingIncludes` spelling).
 * @type {readonly string[]}
 */
export const TREE_SITTER_WASM_GLOBS = TREE_SITTER_PACKAGES.map((pkg) => `node_modules/${pkg}/*.wasm`);
