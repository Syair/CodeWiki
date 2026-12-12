/**
 * The Workspace impact view's input (COD-309): one selected member, and either
 * a base and head commit or pre-change seeds (files, symbols or Features).
 * The form is checked against the same V1 request schema the HTTP route, the
 * CLI and the Live endpoint parse, so the view asks exactly what an Agent can
 * ask. Its fields round-trip through the URL, so a reload, Back or a shared
 * link keeps the inputs; no analysis is stored.
 *
 * Free of Node imports: the browser builds requests and CLI lines from it.
 */

import { WORKSPACE_IMPACT_VERSION, WorkspaceImpactRequestSchema, type WorkspaceImpactRequest } from "./schema";
import type { WorkspaceMapPlace } from "@/lib/wiki/workspace/workspace-url";

export type ImpactSeedDraft =
  | { kind: "file"; path: string }
  | { kind: "symbol"; path: string; symbol: string }
  | { kind: "feature"; featureId: string };

export type ImpactForm = {
  /** The opaque Workspace member id (`im_…`): unique even when two checkouts share a Project id. */
  member: string;
  mode: "commits" | "seeds";
  base: string;
  head: string;
  seeds: ImpactSeedDraft[];
};

export const DEFAULT_IMPACT_FORM: ImpactForm = {
  member: "",
  mode: "commits",
  base: "HEAD~1",
  head: "HEAD",
  seeds: [{ kind: "file", path: "" }],
};

const PARAMS = { member: "member", mode: "mode", base: "base", head: "head", seeds: "seeds" } as const;

type Params = Record<string, string | string[] | undefined> | URLSearchParams;

function param(params: Params, key: string): string | null {
  if (params instanceof URLSearchParams) return params.get(key);
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

/** Seeds as the URL holds them; anything that is not one is dropped, never guessed. */
function readSeeds(raw: string | null): ImpactSeedDraft[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const seeds = parsed.slice(0, 256).flatMap((seed: unknown): ImpactSeedDraft[] => {
    if (!seed || typeof seed !== "object") return [];
    const record = seed as Record<string, unknown>;
    const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : "");
    if (record.kind === "file") return [{ kind: "file", path: text("path") }];
    if (record.kind === "symbol") return [{ kind: "symbol", path: text("path"), symbol: text("symbol") }];
    if (record.kind === "feature") return [{ kind: "feature", featureId: text("featureId") }];
    return [];
  });
  return seeds.length > 0 ? seeds : null;
}

/** The form a URL's query names; the defaults fill whatever it does not. */
export function impactFormFromParams(params: Params): ImpactForm {
  const mode = param(params, PARAMS.mode);
  return {
    member: param(params, PARAMS.member) ?? "",
    mode: mode === "seeds" ? "seeds" : "commits",
    base: param(params, PARAMS.base) ?? DEFAULT_IMPACT_FORM.base,
    head: param(params, PARAMS.head) ?? DEFAULT_IMPACT_FORM.head,
    seeds: readSeeds(param(params, PARAMS.seeds)) ?? DEFAULT_IMPACT_FORM.seeds,
  };
}

/** Keep the original map selection separate from the editable analysis input. */
export function impactFormParams(form: ImpactForm, origin?: Pick<WorkspaceMapPlace, "member" | "feature">): Record<string, string> {
  return {
    ...(origin?.member && origin.feature && { m: origin.member, f: origin.feature }),
    ...(form.member && { [PARAMS.member]: form.member }),
    [PARAMS.mode]: form.mode,
    ...(form.mode === "commits"
      ? { [PARAMS.base]: form.base, [PARAMS.head]: form.head }
      : { [PARAMS.seeds]: JSON.stringify(form.seeds) }),
  };
}

/** The V1 `input` of a form, trimmed but otherwise as typed: the schema decides what is valid. */
export function impactInput(form: ImpactForm): WorkspaceImpactRequest["input"] {
  if (form.mode === "commits") return { kind: "commits", base: form.base.trim(), head: form.head.trim() };
  return {
    kind: "seeds",
    seeds: form.seeds.map((seed) =>
      seed.kind === "file"
        ? { kind: "file", path: seed.path.trim() }
        : seed.kind === "symbol"
          ? { kind: "symbol", path: seed.path.trim(), symbol: seed.symbol.trim() }
          : { kind: "feature", featureId: seed.featureId.trim() },
    ),
  };
}

/** Where a problem sits, in the form's own words. */
function fieldName(path: readonly PropertyKey[]): string {
  const [first, second, third, fourth] = path;
  if (first === "member") return "Project";
  if (first === "input" && (second === "base" || second === "head")) return second === "base" ? "Base" : "Head";
  if (first === "input" && second === "seeds" && typeof third === "number") {
    const what = fourth === "path" ? "path" : fourth === "symbol" ? "symbol" : fourth === "featureId" ? "Feature" : "entry";
    return `Seed ${third + 1} ${what}`;
  }
  if (first === "input" && second === "seeds") return "Seeds";
  return "Request";
}

