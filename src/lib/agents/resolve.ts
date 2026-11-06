/**
 * Agent resolution: the seam every caller goes through to turn a catalog id
 * into an invokable {@link Agent}.
 */

import type { Agent } from "./agent";
import { createCliAgent } from "./cli-agent";
import { effortArgsFor, modelArgsFor, validateSelection } from "./catalog";
import { getProviderCredential } from "@/lib/credentials/store";
import { createDeepSeekAgent, type DeepSeekAgentSpec } from "./deepseek";
import { repositoryToolSet, type RepositoryToolSetId } from "./repository-tools";
import type { NativeRuntimePolicy } from "./runtime/policy";
import { detectAgents } from "./detect-cache";
import type { AgentStatus } from "./detect";
import { capacityLimitedAgent, configuredAgentCapacity } from "./capacity";
import { meteredAgent, type AgentCall } from "./metered";
import type { FailureOutcome } from "@/lib/outcome";

/**
 * Resolve a catalog id — or, with no id, the first available agent — to an
 * invokable {@link Agent}, or the reason it can't be: `unknown` (no such id),
 * `unavailable` (found but not configured), or `none-available` (no id given
 * and no configured Agent). This centralizes transport-specific construction,
 * including the "requested Agent, else first available" default used by routes.
 * Every caller classifies the neutral `reason` by
 * {@link agentResolutionOutcome}, so this stays decoupled from any one
 * transport's status codes. `agents` is injectable for tests.
 *
 * Optional model and effort selections are validated against the catalog here,
 * so invalid caller input never reaches spawn.
 */
export type ResolveAgentResult =
  | { ok: true; agent: Agent }
  | {
      ok: false;
      reason:
        | "unknown"
        | "unavailable"
        | "none-available"
        | "unknown-model"
        | "unknown-effort";
      message: string;
    };

/**
 * The bounds and observation every resolved Agent carries (COD-172).
 *
 * These used to be wrapper stacks the pipelines built for themselves —
 * `meteredAgent(capacityLimitedAgent(base, …), sink)` — which meant an Agent
 * obtained any other way (fresh generation, grouped generation, Page refresh,
 * expand, categorize, the consolidation judge) ran with no cap at all and
 * reported nothing. Composing here makes an unbounded Agent unreachable
 * through the normal resolution API.
 *
 * Repository access stays *off* this policy on purpose: ADR-0043 scopes it per
 * invocation, not per Agent, so it remains an explicit `invoke` argument.
 */
export type AgentPolicy = {
  /**
   * The capacity pool this Agent draws from. Every pipeline working on one
   * project passes the same key — that is what makes the configured cap global
   * across foreground planning, generation, refresh, and scout-ahead rather
   * than per-pipeline.
   */
  capacityKey: string;
  /** Cap override; defaults to {@link configuredAgentCapacity}. */
  capacityLimit?: number;
  /**
   * Where this Agent's invocations are reported. Supplied once, here, instead
   * of by each caller wrapping what it was handed. Metering is applied whether
   * or not a sink is given, so the shape of the returned Agent never depends
   * on whether anyone is listening.
   */
  onCall?: (call: AgentCall, agent: { id: string; model: string | null }) => void;
};

/** Capacity inside, metering outside — so a reported `durationMs` includes the
 *  time an invocation spent queued behind the cap, which is what a user waits. */
function bounded(agent: Agent, policy: AgentPolicy): Agent {
  return meteredAgent(
    capacityLimitedAgent(agent, {
      key: policy.capacityKey,
      limit: policy.capacityLimit ?? configuredAgentCapacity(),
    }),
    (call) => policy.onCall?.(call, { id: agent.id, model: agent.model }),
  );
}

export type ResolveAgentInput = {
  agentId?: string;
  model?: string;
  effort?: string;
  policy: AgentPolicy;
  /**
   * The repository tools a native API Agent declares (COD-211). Omitted, the
   * frozen baseline set. Ignored by CLI Agents, whose tools are their own.
   */
  repositoryTools?: RepositoryToolSetId;
  /**
   * Overrides of the native runtime's limits for this Agent, such as Ask
   * routing's one request per round (ADR-0069). Omitted, the frozen
   * defaults. Ignored by CLI Agents, which run their own loop.
   */
  runtimePolicy?: Partial<NativeRuntimePolicy>;
  /** Injectable for tests; omitted, detection runs (and is memoized). */
  detected?: AgentStatus[];
};

