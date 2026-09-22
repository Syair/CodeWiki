# Generated Pages derive code-owned frontmatter

Status: Accepted

ADR-0027 split Direct authoring's frontmatter into what the author knows and what CodeWiki must assert as truth, and derived `references` from the body's `<Citation>` tags so body and list cannot disagree. Spawned generation stayed the exception: the prompt still showed the Agent `generated_at_sha`, `generated_at`, `generated_by` and a `references` list to write, and CodeWiki trusted the list.

That exception cost twice. The stamps were overwritten at publication anyway, and the list repeated what the body already cited. In the 2026-09-22 paired trials (12 Pages, GPT-5.6 Sol) frontmatter was 21% of the Agent's output, `references` 46% of that. Page writing time tracks output length closely (r² 0.79 across 23 runs), so every character a model spends restating computable facts is latency. And a supplied list is the one place a model can name a file the Page never shows the reader, or a path it never opened, with nothing downstream to notice: nothing in the generation path compared the list with the body.

## Decision

**If CodeWiki can compute a field, the Agent does not write it.** Generation applies ADR-0027's ownership rule:

- **Provenance stamps come from the Freshness anchor.** `generated_at_sha` and `generated_at` come from the anchor resolved before the run (ADR-0047), `generated_by` from the Agent. They are stamped on the extracted MDX *before* validation, because the frontmatter schema requires `generated_at_sha`. Publication still re-stamps from the same anchor (unchanged).
- **`references` is derived from the body's `<Citation>` tags** with the same `deriveReferences` Direct authoring uses. Code fences and inline code are excluded, and each unit is deduplicated. Any list the Agent writes anyway is discarded. Citation parse errors (a missing `path`, `symbol` together with `lines`, a non-literal attribute) are validation errors and ride the ordinary validation retry.
- **What stays authored**: `title`, `type` and `capabilities`, which are judgement, not computation. CodeWiki keeps stamping `id`, `purpose`, `parent`, `role` and `provenance`, as before.
- The prompt shows only the authored fields and tells the Agent to cite everything the Page relies on inline: a symbol preferred, then lines, then a whole file via `<Citation path="…" />`.

**Order**: stamp and derive, then canonicalize paths (which rewrites body citations and the derived list together), then validate. A bootstrap Area overview still merges its code-owned community file set afterwards (ADR-0030).

**Reformat keeps existing References.** Reformat is a content-preserving repair of a broken Page. Its References are the derived set plus whatever the Page already carried. Each existing entry is read separately and its stale hashes are dropped, because they are recaptured at publication. A legacy Page with frontmatter-only References therefore loses no coverage through a repair. Fresh generation and regeneration carry no such set.

## Consequences

- A generated Page's References are exactly what a reader can see cited. Coverage (`documentedBy`), Drift checks and the Routing map's `byFile`/`bySymbol` stop counting files a Page names only in frontmatter. For a new Page this is the intended effect: ADR-0027's "an invisible reference would only inflate Source overlap scoring".
- A Page with no citations has `references: []`. It still validates, as before.
- A citation to a symbol that doesn't resolve now shows up as a hashless Reference. A model-written file-level entry for the same file used to hide it.
- Output is smaller: about 10% of a typical generated Page moved from the model to code. The latency effect is measured separately, not assumed.
- Grouped generation shares the path through `generatePage` validation, so it inherits the rule.
