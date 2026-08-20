/** Agent decorator for Coverage campaign hard envelopes (COD-186).
 *
 * The decorator is intentionally independent from Planning lifecycle modules.
 * Every invocation reserves its call and deterministic token estimate under the
 * campaign lock before delegating, then settles the reservation with provider
 * usage or bounded prompt/output text estimation.
 */

import type {
  Agent,
  AgentInvokeOptions,
  AgentResult,
} from "@/lib/agents";
import {
  readCoverageCampaign,
  reserveCoverageCampaignCall,
  settleCoverageCampaignCall,
  type CoverageCampaignStopReason,
} from "./coverage-campaign-store";

/** Fixed output reservation keeps the pre-call estimate deterministic. */
export const COVERAGE_CAMPAIGN_OUTPUT_TOKEN_RESERVATION = 2_048;

export type CoverageCampaignLimitCode =
  | "not-active"
  | "call-limit"
  | "token-limit"
  | "time-limit";

export class CoverageCampaignLimitError extends Error {
  constructor(readonly code: CoverageCampaignLimitCode) {
    super(`Coverage campaign cannot invoke Agent: ${code}`);
    this.name = "CoverageCampaignLimitError";
  }
}

export function estimateCoverageCampaignTokens(prompt: string): number {
  return Math.max(
    1,
    Math.ceil(Buffer.byteLength(prompt, "utf8") / 4) + COVERAGE_CAMPAIGN_OUTPUT_TOKEN_RESERVATION,
  );
}

function actualTokens(prompt: string, result: AgentResult): number {
  if (result.usage) {
    return Math.max(1, result.usage.inputTokens + result.usage.outputTokens);
  }
  return Math.max(
    1,
    Math.ceil(
      (Buffer.byteLength(prompt, "utf8") + Buffer.byteLength(result.stdout, "utf8")) / 4,
    ),
  );
}

export type CoverageCampaignAgentOptions = {
  wikiDir: string;
  campaignId: string;
  now?: () => number;
  estimateTokens?: (prompt: string) => number;
  onLimit?: (reason: CoverageCampaignStopReason) => void | Promise<void>;
};

/** Wrap one Agent without changing its stream, cancellation, or attribution options. */
export function campaignLimitedAgent(
  agent: Agent,
  options: CoverageCampaignAgentOptions,
): Agent {
  const now = options.now ?? Date.now;
  const estimateTokens = options.estimateTokens ?? estimateCoverageCampaignTokens;
  return {
    ...agent,
    async invoke(prompt: string, invokeOptions: AgentInvokeOptions = {}) {
      const estimatedTokens = Math.max(1, Math.ceil(estimateTokens(prompt)));
      const reservation = await reserveCoverageCampaignCall({
        wikiDir: options.wikiDir,
        campaignId: options.campaignId,
        estimatedTokens,
        now: now(),
      });
      if (!reservation.ok) {
        if (
          reservation.reason === "call-limit" ||
          reservation.reason === "token-limit" ||
          reservation.reason === "time-limit"
        ) {
          await options.onLimit?.(reservation.reason);
        }
        throw new CoverageCampaignLimitError(reservation.reason);
      }

      const startedAt = now();
      let response: AgentResult | undefined;
      try {
        response = await agent.invoke(prompt, invokeOptions);
        return response;
      } finally {
        const finishedAt = now();
        try {
          const settlement = await settleCoverageCampaignCall({
            wikiDir: options.wikiDir,
            campaignId: options.campaignId,
            reservedTokens: reservation.reservedTokens,
            actualTokens: response ? actualTokens(prompt, response) : estimatedTokens,
            durationMs: Math.max(0, finishedAt - startedAt),
            now: finishedAt,
          });
          if (settlement.crossedLimit) await options.onLimit?.(settlement.crossedLimit);
        } catch {
          // A provider result must not be replaced by an operational telemetry
          // failure. The durable reservation remains visible for recovery.
        }
      }
    },
  };
}

/** Wrap only when this project has a live durable campaign. */
export async function activeCoverageCampaignAgent(
  agent: Agent,
  input: {
    cwd: string;
    wikiDir: string;
    now?: () => number;
    onLimit?: (reason: CoverageCampaignStopReason) => void | Promise<void>;
    /** Supervisor/lifecycle calls must fail closed if this identity is gone. */
    expectedCampaignId?: string;
  },
): Promise<Agent> {
  void input.cwd;
  const campaign = await readCoverageCampaign(input.wikiDir);
  if (input.expectedCampaignId) {
    // Return a wrapper even when the record is missing/stopped. Its reservation
    // is deliberately fail-closed instead of silently returning an unlimited
    // raw Agent during a Stop race.
    return campaignLimitedAgent(agent, {
      wikiDir: input.wikiDir,
      campaignId: input.expectedCampaignId,
      now: input.now,
      onLimit: input.onLimit,
    });
  }
  if (!campaign || campaign.status === "stopped") return agent;
  return campaignLimitedAgent(agent, {
    wikiDir: input.wikiDir,
    campaignId: campaign.id,
    now: input.now,
    onLimit: input.onLimit,
  });
}
