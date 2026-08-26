"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Loader2,
  AlertCircle,
  ArrowRight,
  RefreshCw,
  Network,
} from "lucide-react";
import { readActionResponse } from "@/lib/http/action-result";
import type {
  AreaRefreshStrategy,
  AreaAssignment,
  ReclusteredAreaDelta,
  DissolvedAreaDelta,
  PossiblyMisparentedPage,
} from "@/lib/wiki/refresh-areas";
import type {
  AreaRefreshPreview,
  NamedNewArea,
} from "@/lib/wiki/refresh-areas-service";
import { useAgents } from "../use-agents";

/**
 * Refresh Areas (ADR-0030) — the second workflow the Consolidation surface
 * presents (COD-202). Brings Area jurisdiction back in sync with the current
 * import graph: boundaries are computed mechanically, and the Maintenance
 * Agent is invoked only to name a genuinely new Area.
 *
 * This is an internal isolation, not a product split. Refresh Areas has no
 * entry point of its own — it is reached through the one gated structural
 * surface, and every write it proposes still passes that surface's review
 * gate. What it owns is its own state, strategy selection, preview-token
 * handling, transport, and terminal result; Standard Consolidation's state
 * machine is not in scope here and is not imported.
 */

type RefreshResult = {
  assigned: number;
  created: { id: string; slug: string; title: string }[];
  refreshed: string[];
  dissolved: string[];
  beforeUnmapped: number;
  afterUnmapped: number;
  coverage: {
    files: number;
    documented: number;
    mapped: number;
    unmapped: number;
  };
  areas: {
    id: string;
    title: string;
    documented: number;
    mapped: number;
    total: number;
  }[];
};

type RefreshState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "preview"; preview: AreaRefreshPreview }
  | { kind: "applying" }
  | { kind: "done"; result: RefreshResult };

