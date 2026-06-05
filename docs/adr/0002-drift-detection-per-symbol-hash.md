# Drift detection via per-symbol content hashes

Each Reference in a page's frontmatter stores a `body_hash` and `signature_hash` of the cited symbol's source, captured at generation time. At view time, the symbol is re-resolved via tree-sitter and its current source re-hashed; a body mismatch flags the page as Stale, and a missing symbol flags it as Broken. Detection runs per-page at view time (and on demand via "check all"), not via a filesystem watcher.

We chose this over a git-diff-based approach (compute drift by diffing `generated_at_sha..HEAD` and checking whether changed hunks overlap cited symbols) because the hash check is local, simple to reason about, and doesn't require mapping git hunks back to symbols. Git history is still used as an optimization — files unchanged since `generated_at_sha` can skip re-resolution entirely — but it is not the source of truth for drift. We rejected storing the full captured source text as too costly in storage and too tempting to leak into UX as a side-by-side "what changed" diff view, which is out of scope for v1.

CodeWiki assumes the target codebase is a git repo; this is a v1 hard requirement and is what makes the file-changed optimization possible.