const MESSAGES: Record<string, string> = {
  Project: "Choose the project the change is in.",
  Base: "Enter a local commit, branch or tag such as HEAD~1 or main (letters, digits and . / _ ~ ^ + -).",
  Head: "Enter a local commit, branch or tag such as HEAD (letters, digits and . / _ ~ ^ + -).",
  Seeds: "Add at least one file, symbol or Feature.",
};

/**
 * The request a form makes, checked against the shared V1 schema, or the
 * problems that keep it from being sent, one per field.
 */
export function impactRequest(
  workspaceId: string,
  form: ImpactForm,
  /** The selected member's Feature ids: a Feature seed must be one of them. */
  options: { features?: readonly string[] } = {},
): { ok: true; request: WorkspaceImpactRequest } | { ok: false; problems: string[] } {
  const request: WorkspaceImpactRequest = {
    version: WORKSPACE_IMPACT_VERSION, workspaceId, member: form.member, input: impactInput(form),
    // The screen links a target only with the token of the checkout the analysis read: it asks for them.
    include: ["checkoutTokens"],
  };
  const parsed = WorkspaceImpactRequestSchema.safeParse(request);
  const problems = new Map<string, string>();
  // A Feature seed names a Feature of the selected member; one left from another member is refused, never sent.
  if (form.mode === "seeds" && options.features) {
    const known = new Set(options.features);
    form.seeds.forEach((seed, index) => {
      if (seed.kind === "feature" && !known.has(seed.featureId)) {
        problems.set(`Seed ${index + 1} Feature`, `Seed ${index + 1} Feature: choose a Feature of the selected project.`);
      }
    });
  }
  if (parsed.success && problems.size === 0) return { ok: true, request };
  if (parsed.success) return { ok: false, problems: [...problems.values()] };
  for (const issue of parsed.error.issues) {
    const field = fieldName(issue.path);
    if (problems.has(field)) continue;
    problems.set(
      field,
      MESSAGES[field] ??
        (field.endsWith("path")
          ? `${field}: enter a repository-relative path such as src/orders.ts, with forward slashes.`
          : field.endsWith("symbol")
            ? `${field}: enter the symbol's name, such as OrderService.fetchOrder.`
            : field.endsWith("Feature")
              ? `${field}: choose a Feature of the selected project.`
              : `${field}: ${issue.message}`),
    );
  }
  return { ok: false, problems: [...problems.values()] };
}

/** What the reader replaces with the folder holding the Workspace's `workspace.json`. */
export const WORKSPACE_DIR_PLACEHOLDER = "<workspace-save-location>";

/** The shells a copied command is written for. */
export type ImpactShell = "posix" | "powershell";

/** JSON with every character outside printable ASCII written as a `\u` escape: the same value, in ASCII. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** One argument for `shell`, single-quoted so nothing in it is expanded. */
export function quoteImpactArg(value: string, shell: ImpactShell): string {
  return shell === "posix" ? `'${value.replace(/'/g, `'\\''`)}'` : `'${value.replace(/'/g, "''")}'`;
}

/**
 * The CLI invocation equivalent to a request, for `shell`: the Workspace's
 * save location is a placeholder set on the first line, so no path of this
 * machine is copied; every value from the form is single-quoted. Seeds go
 * through standard input (`seeds -`). Lines, to be joined with newlines.
 */
export function impactCliCommand(request: WorkspaceImpactRequest, shell: ImpactShell): string[] {
  const q = (value: string) => quoteImpactArg(value, shell);
  const setLocation =
    shell === "posix" ? `WORKSPACE_DIR=${q(WORKSPACE_DIR_PLACEHOLDER)}` : `$WorkspaceDir = ${q(WORKSPACE_DIR_PLACEHOLDER)}`;
  const workspace = shell === "posix" ? `"$WORKSPACE_DIR"` : "$WorkspaceDir";
  const summary = `codewiki workspace-impact summary --workspace ${workspace} --member ${q(String(request.member))}`;
  const input = request.input;
  if (input.kind === "commits") return [setLocation, `${summary} commits ${q(input.base)} ${q(input.head)}`];
  if (input.kind === "seeds") {
    // Windows PowerShell re-encodes what it pipes to a native command, and reads
    // curly quotes as quote marks: its JSON is ASCII, each other character a \u escape.
    const seeds = shell === "powershell" ? asciiJson(input.seeds) : JSON.stringify(input.seeds);
    return shell === "posix"
      ? [setLocation, `printf '%s' ${q(seeds)} | ${summary} seeds -`]
      : [setLocation, `${q(seeds)} | ${summary} seeds -`];
  }
  // The view sends no diff; a diff's patch is given to the CLI as a file.
  return [setLocation, `${summary} diff ${q(input.base)} ${q(input.source)} changes.diff`];
}

/**
 * A member as the impact view offers it: its opaque impact id (what the form
 * sends), its name, its Features for a Feature seed, and how a target of it is
 * linked. `link` names the exact checkout the view read the member at (its Ask
 * member id, the Project id that opens it, its checkout token); a link goes
 * through the Workspace's link step, which opens it only while that very
 * checkout still serves the id. Null when no link can name it, said in `note`.
 */
export type ImpactMemberOption = {
  id: string;
  name: string;
  features: readonly { featureId: string; name: string }[];
  link: { memberId: string; projectId: string; checkout: string } | null;
  note: string | null;
};