export function RefreshAreasView() {
  const router = useRouter();
  const { agents, agentId, model, effort, loadError } = useAgents({
    profile: "maintenance",
  });
  const [strategy, setStrategy] = useState<AreaRefreshStrategy>("assign");
  const [state, setState] = useState<RefreshState>({ kind: "idle" });
  const [selectedAssignments, setSelectedAssignments] = useState<Set<string>>(
    new Set(),
  );
  const [selectedNewAreas, setSelectedNewAreas] = useState<Set<string>>(
    new Set(),
  );
  const [names, setNames] = useState<NamedNewArea[]>([]);
  const requestVersionRef = useRef(0);

  useEffect(() => {
    return () => {
      // Ignore a response that settles after this workflow unmounts.
      requestVersionRef.current += 1;
    };
  }, []);

  const chooseStrategy = (next: AreaRefreshStrategy) => {
    if (state.kind === "loading" || state.kind === "applying") return;
    requestVersionRef.current += 1;
    setStrategy(next);
    setState({ kind: "idle" });
    setSelectedAssignments(new Set());
    setSelectedNewAreas(new Set());
    setNames([]);
  };

  const preview = async () => {
    const version = ++requestVersionRef.current;
    const requestedStrategy = strategy;
    setState({ kind: "loading" });
    try {
      const response = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          op: "refresh-areas-preview",
          strategy: requestedStrategy,
          agentId: agentId || undefined,
          model: model || undefined,
          effort: effort || undefined,
        }),
      });
      const parsed = await readActionResponse<{
        ok: true;
        preview: AreaRefreshPreview;
      }>(response);
      if (version !== requestVersionRef.current) return;
      if (!parsed.ok) throw new Error(parsed.error);
      const next = parsed.data.preview;
      setSelectedAssignments(
        new Set(next.assignments.map((assignment) => assignment.path)),
      );
      setSelectedNewAreas(new Set(next.newAreas.map((area) => area.key)));
      setNames(next.namedNewAreas);
      setState({ kind: "preview", preview: next });
    } catch (error) {
      if (version !== requestVersionRef.current) return;
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const apply = async (proposal: AreaRefreshPreview) => {
    const version = ++requestVersionRef.current;
    const requestedStrategy = strategy;
    const selectedAssignmentPaths = [...selectedAssignments];
    const selectedNewAreaKeys = [...selectedNewAreas];
    const selectedNames =
      requestedStrategy === "recluster"
        ? [...names]
        : names.filter((area) => selectedNewAreas.has(area.key));
    setState({ kind: "applying" });
    try {
      const response = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          op: "refresh-areas-apply",
          strategy: requestedStrategy,
          token: proposal.token,
          names: selectedNames,
          selectedAssignments: selectedAssignmentPaths,
          selectedNewAreas: selectedNewAreaKeys,
        }),
      });
      const parsed = await readActionResponse<{
        ok: true;
        result: RefreshResult;
      }>(response);
      if (version !== requestVersionRef.current) return;
      if (!parsed.ok) throw new Error(parsed.error);
      setState({ kind: "done", result: parsed.data.result });
      router.refresh();
    } catch (error) {
      if (version !== requestVersionRef.current) return;
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const busy = state.kind === "loading" || state.kind === "applying";

  return (
    <div className="mx-auto w-full max-w-4xl px-8 pb-24 pt-10">
      <div className="mb-1 flex items-center gap-2">
        <RefreshCw className="size-5 text-primary" />
        <h1 className="text-2xl font-semibold tracking-tight">Refresh Areas</h1>
      </div>
      <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
        Bring Area jurisdiction back in sync with the current import graph.
        Boundaries are computed mechanically; the Maintenance Agent only names
        genuinely new Areas. Nothing is written until you review and apply.
      </p>

      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        <StrategyCard
          active={strategy === "assign"}
          disabled={busy}
          icon={RefreshCw}
          title="Assign new files"
          description="Keep every existing Area boundary and attach Unmapped files by strongest import weight. Recommended."
          onClick={() => chooseStrategy("assign")}
        />
        <StrategyCard
          active={strategy === "recluster"}
          disabled={busy}
          icon={Network}
          title="Re-cluster everything"
          description="Re-run Louvain over the full codebase. Can split, merge, create, or dissolve Areas; applies as one structural change."
          onClick={() => chooseStrategy("recluster")}
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div className="text-xs text-muted-foreground">
          {agents === null
            ? "Detecting the Maintenance Agent..."
            : agentId
              ? `New Area naming: ${agentId}${model ? ` / ${model}` : " / CLI default"}${effort ? ` / ${effort}` : ""}`
              : "No Maintenance Agent is available. Mechanical previews work unless a new Area needs a name."}
          {loadError ? ` ${loadError}` : ""}
        </div>
        <button
          type="button"
          onClick={() => void preview()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {state.kind === "loading" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          Build preview
        </button>
      </div>

      {state.kind === "idle" && (
        <p className="mt-8 text-sm text-muted-foreground">
          Choose a strategy, then build the current partition delta.
        </p>
      )}
      {state.kind === "loading" && (
        <div className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Reading the import graph and matching Areas...
        </div>
      )}
      {state.kind === "applying" && (
        <div className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Applying the structural change. This step cannot be cancelled.
        </div>
      )}
      {state.kind === "error" && (
        <div className="mt-6 flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{state.message}</span>
        </div>
      )}
      {state.kind === "preview" && (
        <RefreshPreviewView
          preview={state.preview}
          selectedAssignments={selectedAssignments}
          selectedNewAreas={selectedNewAreas}
          names={names}
          onToggleAssignment={(path) =>
            setSelectedAssignments((current) => toggled(current, path))
          }
          onToggleNewArea={(key) =>
            setSelectedNewAreas((current) => toggled(current, key))
          }
          onChangeName={(key, patch) =>
            setNames((current) =>
              current.map((area) =>
                area.key === key ? { ...area, ...patch } : area,
              ),
            )
          }
          onApply={() => void apply(state.preview)}
        />
      )}
      {state.kind === "done" && (
        <RefreshDone
          result={state.result}
          onCoverage={() => router.push("/wiki/coverage")}
        />
      )}
    </div>
  );
}

function toggled(values: Set<string>, key: string): Set<string> {
  const next = new Set(values);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function StrategyCard({
  active,
  disabled = false,
  icon: Icon,
  title,
  description,
  onClick,
}: {
  active: boolean;
  disabled?: boolean;
  icon: typeof RefreshCw;
  title: string;
  description: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={`rounded-lg border p-4 text-left transition-colors ${
        active
          ? "border-primary bg-primary/5 ring-1 ring-primary/20"
          : "border-border hover:bg-muted/30"
      } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
    >
      <span className="flex items-center gap-2 text-sm font-semibold">
        <Icon className="size-4" />
        {title}
      </span>
      <span className="mt-1.5 block text-xs leading-5 text-muted-foreground">
        {description}
      </span>
    </button>
  );
}

function RefreshPreviewView({
  preview,
  selectedAssignments,
  selectedNewAreas,
  names,
  onToggleAssignment,
  onToggleNewArea,
  onChangeName,
  onApply,
}: {
  preview: AreaRefreshPreview;
  selectedAssignments: Set<string>;
  selectedNewAreas: Set<string>;
  names: NamedNewArea[];
  onToggleAssignment: (path: string) => void;
  onToggleNewArea: (key: string) => void;
  onChangeName: (
    key: string,
    patch: Partial<Pick<NamedNewArea, "title" | "purpose">>,
  ) => void;
  onApply: () => void;
}) {
  const selectedCount =
    preview.strategy === "recluster"
      ? preview.reclusteredAreas.length +
        preview.newAreas.length +
        preview.dissolvedAreas.length
      : selectedAssignments.size + selectedNewAreas.size;
  const noChanges =
    preview.assignments.length === 0 &&
    preview.newAreas.length === 0 &&
    preview.reclusteredAreas.every(
      (area) => area.added.length === 0 && area.removed.length === 0,
    ) &&
    preview.dissolvedAreas.length === 0;
  const invalidName = names.some(
    (area) =>
      (preview.strategy === "recluster" || selectedNewAreas.has(area.key)) &&
      (!area.title.trim() || !area.purpose.trim()),
  );

  return (
    <div className="mt-7 space-y-6">
      <div className="grid grid-cols-3 gap-3">
        <DeltaStat label="Unmapped before" value={preview.beforeUnmapped} />
        <DeltaStat
          label="Unmapped after"
          value={
            preview.strategy === "assign"
              ? preview.beforeUnmapped -
                selectedAssignments.size -
                [...selectedNewAreas].reduce(
                  (sum, key) =>
                    sum +
                    (preview.newAreas.find((area) => area.key === key)?.files
                      .length ?? 0),
                  0,
                )
              : preview.afterUnmapped
          }
        />
        <DeltaStat label="New Areas" value={preview.newAreas.length} />
      </div>

      {noChanges ? (
        <div className="rounded-md border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          The Area partition already matches this strategy. Nothing to apply.
        </div>
      ) : (
        <>
          {preview.assignments.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                File assignments ({preview.assignments.length})
              </h2>
              <ul className="mt-2 max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border px-3">
                {preview.assignments.map((assignment) => (
                  <AssignmentRow
                    key={assignment.path}
                    assignment={assignment}
                    checked={selectedAssignments.has(assignment.path)}
                    onToggle={() => onToggleAssignment(assignment.path)}
                  />
                ))}
              </ul>
            </section>
          )}

          {preview.reclusteredAreas.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Existing identities preserved ({preview.reclusteredAreas.length})
              </h2>
              <ul className="mt-2 space-y-2">
                {preview.reclusteredAreas.map((area) => (
                  <ReclusterRow key={area.areaId} area={area} />
                ))}
              </ul>
            </section>
          )}

          {preview.namedNewAreas.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                New Areas ({preview.namedNewAreas.length})
              </h2>
              <div className="mt-2 space-y-3">
                {names.map((area) => (
                  <NewAreaEditor
                    key={area.key}
                    area={area}
                    checked={
                      preview.strategy === "recluster" ||
                      selectedNewAreas.has(area.key)
                    }
                    locked={preview.strategy === "recluster"}
                    onToggle={() => onToggleNewArea(area.key)}
                    onChange={(patch) => onChangeName(area.key, patch)}
                  />
                ))}
              </div>
            </section>
          )}

          {preview.dissolvedAreas.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Areas dissolved ({preview.dissolvedAreas.length})
              </h2>
              <ul className="mt-2 space-y-2">
                {preview.dissolvedAreas.map((area) => (
                  <DissolveRow key={area.areaId} area={area} />
                ))}
              </ul>
            </section>
          )}

          {preview.possiblyMisparentedPages.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Possibly misparented Pages (
                {preview.possiblyMisparentedPages.length})
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                Their cited files leave the current Area. They are review-only
                signals and are not moved automatically.
              </p>
              <ul className="mt-2 space-y-2">
                {preview.possiblyMisparentedPages.map((page) => (
                  <MisparentedRow
                    key={page.pageId}
                    page={page}
                    newAreas={names}
                    existingAreas={preview.reclusteredAreas}
                  />
                ))}
              </ul>
            </section>
          )}

          {preview.strategy === "recluster" && (
            <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
              Re-cluster is one dependent partition. Approval applies every row
              together so files cannot be left claimed twice or by no Area.
            </p>
          )}

          <div className="flex items-center justify-between border-t border-border pt-4">
            <p className="text-xs text-muted-foreground">
              Changes land on disk uncommitted. Git remains the undo.
            </p>
            <button
              type="button"
              onClick={onApply}
              disabled={selectedCount === 0 || invalidName}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              <RefreshCw className="size-3.5" />
              Apply {selectedCount} change{selectedCount === 1 ? "" : "s"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function DeltaStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <p className="text-xl font-semibold tabular-nums">{value}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

function AssignmentRow({
  assignment,
  checked,
  onToggle,
}: {
  assignment: AreaAssignment;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <li>
      <label className="flex cursor-pointer items-center gap-3 py-2.5 text-sm">
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          className="size-4 accent-primary"
        />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">
          {assignment.path}
        </span>
        <ArrowRight className="size-3 text-muted-foreground" />
        <span className="w-40 truncate text-right text-xs font-medium">
          {assignment.areaTitle}
        </span>
        <span
          className="w-12 text-right text-[10px] text-muted-foreground"
          title="Summed import-edge weight to this Area"
        >
          w={assignment.weight}
        </span>
      </label>
    </li>
  );
}

function ReclusterRow({ area }: { area: ReclusteredAreaDelta }) {
  return (
    <li className="rounded-md border border-border px-3 py-2.5 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">{area.title}</span>
        <span className="text-xs text-muted-foreground">
          {area.files.length} files · {Math.round(area.overlap * 100)}% identity
          overlap
        </span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">
        +{area.added.length} added · −{area.removed.length} removed · Page id{" "}
        <span className="font-mono">{area.areaId}</span> is kept
      </p>
    </li>
  );
}

function NewAreaEditor({
  area,
  checked,
  locked,
  onToggle,
  onChange,
}: {
  area: NamedNewArea;
  checked: boolean;
  locked: boolean;
  onToggle: () => void;
  onChange: (
    patch: Partial<Pick<NamedNewArea, "title" | "purpose">>,
  ) => void;
}) {
  return (
    <div className="rounded-md border border-border p-3">
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          checked={checked}
          disabled={locked}
          onChange={onToggle}
          className="mt-2 size-4 accent-primary"
        />
        <div className="min-w-0 flex-1 space-y-2">
          <input
            value={area.title}
            onChange={(event) => onChange({ title: event.target.value })}
            aria-label="New Area title"
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm font-medium"
          />
          <textarea
            value={area.purpose}
            onChange={(event) => onChange({ purpose: event.target.value })}
            aria-label="New Area purpose"
            rows={2}
            className="w-full resize-y rounded-md border border-input bg-background px-2.5 py-1.5 text-xs leading-5"
          />
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground">
              {area.files.length} member file{area.files.length === 1 ? "" : "s"}
            </summary>
            <ul className="mt-1 max-h-36 overflow-y-auto pl-4 font-mono text-[11px] text-muted-foreground">
              {area.files.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          </details>
        </div>
      </div>
    </div>
  );
}

function DissolveRow({ area }: { area: DissolvedAreaDelta }) {
  const target = area.successor
    ? area.successor.kind === "existing"
      ? `Area ${area.successor.areaId}`
      : `new Area ${area.successor.key}`
    : "no successor";
  return (
    <li className="rounded-md border border-border px-3 py-2.5 text-sm">
      <span className="font-medium">{area.title}</span>
      <span className="ml-2 text-xs text-muted-foreground">
        dissolves into {target}; inbound links and child Pages are reconciled
        before deletion
      </span>
    </li>
  );
}

function MisparentedRow({
  page,
  newAreas,
  existingAreas,
}: {
  page: PossiblyMisparentedPage;
  newAreas: NamedNewArea[];
  existingAreas: ReclusteredAreaDelta[];
}) {
  const target = page.suggestedArea;
  let suggested = "manual review";
  if (target?.kind === "existing") {
    suggested =
      existingAreas.find((area) => area.areaId === target.areaId)?.title ??
      target.areaId;
  } else if (target?.kind === "new") {
    suggested =
      newAreas.find((area) => area.key === target.key)?.title ?? target.key;
  }
  return (
    <li className="rounded-md border border-border px-3 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        <span className="font-medium">{page.title}</span>
        <span className="text-xs text-muted-foreground">
          {page.currentAreaTitle} <ArrowRight className="inline size-3" />{" "}
          {suggested}
        </span>
      </div>
      <p className="mt-1 font-mono text-[11px] text-muted-foreground">
        {page.filesLeaving.join(", ")}
      </p>
    </li>
  );
}

function RefreshDone({
  result,
  onCoverage,
}: {
  result: RefreshResult;
  onCoverage: () => void;
}) {
  return (
    <div className="mt-7 space-y-4">
      <div className="rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100">
        <p className="font-medium">Area partition refreshed.</p>
        <p className="mt-1">
          Unmapped {result.beforeUnmapped} <ArrowRight className="inline size-3" />{" "}
          {result.afterUnmapped} · {result.assigned} files assigned ·{" "}
          {result.created.length} Areas created · {result.dissolved.length} dissolved.
        </p>
        <p className="mt-1 text-xs opacity-80">
          Newly claimed files are now Mapped, not Documented. The Gap list is the
          handoff to normal Area planning.
        </p>
      </div>
      {result.areas.length > 0 && (
        <details className="rounded-md border border-border px-4 py-3">
          <summary className="cursor-pointer text-xs font-medium">
            Resulting Area counts
          </summary>
          <ul className="mt-2 divide-y divide-border">
            {result.areas.map((area) => (
              <li
                key={area.id}
                className="flex items-center justify-between gap-3 py-1.5 text-xs"
              >
                <span className="truncate">{area.title}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {area.documented} documented · {area.mapped} mapped ·{" "}
                  {area.total} total
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <button
        type="button"
        onClick={onCoverage}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
      >
        Open updated Coverage <ArrowRight className="size-3" />
      </button>
    </div>
  );
}
