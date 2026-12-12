"use client";

/**
 * The **Workspace impact** view (COD-309): which members and Features a
 * change may affect, and why, as the same V1 routes answer an Agent. It asks
 * `POST /api/workspaces/impact` for a summary and, item by item on demand,
 * `/api/workspaces/impact/detail` for its evidence: no evidence is loaded up
 * front and nothing is analysed here.
 *
 * One analysis is live at a time. Each run gets a sequence number and an
 * abort controller: a new run, Cancel, leaving the screen or another
 * Workspace aborts the one before, and a response whose sequence is no longer
 * the live one is dropped. Detail follows the same rule under its analysis.
 * A detail the server refuses as stale (409) marks the whole analysis stale
 * and offers an explicit rerun; nothing of two snapshots is shown together.
 *
 * Read-only: no request here changes code, maps, wiki freshness or relations.
 * The inputs live in the URL (`?member=&mode=…`), so a reload or Back keeps
 * them; no analysis is stored.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Plus, Radar, Square, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { postJson } from "@/lib/http/action-result";
import {
  impactCliCommand,
  impactFormParams,
  impactRequest,
  type ImpactForm,
  type ImpactMemberOption,
  type ImpactSeedDraft,
  type ImpactShell,
} from "@/lib/wiki/workspace-impact/request-form";
import type {
  ImpactItem,
  WorkspaceImpactDetail,
  WorkspaceImpactRequest,
  WorkspaceImpactSummary,
} from "@/lib/wiki/workspace-impact/schema";
import { withSearchParams } from "@/lib/wiki/page/page-url";
import { workspaceUrl, type WorkspaceMapPlace } from "@/lib/wiki/workspace/workspace-url";
import { FIELD } from "@/components/wiki/workspace-editor";
import { useRouter } from "@/components/wiki/project-link";
import { ImpactSummaryView, type DetailState, type ResultContext } from "./workspace-impact-result";

const WRAP = "[overflow-wrap:anywhere]";
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The roster a run was asked under, frozen with it: its links name the checkouts that run read. */
type Roster = ReadonlyMap<string, ImpactMemberOption>;

/**
 * The longest address the inputs are kept in. Eighty seeds make a URL of over
 * 20 KB, which a server may refuse outright (HTTP 431); a request sends its
 * seeds in its body, so only the address is spared them.
 */
export const MAX_KEPT_ADDRESS = 2048;

type Run =
  | { status: "idle" }
  | { status: "running"; seq: number; request: WorkspaceImpactRequest }
  | { status: "cancelled"; request: WorkspaceImpactRequest }
  | { status: "failed"; request: WorkspaceImpactRequest; error: string }
  | {
      status: "done";
      seq: number;
      request: WorkspaceImpactRequest;
      roster: Roster;
      summary: WorkspaceImpactSummary;
      stale: boolean;
    };

const sameRequest = (a: WorkspaceImpactRequest, b: WorkspaceImpactRequest) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The analysis lifecycle: at most one live summary and one live detail, each
 * dropped once superseded, cancelled or unmounted.
 */
