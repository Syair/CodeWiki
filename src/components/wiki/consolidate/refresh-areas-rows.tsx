"use client";

/**
 * The per-row vocabulary of a Refresh Areas proposal: one row per kind of
 * partition change, plus the delta stat tiles above them.
 *
 * Each row renders exactly what a reviewer needs to judge that change —
 * the import weight behind an assignment, the identity overlap that lets an
 * existing Area keep its Page id, where a dissolved Area's links go. Selection
 * and naming state live in the workflow; these only report and raise events.
 */

import { ArrowRight, RefreshCw } from "lucide-react";
import type {
  AreaAssignment,
  DissolvedAreaDelta,
  PossiblyMisparentedPage,
  ReclusteredAreaDelta,
} from "@/lib/wiki/consolidation/refresh-areas";
import type { NamedNewArea } from "@/lib/wiki/consolidation/refresh-areas-service";

export function StrategyCard({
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

export function DeltaStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border p-3">
      <p className="text-xl font-semibold tabular-nums">{value}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

export function AssignmentRow({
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

export function ReclusterRow({ area }: { area: ReclusteredAreaDelta }) {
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

export function NewAreaEditor({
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

export function DissolveRow({ area }: { area: DissolvedAreaDelta }) {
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

export function MisparentedRow({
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
