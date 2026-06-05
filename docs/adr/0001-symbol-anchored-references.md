# Symbol-anchored references with line-range fallback

CodeWiki pages cite code via symbols (named functions, classes, and types in a specific file) rather than raw line ranges, with line-range fallback only when no enclosing symbol exists (config blocks, top-level constants, prose comments). Tree-sitter resolves symbols to their current source at view time, and drift is detected against per-symbol content hashes captured at generation time.

We chose this over the simpler `file:start-end` form because line numbers shift on every insertion above the cited block — imports, comments, formatter runs — producing constant false-positive drift signals. The product premise is that the wiki never goes stale silently; the flip side is that the wiki must not cry wolf, since an untrusted freshness banner is no signal at all. The cost is that v1 requires tree-sitter grammars per supported language; we accept this and limit v1 to TypeScript/JavaScript and Python.
