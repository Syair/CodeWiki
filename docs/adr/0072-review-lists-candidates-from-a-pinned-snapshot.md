# ADR-0072: Review lists candidate code from a pinned snapshot

Status: Accepted (2026-10-28)

> **Relates to** [ADR-0052](0052-ask-is-a-grounded-synthesis-surface.md): Review is a separate surface and does not widen Ask's wiki-only tools. **Reuses** [ADR-0068](0068-diff-refresh-plans-its-pages-from-a-versioned-impact-policy.md)'s import edges and name mentions, [ADR-0019](0019-symbol-level-source-overlap.md)'s **Citation unit**, [ADR-0042](0042-api-backed-agents-use-bounded-repository-tools.md)'s `find_references`, and [ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)'s deployment shapes. **Stays inside** [ADR-0061](0061-new-dependents-are-an-import-bound-facts-first-signal.md)'s line: no source here is a call graph, and none issues a verdict.

A person reviewing a change can read the diff. What they miss is the code the diff did not touch but should have: the caller still using the old contract, the route list that needs a new entry. Stage 0 of the Review v1 plan inventoried this repository's history (`bench/experiments/review-v1/inventory.md`). It found 11 such cases in 520 commits. An exploratory replay at each case's own snapshot found 8 of the 12 missed locations outside the diff, using three deterministic sources. One of those 8 came only from the wiki: a Page cited the changed code and the missed function side by side, and no import or shared name connected them. The lists were long (23 to 683 entries) and naively ordered.

## Decision

**Review is a read-only surface that, for one pinned pair of revisions, lists the untouched code worth reading next to the diff, with every source and reason kept. An entry is a candidate, never a finding.**

### Snapshot

- A **Review snapshot** resolves the requested refs once, to full shas, and never re-reads them:
  - **branch** comparison: `before` is the merge-base of the base ref and head;
  - **commits** comparison: `before` and `head` are the two commits the person chose.

  The surface always says which comparison it used. A moved branch does not change an open snapshot.
- Code at `before` and at `head` is read from detached worktrees of those commits, never from the person's checkout. Their uncommitted edits, branch and stash are never touched. The worktrees are Review's own temporary resources: they are released on success, failure and cancellation.

  A server killed with a review open cannot release anything. Each worktree therefore records its owning process, and the next snapshot opened on the repository removes the worktrees whose owner is gone.

  Creating a worktree writes git metadata. Review claims no zero-write property, only that it changes nothing the person owns: target code, Pages, the Routing map, branches.
- **The wiki is read at `before`.** The Pages a reviewer reads are the ones that described the code before the change.
  - **In-repo shape:** the wiki dir inside `before`'s worktree. A Page the change edits still shows in the full change list.
  - **Wiki repository:** the wiki repository's HEAD commit, pinned when the snapshot is made, and labelled as a separately chosen version.
  - **No wiki:** Shared Page candidates are marked unavailable. Today's wiki never fills in for a past one.
- No fetch, ever. A shallow clone, a missing object, two unrelated histories, or several merge-bases each stop the snapshot with that reason. A failed comparison is never widened into a whole-repository analysis.
- The snapshot carries `REVIEW_POLICY_VERSION`. A change to any rule below bumps it.

### Candidates

A candidate is one **Citation unit** the diff did not touch: `path#symbol`, `path#Lstart-end` or `path`. Its id is a digest of the snapshot id and the unit, so it is stable within one snapshot and promises nothing across snapshots. It keeps every changed unit that reached it and every source that listed it, each with its reason. Three sources list candidates.

1. **Shared Page.** Start from the changed units, through the snapshot wiki's References. A content Page citing a changed unit lists its other, untouched References.
   - Area and Category Pages are skipped: an Area's citation is a claim of jurisdiction, not a description.
   - A Page's body Citations are used when the body has any, its stored frontmatter list otherwise. A disagreement between the two is reported, never repaired.
   - The Page need not have turned Stale in this change.
   - A Shared Page says the two units are described together. It never says one calls the other.
