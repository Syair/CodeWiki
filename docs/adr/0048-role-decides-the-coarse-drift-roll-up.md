# Role decides the coarse Drift roll-up

> **Amended (2026-09-24): a Checkout-behind Reference is not compared, and that is not a softening ([ADR-0059](0059-wiki-updates-are-captured-on-the-code-trunk-and-integrated-by-review.md)).** Take a Reference whose Evidence commit or Location commit is placed newer than HEAD. The working tree predates the code the Page describes, so comparing it would report Stale or Broken for code the trunk has since changed. That Reference is **Checkout behind**. The one classifier decides this per Reference: `checkReferenceWithMetadata` returns `unknown` with a `notCompared` detail before it reads the file. Every surface reaches it through `checkReferencesBounded` or `checkReference`: the reader, `/wiki/drift`, the sidebar dots, the graph overlay, refresh, repair, `check_drift` and capability search. So they agree, as this ADR requires, and `rollUpPageState` is unchanged. This is not the softening that "Structural breakage is never softened", below, forbids. Nothing that was compared changes state; the Reference is simply not compared. Broken is still computed over every Reference the checkout can compare. Only a value positively placed newer suppresses a comparison; a placement failure, a shallow boundary and a clone with no Trunk basis all leave the Reference compared.

ADR-0022 gave Area overviews a coarser freshness rule: an overview loosely cites many files across its subsystem, so per-citation-hash drift (ADR-0002) would keep it perpetually amber, and a mere edit to a cited file should not read as staleness at the subsystem root. That rule was right. Its *encoding* was a `coarse` boolean parameter on the roll-up, decided independently by each caller.

Seven call sites reached the Page-level roll-up. Two decided the policy (`coarse: fm.type === "overview"`) — the sweep behind the sidebar and the drift dashboard, and the Live endpoint's affected-pages check. **Four passed nothing at all** and silently took the fine-grained default: the reader (`wiki/[slug]`), the drift route, catch-up, and Page refresh. One passed `coarse: false` explicitly.

So an Area Page with an edited citation showed a **green dot in the sidebar and an amber banner in the reader, at the same moment, for the same page** — and `check_drift` over the Live endpoint could disagree with the drift dashboard it was meant to mirror. Nothing enforced agreement, because the policy was an optional argument and the compiler is content with an omitted optional.

**So the coarse policy moves inside the roll-up and is derived from the Page's Role.**

```
rollUpPageState(refs, role)   // Role required; policy internal
```

- The Role is **required**, so no caller can omit the choice; and it is **derived, not passed** — `checkPageDrift` takes the Page's `type`/`role` as part of its *input* and resolves the Role itself through `roleOf`. There is no `coarse` option left on any signature to disagree about.
- The policy is one total table over Role: `area` coarse, `content` and `category` fine-grained. A new Role cannot be added without answering the question.
- `rollUpPageState` is deliberately **not re-exported** from `check.ts`. The Page-level state has exactly one entry point; a surface that rolled its own References up separately could drift out of agreement again.

**Keyed on Role, not `type`** — this is the substantive change from ADR-0022, whose clause "Overview-type pages instead surface an Area-level signal" this ADR supersedes. Role is the structural axis (ADR-0032) and `type` is the reading lens; ADR-0032 already established that navigation and Coverage key off Role, "never `type`". Drift was the last holdout. Concretely, a `module` page promoted to an Area root now gets the Area's treatment, which the type check missed, and a legacy `overview` page with no stamped `role` still gets it because `roleOf` infers `area` for exactly that migration window — so no page changes behavior on the strength of the migration alone.

**`category` stays fine-grained.** The coarse concession exists for a root that loosely cites many files. A Category is reference-less by construction (ADR-0032), so its roll-up is vacuously Fresh either way; keeping it strict means that if one ever *does* carry a citation, the staleness surfaces rather than hides.

**Structural breakage is never softened, at any Role.** Coarse turns a per-citation `stale` into `fresh` — nothing else. A `broken` citation (the file or symbol is gone) is loud everywhere, which is what keeps the concession from becoming a blindfold.

## Consequences

Accepted:

- **The reader's Area banner changes.** An Area Page whose citations were merely edited now reads Fresh in the reader, where it previously read Stale. This is ADR-0022's intent finally reaching the reader — the sidebar had been saying Fresh all along — but it is a visible change, not a pure refactor.
- **`checkPageDrift` requires more of its input.** Its frontmatter parameter grew `type` (and optional `role`). Every production caller already passed full frontmatter, so only synthetic test literals needed updating; the cost is that a caller can no longer drift a bare `{references, sha}` pair.
- Page refresh and repair read `report.refs`, never `report.state`, so the Role-derived policy does not reach them. Their `coarse` arguments were always inert; removing them removes the suggestion that they mattered.

Rejected:

- **Passing the whole Page to the roll-up.** The roll-up needs one fact. Taking a Page would drag frontmatter into a pure function that classification tests construct by hand.
- **A `coarse` boolean with a required (non-optional) parameter.** It would close the omission hole but not the *contradiction* hole: two surfaces could still pass different booleans for the same page, which is the failure that actually occurred.
- **Deriving Role inside `rollUpPageState` from a Page.** `classify.ts` is imported by the drift dashboard, a Client Component; a value import of `roleOf` from `schema.ts` would pull zod into the browser bundle for one lookup table. Role stays a type-only import and `checkPageDrift` — server-side — does the resolving.
