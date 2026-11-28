/**
 * The prompt of the Feature map proposal pass, and the brief it carries: what
 * the map and the wiki already hold, so the Agent proposes what is missing
 * and names what exists by its id.
 */

import type { FeatureMap, HandOver } from "@/lib/wiki/feature-map/schema";
import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import { STATE_CHART_BUDGET } from "./proposal";

/** Which path started the run. The two share this prompt and differ in what the brief holds. */
export type MapRunTrigger = "bootstrap" | "discovery";

/** A Page of the wiki, as evidence for a proposal: what it is about and what it cites. */
export type BriefPage = {
  id: string;
  title: string;
  type: string;
  purpose: string | null;
  /** The source files the Page cites, a bounded number of them. */
  files: string[];
  /** The chart ids of the State charts the Page holds. */
  charts: string[];
};

/**
 * The other members of the **Workspace** a run was started from, read from
 * their own Feature maps on disk. A member's Project id and Feature ids are
 * what a hand-over to that project names; nothing else in it is written
 * here, since each member's map is written by its own integrator.
 */
export type WorkspaceBrief = {
  name: string;
  members: {
    name: string;
    /** Null when the member has no Project id, so no hand-over can name it. */
    projectId: string | null;
    /** The member's app scope; null when it has no Feature map yet. */
    appScope: string | null;
    features: { featureId: string; name: string; userGoal: string }[];
  }[];
};

export type MapBrief = {
  map: FeatureMap | null;
  pages: BriefPage[];
  /** Set when the run is one member of a Workspace run. */
  workspace?: WorkspaceBrief;
};

/** At most this many Pages go into the brief. A wiki with more says how many were left out. */
export const MAX_BRIEF_PAGES = 150;
const MAX_PAGE_FILES = 6;

function mapSection(map: FeatureMap | null): string {
  if (!map) {
    return "## The Feature map\n\nThe wiki has no Feature map yet. Propose the whole map.";
  }
  const domainName = new Map(map.featureDomains.map((domain) => [domain.domainId, domain.name]));
  const featureName = new Map(map.features.map((feature) => [feature.featureId as string, feature.name]));
  const handOver = (entry: HandOver) =>
    "projectId" in entry
      ? `Feature ${entry.featureId} of project ${entry.projectId}`
      : (featureName.get(entry.featureId) ?? entry.featureId);
  const domains = map.featureDomains
    .map(
      (domain) =>
        `- ${domain.domainId} — ${domain.name}` +
        (domain.parentDomainId ? ` (inside ${domainName.get(domain.parentDomainId) ?? domain.parentDomainId})` : ""),
    )
    .join("\n");
  const features = map.features
    .map(
      (feature) =>
        `- ${feature.featureId} — ${feature.name}: ${feature.userGoal}` +
        ` [domain: ${feature.domainId ? (domainName.get(feature.domainId) ?? feature.domainId) : "none"};` +
        ` State chart: ${feature.stateCharts.applicability}]` +
        `\n  Actor: ${feature.actor}` +
        `\n  Expected outcome: ${feature.expectedOutcome}` +
        `\n  Boundary: ${feature.boundary}` +
        (feature.nonGoals.length > 0 ? `\n  Not part of it: ${feature.nonGoals.join(" ")}` : "") +
        `\n  Asserted on: ${feature.evidence.map((entry) => referenceUnitKey(entry.reference as ReferenceAnchor)).join(", ")}` +
        (feature.handsOverTo.length > 0 ? `\n  Hands over to: ${feature.handsOverTo.map(handOver).join("; ")}` : ""),
    )
    .join("\n");
  const undetermined = map.features.filter((feature) => feature.stateCharts.applicability === "undetermined");
  return `## The Feature map

The wiki already has a Feature map. Every Feature below exists: do not propose it again, under this name or another. Propose only Features the map does not hold.

App scope: ${map.appScope}

### Feature domains (name one by its id)

${domains || "(none)"}

### Features

${features || "(none)"}

### Text that is no longer true

The lines above are what the map says of each Feature today, and the code each one was asserted on. Read that code for the Features you can, and compare it with the text. Where the source shows that a user goal, an actor, an expected outcome or a boundary is wrong, add an entry to \`corrections\`: the Feature's id, the new text of each field that is wrong, and the reason in one sentence. Correct only what you verified in the source, and leave wording that is merely different from yours as it is. A correction never changes a Feature's name. To change what a Feature hands over to, give its whole \`handsOverTo\` list in the correction, the hand-overs it keeps included.

### Hand-overs the map does not record

A Feature's boundary and non-goals often name the Feature that takes over where it stops: "Starting a new batch is Plan the next batch of Pages." Read each Feature's boundary and non-goals above. Where one names another Feature of this map that the user goes on with, and the source shows the user being taken there, add a correction for the Feature that hands over: its whole \`handsOverTo\` list, naming each Feature by its id, and the reason in one sentence. A correction may give \`handsOverTo\` alone. A Feature that is merely mentioned, or that shares code, is no hand-over.

### Unknowns the map records

${map.unknowns.map((entry) => `- ${entry}`).join("\n") || "(none)"}

### State chart questions still open

${
  undetermined.length > 0
    ? `For each Feature below, add an entry to \`judgments\`: \`applicable\`, \`not-applicable\`, or \`undetermined\` again, each with the reason. Judge only what you verified in the source.\n\n${undetermined
        .map((feature) => `- ${feature.featureId} — ${feature.name}`)
        .join("\n")}`
    : "(none: leave `judgments` empty)"
}`;
}

function pagesSection(pages: readonly BriefPage[]): string {
  if (pages.length === 0) {
    return "## Pages of the wiki\n\nThe wiki has no Pages. Leave every `pages` list empty, and describe the Pages worth writing in `pagesToWrite`.";
  }
  const shown = pages.slice(0, MAX_BRIEF_PAGES);
  const lines = shown
    .map((page) => {
      const files = page.files.slice(0, MAX_PAGE_FILES).join(", ");
      const charts = page.charts.length > 0 ? ` State charts: ${page.charts.join(", ")}.` : "";
      return `- ${page.id} — ${page.title} (${page.type})${page.purpose ? `: ${page.purpose}` : ""}${files ? ` Cites: ${files}.` : ""}${charts}`;
    })
    .join("\n");
  const more = pages.length > shown.length ? `\n\n…and ${pages.length - shown.length} more Pages not listed.` : "";
  return `## Pages of the wiki

