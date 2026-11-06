# Wiki output location is an optional per-project override stored in the registry

> **Amended (2026-11-06): per-project feature state sits beside the registry, not on its records.** Personal Planning decisions (ADR-0034) and the consolidation marker (ADR-0015) now live in `~/.codewiki/project-state.json`, keyed on the registry's canonical project identity. They stay machine-local, per-user and outside every wiki dir, so a wiki move still never touches them; the registry record keeps only identity, name and `outputPath`, and so no longer depends on any feature's stored shape. Values an older registry kept on the record are read from it and migrated out on first read.

> **Amended (2026-09-24): the wiki dir's deployment shape is derived, never configured ([ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)).** What a clone may conclude from a commit it lacks depends on whether the wiki dir travels with the code. So CodeWiki derives one of two shapes from git in each operation. No setting declares it.
>
> - **In-repo shape**: the wiki dir belongs to the code repository C's own history. Three tests decide it. First, `git rev-parse --show-toplevel` run in the wiki dir must equal C's top level, compared through the native realpath and case-folded where the filesystem folds case. Second, no path component from that top level down to the wiki dir may be a gitlink. Third, `git check-ignore` must not ignore it. The absent-field default, `join(path, WIKI_DIR)`, is ordinarily this shape, and CodeWiki's own `.codewiki/` is its worked example.
> - **Wiki repository**: every other wiki dir. That includes an `outputPath` or `CODEWIKI_WIKI_DIR` outside C, a wiki cloned inside C's work tree (a repository of its own), a wiki in a submodule, initialized or not, and a wiki C's ignore rules exclude.
>
> "Inside a source repo — allow, soft-warn", under Validation and collision rules below, still allows the redirect. But lying inside C's work tree no longer makes a wiki in-repo: it is in-repo only within C's own repository, by the three tests above. When git cannot answer one of them, the wiki reads as a wiki repository, which proves nothing about an absent value. The agent adapter now also refuses a `CODEWIKI_WIKI_DIR` that is `CODEWIKI_TARGET` or contains it, which is the rule the registry already applies to `outputPath`. ADR-0059's runbook for moving an in-repo wiki to a wiki repository, and its guards against silently recreating `<C>/.codewiki`, are deferred to its P5b phase.

> **Amended (2026-09-23): CodeWiki writes git hygiene into the wiki dir itself.** A wiki now travels between clones as a repository, either as the in-repo `.codewiki/` or as a **Wiki repository** of its own reached through `outputPath` or `CODEWIKI_WIKI_DIR`, and every update arrives by PR. The only ignore rule CodeWiki relied on was this repository's root `/.codewiki/.*`, which no other repository has and which does not travel to the second shape. It also hid `.survey.md` and `.clusters.json`, which ADR-0011 and ADR-0022 call committed. So every **Publication** write now runs `ensureWikiDirHygiene` (`wiki-dir-hygiene.ts`): the content write (`publish`, which batch commits call once per member) and the structural commit both call it inside the wiki write lock, before the Routing-map rebuild records its key under `.cache/`. It keeps a marked block (`# >>> codewiki` … `# <<< codewiki`) in two files in the wiki dir.
>
> - `<wiki>/.gitignore` ignores `/.cache/`, `/.locks/` and `*.tmp`: machine-local caches, including the Routing map's trust key (ADR-0013 amendment), runtime locks, and the staging siblings an interrupted atomic write can orphan.
> - `<wiki>/.gitattributes` sets `*.mdx text eol=lf` and `*.json text eol=lf`, so Pages and the map are LF on every platform whatever a contributor's `core.autocrlf`, and marks `/index.json linguist-generated` so review tools fold the derived map.
>
> The block is additive. It is appended when absent; when present, only rules missing from it are inserted before its end marker. No line is ever removed or reordered, inside or outside the block, so a user's own rules survive every write; to override one of ours, negate it after the block. The patterns are relative to the wiki dir, so the same bytes work whether the wiki dir sits inside a code repository or is a repository's root. Nothing is written outside the wiki dir, so a redirected wiki still leaves the source repository clean, which is this ADR's point.
>
> Only Publication writes add the block, but reads write under `.cache/` too: a persisting Routing-map load records its trust key there, and the import-graph read caches its snapshot. A wiki committed before the block existed has no rule for `.cache/` until its next Publication write, so a fresh clone's first read would leave `.cache/` untracked in `git status`. `.cache/` therefore ignores itself: `ensureWikiCacheDir` creates it with its own `.gitignore` (`*`), the way tool caches such as pytest's do, and the cache writers keyed by the wiki dir create it through that helper. That file lives inside `.cache/`, so a read still adds nothing git can see; it is written only when absent, so a user's edit to it stands.
>
> The block never ignores `.survey.md` or `.clusters.json`. They are committed audit trails (ADR-0011, ADR-0022), and the `layout.ts` comments that call them committed stand. This repository's own root `.gitignore` used to hide `/.codewiki/.*`, which covered those two files and the wiki dir's hygiene files too; it now ignores only `/.codewiki/.cache/`, `/.codewiki/.locks/` and `/.codewiki/**/*.tmp`, the same set the block ignores, kept at the root for clones of commits older than the block, and this repository commits its hygiene files, `.survey.md` and `.clusters.json`. A `codewiki pr` command that checks the hygiene before staging a wiki PR is planned separately; until it exists, the Publication writes above are the only writers of these files.

