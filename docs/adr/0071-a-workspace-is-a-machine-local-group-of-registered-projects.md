# ADR-0071: A workspace is a machine-local group of registered projects

Status: Accepted (2026-11-10)

> **Amends** [ADR-0009](0009-multi-project-switcher.md): the user state beside the registry gains a third file, `~/.codewiki/workspaces.json`. The registry record is unchanged.

A product often lives in several repositories: a frontend, a backend, a worker. Each has its own wiki, and the app shows one project at a time (ADR-0009). To find where something is documented, the user switches project and searches again, once per repository.

## Decision

**A Workspace is a named group of projects the user has registered. It holds no state of its own beyond the name and the member list.**

- **Stored beside the registry.** `~/.codewiki/workspaces.json` holds `{ version, workspaces: [{ id, name, members, createdAt }] }`. A member is the registry's canonical project identity, the key `project-state.json` already uses, so every spelling of one directory names one member. The file is machine-local and per-user. It is never committed and never part of a wiki dir.
- **Members stay independent.** Each member keeps its own **WikiTarget**, **Trunk**, **Trunk basis** and **Lag**. A workspace derives no combined Routing map, no combined trunk and no version of the whole. Nothing in one member's wiki names another member.
- **Everything shown is read at request time.** The workspace view lists each member with its Trunk basis label, its HEAD, and whether that HEAD is on a trunk first-parent line. None of it is stored.
- **A member that cannot be read is a named gap.** A member whose project is no longer registered, whose source root is not a directory, or whose wiki dir does not exist stays in the list with the reason. It never fails the view or the search for the other members. Removing a project from the registry does not edit any workspace: the member reads "no longer registered" until the user removes it.
- **Workspace search runs the two existing searches once per member.** Body search (`pageBodyHits`, relaxed) and **Capability search** (`capabilitySearchHits`), each against that member's own WikiTarget, read-only. Results are grouped by member. They are not merged into one ranking: a score is relative to its own corpus, and two wikis of different sizes do not share a scale.
- **Opening a result switches the current project.** It does what the top-bar switcher does, then navigates to the Page. The app still has one current project per process (ADR-0009), and this ADR adds no per-tab project.
- **App only.** The Live endpoint and the CLI resolve their WikiTarget through the agent adapter and never read the registry (ADR-0020). They do not read workspaces either.

## Consequences

- **A workspace is not shared.** Each person groups their own clones. Two people on one team hold two unrelated workspace files.
- **Nothing links members.** No operation on one member reads or writes another member's wiki, so refreshing one repository cannot regenerate another. The cost is that a cross-repository relation (this route calls that service) has no place to live. That is a separate decision.
- **Search cost grows with the member count.** Every member is read on every query. The corpus caches that the single-project searches use are keyed by wiki dir, so a repeated query costs a scan per member, not a reload.
- **A stale member is visible, not hidden.** A member whose checkout is off the trunk is still searched, since its wiki is whatever its checkout holds. The view marks it so the reader knows the answer may not be the trunk's.

## Considered options

- **A committed member manifest with a `code.root` identity check.** It would let a team share one workspace and would detect a member pointed at the wrong repository. Rejected for now: nothing here is shared, and a wrong path is already a visible gap. It can be added later without changing the stored file's meaning.
- **A field on the registry record.** Rejected: the record keeps identity, name and wiki location only (ADR-0009's 2026-11-06 amendment), and a group names several records, so it belongs to none of them.
- **One merged result list.** Rejected: the body search exposes no comparable score, and inventing one would rank a large wiki over a small one for reasons unrelated to the query.
- **Workspace search on the Live endpoint.** Rejected: an Agent works inside one repository, and its endpoint is bound to that repository's WikiTarget by design (ADR-0020).

## Review

This is a trial of whether a multi-repository view gets used. Catch-up and the Review queue were both removed because nobody opened them. If the workspace view is not opened after it ships, nothing more is built in the multi-repository direction, and the view is a candidate for removal.