These Pages exist. They are evidence of what the app does, and a Feature may link the ones that document it, by Page id. A Page is not a Feature: do not turn the list of titles into the list of Features. Start from what a user can do, and check it in the source.

${lines}${more}`;
}

/** At most this many of one other member's Features go into the brief. */
export const MAX_WORKSPACE_MEMBER_FEATURES = 60;

function workspaceSection(workspace: WorkspaceBrief | undefined): string {
  if (!workspace) return "";
  const members = workspace.members
    .map((member) => {
      if (member.appScope === null) return `### ${member.name}\n\nNo Feature map yet.`;
      const shown = member.features.slice(0, MAX_WORKSPACE_MEMBER_FEATURES);
      const more =
        member.features.length > shown.length
          ? `\n- …and ${member.features.length - shown.length} more Features not listed.`
          : "";
      const lines = shown.map((feature) => `- ${feature.featureId} — ${feature.name}: ${feature.userGoal}`).join("\n");
      const project = member.projectId
        ? `Project id: ${member.projectId}`
        : "This project has no Project id yet, so no hand-over can name its Features.";
      return `### ${member.name}\n\n${project}\n\n${member.appScope}\n\n${lines || "(no Features)"}${more}`;
    })
    .join("\n\n");
  return `
## Other projects in this Workspace

This repository is one project of the Workspace "${workspace.name}". The projects below are its other members, often other parts of the same product. Each keeps its own Feature map, written from its own repository, and you cannot read their code from here.

- Propose only Features whose code is in this repository. A Feature listed below belongs to its own project: do not propose it here, under this name or another.
- Where a Feature of this repository stops and a Feature of another project takes over, say so in its boundary, naming that project and that Feature as written below, and add a hand-over to it: \`{ "project": "<its Project id>", "feature": "<its Feature id>" }\`.

${members || "(no other members could be read)"}
`;
}