export async function resolveAgent(
  input: ResolveAgentInput,
): Promise<ResolveAgentResult> {
  const { agentId, model, effort, policy } = input;
  const agents = input.detected ?? (await detectAgents());
  const wrap = (result: ResolveAgentResult): ResolveAgentResult =>
    result.ok ? { ok: true, agent: bounded(result.agent, policy) } : result;
  if (agentId === undefined) {
    const first = agents.find((a) => a.available);
    if (!first) {
      return {
        ok: false,
        reason: "none-available",
        message: "No configured Agent is available",
      };
    }
    return wrap(await bind(first, model, effort, input.repositoryTools, input.runtimePolicy));
  }
  const status = agents.find((a) => a.id === agentId);
  if (!status) {
    return { ok: false, reason: "unknown", message: `Unknown agentId "${agentId}"` };
  }
  if (!status.available) {
    return {
      ok: false,
      reason: "unavailable",
      message:
        status.transport === "api" && status.api
          ? `Configure ${status.name} in Model Setup or set ${status.api.credentialEnv}`
          : `Agent "${status.id}" not on PATH`,
    };
  }
  return wrap(await bind(status, model, effort, input.repositoryTools, input.runtimePolicy));
}

/** The native-runtime Agent each API provider's model adapter drives (ADR-0066). */
const API_AGENTS: Record<
  NonNullable<AgentStatus["api"]>["provider"],
  (spec: DeepSeekAgentSpec) => Agent
> = {
  deepseek: createDeepSeekAgent,
};

/** Validate the requested model and effort against the allowlist, then wrap it. */
async function bind(
  status: AgentStatus,
  model?: string,
  effort?: string,
  repositoryTools?: RepositoryToolSetId,
  runtimePolicy?: Partial<NativeRuntimePolicy>,
): Promise<ResolveAgentResult> {
  if (status.transport === "api") {
    // An API Agent always runs a model: an unpinned one is the catalog's default.
    const selectedModel = model || status.api?.defaultModel;
    if (!selectedModel) {
      return {
        ok: false,
        reason: "unknown-model",
        message: `Unknown model "" for agent "${status.id}"`,
      };
    }
    const check = validateSelection(status, selectedModel, effort);
    if (!check.ok) return check;
    if (!status.api) {
      return { ok: false, reason: "unavailable", message: "API agent is not configured" };
    }
    const credential = await getProviderCredential(status.api.provider);
    if (!credential) {
      return {
        ok: false,
        reason: "unavailable",
        message: `Configure ${status.name} in Model Setup or set ${status.api.credentialEnv}`,
      };
    }
    return {
      ok: true,
      agent: API_AGENTS[status.api.provider]({
        apiKey: credential.apiKey,
        api: status.api,
        model: selectedModel,
        effort,
        ...(repositoryTools ? { repositoryTools: repositoryToolSet(repositoryTools) } : {}),
        ...(runtimePolicy ? { policy: runtimePolicy } : {}),
      }),
    };
  }

  const check = modelArgsFor(status, model);
  if (!check.ok) return { ok: false, reason: "unknown-model", message: check.message };
  const effortCheck = effortArgsFor(status, model, effort);
  if (!effortCheck.ok) {
    return { ok: false, reason: "unknown-effort", message: effortCheck.message };
  }
  return { ok: true, agent: createCliAgent(status, model, effort) };
}

/**
 * The outcome class of each resolution refusal, which every surface reports
 * it by (`@/lib/outcome`): an id no Agent has is `not-found`, a model or
 * effort the named Agent lacks is the caller's `bad-request`, and an Agent
 * that exists but cannot run here is a `conflict`. Exhaustive, so a new
 * reason fails the build here instead of falling into some surface's `else`.
 */
export function agentResolutionOutcome(
  reason: Extract<ResolveAgentResult, { ok: false }>["reason"],
): Extract<FailureOutcome, "not-found" | "bad-request" | "conflict"> {
  switch (reason) {
    case "unknown":
      return "not-found";
    case "unknown-model":
    case "unknown-effort":
      return "bad-request";
    case "unavailable":
    case "none-available":
      return "conflict";
    default: {
      const unhandled: never = reason;
      throw new Error(`Unclassified Agent resolution refusal: ${String(unhandled)}`);
    }
  }
}
