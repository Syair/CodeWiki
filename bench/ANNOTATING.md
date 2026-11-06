# Annotating gold by hand

The seeder (`pnpm bench:seed`) proposes candidates. This is the part it cannot
do: deciding what each one is worth, and finding what it never proposed.

Budget roughly 20–40 minutes per case the first time. It is slow because it is
the only step that puts a person in front of the code, and everything measured
afterwards inherits whatever you decide here.

## The three tiers

For each candidate, ask one question:

> **If a Page did not cite this, would a reader come away wrong or stuck?**

| answer | tier | how it scores |
| --- | --- | --- |
| Yes — they would misunderstand the mechanism | `required` | must be hit; a miss costs recall and fails the case |
| No, but citing it is reasonable | `acceptable` | free — no credit, no precision penalty |
| Citing it would mislead or pad | *drop* | counts as an extra, costs precision |

Note what the question is **not**. It is not "is this related to the topic" —
relevance is cheap, and half the file is relevant. It is about *reader harm*.

### Why `required` is expensive in both directions

- **Too few.** Recall's denominator is the `required` set. Under-specify it and
  every Agent scores higher than it deserves, permanently, and no later
  experiment can recover the truth — the number just looks good.
- **Too many.** Strict success needs every `required` hit with no extras. Set an
  unreachable bar and success sits at 0 for every configuration, with no
  gradient to show improvement.

When genuinely torn, `acceptable` is the safer default: it keeps the item on
record without distorting either number.

**Calibration heuristic.** For a module Page, `required` is usually the 3–6
symbols you would name if someone asked you to explain the mechanism in two
sentences. If your list is 12 symbols long, most of them are `acceptable`.

## The procedure

### 1. Seed

```bash
pnpm bench:seed --case flow-agent-capacity-pool \
  --agent claude --model opus --effort max --runs 3
pnpm bench:seed --case flow-agent-capacity-pool \
  --agent codex --model gpt-5.6 --effort max --runs 3
```

Both agents, three runs each. One agent's blind spots are invisible when you
only review that agent. Each seeder writes its own file under
`bench/seeds/<caseId>/`, so the two can run at the same time — claude and codex
have separate rate limits, and serialising them doubles the wall clock for no
reason.

**Pin the strongest configuration you have, and pin it explicitly.** This is the
opposite of the benchmark, where the treatment is frozen precisely as it ships:
gold represents *what a good answer contains*, not what a typical Agent finds,
so the more thorough the seed the fewer omissions — and omissions are the one
error that inflates recall permanently.

Explicit matters as much as strong. "Whatever the CLI defaults to" is not a fact
anyone can check later: the default moves, and a top-up seed months from now
would quietly come from a different model. The seed file records the full
configuration in its filename and its body for exactly this reason, and the
seeder warns when you leave it unpinned.

The cost is negligible either way — seeding is a handful of runs once per
anchor, against a benchmark that runs five trials per case repeatedly.

### 2. Read the code first, the candidates second

Open the files the topic covers and form your own answer to "what must a reader
know". Reading the candidate list first anchors you to it — you will find
yourself grading the Agent's homework instead of writing the exam.

### 3. Triage each candidate

Work down the printed list. Counts are a hint and nothing more: something 6/6
runs cited is *probably* central, something 1/6 cited is *probably* incidental.
Both are frequently wrong.

### 4. Hunt for omissions

**This step matters more than the other three.** The candidate list cannot
contain what every seeding Agent missed, and those omissions are precisely what
inflates recall forever.

Two passes that find most of them:

- Walk the topic's exported symbols and ask, of each, whether its absence would
  leave the reader stuck. `DEFAULT_GLOBAL_AGENT_CAPACITY` below is exactly this
  shape: an export that three Claude Opus runs never cited.
- Re-read your two-sentence explanation of the mechanism. Every noun in it
  should map to something in `required`.

### 5. Write it into `manifest.yaml`

Paste under the case's `gold`, keeping the `{ path, symbol }` shape. Then:

```bash
pnpm bench --set smoke --trials 1
```

The gold precheck runs before anything is spent and names any Page id that no
longer resolves.