function useImpactRuns() {
  const [run, setRun] = useState<Run>({ status: "idle" });
  const [details, setDetails] = useState<ReadonlyMap<string, DetailState>>(new Map());
  const seq = useRef(0);
  const live = useRef<{ seq: number; controller: AbortController } | null>(null);
  const detailLive = useRef<{ seq: number; itemId: string; controller: AbortController } | null>(null);

  const stopDetail = useCallback(() => {
    detailLive.current?.controller.abort();
    detailLive.current = null;
  }, []);

  const start = useCallback(
    async (request: WorkspaceImpactRequest, roster: Roster) => {
      live.current?.controller.abort();
      stopDetail();
      const mine = ++seq.current;
      const controller = new AbortController();
      live.current = { seq: mine, controller };
      setDetails(new Map());
      setRun({ status: "running", seq: mine, request });
      const result = await postJson<WorkspaceImpactSummary>("/api/workspaces/impact", request, { signal: controller.signal });
      // A run that was cancelled, replaced or unmounted lands nowhere.
      if (live.current?.seq !== mine || controller.signal.aborted) return;
      live.current = null;
      setRun(
        result.ok
          ? { status: "done", seq: mine, request, roster, summary: result.data, stale: false }
          : { status: "failed", request, error: result.error },
      );
    },
    [stopDetail],
  );

  const cancel = useCallback(() => {
    const current = live.current;
    if (!current) return;
    current.controller.abort();
    live.current = null;
    setRun((was) => (was.status === "running" ? { status: "cancelled", request: was.request } : was));
  }, []);

  const expand = useCallback(
    async (summaryRun: Extract<Run, { status: "done" }>, item: ImpactItem) => {
      const { summary } = summaryRun;
      if (!summary.context || summaryRun.stale) return;
      stopDetail();
      const controller = new AbortController();
      detailLive.current = { seq: summaryRun.seq, itemId: item.id, controller };
      // One detail at a time: another item's open evidence stays, its request does not.
      setDetails((was) => new Map([...was].filter(([, state]) => state.status !== "loading")).set(item.id, { status: "loading" }));
      const result = await postJson<WorkspaceImpactDetail>(
        "/api/workspaces/impact/detail",
        { version: 1, workspaceId: summary.workspaceId, context: summary.context, ids: [item.id] },
        { signal: controller.signal },
      );
      const current = detailLive.current;
      if (!current || current.controller !== controller || controller.signal.aborted || seq.current !== summaryRun.seq) return;
      detailLive.current = null;
      if (!result.ok && result.status === 409) {
        // The evidence moved since the summary: the whole analysis is stale, never mixed with a new one.
        setRun((was) => (was.status === "done" && was.seq === summaryRun.seq ? { ...was, stale: true } : was));
        setDetails(new Map());
        return;
      }
      setDetails((was) =>
        new Map(was).set(item.id, result.ok ? { status: "done", detail: result.data } : { status: "failed", error: result.error }),
      );
    },
    [stopDetail],
  );

  const collapse = useCallback(
    (itemId: string) => {
      if (detailLive.current?.itemId === itemId) stopDetail();
      setDetails((was) => {
        const next = new Map(was);
        next.delete(itemId);
        return next;
      });
    },
    [stopDetail],
  );

  // Leaving the screen, or another Workspace's, stops whatever is live.
  useEffect(
    () => () => {
      live.current?.controller.abort();
      detailLive.current?.controller.abort();
    },
    [],
  );

  return { run, details, start, cancel, expand, collapse };
}

