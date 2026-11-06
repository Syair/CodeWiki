"use client";

/**
 * The review gate for a Refresh Areas proposal (ADR-0030): every partition
 * change the strategy would make, grouped by kind, with the Apply button that
 * is the only way any of it reaches disk.
 *
 * The two strategies differ here in one way that matters. `assign` is a bag of
 * independent picks, so rows are individually selectable and the "Unmapped
 * after" figure is recomputed from the current ticks. `recluster` is a single
 * dependent partition — approving part of it could leave a file claimed twice
 * or by nobody — so its rows are locked on and it applies whole.
 */

import { RefreshCw } from "lucide-react";
import type { AreaRefreshPreview, NamedNewArea } from "@/lib/wiki/consolidation/refresh-areas-service";
import {
  AssignmentRow,
  DeltaStat,
  DissolveRow,
  MisparentedRow,
  NewAreaEditor,
  ReclusterRow,
} from "./refresh-areas-rows";

/** Files the ticked new Areas would claim — the rest of the `assign` delta. */
function claimedByNewAreas(
  preview: AreaRefreshPreview,
  selectedNewAreas: Set<string>,
): number {
  return [...selectedNewAreas].reduce(
    (sum, key) =>
      sum + (preview.newAreas.find((area) => area.key === key)?.files.length ?? 0),
    0,
  );
}

export function RefreshPreviewView({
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
  const recluster = preview.strategy === "recluster";
  const selectedCount = recluster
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
      (recluster || selectedNewAreas.has(area.key)) &&
      (!area.title.trim() || !area.purpose.trim()),
  );

  return (
    <div className="mt-7 space-y-6">
      <div className="grid grid-cols-3 gap-3">
        <DeltaStat label="Unmapped before" value={preview.beforeUnmapped} />
        <DeltaStat
          label="Unmapped after"
          value={
            recluster
              ? preview.afterUnmapped
              : preview.beforeUnmapped -
                selectedAssignments.size -
                claimedByNewAreas(preview, selectedNewAreas)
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
                    checked={recluster || selectedNewAreas.has(area.key)}
                    locked={recluster}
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

          {recluster && (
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