const ANSWER_SHAPE = `{
  "appScope": "What the app is, in one or two sentences.",
  "checkedScope": ["What you examined beyond the evidence above, one entry per area."],
  "unknowns": ["What you could not determine, one entry per question."],
  "domains": [
    { "key": "authoring", "name": "Authoring", "parent": null }
  ],
  "features": [
    {
      "key": "sign-in",
      "name": "Sign in",
      "userGoal": "What the user wants to get done.",
      "actor": "Who does it.",
      "expectedOutcome": "What the user has when it worked.",
      "boundary": "Where this Feature stops and another begins.",
      "nonGoals": ["What it does not do, which a reader might expect."],
      "domain": "authoring",
      "evidence": [
        { "path": "src/auth/login.ts", "symbol": "loginHandler" },
        { "path": "config/routes.yml", "lines": [10, 24] }
      ],
      "pages": [],
      "pagesToWrite": ["One sentence: the Page that should document this Feature."],
      "stateChart": {
        "applicability": "applicable",
        "reason": "Why a State chart suits it, or does not, or why you cannot tell.",
        "linked": [],
        "toWrite": ["One sentence: the task whose user-visible states the chart should show."]
      },
      "handsOverTo": [{ "feature": "dashboard" }]
    }
  ],
  "judgments": [],
  "corrections": []
}`;

/**
 * Build the proposal prompt. `validationErrors` are the previous attempt's,
 * for the one retry.
 */
export function buildMapProposalPrompt(input: {
  trigger: MapRunTrigger;
  evidence: string;
  brief: MapBrief;
  validationErrors?: readonly string[];
}): string {
  const retry =
    input.validationErrors && input.validationErrors.length > 0
      ? `\n## Your previous answer was rejected\n\nFix every problem below and answer again in full:\n\n${input.validationErrors
          .map((error) => `- ${error}`)
          .join("\n")}\n`
      : "";
  return `You are proposing the Feature map of an app for CodeWiki. The Feature map is the app-wide view a reader starts from: what a user can do with the app, grouped by product area. You are in the app's repository, and you may read any file in it.

## What a Feature is

A Feature is one thing a user can do or get from the app, named from the user's side: "Sign in", "Search the wiki", "Export a report". It is not a file, a module, a class or a layer, and the directory layout does not decide the Features. One Feature may span many files, and one file may serve many Features.

- Assert a Feature only on evidence you read. Each one needs at least one Reference to the code that shows it exists: prefer a named symbol (\`{ "path": "...", "symbol": "..." }\`), use a line range (\`"lines": [start, end]\`) only where no symbol encloses the code, and a bare path only when the whole file is the evidence. Every path and symbol must be one you opened. CodeWiki resolves each Reference against the source and drops a Feature whose References do not resolve.
- Do not guess. Something you suspect and could not verify goes in \`unknowns\`, as a question, and is not a Feature.
- Group the Features into a few Feature domains, by product area as a user would name it. Five to eight at the top is a good size for a large app; a small app needs fewer, and a Feature may have none.
- Write for a reader who has not seen the code: no file names or symbol names in the name, goal, outcome or boundary.

## State charts

A State chart shows one task as its user sees it: the states the user can observe and what moves between them. For each Feature, say whether one suits it: \`applicable\` when the user passes through distinct visible states (waiting, review, failure and retry), \`not-applicable\` when there is nothing of the kind (a static setting, a single read), \`undetermined\` when you could not tell. Always give the reason.

Ask for at most ${STATE_CHART_BUDGET} State charts to be written in this run (\`toWrite\`), for the Features where one would help a reader most. That number is a budget for this run. It is not a claim about the other Features, so judge them honestly all the same.

## Hand-overs

A hand-over says that a user who finishes one Feature goes on with another: signing in hands over to the dashboard, a checkout hands over to the payment. It has a direction, from the Feature the user finishes to the one they go on with. List them in \`handsOverTo\`, by the key of a Feature you propose (\`{ "feature": "dashboard" }\`) or the id of one the map holds. Add one only where the source shows the user being taken there, and never from a Feature to itself. A Feature that merely shares code with another does not hand over to it.

## What you must not write

Write no id of your own. Name a new Feature or Feature domain by a short \`key\` (lowercase words joined by hyphens), and name something that already exists by the id shown below. Write no hash, no commit, no date and no field the answer shape does not show: CodeWiki mints ids and captures the evidence itself, and an answer with any other field is rejected.

${mapSection(input.brief.map)}

${pagesSection(input.brief.pages)}
${workspaceSection(input.brief.workspace)}
## Evidence CodeWiki collected

This is a bounded sample of the repository, to start from. Read the source it points at, and beyond it, before you assert anything.

${input.evidence || "(nothing was collected)"}
${retry}
## Answer

Answer with one JSON object in a fenced \`json\` block, in exactly this shape, and nothing after it:

\`\`\`json
${ANSWER_SHAPE}
\`\`\`
`;
}