function SeedRow({
  seed,
  index,
  features,
  onChange,
  onRemove,
  removable,
}: {
  seed: ImpactSeedDraft;
  index: number;
  features: readonly { featureId: string; name: string }[];
  onChange: (seed: ImpactSeedDraft) => void;
  onRemove: () => void;
  removable: boolean;
}) {
  const id = `impact-seed-${index}`;
  return (
    <li className="flex flex-wrap items-end gap-2 rounded-md border border-border p-2">
      <label className="text-xs">
        <span className="block text-muted-foreground">Seed {index + 1}</span>
        <select
          value={seed.kind}
          onChange={(e) => {
            const kind = e.target.value as ImpactSeedDraft["kind"];
            onChange(
              kind === "feature"
                ? { kind, featureId: "" }
                : kind === "symbol"
                  ? { kind, path: "path" in seed ? seed.path : "", symbol: "" }
                  : { kind, path: "path" in seed ? seed.path : "" },
            );
          }}
          className={`${FIELD} mt-0.5 w-auto`}
        >
          <option value="file">File</option>
          <option value="symbol">Symbol</option>
          <option value="feature" disabled={features.length === 0}>
            Feature
          </option>
        </select>
      </label>
      {seed.kind === "feature" ? (
        <label className="min-w-0 flex-1 text-xs">
          <span className="block text-muted-foreground">Feature</span>
          <select
            value={features.some(({ featureId }) => featureId === seed.featureId) ? seed.featureId : ""}
            onChange={(e) => onChange({ kind: "feature", featureId: e.target.value })}
            className={`${FIELD} mt-0.5`}
          >
            {/* Shown, and sent as nothing, until a Feature of this project is chosen. */}
            <option value="">Choose a Feature…</option>
            {features.map((feature) => (
              <option key={feature.featureId} value={feature.featureId}>
                {feature.name}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <>
          <label className="min-w-0 flex-1 text-xs" htmlFor={`${id}-path`}>
            <span className="block text-muted-foreground">Path in the project</span>
            <input
              id={`${id}-path`}
              value={seed.path}
              placeholder="src/orders.ts"
              onChange={(e) => onChange({ ...seed, path: e.target.value })}
              className={`${FIELD} mt-0.5 font-mono`}
            />
          </label>
          {seed.kind === "symbol" && (
            <label className="min-w-0 flex-1 text-xs" htmlFor={`${id}-symbol`}>
              <span className="block text-muted-foreground">Symbol</span>
              <input
                id={`${id}-symbol`}
                value={seed.symbol}
                placeholder="OrderService.fetchOrder"
                onChange={(e) => onChange({ ...seed, symbol: e.target.value })}
                className={`${FIELD} mt-0.5 font-mono`}
              />
            </label>
          )}
        </>
      )}
      {removable && (
        <button type="button" onClick={onRemove} aria-label={`Remove seed ${index + 1}`} className={`rounded p-1.5 hover:bg-muted ${FOCUS}`}>
          <Trash2 className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

/** The equivalent CLI command, for POSIX shells or PowerShell, with the save location as a placeholder. */
function CliCopy({ request }: { request: WorkspaceImpactRequest }) {
  const [shell, setShell] = useState<ImpactShell>("posix");
  const [copied, setCopied] = useState(false);
  const text = impactCliCommand(request, shell).join("\n");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard denial is a no-op; the command stays selectable.
    }
  };
  return (
    <details className="mt-5 rounded-lg border border-border px-3 py-2" data-impact-cli>
      <summary className={`cursor-pointer text-sm font-semibold ${FOCUS}`}>The same analysis from a terminal</summary>
      <div className="mt-2 space-y-2 text-xs">
        <div role="radiogroup" aria-label="Shell" className="flex flex-wrap gap-3">
          {(
            [
              ["posix", "bash, zsh or sh"],
              ["powershell", "PowerShell"],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex items-center gap-1.5">
              <input type="radio" name="impact-shell" checked={shell === value} onChange={() => setShell(value)} className="accent-primary" />
              {label}
            </label>
          ))}
        </div>
        <pre className="whitespace-pre-wrap rounded-md bg-muted px-2.5 py-2 font-mono text-[11px] [overflow-wrap:anywhere]" data-impact-cli-text>
          {text}
        </pre>
        <p className="text-muted-foreground">
          Replace <code className="font-mono">&lt;workspace-save-location&gt;</code> with the folder holding this
          Workspace&rsquo;s <code className="font-mono">workspace.json</code>. <code className="font-mono">codewiki</code> is the
          CLI of <code className="font-mono">@syair/codewiki</code>; it prints the same V1 JSON this screen reads.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={copy}>
          {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          {copied ? "Copied" : "Copy command"}
        </Button>
      </div>
    </details>
  );
}

export function WorkspaceImpactView({
  workspace,
  members,
  initial,
  origin,
}: {
  workspace: { id: string; name: string };
  members: readonly ImpactMemberOption[];
  initial: ImpactForm;
  origin?: WorkspaceMapPlace;
}) {
  const [form, setForm] = useState<ImpactForm>(() => ({
    ...initial,
    member: initial.member || (members[0]?.id ?? ""),
  }));
  const [problems, setProblems] = useState<string[]>([]);
  // Inputs too long for the address stay in the form only; a reload or a copied link will not bring them back.
  const [unkept, setUnkept] = useState(false);
  const { run, details, start, cancel, expand, collapse } = useImpactRuns();
  const router = useRouter();
  const openers = useRef(new Map<string, HTMLElement>());
  const resultHeading = useRef<HTMLHeadingElement>(null);

  const byId = useMemo(() => new Map(members.map((member) => [member.id, member])), [members]);
  const selected = byId.get(form.member);
  const summary = run.status === "done" ? run.summary : null;
  const roster = run.status === "done" ? run.roster : byId;
  const ctx = useMemo<ResultContext>(() => {
    const analysed = new Map(summary?.members.map((member) => [member.id, member]) ?? []);
    return {
      workspaceId: workspace.id,
      members: roster,
      analysed,
      memberName: (id: string) => roster.get(id)?.name ?? analysed.get(id)?.name ?? id,
    };
  }, [workspace.id, roster, summary]);
  const featureIds = useMemo(() => selected?.features.map(({ featureId }) => featureId) ?? [], [selected]);
  const checked = impactRequest(workspace.id, form, { features: featureIds });
  const changedSince = run.status === "done" && (!checked.ok || !sameRequest(checked.request, run.request));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    const outcome = impactRequest(workspace.id, form, { features: featureIds });
    if (!outcome.ok) {
      setProblems(outcome.problems);
      return;
    }
    setProblems([]);
    // The inputs, not the analysis, are kept in the URL for a reload or Back.
    const address = withSearchParams(workspaceUrl(workspace.id, "impact"), impactFormParams(form, origin));
    const keep = address.length <= MAX_KEPT_ADDRESS;
    setUnkept(!keep);
    if (keep) router.replace(address, { scroll: false });
    void start(outcome.request, byId);
  };

  const close = (item: ImpactItem) => {
    collapse(item.id);
    // Back to what opened it, or to the result's heading when that is gone.
    const opener = openers.current.get(item.id);
    openers.current.delete(item.id);
    queueMicrotask(() => {
      opener?.focus();
      if (!opener || !opener.isConnected || document.activeElement !== opener) resultHeading.current?.focus();
    });
  };

  const setSeed = (index: number, seed: ImpactSeedDraft) =>
    setForm((was) => ({ ...was, seeds: was.seeds.map((current, i) => (i === index ? seed : current)) }));

  return (
    <div className="mt-6">
      <form onSubmit={submit} noValidate aria-labelledby="impact-form-title" className="rounded-lg border border-border p-3 sm:p-4" data-impact-form>
        <h2 id="impact-form-title" className="text-sm font-semibold">
          What changed, or will change
        </h2>
        {!selected && form.member && (
          <p role="alert" className="mt-2 text-sm">
            The selected project is no longer in this Workspace. Choose a project and review the inputs before continuing.
          </p>
        )}
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="text-xs" htmlFor="impact-member">
            <span className="block text-muted-foreground">Project</span>
            <select
              id="impact-member"
              value={selected ? form.member : ""}
              onChange={(e) => {
                const member = e.target.value;
                // A Feature chosen in another project is no choice in this one: cleared, never carried over.
                setForm((was) => ({
                  ...was,
                  member,
                  seeds: was.seeds.map((seed) =>
                    seed.kind === "feature" ? { kind: "feature", featureId: "" } : seed,
                  ),
                }));
              }}
              className={`${FIELD} mt-0.5`}
            >
              {!selected && <option disabled value="">Choose a project</option>}
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="text-xs">
            <legend className="text-muted-foreground">Compare</legend>
            <div className="mt-1 flex flex-wrap gap-3">
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name="impact-mode"
                  checked={form.mode === "commits"}
                  onChange={() => setForm((was) => ({ ...was, mode: "commits" }))}
                  className="accent-primary"
                />
                Two commits
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name="impact-mode"
                  checked={form.mode === "seeds"}
                  onChange={() => setForm((was) => ({ ...was, mode: "seeds" }))}
                  className="accent-primary"
                />
                Before a change: files, symbols or Features
              </label>
            </div>
          </fieldset>
        </div>
        {selected?.note && <p className={`mt-2 text-xs text-muted-foreground ${WRAP}`}>{selected.note}</p>}
        {form.mode === "commits" ? (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-xs" htmlFor="impact-base">
              <span className="block text-muted-foreground">Base commit, branch or tag</span>
              <input
                id="impact-base"
                value={form.base}
                onChange={(e) => setForm((was) => ({ ...was, base: e.target.value }))}
                className={`${FIELD} mt-0.5 font-mono`}
              />
            </label>
            <label className="text-xs" htmlFor="impact-head">
              <span className="block text-muted-foreground">Head commit, branch or tag</span>
              <input
                id="impact-head"
                value={form.head}
                onChange={(e) => setForm((was) => ({ ...was, head: e.target.value }))}
                className={`${FIELD} mt-0.5 font-mono`}
              />
            </label>
          </div>
        ) : (
          <div className="mt-3">
            <ul className="space-y-2">
              {form.seeds.map((seed, index) => (
                <SeedRow
                  key={index}
                  seed={seed}
                  index={index}
                  features={selected?.features ?? []}
                  onChange={(next) => setSeed(index, next)}
                  onRemove={() => setForm((was) => ({ ...was, seeds: was.seeds.filter((_, i) => i !== index) }))}
                  removable={form.seeds.length > 1}
                />
              ))}
            </ul>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2"
              disabled={form.seeds.length >= 256}
              onClick={() => setForm((was) => ({ ...was, seeds: [...was.seeds, { kind: "file", path: "" }] }))}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add a seed
            </Button>
          </div>
        )}
        {unkept && (
          <p role="status" className="mt-3 text-xs text-muted-foreground" data-impact-unkept>
            These inputs are too long to keep in the address, so a reload or a copied link will not bring them back. The
            analysis itself is unaffected.
          </p>
        )}
        {problems.length > 0 && (
          <ul role="alert" className="mt-3 list-disc space-y-0.5 pl-5 text-xs text-red-700 dark:text-red-400" data-impact-problems>
            {problems.map((problem) => (
              <li key={problem} className={WRAP}>
                {problem}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="submit" variant="outline" disabled={run.status === "running" || !selected}>
            <Radar className="size-3.5" aria-hidden="true" />
            Analyse impact
          </Button>
          {run.status === "running" && (
            <Button type="button" variant="outline" onClick={cancel}>
              <Square className="size-3.5" aria-hidden="true" />
              Cancel
            </Button>
          )}
          <span className="text-xs text-muted-foreground">Read-only: nothing in any project, map or wiki is changed.</span>
        </div>
      </form>

      <section aria-labelledby="impact-result-title" className="mt-6" data-impact-result={run.status}>
        <h2 id="impact-result-title" ref={resultHeading} tabIndex={-1} className="text-base font-semibold outline-none">
          Result
        </h2>
        <div aria-live="polite">
          {run.status === "idle" && (
            <p className="mt-2 text-xs text-muted-foreground">
              Choose a project and what changed, then analyse. The result lists the Features, Pages and other projects that
              change may affect, with the evidence for each.
            </p>
          )}
          {run.status === "running" && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              Analysing across the Workspace&rsquo;s members…
            </p>
          )}
          {run.status === "cancelled" && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              Cancelled. No result was kept.
            </p>
          )}
          {run.status === "failed" && (
            <p role="alert" className={`mt-2 text-sm text-red-700 dark:text-red-400 ${WRAP}`}>
              {run.error}
            </p>
          )}
        </div>
        {run.status === "done" && (
          <>
            <p className={`mt-2 text-xs text-muted-foreground ${WRAP}`} data-impact-basis>
              {ctx.memberName(run.summary.members.find(({ id }) => id === run.request.member)?.id ?? String(run.request.member))}
              {" · "}
              {run.summary.input?.kind === "commits"
                ? `commits ${run.summary.input.base.slice(0, 12)} → ${run.summary.input.head.slice(0, 12)}`
                : run.summary.input?.kind === "seeds"
                  ? `${run.summary.input.seedCount} seed${run.summary.input.seedCount === 1 ? "" : "s"} before a change`
                  : "input not resolved"}
              {run.summary.analysisId && ` · analysis ${run.summary.analysisId.slice(3, 15)}`}
            </p>
            {changedSince && (
              <p role="status" className="mt-2 text-xs text-amber-800 dark:text-amber-300" data-impact-inputs-changed>
                The inputs above changed since this analysis. It still shows the earlier inputs; analyse again to update it.
              </p>
            )}
            {run.stale && (
              <div role="alert" className="mt-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-sm" data-impact-stale>
                <p>
                  The members&rsquo; files changed since this analysis, so its evidence can no longer be expanded. The
                  result below is the earlier one; nothing from a newer read is mixed into it.
                </p>
                <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void start(run.request, byId)}>
                  Run the analysis again
                </Button>
              </div>
            )}
            <ImpactSummaryView
              summary={run.summary}
              ctx={ctx}
              details={details}
              expandDisabled={run.stale || run.summary.context === null}
              onExpand={(item, opener) => {
                openers.current.set(item.id, opener);
                void expand(run, item);
              }}
              onClose={close}
            />
            <CliCopy request={run.request} />
          </>
        )}
        {run.status !== "done" && checked.ok && <CliCopy request={checked.request} />}
      </section>
    </div>
  );
}
