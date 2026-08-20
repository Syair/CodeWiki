"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Agent } from "../use-agents";
import type { CandidateReference } from "@/lib/wiki/outline-schema";
import type { ProposalEvidence } from "@/lib/wiki/proposal-evidence";

export type CoverageCampaignView = {
  id: string;
  status: "running" | "waiting-review" | "stopped";
  stopReason: string | null;
  agentId: string;
  model: string | null;
  effort: string | null;
  envelope: CampaignCounters;
  queueStock: number;
  consumed: CampaignCounters;
  reserved: CampaignCounters;
  remaining: CampaignCounters;
  batchesRun: number;
  staleRequeued?: number;
  createdAt: string;
  updatedAt: string;
  stoppedAt: string | null;
};

export type CoverageCampaignQueueItem = {
  id: string;
  title: string;
  type: string;
  status: "ready" | "approved" | "generating";
  reviewHash: string;
  purpose: string;
  topic: string;
  candidateReferences: CandidateReference[];
  areaFiles: string[];
  targetFiles: string[];
  sourceSliceIds: string[];
  evidence: ProposalEvidence;
  createdAt: string;
  updatedAt: string;
};

export type CoverageCampaignQueue = {
  items: CoverageCampaignQueueItem[];
  counts: { ready: number; approved: number; generating: number };
  staleRequeued: number;
};

type CampaignCounters = {
  agentCalls: number;
  estimatedTokens: number;
  elapsedMs: number;
};

export type CoverageCampaignResumePreview = {
  campaignId: string;
  stopReason: string;
  remaining: CampaignCounters;
  coverage: { totals: Record<string, number>; gapCount: number };
  queue: { ready: number; approved: number; generating: number };
  demotedApprovalCount: number;
  resumeToken: string;
};

type CampaignResponse = {
  campaign: CoverageCampaignView | null;
  queue?: CoverageCampaignQueue;
  preview?: CoverageCampaignResumePreview;
  resumeToken?: string;
};

const emptyQueue: CoverageCampaignQueue = {
  items: [],
  counts: { ready: 0, approved: 0, generating: 0 },
  staleRequeued: 0,
};

function minutes(milliseconds: number): string {
  return (milliseconds / 60_000).toFixed(1);
}

function canResumeCampaign(campaign: CoverageCampaignView | null): boolean {
  return Boolean(
    campaign &&
      campaign.status === "stopped" &&
      (campaign.stopReason === "application-restarted" ||
        campaign.stopReason === "rate-limited" ||
        campaign.stopReason === "cancelled") &&
      campaign.remaining.agentCalls > 0 &&
      campaign.remaining.estimatedTokens > 0 &&
      campaign.remaining.elapsedMs > 0,
  );
}

async function readCampaignResponse(response: Response): Promise<CampaignResponse> {
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      typeof payload === "object" &&
      payload !== null &&
      "error" in payload &&
      typeof payload.error === "string"
        ? payload.error
        : "Couldn’t load the Coverage campaign.";
    throw new Error(message);
  }
  if (!payload || typeof payload !== "object" || !("campaign" in payload)) {
    throw new Error("Couldn’t load the Coverage campaign.");
  }
  return payload as CampaignResponse;
}

