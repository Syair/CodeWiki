"use client";

import { useId, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentModelBadge } from "@/components/wiki/agent-model-control";
import { Link } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";
import { workspaceGenerationStatus } from "@/lib/wiki/map-generation/workspace-run-status";
import type { MapRunStep } from "@/lib/wiki/map-generation/map-run";
import { workspaceCheckoutNotice } from "@/lib/wiki/map-generation/workspace-checkout-notice";
import type { WorkspaceMapRunSnapshot, WorkspaceMemberRun } from "@/lib/wiki/map-generation/workspace-run";
import {
  workspaceMapRunClient,
  type WorkspaceMapRunStart,
} from "@/lib/wiki/map-generation/workspace-run-client";
import { featureMapUrl } from "@/lib/wiki/placement/reader-url";
import type { WorkspaceMemberStatus } from "@/lib/wiki/workspace/members";

const STEP: Record<MapRunStep, string> = {
  collecting: "Collecting evidence",
  proposing: "Waiting for the Agent's proposal",
  checking: "Checking the proposal",
  review: "Proposal ready",
};

const STATUS: Record<WorkspaceMemberRun["status"], string> = {
  queued: "Waiting its turn",
  unstarted: "Never started",
  running: "Generating",
  review: "Proposal ready",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Not generated",
};

/**
 * Feature map generation over a **Workspace**'s members (COD-271). One run
 * generates for each member picked, one after another, with the other
 * members' Features as context. Each member keeps its own Feature map, so
 * each proposal waits in its own project and is reviewed and approved there,
 * against that map: nothing is written from here.
 */
