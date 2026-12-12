import { isRunInFlight } from "@/lib/runs/run-model";
import type { WorkspaceMapRunSnapshot, WorkspaceMemberRun } from "./workspace-run";

/** Also normalize snapshots retained by an older server during a reload. */
export function settledMembers({ members, phase, error }: WorkspaceMapRunSnapshot): WorkspaceMemberRun[] {
  if (isRunInFlight(phase)) return members;
  return members.map((member) => {
    if (member.status !== "queued" && member.status !== "running") return member;
    if (phase === "cancelled") return { ...member, status: "cancelled" };
    if (member.status === "queued") return { ...member, status: "unstarted" };
    return { ...member, status: "failed", failedStep: member.step, error: member.error ?? error ?? null };
  });
}

export function workspaceGenerationStatus(snapshot: WorkspaceMapRunSnapshot) {
  const members = settledMembers(snapshot);
  const running = isRunInFlight(snapshot.phase);
  const hasFailures = members.some(({ status }) => status === "failed" || status === "unstarted");
  let message = "The last Feature map generation has finished.";
  if (running) message = "Feature maps are being generated, one member at a time.";
  else if (snapshot.phase === "cancelled") message = "The last Feature map generation was cancelled.";
  else if (snapshot.phase === "error") message = `Feature map generation failed. ${snapshot.error ?? ""}`.trim();
  else if (hasFailures) message = members.some(({ status }) => status === "review")
    ? "Feature map generation finished with failures. Completed proposals are available for review."
    : "Feature map generation failed. No proposals are ready for review.";
  return { running, message, members };
}