/** Compact durable Coverage campaign controls and its live proposal queue. */
export function CoverageCampaignPanel({
  agent,
  model,
  effort,
}: {
  agent: Agent | null;
  model: string;
  effort: string;
}) {
  const [campaign, setCampaign] = useState<CoverageCampaignView | null>(null);
  const [queue, setQueue] = useState<CoverageCampaignQueue>(emptyQueue);
  const [loading, setLoading] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionId, setActionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agentCalls, setAgentCalls] = useState("8");
  const [estimatedTokens, setEstimatedTokens] = useState("10000");
  const [elapsedMinutes, setElapsedMinutes] = useState("30");
  const [queueStock, setQueueStock] = useState("16");
  const [resumePreview, setResumePreview] = useState<CoverageCampaignResumePreview | null>(null);
  const [resumeToken, setResumeToken] = useState<string | null>(null);
  const [preparingResume, setPreparingResume] = useState(false);
  const [confirmingResume, setConfirmingResume] = useState(false);
  const [declineReasons, setDeclineReasons] = useState<Record<string, "duplicate" | "defer" | "not-useful">>({});
  const [matchedPages, setMatchedPages] = useState<Record<string, string>>({});
  const requestRef = useRef(false);

  const fetchQueue = useCallback(async () => {
    if (requestRef.current) return;
    requestRef.current = true;
    try {
      const response = await fetch("/api/outline/campaign/queue", { cache: "no-store" });
      const payload = await readCampaignResponse(response);
      setCampaign(payload.campaign);
      if (!canResumeCampaign(payload.campaign)) {
        setResumePreview(null);
        setResumeToken(null);
      }
      setQueue(payload.queue ?? emptyQueue);
      setError(null);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t load the Coverage campaign.");
    } finally {
      requestRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void fetchQueue(), 0);
    return () => clearTimeout(timer);
  }, [fetchQueue]);

  useEffect(() => {
    if (!campaign || campaign.status === "stopped") return;
    const timer = setInterval(() => void fetchQueue(), 1000);
    return () => clearInterval(timer);
  }, [campaign, fetchQueue]);

  const launch = async () => {
    if (!agent) return;
    setLaunching(true);
    setError(null);
    try {
      const response = await fetch("/api/outline/campaign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId: agent.id,
          model: model || undefined,
          effort: effort || undefined,
          agentCalls: Number(agentCalls),
          estimatedTokens: Number(estimatedTokens),
          elapsedMinutes: Number(elapsedMinutes),
          queueStock: Number(queueStock),
        }),
      });
      await readCampaignResponse(response);
      await fetchQueue();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t start the Coverage campaign.");
    } finally {
      setLaunching(false);
    }
  };

  const stop = async () => {
    setStopping(true);
    setError(null);
    try {
      const response = await fetch("/api/outline/campaign", { method: "DELETE" });
      await readCampaignResponse(response);
      await fetchQueue();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t stop the Coverage campaign.");
    } finally {
      setStopping(false);
    }
  };

  const prepareResume = async () => {
    if (!campaign || !canResumeCampaign(campaign)) return;
    setPreparingResume(true);
    setError(null);
    try {
      const response = await fetch("/api/outline/campaign", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "prepare-resume", campaignId: campaign.id }),
      });
      const payload = await readCampaignResponse(response);
      if (!payload.preview || !payload.resumeToken) throw new Error("Couldn’t prepare campaign Resume.");
      setCampaign(payload.campaign);
      setResumePreview(payload.preview);
      setResumeToken(payload.resumeToken);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t prepare campaign Resume.");
    } finally {
      setPreparingResume(false);
    }
  };

  const cancelResume = () => {
    setResumePreview(null);
    setResumeToken(null);
  };

  const confirmResume = async () => {
    if (!campaign || !resumeToken || !resumePreview) return;
    setConfirmingResume(true);
    setError(null);
    try {
      const response = await fetch("/api/outline/campaign", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "confirm-resume", campaignId: campaign.id, resumeToken }),
      });
      const payload = await readCampaignResponse(response);
      setResumePreview(null);
      setResumeToken(null);
      setCampaign(payload.campaign);
      await fetchQueue();
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t resume the Coverage campaign.");
    } finally {
      setConfirmingResume(false);
    }
  };
  const queueAction = async (
    item: CoverageCampaignQueueItem,
    op: "approve" | "decline",
  ) => {
    if (!campaign) return;
    const reason = declineReasons[item.id] ?? "defer";
    if (op === "decline" && reason === "duplicate" && !matchedPages[item.id]?.trim()) {
      setError("Already covered requires an existing Page ID.");
      return;
    }
    setActionId(item.id);
    setError(null);
    try {
      const response = await fetch("/api/outline/campaign/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          op,
          campaignId: campaign.id,
          proposalId: item.id,
          reviewHash: item.reviewHash,
          ...(op === "decline"
            ? { reason, ...(reason === "duplicate" ? { matchedPageId: matchedPages[item.id].trim() } : {}) }
            : {}),
        }),
      });
      const payload = await readCampaignResponse(response);
      setCampaign(payload.campaign);
      if (!canResumeCampaign(payload.campaign)) {
        setResumePreview(null);
        setResumeToken(null);
      }
      setQueue(payload.queue ?? emptyQueue);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t update the campaign proposal.");
    } finally {
      setActionId(null);
    }
  };

  return (
    <section
      aria-label="Coverage campaign"
      className="border-b border-border bg-muted/10 px-6 py-3 text-xs"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold text-foreground">Coverage campaign</h2>
            <p className="text-muted-foreground">
              Bounded gated Planning batches; every proposal still requires review.
            </p>
          </div>
          {campaign && (
            <span className="rounded-full border border-border px-2 py-1 font-medium capitalize">
              {campaign.status}
            </span>
          )}
        </div>

        {loading && !campaign && (
          <p role="status" className="text-muted-foreground">Checking campaign state…</p>
        )}

        {error && (
          <p role="alert" className="rounded border border-red-200 bg-red-50 px-3 py-2 text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
            {error}
          </p>
        )}

        {campaign && campaign.status !== "stopped" ? (
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
            <CampaignMetric label="Batches" value={campaign.batchesRun} />
            <CampaignMetric label="Ready stock / target" value={`${queue.counts.ready} / ${campaign.queueStock}`} />
            <CampaignMetric label="Calls consumed / remaining" value={`${campaign.consumed.agentCalls} / ${campaign.remaining.agentCalls}`} />
            <CampaignMetric label="Tokens consumed / remaining" value={`${campaign.consumed.estimatedTokens} / ${campaign.remaining.estimatedTokens}`} />
            <CampaignMetric label="Minutes consumed / remaining" value={`${minutes(campaign.consumed.elapsedMs)} / ${minutes(campaign.remaining.elapsedMs)}`} />
            <CampaignMetric label="Stale requeued" value={campaign.staleRequeued ?? 0} />
            <button
              type="button"
              onClick={() => void stop()}
              disabled={stopping}
              className="ml-auto rounded-md border border-red-300 px-3 py-1.5 font-medium text-red-800 hover:bg-red-50 disabled:opacity-50 dark:border-red-800 dark:text-red-200 dark:hover:bg-red-950/40"
            >
              {stopping ? "Stopping…" : "Stop campaign"}
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            {campaign?.stopReason && (
              <p className="w-full text-muted-foreground">
                Previous campaign stopped: <code>{campaign.stopReason}</code>.
              </p>
            )}
            {campaign && canResumeCampaign(campaign) ? (
              resumePreview ? (
                <div className="w-full rounded-md border border-border bg-background/60 p-3" aria-label="Resume preview">
                  <div className="font-medium text-foreground">Resume preview</div>
                  <div className="mt-1 flex flex-wrap gap-x-5 gap-y-1 text-muted-foreground">
                    <span>Remaining calls: {resumePreview.remaining.agentCalls}</span>
                    <span>Remaining tokens: {resumePreview.remaining.estimatedTokens}</span>
                    <span>Remaining minutes: {minutes(resumePreview.remaining.elapsedMs)}</span>
                    <span>Coverage files: {resumePreview.coverage.totals.files ?? 0}</span>
                    <span>Coverage documented: {resumePreview.coverage.totals.documented ?? 0}</span>
                    <span>Coverage mapped: {resumePreview.coverage.totals.mapped ?? 0}</span>
                    <span>Coverage unmapped: {resumePreview.coverage.totals.unmapped ?? 0}</span>
                    <span>Coverage gaps: {resumePreview.coverage.gapCount}</span>
                    <span>Ready: {resumePreview.queue.ready}</span>
                    <span>Approved: {resumePreview.queue.approved}</span>
                    <span>Generating: {resumePreview.queue.generating}</span>
                    <span>Demoted approvals: {resumePreview.demotedApprovalCount}</span>
                  </div>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={() => void confirmResume()}
                      disabled={confirmingResume}
                      className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                    >
                      {confirmingResume ? "Resuming…" : "Confirm Resume"}
                    </button>
                    <button
                      type="button"
                      onClick={cancelResume}
                      disabled={confirmingResume}
                      className="rounded-md border border-border px-3 py-2 font-medium hover:bg-muted disabled:opacity-50"
                    >
                      Cancel Resume
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void prepareResume()}
                  disabled={preparingResume}
                  className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {preparingResume ? "Preparing Resume…" : "Resume campaign"}
                </button>
              )
            ) : (
              <>
                <CampaignInput label="Agent calls" value={agentCalls} onChange={setAgentCalls} />
                <CampaignInput label="Estimated tokens" value={estimatedTokens} onChange={setEstimatedTokens} />
                <CampaignInput label="Elapsed minutes" value={elapsedMinutes} onChange={setElapsedMinutes} />
                <CampaignInput label="Queue stock" value={queueStock} onChange={setQueueStock} />
                <button
                  type="button"
                  onClick={() => void launch()}
                  disabled={!agent || launching}
                  className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {launching ? "Starting…" : "Start Coverage campaign"}
                </button>
              </>
            )}
          </div>
        )}
        {(campaign && campaign.status !== "stopped" || queue.items.length > 0) && (
          <CampaignQueue
            queue={queue}
            interactive={Boolean(campaign && campaign.status !== "stopped")}
            actionId={actionId}
            declineReasons={declineReasons}
            matchedPages={matchedPages}
            onReason={(id, reason) => setDeclineReasons((current) => ({ ...current, [id]: reason }))}
            onMatchedPage={(id, value) => setMatchedPages((current) => ({ ...current, [id]: value }))}
            onApprove={(item) => void queueAction(item, "approve")}
            onDecline={(item) => void queueAction(item, "decline")}
          />
        )}
      </div>
    </section>
  );
}

