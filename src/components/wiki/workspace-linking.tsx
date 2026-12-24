"use client";

import { useId, useMemo, useState, useTransition } from "react";
import { CheckCircle2, Link2, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentPicker } from "@/components/wiki/agent-picker";
import { plural } from "@/components/wiki/feature-map/plural";
import { Link, useRouter } from "@/components/wiki/project-link";
import { useAgents } from "@/components/wiki/use-agents";
import { useProcessRun } from "@/components/wiki/use-process-run";
import type { AgentSelection } from "@/lib/agents/preferences";
import { isRunInFlight } from "@/lib/runs/run-model";
import { linkingRunClient } from "@/lib/wiki/relationship-discovery/linking-client";
// Types only: the run is held on the server.
import type { LinkingMemberProgress, LinkingSnapshot } from "@/lib/wiki/relationship-discovery/linking-run";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";

const STEP: Record<LinkingSnapshot["step"], string> = {
  inventory: "Reading each project's interfaces",
  joining: "Linking the projects",
  writing: "Checking the proposed links against the code",
  finished: "Done",
};

const MEMBER_STATUS: Record<LinkingMemberProgress["status"], string> = {
  waiting: "waiting",
  reading: "reading…",
  done: "read",
  skipped: "skipped",
  failed: "failed",
};

/**
 * **Workspace linking** on a Workspace Feature map. An Agent reads each
 * member's code for the routes, queues, tables and packages it shares with
 * the others, then links them; each link it proposes is checked against the
 * code and written unverified, so it waits in the review above for a person
 * to approve or reject. Nothing here approves anything.
 */
export function WorkspaceLinking({ workspaceId, state }: { workspaceId: string; state: WorkspaceMapState }) {
  const ids = useId();
  const router = useRouter();
  const [, startTransition] = useTransition();
  const client = useMemo(() => linkingRunClient(workspaceId), [workspaceId]);
  const process = useProcessRun<LinkingSnapshot, AgentSelection>({
    client,
    label: "Workspace linking run",
    followLatest: true,
    matches: (snapshot) => snapshot.workspaceId === workspaceId,
    attach: (snapshot) => isRunInFlight(snapshot.phase) || snapshot.result !== null,
    // What the run wrote is in the Workspace map now: read it again so the review lists it.
    onTerminal: () => startTransition(() => router.refresh()),
  });
  const { agents, selection: saved } = useAgents({ profile: "planning" });
  const [picked, setPicked] = useState<AgentSelection | null>(null);
  const available = agents?.filter((agent) => agent.available);
  const preferred = picked ?? saved;
  const selection = available?.some((agent) => agent.id === preferred.agentId)
    ? preferred
    : { agentId: available?.[0]?.id ?? "", model: "", effort: "" };
  const snapshot = process.snapshot;
  const unavailable = state.status === "ok" ? null : state.message;

  return (
    <section aria-labelledby={`${ids}-title`} className="mt-6 rounded-lg border border-border p-4">
      <h3 id={`${ids}-title`} className="flex items-center gap-2 text-sm font-semibold">
        <Link2 className="size-4 text-muted-foreground" aria-hidden="true" />
        Connect the projects with an Agent
      </h3>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">
        The Agent reads each project&rsquo;s code for the HTTP routes and requests, queues and topics, database tables and
        packages it shares with the others, then proposes the Connections between their Features. Each one is checked
        against the code and listed for your review; nothing is approved for you. It runs one Agent turn per project
        and one to link them, so model charges may apply.
      </p>
      {unavailable ? (
        <p className="mt-2 text-xs">{unavailable}</p>
      ) : (
        <fieldset disabled={process.running} className="mt-3 flex min-w-0 flex-wrap items-end gap-2 text-xs">
          <legend className="sr-only">Agent for linking</legend>
          {!available ? (
            <p>Checking for Agents…</p>
          ) : available.length === 0 ? (
            <p>
              No Agent is available.{" "}
              <Link href="/wiki/models" className="font-medium underline underline-offset-2">Open Model setup</Link>
            </p>
          ) : (
            <>
              <AgentPicker
                agents={available}
                agentId={selection.agentId}
                model={selection.model}
                effort={selection.effort}
                onSelect={(agentId) => {
                  if (agentId !== selection.agentId) setPicked({ agentId, model: "", effort: "" });
                }}
                onSelectModel={(model) => setPicked({ ...selection, model, effort: "" })}
                onSelectEffort={(effort) => setPicked({ ...selection, effort })}
              />
              <Button size="sm" onClick={() => void process.start(selection)}>
                {process.running ? (
                  <>
                    <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" /> Connecting…
                  </>
                ) : (
                  "Connect the projects"
                )}
              </Button>
            </>
          )}
        </fieldset>
      )}
      {snapshot && isRunInFlight(snapshot.phase) && (
        <Button size="sm" variant="ghost" className="mt-2" onClick={() => void process.cancel()}>
          Cancel
        </Button>
      )}
      {process.error && (
        <p role="alert" className="mt-2 flex items-start gap-1.5 text-xs text-destructive">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          {process.error}
        </p>
      )}
      {snapshot && <LinkingProgress snapshot={snapshot} />}
    </section>
  );
}

function LinkingProgress({ snapshot }: { snapshot: LinkingSnapshot }) {
  const working = isRunInFlight(snapshot.phase);
  const { result } = snapshot;
  return (
    <div className="mt-3 space-y-2 text-xs" aria-live="polite">
      {working && <p className="font-medium">{STEP[snapshot.step]}</p>}
      {snapshot.members.length > 0 && (
        <ul className="space-y-0.5">
          {snapshot.members.map((member, index) => (
            <li key={index} className="flex flex-wrap gap-x-2">
              <span className="font-medium">{member.name}</span>
              <span className="text-muted-foreground">
                {MEMBER_STATUS[member.status]}
                {member.status === "done" && `, ${plural(member.interfaces, "interface")}`}
              </span>
              {member.reason && <span className="text-muted-foreground">({member.reason})</span>}
            </li>
          ))}
        </ul>
      )}
      {snapshot.phase === "error" && (
        <p role="alert" className="text-destructive">{snapshot.error ?? "Linking stopped with an error."}</p>
      )}
      {snapshot.phase === "cancelled" && <p>Cancelled. Nothing was written.</p>}
      {snapshot.phase === "complete" && result && (
        <div>
          <p className="flex items-center gap-1.5 font-medium">
            <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden="true" />
            {result.connections === 0
              ? "No new Connection was found."
              : `${plural(result.connections, "Connection")} and ${plural(result.externals, "External")} wait for your review above.`}
          </p>
          {result.skipped.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer">
                {plural(result.skipped.length, "proposed link")} did not pass the checks
              </summary>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {result.skipped.map((skip, index) => (
                  <li key={index}>
                    <span className="font-medium">{skip.label}</span>: {skip.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className="mt-1 text-muted-foreground">
            {plural(snapshot.usage.calls, "Agent turn")}
          </p>
        </div>
      )}
    </div>
  );
}
