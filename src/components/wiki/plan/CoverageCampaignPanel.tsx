"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Agent } from "../use-agents";

export type CoverageCampaignView = {
  id: string;
  status: "running" | "waiting-review" | "stopped";
  stopReason: string | null;
  agentId: string;
  model: string | null;
  effort: string | null;
  envelope: CampaignCounters;
  consumed: CampaignCounters;
  reserved: CampaignCounters;
  remaining: CampaignCounters;
  batchesRun: number;
  createdAt: string;
  updatedAt: string;
  stoppedAt: string | null;
};

type CampaignCounters = {
  agentCalls: number;
  estimatedTokens: number;
  elapsedMs: number;
};

type CampaignResponse = { campaign: CoverageCampaignView | null };

function minutes(milliseconds: number): string {
  return (milliseconds / 60_000).toFixed(1);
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
  if (
    !payload ||
    typeof payload !== "object" ||
    !("campaign" in payload)
  ) {
    throw new Error("Couldn’t load the Coverage campaign.");
  }
  return payload as CampaignResponse;
}

/** Compact durable Coverage campaign controls, independent of outline phase. */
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
  const [loading, setLoading] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentCalls, setAgentCalls] = useState("8");
  const [estimatedTokens, setEstimatedTokens] = useState("10000");
  const [elapsedMinutes, setElapsedMinutes] = useState("30");
  const requestRef = useRef(false);

  const fetchCampaign = useCallback(async () => {
    if (requestRef.current) return;
    requestRef.current = true;
    try {
      const response = await fetch("/api/outline/campaign", { cache: "no-store" });
      const payload = await readCampaignResponse(response);
      setCampaign(payload.campaign);
      setError(null);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t load the Coverage campaign.");
    } finally {
      requestRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void fetchCampaign(), 0);
    return () => clearTimeout(timer);
  }, [fetchCampaign]);

  useEffect(() => {
    if (!campaign || campaign.status === "stopped") return;
    const timer = setInterval(() => void fetchCampaign(), 1000);
    return () => clearInterval(timer);
  }, [campaign, fetchCampaign]);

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
        }),
      });
      const payload = await readCampaignResponse(response);
      setCampaign(payload.campaign);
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
      const payload = await readCampaignResponse(response);
      setCampaign(payload.campaign);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : "Couldn’t stop the Coverage campaign.");
    } finally {
      setStopping(false);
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
            <CampaignMetric label="Calls consumed / remaining" value={`${campaign.consumed.agentCalls} / ${campaign.remaining.agentCalls}`} />
            <CampaignMetric label="Tokens consumed / remaining" value={`${campaign.consumed.estimatedTokens} / ${campaign.remaining.estimatedTokens}`} />
            <CampaignMetric label="Minutes consumed / remaining" value={`${minutes(campaign.consumed.elapsedMs)} / ${minutes(campaign.remaining.elapsedMs)}`} />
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
            <CampaignInput label="Agent calls" value={agentCalls} onChange={setAgentCalls} />
            <CampaignInput label="Estimated tokens" value={estimatedTokens} onChange={setEstimatedTokens} />
            <CampaignInput label="Elapsed minutes" value={elapsedMinutes} onChange={setElapsedMinutes} />
            <button
              type="button"
              onClick={() => void launch()}
              disabled={!agent || launching}
              className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {launching ? "Starting…" : "Start Coverage campaign"}
            </button>
          </div>
        )}
      </div>
    </section>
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