function CampaignQueue({
  queue,
  interactive,
  actionId,
  declineReasons,
  matchedPages,
  onReason,
  onMatchedPage,
  onApprove,
  onDecline,
}: {
  queue: CoverageCampaignQueue;
  interactive: boolean;
  actionId: string | null;
  declineReasons: Record<string, "duplicate" | "defer" | "not-useful">;
  matchedPages: Record<string, string>;
  onReason: (id: string, reason: "duplicate" | "defer" | "not-useful") => void;
  onMatchedPage: (id: string, value: string) => void;
  onApprove: (item: CoverageCampaignQueueItem) => void;
  onDecline: (item: CoverageCampaignQueueItem) => void;
}) {
  return (
    <div role="region" aria-label="Campaign proposal queue" className="rounded-md border border-border bg-background/50 p-3">
      <div className="flex flex-wrap items-center gap-3 font-medium text-foreground">
        <span>Proposal queue</span>
        <span className="text-muted-foreground">Ready {queue.counts.ready}</span>
        <span className="text-muted-foreground">Approved {queue.counts.approved}</span>
        <span className="text-muted-foreground">Generating {queue.counts.generating}</span>
      </div>
      {queue.items.length === 0 ? (
        <p className="mt-2 text-muted-foreground">No campaign proposals are waiting.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {queue.items.map((item) => (
            <li key={item.id} className="rounded border border-border p-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">{item.title}</span>
                <span className="rounded border border-border px-1.5 py-0.5 capitalize">{item.status}</span>
                <code className="truncate text-muted-foreground" title={item.reviewHash}>{item.reviewHash}</code>
              </div>
              <div className="mt-1 text-muted-foreground">Purpose: {item.purpose}</div>
              <div className="text-muted-foreground">Topic: {item.topic}</div>
              <div className="text-muted-foreground">
                References: {item.candidateReferences.map((reference) => `${reference.kind}:${reference.path}`).join(", ") || "None"}
              </div>
              <div className="text-muted-foreground">Area files: {item.areaFiles.join(", ") || "None"}</div>
              <div className="text-muted-foreground">Targets: {item.targetFiles.join(", ") || "None"}</div>
              <div className="text-muted-foreground">Slices: {item.sourceSliceIds.join(", ") || "None"}</div>
              <div className="text-muted-foreground">Nearby Pages: {item.evidence.nearbyPageIds.join(", ") || "None"}</div>
              <div className="text-muted-foreground">
                Novelty: {item.evidence.noveltyMatches.map((match) => `${match.title} (${match.reason})`).join(", ") || "None"}
              </div>
              {interactive && item.status === "ready" && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onApprove(item)}
                    disabled={actionId === item.id}
                    className="rounded border border-primary px-2 py-1 font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
                  >Approve</button>
                  <select
                    aria-label={`Decline reason for ${item.title}`}
                    value={declineReasons[item.id] ?? "defer"}
                    onChange={(event) => onReason(item.id, event.target.value as "duplicate" | "defer" | "not-useful")}
                    className="rounded border border-border bg-background px-2 py-1"
                  >
                    <option value="defer">Defer</option>
                    <option value="not-useful">Not useful</option>
                    <option value="duplicate">Already covered</option>
                  </select>
                  {(declineReasons[item.id] ?? "defer") === "duplicate" && (
                    <input
                      aria-label={`Existing Page ID for ${item.title}`}
                      value={matchedPages[item.id] ?? ""}
                      onChange={(event) => onMatchedPage(item.id, event.target.value)}
                      placeholder="Existing Page ID"
                      className="w-36 rounded border border-border bg-background px-2 py-1"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => onDecline(item)}
                    disabled={actionId === item.id}
                    className="rounded border border-border px-2 py-1 text-muted-foreground hover:bg-muted disabled:opacity-50"
                  >Decline</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CampaignMetric({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <div className="font-semibold tabular-nums text-foreground">{value}</div>
      <div className="text-muted-foreground">{label}</div>
    </div>
  );
}

function CampaignInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="flex min-w-32 flex-col gap-1">
      <span className="text-muted-foreground">{label}</span>
      <input
        type="number"
        min={1}
        step={1}
        required
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
      />
    </label>
  );
}