> **Extended by COD-104 for headless callers.** The GUI/app adapter still resolves this ADR's registry `outputPath`. The Live endpoint still bypasses that registry (ADR-0020), so its equivalent launch-time override is the absolute `CODEWIKI_TARGET` + `CODEWIKI_WIKI_DIR` environment pair. These are sibling adapter inputs, not competing settings; no precedence exists between them inside one adapter.

> **Builds on [ADR-0009](0009-multi-project-switcher.md) and [ADR-0004](0004-pages-stored-as-mdx.md).** Until now a project's `path` did double duty: it was both the source root *and* — via `join(path, ".codewiki")` — the wiki's output location. This ADR breaks that coupling so an external repo can be documented without writing a `.codewiki/` folder into it. The output location is a new optional field on `Project` in the same `~/.codewiki/config.json` registry; it is machine-local, per-user, and never travels with the source repo.

## Decision

Add one optional field to `Project`:

```ts
type Project = {
  path: string;          // source root — unchanged. git, file-tracing, catch-up all read this.
  outputPath?: string;   // NEW: absolute dir the wiki is written into. Absent → join(path, WIKI_DIR).
  // ...existing fields
};
```

Resolution is a single rule applied everywhere the wiki dir is needed:

```ts
const wikiDir = project.outputPath ?? join(project.path, WIKI_DIR);
```

`outputPath` is the **literal wiki directory** — `.mdx`, `index.json`, `.survey.md`, `.clusters.json`, and `.locks/` are written directly into it. We do **not** append a `.codewiki/` subfolder underneath a redirect; the dotted hidden name was only ever meaningful as an *in-repo* folder. `WIKI_DIR` (`".codewiki"`) survives only as the suffix used in the absent-field fallback, so every existing project — including CodeWiki documenting itself, whose `.codewiki/` is committed on purpose — keeps writing in-repo with no migration.

## Read side: split "source root" from "wiki dir" at the boundary

Today ~30 entry points resolve a `cwd` via `getTargetCwd()` and ~10 lib files derive the wiki dir as `join(cwd, WIKI_DIR)`. `cwd` is used for **both** roles — reading source (git diff in `catchup/compute`, file reads in `api/source`) and locating the wiki.

We decouple by threading an explicit `wikiDir`, resolved **once at each boundary**, rather than burying a registry lookup inside leaf functions:

- `getTargetCwd()` keeps its meaning: the **source root**.
- New `getWikiDir(sourceCwd)` in `lib/wiki/target.ts` looks up the project whose `path === sourceCwd` and returns `outputPath ?? join(sourceCwd, WIKI_DIR)`. It is called only at the ~30 entry points, paired with `getTargetCwd()`.
- The ~10 lib functions take an explicit `wikiDir` argument instead of computing `join(cwd, WIKI_DIR)`. Functions that also read source take both `cwd` and `wikiDir`; wiki-only functions take just `wikiDir`.

We chose this over the lower-churn alternative of swapping each inline `join(cwd, WIKI_DIR)` for `await getWikiDir(cwd)` in place. That alternative keeps signatures stable but (a) turns a pure path-join into a registry read buried in leaf code, sometimes inside per-page loops, and (b) makes every lib file secretly depend on the registry, which breaks the existing per-file tests that build a `join(cwd, WIKI_DIR)` fixture with no registry behind it. The explicit-param refactor is wider but mechanical and compiler-guided, keeps the lib pure and testable (tests pass `join(cwd, WIKI_DIR)` as `wikiDir` and barely change), and resolves the registry once per request instead of per loop iteration. The source/wiki split becomes self-documenting in every signature.

## Setting and changing the location

The field is set through two distinct UI controls, both surfaced where projects are managed (the project switcher / its add dialog), both ultimately writing the same registry field:

- **Add-dialog field.** The "Add project…" form gains a second, **optional, blank** "Wiki output location" input. Blank means "use the in-repo default" — redirecting is always a *deliberate* act, never a prefilled default. Threaded through `POST /api/projects` into `addProject({ path, name, outputPath })`.
- **Edit path.** Changes `outputPath` in the registry **without moving any files** — "I already moved the wiki myself, or I'll regenerate; update your records." If the new dir is empty the reader shows a "no wiki generated here yet" state; that is the accepted consequence of a records-only repoint.
- **Migrate now.** A **separate, explicit** action that *moves files*. It is **self-contained**: source = the project's current effective wiki dir (`outputPath ?? join(path, WIKI_DIR)`), destination = a chosen path; it **moves the directory contents, then writes the new `outputPath`** as one operation. Because it carries its own source, it never depends on what Edit last wrote, so the two controls can be used in any order without stranding data. Move semantics: atomic `rename`, falling back to recursive copy + remove on `EXDEV` (cross-device). Migrate also handles **clear-to-default** — pointing back in-repo is just a migration whose destination is `join(path, WIKI_DIR)`. Migrate is disabled when the current effective dir is empty or missing (nothing to move).

Why split Edit from Migrate instead of moving files automatically when the path changes: an auto-move on every path edit is surprising and risky, and a naive registry-only edit would overwrite the old path before any move could read it. The split makes each control map to one real situation — "update your records" vs. "move it for me" — and keeps the file move an explicit, guarded click.

`getTargetCwd()`'s source-root meaning is untouched by all of this; catch-up baseline, `reviewedPageIds`, and consolidation markers live on `Project` in the registry (ADR-0012/0015/0021), not under `.codewiki/`, so a move never touches them.

## Validation and collision rules

Enforced in the registry layer (`addProject` / `setOutputPath` / Migrate) so the API, UI, and any future `npx codewiki` shim inherit them — not in the UI, where they would be bypassable:

- **Absolute required.** A relative `outputPath` would resolve against the server's cwd unpredictably. Reject it.
- **Pre-existence not required.** Unlike `path`, the destination usually does not exist yet — that is the point of a redirect. Create it on Migrate / first write (`write.ts` already `mkdir`s recursively).
- **Cross-project uniqueness (hard error).** Refuse an `outputPath` that equals any *other* project's effective wiki dir; two projects writing the same directory would interleave `index.json`/`.mdx` and silently corrupt both. The comparison is case-insensitive on case-insensitive filesystems (Windows, default macOS APFS/HFS+) — `…/Wiki` and `…/wiki` are the same directory there, so a raw case-sensitive `===` would miss a real collision. The same comparison gates the migrate no-op check.
- **Non-empty destination — split by operation.** Migrate refuses a non-empty destination (never clobber an existing wiki) and refuses while a `.locks/` generation lock is held (never move mid-write). Edit allows a non-empty destination, because "I already moved the files there" is exactly its use case.
- **Inside a source repo — allow, soft-warn.** Pointing at `someRepo/docs/wiki` is legitimate for your own repo but defeats "keep external repos clean." Warn in the UI; do not block. The user owns the call.

## Costs accepted

- **Wider signature churn.** Every wiki-touching lib function gains a `wikiDir` parameter. Mechanical and compiler-checked, but it is a broad diff across ~10 lib files and ~30 call sites.
- **A second path concept.** Contributors must now keep "source root" and "wiki dir" distinct; conflating them silently writes the wiki to the wrong place. Mitigated by the explicit parameter names and the single `getWikiDir` resolver.
- **Two-step migration can briefly show an empty wiki.** Edit-then-not-yet-Migrate, or Edit-to-an-empty-dir, leaves the reader pointing at a dir with no pages. Surfaced as an explicit empty state rather than an error.
- **Registry grows another optional field.** Older registries load unchanged (field absent → in-repo default), consistent with how `lastReviewedSha` etc. were added in 0012/0021.

## Considered and rejected

- **Committed in-repo config (`codewiki.config.json`) that travels with the repo.** This is the team-shared-redirect use case. Rejected for now: the driving need is keeping *external* repos clean for a single user, which is inherently machine-local and belongs in the registry; a committed config implies a new precedence story and a file we write into the very repo we are trying to keep clean.
- **Global "wiki home" base dir** (`~/.codewiki/wikis/<basename>/`, auto-named per repo). Rejected as stored state: it adds a second setting and a name-collision problem (two repos named `api`). At most it is an add-dialog *prefill* convenience later; the stored primitive stays a single per-project `outputPath`.
- **Redirect still nests `.codewiki/` under the chosen dir.** Rejected: once the wiki lives in a personal location it is not hidden-in-a-repo, so the dotted subfolder is pure friction. `outputPath` is the literal wiki dir.
- **Auto-move files whenever the path changes.** Rejected: surprising, and a naive registry-only edit overwrites the source path before the move can read it. Migration is an explicit, self-contained, guarded action instead.
- **Inline `await getWikiDir(cwd)` at each `join` site (low-churn read side).** Rejected: hides an async registry dependency inside leaf functions, adds reads inside per-page loops, and breaks the existing pure-function tests.
