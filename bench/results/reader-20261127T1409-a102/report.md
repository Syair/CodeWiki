# Agent reader study `reader-20261127T1409-a102`

**An Agent reader is not a person.** These numbers say how a model finds and states behaviour from the files; how a person reads the Feature map is COD-266, the person comparison.

## Setup

- anchor: `7b2dcc7111ce61f5b831f1c2a04844fb9dadfd22`
- reader: `deepseek` · model `deepseek-v4-flash` · effort `high`
- judge: `claude` · model `sonnet`, reading no file
- 5 questions × 3 trials × 2 conditions
- `wiki`: the wiki alone: the Feature map file removed and every State chart cut out of its Page (3 charts cut)
- `map`: the wiki with the Feature map and the State charts inside their Pages

## Per condition

Each cell is the mean, then the median and the range over trials. A trial with no valid answer scores 0 accuracy and 0 recall.

measure | wiki | map
--- | --- | ---
accuracy (share of gold facts stated) | 0.93 (p50 1.00, 0.67–1.00) | 0.94 (p50 1.00, 0.67–1.00)
evidence recall (gold files cited) | 0.82 (p50 1.00, 0.50–1.00) | 0.91 (p50 1.00, 0.67–1.00)
seconds | 58 (p50 57, 43–108) | 54 (p50 51, 41–103)
provider rounds | 27 (p50 25, 25–50) | 26 (p50 25, 17–50)
tool calls | 43 (p50 40, 33–87) | 41 (p50 40, 22–73)
input tokens | 923278 (p50 891296, 626089–1524730) | 934146 (p50 894409, 569119–1831517)
output tokens | 8477 (p50 8109, 5478–15961) | 7817 (p50 7177, 5166–14973)
failed trials | 0 of 15 | 0 of 15

## Where the evidence was found

Mean per trial: distinct files the tools read, and entries the answer cited, by kind.

kind | wiki: read | wiki: cited | map: read | map: cited
--- | --- | --- | --- | ---
source | 11.7 | 17.7 | 11.1 | 15.1
page | 2.3 | 2.0 | 1.7 | 0.5
feature-map | 0.0 | 0.0 | 0.9 | 0.7
state-chart | 0.0 | 0.1 | 0.0 | 0.7
other | 0.5 | 0.4 | 0.2 | 0.1

## Per question

question | chart | accuracy wiki → map | recall wiki → map | seconds wiki → map | input tokens wiki → map
--- | --- | --- | --- | --- | ---
planning-failed-page | yes | 0.94 → 0.89 | 1.00 → 1.00 | 63 → 50 | 977020 → 922695
refresh-stale-page | yes | 0.94 → 1.00 | 0.67 → 1.00 | 52 → 45 | 947531 → 734555
page-to-feature | no | 0.93 → 0.93 | 1.00 → 1.00 | 72 → 53 | 965513 → 869552
merge-chart-page | no | 0.83 → 0.89 | 0.78 → 0.89 | 47 → 44 | 761860 → 741192
stale-feature-to-fresh | no | 1.00 → 1.00 | 0.67 → 0.67 | 55 → 78 | 964466 → 1402735

## Facts stated, per question

### planning-failed-page

fact | wiki | map
--- | --- | ---
failed-row | 3/3 | 3/3
retry-one | 3/3 | 3/3
retry-guard | 3/3 | 2/3
running | 2/3 | 2/3
written | 3/3 | 3/3
fails-again | 3/3 | 3/3

### refresh-stale-page

fact | wiki | map
--- | --- | ---
edits-published | 3/3 | 3/3
no-change-revalidate | 3/3 | 3/3
missing-evidence | 3/3 | 3/3
refusal | 3/3 | 3/3
rebuild | 3/3 | 3/3
cancel-nothing-written | 2/3 | 3/3

### page-to-feature

fact | wiki | map
--- | --- | ---
related-block | 3/3 | 3/3
open-feature | 3/3 | 3/3
back-link | 3/3 | 3/3
derived | 3/3 | 2/3
no-block | 2/3 | 3/3

### merge-chart-page

fact | wiki | map
--- | --- | ---
carried | 3/3 | 3/3
citations | 3/3 | 3/3
clash-refused | 3/3 | 3/3
review-shows | 3/3 | 3/3
never-dropped | 1/3 | 1/3
links-follow | 2/3 | 3/3

### stale-feature-to-fresh

fact | wiki | map
--- | --- | ---
update-agent | 3/3 | 3/3
review-first | 3/3 | 3/3
approve-fresh | 3/3 | 3/3
structural-repair | 3/3 | 3/3
revision-conflict | 3/3 | 3/3
only-this-feature | 3/3 | 3/3

## Failures

None.

## Update cost

Added by hand after the run, from the records of real runs; the study itself calls no update. The two sides used different Agents and count tokens differently, so read the rows as orders of magnitude, not as a ratio.

**The Feature map side** (COD-264 on `main`, the 9 Features M4's code changes left Stale):

run | Agent | calls | tokens in / out | outcome
--- | --- | --- | --- | ---
Feature update | `codex` `gpt-6-sol`, effort low | 17 (16 with usage; 1 lost to a server restart) | 46,328 / 1,280, estimated | 9 approved, 7 discarded
Structural repair (add a Reference) | none | 0 | 0 | 3 Features, 5 References added
Discover Features | `claude` (Planning Agent) | 2 | 65,604 in all, estimated | 5 new Features for behaviour the map lacked
State chart update (COD-258, M4) | `claude` `sonnet` | 1 | not recorded | 1 chart brought back from 28 of 39 Stale transitions

That is about 5,100 input tokens per Feature brought back to Fresh by update, and 2.9k per call: a Feature update reads the Feature, its Related Features and the diff of its References, not the code around them.

**The Page side**, for the same code: 27 Pages cite a file that one of those 9 Features cites. On `main` at the anchor, 25 of them are not Fresh: 3 Stale ones a Refresh would take, 4 Stale ones it recommends regenerating, and 18 Broken ones that need a person to investigate. No Page refresh was run for COD-264. The measured cost of one Page refresh is in COD-210's record (`bench-20261007-0450-cda0`, DeepSeek `deepseek-v4-flash`): 47.4k input tokens (43.9k cached), 8.1k output tokens and 33.7 s per Page, ranging from 8k to 89k input tokens. The 3 refreshable Pages would cost about 142k input and 24k output tokens; the 4 regenerations and 18 Broken Pages are not priced here.

What this does and does not show: a Feature update is cheap per call because the Feature is small, but nearly half the calls were discarded, and 5 of the 9 Features needed a structural repair or Discovery before an update could be approved. The Pages that cite the same code had drifted much further, over many more commits than M4's, so the Page side is the cost of a backlog, not of one change.