2. **Import mention.** ADR-0068's one hop: a file that imports a changed file and names a changed or removed symbol. It is listed at the declarations the mention reaches, by the closure of ADR-0068's propagation, or as a file when none can be named. Because the source is code, not Pages, it works with no wiki at all.
3. **Occurrence.** `find_references` uses of a changed or removed name outside the diff, listed at their enclosing declaration. A name hit is lexical evidence, not a binding: a local variable of the same name is listed too. Each hit keeps whether it was syntax- or line-based and whether the scan was complete or truncated.

A source that cannot run says so: no wiki, no import graph, an unsupported language, a truncated scan. The other sources still run. Every changed file, including tests, configuration, documents and unsupported languages, stays in the full change list, with the analyses it did not get.

### Order

**The full list is returned. Its order is deterministic and explained, and it is not a score.** The rules, in order of precedence (policy `review-1`):

1. More distinct sources first.
2. Then symbol and line units before whole files.
3. Then non-test code before tests.
4. Then the unit key.

Each piece of evidence also carries its **fan-out**: how many candidates it listed. A Page citing four units is more specific evidence than a Page citing forty, and a name used twice is more specific than one used eighty times. The surface shows fan-out, but the order does not use it.

Fan-out was tried as rule 2 on the stage-0 development cases. It ranked 6 of the 8 found locations lower, and the sum of their ranks went from 705 to 1060. It stays a separate comparison (`pnpm bench:review` reports `all-with-fan-out`) and is not part of the policy.

No number from this order is shown as a probability or a confidence. The rules were chosen on the development cases alone. A change to them is a new policy version, measured as its own comparison and never mixed with turning a source on or off.

### State

v1 holds a Review in the server's memory only. That covers the snapshot, its candidates, and the Agent's explanations and follow-up answers. A person's judgments, notes and comment drafts are not persisted, and no Review state outlives the process. Persisting them, and re-checking them after a new push, is v2 and needs its own ADR. When a person changes the refs, they get a new snapshot, and nothing is carried over from the old one.

### Citation status on the wiki side

Each Reference a Review shows from a Page carries one of four statuses:

- **changed before the comparison**: its stored hash no longer matches `before`;
- **changed by this change**: `before` and `head` differ;
- both of the above;
- **unknown**: no hash, a missing object, or an unresolvable symbol.

A status says the code changed. It never says the Page's sentence is now false. The Page's **Lag** is shown only in expanded detail, labelled as a Page-level figure on its own **Trunk basis**.

## We accept these costs

- **Long lists.** The stage-0 lists ran from 23 to 683 entries. The order puts specific evidence first, but a person may still read many entries.
- **Relations outside code structure are invisible.** A route directory against a reserved-slug list, a build output path, an error class mapped at the HTTP boundary: stage 0 missed 4 of 12 locations this way. Finding them is the Agent's follow-up work, recorded as such.
- **A stale line inside a changed symbol is not a candidate.** The diff already shows that symbol. Finding the line is explanation work.
- **A Shared Page can link unrelated code** when the Page is broad. The Area and Category exclusion removes the broadest Pages; fan-out is shown so a reader can discount the rest, but it does not reorder them.

## Considered and rejected

- **Extending Ask with source reads.** ADR-0052 keeps Ask wiki-only so that its answers land on Pages. Review reads code by charter. Joining the two would weaken both charters.
- **Down-weighting by ADR-0061's Σ 1/ln(2 + citers).** There `citers` counts the Pages citing a file and weights the file. Down-weighting a broad Page is the opposite direction, and fan-out, the rule that measures it, did not help on the development cases.
- **Requiring the Page to turn Stale.** A Page already Stale before the change still describes how the two units relate.
- **A call graph.** ADR-0061 and ADR-0068 already rejected parsing calls. Review's sources stay textual and import-bound.
