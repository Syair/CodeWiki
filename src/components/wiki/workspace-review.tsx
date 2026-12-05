"use client";

import { useId, useMemo, useState, useTransition, type ReactNode } from "react";
import { Check, ShieldQuestion, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { describeFailure, type ActionResult } from "@/lib/http/action-result";
import { reviewEntry, type ReviewedEntry, type WorkspaceMapWritten } from "@/lib/wiki/workspace/workspace-client";
// Types only: the file and the members' maps are read on the server.
import type { WorkspaceConnection } from "@/lib/wiki/workspace/workspace-map";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import type { StoredHandOverView } from "@/lib/wiki/workspace/workspace-map-read";
import { moveSentence } from "@/components/wiki/workspace-hand-over-move";
import type { MemberChoice } from "@/components/wiki/workspace-connections";
import { useRouter } from "@/components/wiki/project-link";
import { connectionSentence, ConnectionWords } from "@/components/wiki/workspace-connection-words";
import { ExternalEntry, GoingWith } from "@/components/wiki/workspace-externals";

/** An entry as the review names it: its id for the request, its words for the person. */
type Pending = { entry: ReviewedEntry; id: string; label: string };

/**
 * The **External**s, **Connection**s and cross-member **Hand-over**s an
 * **Agent** wrote through the Live endpoint or the CLI, which wait for a
 * person's verdict (COD-289, COD-291). A Hand-over's approval looks both its
 * ends up in the members' maps. They are
 * listed apart from the editors below, which list them as well, marked.
 * Approving one runs the checks an app write runs and clears its mark; a
 * check that fails is named here and nothing is written, and the person can
 * edit it below, which runs the same checks. Rejecting removes it, after a
 * confirmation that names the Connections a rejected External takes along.
 * Nothing is rendered while nothing waits.
 */
export function WorkspaceReview({
  workspaceId,
  state,
  connections,
  handOvers = [],
  members,
}: {
  workspaceId: string;
  state: WorkspaceMapState;
  /** Every Connection as the map finds its ends now, in the file's order. */
  connections: readonly WorkspaceConnection[];
  /** Every cross-member Hand-over the file stores, its ends named as the members read now. */
  handOvers?: readonly StoredHandOverView[];
  members: readonly MemberChoice[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const ids = useId();
  // The revision the last verdict left, ahead of the refresh that hands down the file as it is now.
  const [revision, setRevision] = useState(state.status === "ok" ? state.revision : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const memberNames = useMemo(() => new Map(members.map((member) => [member.projectId, member.name])), [members]);

  if (state.status !== "ok" || revision === null) return null;
  const externals = state.externals.filter((external) => external.unverified);
  const pendingConnections = connections.filter((connection) => connection.connection.unverified);
  const pendingHandOvers = handOvers.filter((entry) => entry.handOver.unverified);
  if (externals.length === 0 && pendingConnections.length === 0 && pendingHandOvers.length === 0) return null;

  const decide = async (pending: Pending, decision: "approve" | "reject") => {
    setBusy(pending.id);
    const result: ActionResult<WorkspaceMapWritten> = await reviewEntry(workspaceId, revision, pending.entry, decision);
    setBusy(null);
    if (!result.ok) {
      const what = decision === "approve" ? `Could not approve ${pending.label}` : `Could not reject ${pending.label}`;
      setErrors((current) => ({ ...current, [pending.id]: describeFailure(result, what) }));
      return;
    }
    setRevision(result.data.revision);
    setErrors({});
    setRejecting(null);
    startTransition(() => router.refresh());
  };

  const actions = (pending: Pending, reject: ReactNode) => (
    <>
      <div className="flex shrink-0 gap-1.5">
        <Button
          size="xs"
          disabled={busy !== null}
          aria-label={`Approve: ${pending.label}`}
          onClick={() => {
            setRejecting(null);
            void decide(pending, "approve");
          }}
        >
          <Check aria-hidden />
          Approve
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={busy !== null}
          aria-label={`Reject: ${pending.label}`}
          onClick={() => setRejecting(pending.id)}
        >
          <X aria-hidden />
          Reject
        </Button>
      </div>
      {rejecting === pending.id && (
        <div role="alertdialog" aria-labelledby={`${ids}-reject-${pending.id}`} className="col-span-2 mt-1 rounded-md border border-border bg-card p-3">
          <p id={`${ids}-reject-${pending.id}`} className="text-sm font-medium">
            Reject &ldquo;{pending.label}&rdquo;?
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            It is removed from the map and from workspace-map.json. No member&rsquo;s code or wiki is touched.
          </p>
          {reject}
          <div className="mt-2 flex gap-2">
            <Button variant="destructive" size="sm" disabled={busy !== null} onClick={() => void decide(pending, "reject")}>
              Reject and remove
            </Button>
            <Button variant="outline" size="sm" onClick={() => setRejecting(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {errors[pending.id] && (
        <p role="alert" className="col-span-2 text-xs text-destructive">
          {errors[pending.id]}
        </p>
      )}
    </>
  );

  return (
    <section
      aria-labelledby={`${ids}-title`}
      data-workspace-review
      className="mt-6 rounded-lg border border-amber-300 bg-amber-50/60 p-4 dark:border-amber-800 dark:bg-amber-950/30"
    >
      <h2 id={`${ids}-title`} className="flex items-center gap-1.5 text-sm font-semibold">
        <ShieldQuestion className="size-3.5" aria-hidden />
        Written by an Agent, not verified
      </h2>
      <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
        An Agent recorded these through the Live endpoint or the CLI, which cannot read the other members&rsquo; maps or
        code. Approve one to run the checks an edit here runs, against every member, and clear its mark; reject one to
        remove it.
      </p>
      {externals.length > 0 && (
        <ul aria-label="Externals waiting for review" className="mt-3 space-y-2" data-review-externals>
          {externals.map((external) => {
            const pending: Pending = { entry: { key: external.key }, id: `x:${external.key}`, label: external.name };
            return (
              <li key={external.key} data-review-external={external.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 rounded-lg border border-border bg-background p-3">
                <ExternalEntry external={external} />
                {actions(pending, <GoingWith external={external.key} connections={connections} />)}
              </li>
            );
          })}
        </ul>
      )}
      {pendingConnections.length > 0 && (
        <ul aria-label="Connections waiting for review" className="mt-3 space-y-2" data-review-connections>
          {pendingConnections.map((connection) => {
            const { connectionId } = connection.connection;
            // Named without its mark: every entry here is unverified.
            const label = connectionSentence({ ...connection, connection: { ...connection.connection, unverified: undefined } });
            const pending: Pending = { entry: { connectionId }, id: `c:${connectionId}`, label };
            return (
              <li
                key={connectionId}
                data-review-connection={connectionId}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 rounded-lg border border-border bg-background p-3"
              >
                <div className="min-w-0 break-words text-sm">
                  <ConnectionWords workspace={workspaceId} connection={connection} memberNames={memberNames} />
                </div>
                {actions(pending, null)}
              </li>
            );
          })}
        </ul>
      )}
      {pendingHandOvers.length > 0 && (
        <ul aria-label="Hand-overs waiting for review" className="mt-3 space-y-2" data-review-hand-overs>
          {pendingHandOvers.map(({ handOver, from, to }) => {
            const id = `h:${from.projectId}/${from.featureId}>${to.projectId}/${to.featureId}`;
            const label = moveSentence({ from, to, unverified: true });
            const pending: Pending = { entry: { from: handOver.from, to: handOver.to }, id, label };
            return (
              <li
                key={id}
                data-review-hand-over
                className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 rounded-lg border border-border bg-background p-3"
              >
                <p className="min-w-0 break-words text-sm">
                  <span className="text-xs text-muted-foreground">Hand-over: </span>
                  {label}
                </p>
                {actions(pending, null)}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