export function WorkspaceMapGeneration({
  workspaceId,
  members,
}: {
  workspaceId: string;
  members: (WorkspaceMemberStatus & { wikiUrl?: string | null })[];
}) {
  const ids = useId();
  const client = useMemo(() => workspaceMapRunClient(workspaceId), [workspaceId]);
  const { agents, selection, canRun, unavailableReason } = useAgents({ profile: "planning" });
  const process = useProcessRun<WorkspaceMapRunSnapshot, WorkspaceMapRunStart>({
    client,
    label: "Workspace Feature map generation run",
    // The last run stays on screen: its proposals still wait in their projects.
    attach: () => true,
    matches: (run) => run.workspaceId === workspaceId,
  });
  // A member that cannot be read is left out by default; picking it anyway shows why.
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () => new Set(members.filter((member) => !member.gap).map((member) => member.identity)),
  );
  const snapshot = process.snapshot;
  const status = snapshot && workspaceGenerationStatus(snapshot);
  const running = process.running;
  const notice = !running && canRun ? workspaceCheckoutNotice(selection.agentId) : undefined;

  const start = () =>
    void process.start({
      selection,
      members: members.filter((m) => picked.has(m.identity)).map((m) => m.identity),
    });

  return (
    <section aria-labelledby={`${ids}-title`} className="mt-10">
      <h2 id={`${ids}-title`} className="text-base font-semibold">
        Feature maps
      </h2>
      <p className="mt-1 max-w-2xl text-xs text-muted-foreground">
        Generate each member&rsquo;s own Feature map in one run, one member after another. Each
        member is told the others&rsquo; Features, so it proposes only its own. Every proposal waits
        in its own project, where you review and approve it: nothing is written from here.
      </p>

      <fieldset className="mt-3" disabled={running}>
        <legend className="sr-only">Members to generate for</legend>
        <ul className="flex flex-wrap gap-x-5 gap-y-1">
          {members.map((member) => (
            <li key={member.identity}>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={picked.has(member.identity)}
                  onChange={(event) => {
                    const next = new Set(picked);
                    if (event.target.checked) next.add(member.identity);
                    else next.delete(member.identity);
                    setPicked(next);
                  }}
                />
                {member.name}
              </label>
            </li>
          ))}
        </ul>
      </fieldset>

      {notice && (
        <p id={`${ids}-checkout`} className="mt-3 max-w-2xl text-sm text-amber-800 dark:text-amber-300">
          {notice}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          onClick={() => start()}
          disabled={!canRun || running || picked.size === 0}
          aria-describedby={notice ? `${ids}-checkout` : undefined}
        >
          {running ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
          {running ? "Generating…" : "Generate project Feature maps"}
        </Button>
        {running && (
          <Button variant="outline" onClick={() => void process.cancel()}>
            Cancel
          </Button>
        )}
        {agents === null ? (
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> Detecting the Planning Agent…
          </span>
        ) : canRun ? (
          <AgentModelBadge agents={agents} selection={selection} prefix="Planning" framed={false} />
        ) : (
          <span className="text-[11px] text-amber-700 dark:text-amber-400">{unavailableReason}</span>
        )}
        <Link href="/wiki/models" className="text-[11px] font-medium text-primary hover:underline">
          Configure Model Setup
        </Link>
      </div>

      {process.error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {process.error}
        </p>
      )}

      {snapshot && status && (
        <div className="mt-4">
          <p role="status" className="text-xs text-muted-foreground">
            {status.message} {snapshot.usage.calls} Agent call{snapshot.usage.calls === 1 ? "" : "s"} in all.
          </p>
          {snapshot.checkoutNotice && snapshot.checkoutNotice !== notice && (
            <p className="mt-2 max-w-2xl text-sm text-amber-800 dark:text-amber-300">{snapshot.checkoutNotice}</p>
          )}
          <ul aria-label="Feature map generation by member" className="mt-2 space-y-2">
            {status.members.map((member) => (
              <MemberRunRow
                key={member.identity}
                member={member}
                wikiUrl={members.find((card) => card.identity === member.identity)?.wikiUrl}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function MemberRunRow({ member, wikiUrl }: { member: WorkspaceMemberRun; wikiUrl?: string | null }) {
  const { projectId, checkout } = member;
  const review = projectId && checkout && wikiUrl === featureMapUrl(projectId, checkout) ? wikiUrl : null;

  return (
    <li className="rounded-lg border border-border p-3" data-member-status={member.status}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold">{member.name}</span>
        <span className="text-xs text-muted-foreground">
          {member.status === "running" && member.step ? STEP[member.step] : STATUS[member.status]}
        </span>
        {member.status === "running" && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
        {member.usage.calls > 0 && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {member.usage.calls} Agent call{member.usage.calls === 1 ? "" : "s"}
          </span>
        )}
      </div>

      {member.status === "review" && (
        <p className="mt-1 flex items-center gap-1.5 text-xs">
          <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          {member.addedFeatures ?? 0} Feature{member.addedFeatures === 1 ? "" : "s"} proposed.{" "}
          {review ? (
            <a href={review} className="font-medium text-primary hover:underline">
              Review the proposal in {member.name}
            </a>
          ) : (
            <span>Check the Project id and checkout in Projects before opening this proposal.</span>
          )}
        </p>
      )}

      {member.status === "failed" && (
        <p className="mt-1 flex items-start gap-1.5 text-xs text-red-800 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {member.failedStep ? `Failed while ${STEP[member.failedStep].toLowerCase()}. ` : ""}
            {member.error ?? ""} Its Feature map is not changed.
          </span>
        </p>
      )}

      {member.status === "skipped" && member.skip && (
        <div className="mt-1 space-y-2 text-xs">
          <p>{member.skip.message}</p>
          {/* A Project id is written into the member's own wiki, so it is set
              there, and a wiki with none has no address of its own to link to.
              Nothing here switches the default project for the reader (COD-301). */}
          {member.skip.kind === "no-project-id" && (
            <p className="text-muted-foreground" data-needs-project-id>
              {member.name} needs a Project id before its Feature map can be generated here. Set it from{" "}
              {member.name}&rsquo;s own wiki: switch to it with the project switcher in the header, then choose
              Create Project id there.
            </p>
          )}
        </div>
      )}
    </li>
  );
}
