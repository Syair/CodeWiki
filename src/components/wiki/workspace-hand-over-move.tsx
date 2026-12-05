"use client";

import { useId, useState, useTransition } from "react";
import { ArrowRightLeft, ShieldQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure } from "@/lib/http/action-result";
import { moveHandOversIntoWorkspace } from "@/lib/wiki/workspace/workspace-client";
// Types only: the plan is read on the server, and the move is written there.
import type { HandOverMovePlan, HandOverMoveResult, MoveEnd, MoveEntry } from "@/lib/wiki/workspace/hand-over-move";
import { useRouter } from "@/components/wiki/project-link";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function endWords(end: Pick<MoveEnd, "featureId" | "name" | "memberName"> & { projectId: string | null }): string {
  const feature = end.name ?? `Feature ${end.featureId}`;
  return `${feature} in ${end.memberName ?? (end.projectId ? `project ${end.projectId}` : "a member with no Project id")}`;
}

/** A Hand-over as one sentence, as every Workspace reader says it. */
export function moveSentence(entry: Pick<MoveEntry, "to" | "unverified"> & { from: Parameters<typeof endWords>[0] }): string {
  return `${endWords(entry.from)} goes on to ${endWords(entry.to)}`;
}

/**
 * The move of the cross-member **Hand-over**s the members' own Feature maps
 * still hold into this **Workspace**'s `workspace-map.json` (COD-291): what
 * will move, what this Workspace cannot place and why, and one confirmed
 * step that writes it. Nothing is written until the person confirms, and
 * the confirmation names the revisions this plan was read at, so a map that
 * changed since is refused and shown again. Nothing is rendered while no
 * member's map holds one.
 */
export function WorkspaceHandOverMove({ workspaceId, plan }: { workspaceId: string; plan: HandOverMovePlan }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const ids = useId();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<HandOverMoveResult | null>(null);

  const { moves, unplaced } = plan;
  if (moves.length === 0 && unplaced.length === 0 && done === null) return null;
  const members = [...new Set(moves.map((entry) => entry.from.memberName ?? entry.member))];

  const move = async () => {
    setBusy(true);
    setError(null);
    const result = await moveHandOversIntoWorkspace(workspaceId, plan.basis);
    setBusy(false);
    if (!result.ok) {
      setError(describeFailure(result, "Could not move the Hand-overs"));
      return;
    }
    setConfirming(false);
    setDone(result.data);
    startTransition(() => router.refresh());
  };

  return (
    <section
      aria-labelledby={`${ids}-title`}
      data-hand-over-move
      className="mt-6 rounded-lg border border-sky-300 bg-sky-50/60 p-4 dark:border-sky-800 dark:bg-sky-950/30"
    >
      <h2 id={`${ids}-title`} className="flex items-center gap-1.5 text-sm font-semibold">
        <ArrowRightLeft className="size-3.5" aria-hidden />
        Hand-overs kept in members&rsquo; own maps
      </h2>
      <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
        A Hand-over from one member&rsquo;s Feature to another member&rsquo;s is kept in this Workspace&rsquo;s
        workspace-map.json. These were written into the handing-over member&rsquo;s own Feature map before that. Moving
        them writes them here first, then takes them out of each member&rsquo;s map; every map and diagram shows the same
        Hand-overs before and after.
      </p>

      {done && (
        <p role="status" className="mt-3 text-sm" data-hand-over-moved>
          {plural(done.moved, "Hand-over was", "Hand-overs were")} moved into this Workspace.
          {done.left.length > 0 && " Some members' maps were not written, so their Hand-overs are in both places until you move them again:"}
        </p>
      )}
      {done && done.left.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-xs text-destructive">
          {done.left.map((entry) => (
            <li key={entry.member}>
              {entry.memberName}: {entry.message}
            </li>
          ))}
        </ul>
      )}

      {moves.length > 0 && (
        <>
          <h3 className="mt-3 text-xs font-semibold">Will move here ({moves.length})</h3>
          <ul aria-label="Hand-overs that will move into this Workspace" className="mt-1 space-y-1 text-sm" data-move-entries>
            {moves.map((entry) => (
              <li key={`${entry.member} ${entry.from.featureId} ${entry.to.projectId} ${entry.to.featureId}`} data-move-entry className="flex flex-wrap items-baseline gap-x-2">
                <span className="min-w-0 break-words">{moveSentence(entry)}</span>
                {entry.unverified && (
                  <span className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                    <ShieldQuestion className="size-3" aria-hidden />
                    unverified, and stays so
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {unplaced.length > 0 && (
        <>
          <h3 className="mt-3 text-xs font-semibold">Cannot be placed here, and stays where it is ({unplaced.length})</h3>
          <ul aria-label="Hand-overs this Workspace cannot place" className="mt-1 space-y-1.5 text-sm" data-unplaced-entries>
            {unplaced.map((entry) => (
              <li key={`${entry.member} ${entry.from.featureId} ${entry.to.projectId} ${entry.to.featureId}`} data-unplaced-entry>
                <span className="break-words">{moveSentence(entry)}</span>
                <span className="block text-xs text-muted-foreground">{entry.reason}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {plan.problem && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {plan.problem}
        </p>
      )}

      {moves.length > 0 && !confirming && (
        <Button size="sm" className="mt-3" disabled={busy || plan.problem !== null} onClick={() => setConfirming(true)}>
          {/* One string: the button lays its children out as flex items, which drops the spaces between them. */}
          {`Move ${plural(moves.length, "Hand-over", "Hand-overs")} here…`}
        </Button>
      )}
      {moves.length > 0 && confirming && (
        <div role="alertdialog" aria-labelledby={`${ids}-confirm`} className="mt-3 rounded-md border border-border bg-card p-3">
          <p id={`${ids}-confirm`} className="text-sm font-medium">
            Move {plural(moves.length, "Hand-over", "Hand-overs")} into this Workspace?
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            They are written to this Workspace&rsquo;s workspace-map.json, then taken out of the Feature map of{" "}
            {members.join(", ")}. Those maps are rewritten and left uncommitted; nothing else in them changes.
          </p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void move()}>
              Move them
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