A `qa` case may also carry its annotation: `kind` (`locate`, `symbol` or
`behavior`), `difficulty`, and the adjudicator's `reason` for the gold. No run
or scorer reads them, and the manifest digest leaves them out, so they are the
place for provenance rather than a separate file.

## A worked example, with the current gold's mistakes

The `flow-agent-capacity-pool` case covers `src/lib/agents/capacity.ts` — 94
lines, four exports. Its gold today was seeded from a single codex-generated
Page, and it shows.

```yaml
required:
  - { path: src/lib/agents/capacity.ts, symbol: acquireAgentCapacity }
  - { path: src/lib/agents/capacity.ts, symbol: poolFor }
  - { path: src/lib/agents/capacity.ts, symbol: capacityLimitedAgent }
  - { path: src/lib/agents/capacity.ts, symbol: configuredAgentCapacity }
acceptable:
  - { path: src/lib/agents/capacity.ts, symbol: dispatch }
  - ...
```

**`acquireAgentCapacity` — required.** It is the entry point. A reader who does
not get it cannot use the pool at all. Uncontroversial.

**`DEFAULT_GLOBAL_AGENT_CAPACITY` — the union's own argument.** An exported
constant, `= 3`, that sets the default limit. "How many Agent calls run at
once?" is the first question anyone asks about a capacity pool, and this is the
answer — yet Claude Opus at `max` effort missed it in **all three** runs. Codex
caught it in two. Run either agent alone and this candidate does not exist.

The reverse holds too: `requireAgent`, `meteredAgent` and `runScoutAhead` appear
in 3/3 claude runs and never once in codex's. Neither agent's blind spots are
the other's, which is the entire reason the method is a union rather than a
larger sample from whichever model looks strongest.

**`dispatch` — currently acceptable, arguably required.** It is where the queue
actually drains: the release closure, the active-count bookkeeping, the pool
deletion when the last waiter leaves. The case's own question is *"what happens
to a call that arrives while the pool is full?"*, and this function is the
answer. Being unexported does not make it incidental.

**`poolFor` — currently required, arguably acceptable.** It creates or fetches a
pool and clamps the limit to at least 1. Real, but a reader who missed it still
understands throttling. Compare it against `dispatch` and the tiers look
inverted.

Neither of the last two is obviously wrong — that is the point. **Write down why
you chose**, in the commit message or a YAML comment. In three months "why is
this required?" is answerable only if someone recorded the reasoning.

## Per-workflow notes

### `qa` — gold is Pages, not symbols

Ask is wiki-scoped (ADR-0052): its tools read Pages and never source. Annotate
by the immutable frontmatter `id`, never the slug — Pages get renamed and a slug
that stops resolving scores a silent zero that reads as "the Agent got worse".

Read the candidate Page and check it genuinely answers the question. A Page
being *about* the topic is not the same as containing the answer.

Watch for a question the wiki cannot answer at all: gold that no Page satisfies
makes the case unpassable for every configuration, and it is measuring wiki
coverage rather than the Agent.

### `flow` — gold is symbol References

Only `kind: symbol` References are compared. A Page also cites whole files and
line ranges; those are invisible to scoring, so do not try to encode them.

### `diff` — entirely by hand, no seeder

`pnpm bench:seed` refuses `diff` cases. Deriving the affected-Page set from
CodeWiki's own Reference matching would be circular: that matcher is the system
under test, and it would score itself perfect.

Instead:

1. Pick a commit pair with a real, contained change: `git log --oneline`, then
   `git diff <before> <after> --stat`.
2. Read the diff and list the symbols whose behaviour changed.
3. Search `.codewiki/` at `shaBefore` for Pages citing those symbols — that is
   your starting set, but confirm each one by reading it. A Page can cite a
   changed symbol and still be accurate.
4. `affectedPages` is Page ids. `referencesAfter.mustContain` is what the
   refresh should have added; `mustNotContain` is what it should have removed.

Keep the change small. A commit pair touching forty Pages produces gold nobody
will ever re-verify after a re-anchor.

## When you are done

Gold seeded from one agent is **not blessed**. Until both claude and codex have
contributed and you have done the omission pass, keep the case in `sets:
[smoke]` and leave the header comment in `manifest.yaml` saying so. Promoting it
to `blessed` is the claim that these numbers can be built on.
