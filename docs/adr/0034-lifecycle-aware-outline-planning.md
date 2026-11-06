# Lifecycle-aware Planning reuses the wiki instead of starting from scratch

> **Amended (2026-11-06): per-project feature state sits beside the registry, not on its records.** Personal Planning decisions (ADR-0034) and the consolidation marker (ADR-0015) now live in `~/.codewiki/project-state.json`, keyed on the registry's canonical project identity. They stay machine-local, per-user and outside every wiki dir, so a wiki move still never touches them; the registry record keeps only identity, name and `outputPath`, and so no longer depends on any feature's stored shape. Values an older registry kept on the record are read from it and migrated out on first read.

> **Extended by [ADR-0035](0035-durable-evidence-validated-planning-backlog.md).** Valid evidence-bearing proposals now survive process restarts in a machine-local backlog; lifecycle resolution revalidates them against live truth before reuse.

> **Amends [ADR-0010](0010-two-regen-flows-structural-and-content.md), [ADR-0011](0011-outline-pass-pipeline-and-review-surface.md), [ADR-0013](0013-hierarchical-identity-forest-and-routing-map.md), [ADR-0022](0022-bootstrap-structure-from-code-graph.md), and [ADR-0031](0031-coverage-planning-workflow-slices.md).**

## Context

The Plan surface accumulated overlapping starts: a whole-project Outline, Coverage planning, Area detail, and code-graph bootstrap. Their optional state fields could be combined into states no real run meant, established wikis were presented as fresh after a process restart, and existing Pages entered prompts only as shallow title lists. The visible symptom was that Planning repeatedly rediscovered the wiki instead of extending it.

## Decision

Planning is one deep **Module** behind `POST /api/outline/start`. Its request **Interface** is a tagged intent (`default`, `coverage`, `area`, or `discovery`), and its frozen run state is a tagged `PlanningScope`. Lifecycle resolves intent: a fresh wiki always uses the ADR-0022 bootstrap **Implementation**; an established default or Coverage intent plans the next workflow-slice batch; Area filters the same slice machinery and preserves the selected Area Page id as parent; Discovery remains an explicit secondary Survey-based action. `no-gaps` and `no-proposals` are successful summary outcomes and never masquerade as errors.

The reuse **Seam** is a deterministic, 32,000-character **Planning Brief**. Every Category and Area enters with hierarchy and purpose, then locally related Pages, then remaining summaries while budget remains. Scouts and generation receive local briefs; merge and Discovery receive a bounded global brief. Duplicate checks still inspect the complete Routing map, so prompt truncation is never authoritative.

`purpose` becomes optional durable Page frontmatter and required Routing-map data. Routing map v5 derives missing legacy purposes from frontmatter, a static `AtAGlance`, first meaningful prose, then title. V4 maps remain readable and the next normal rebuild writes v5.

Every scout candidate has a deterministic id. Merge may cite only supplied candidate ids and Handoff keys, and a proposal carries aggregated evidence through review, batch state, generation, and the resulting Page. Explicit target files drive estimated impact; live post-generation Coverage remains authoritative. Definite title duplicates are dropped, while source overlap is only a warning. Merge and Discovery may return zero Pages; bootstrap may not.

Drafts remain process memory. Only explicit human decisions are stored in the machine-local project registry: duplicate while its matched Page exists, defer while the evidence hash is unchanged, and not-useful until restored. The evidence hash depends on relevant source hashes and the local Planning Brief; cache identity additionally includes prompt, Agent, and model. The registry **Adapter** writes before the proposal is hidden, keeping failure **Locality** at the review action.

## Consequences

The Module has greater **Depth** but a smaller public surface: one lifecycle resolver replaces several shallow modes and routes. Existing Pages gain **Leverage** because the Routing map and Planning Brief become shared context for scouts, merge, Discovery, and generation. Area planning keeps exact-target and forced-parent semantics without a separate proposal Implementation. Structural Refresh Areas remains a separate Consolidation capability; Planning reports partition drift and links to Coverage but performs no structural writes.

No one-time migration is required. Legacy registries omit `planningDecisions`; legacy Pages omit `purpose`; both are valid.
