/**
 * Framework-agnostic Agent discovery and resolution. CLI Agents are detected
 * on PATH; API Agents are enabled by server-side environment or machine-local
 * credentials. Importing this module performs no scan or environment mutation.
 */

import type { AgentStatus } from "./detect";

export {
  AGENTS,
  effortArgsFor,
  modelArgsFor,
  type AgentCatalogEntry,
  type AgentEffortConfig,
  type AgentEffortId,
  type AgentEffortOption,
  type AgentModelConfig,
  type AgentModelDiscovery,
  type AgentModelOption,
} from "./catalog";
export { invokeAgent, type InvokeOptions } from "./invoke";
export {
  collectAgentOutput,
  AgentOutputLimitError,
  type CollectOptions,
  type CollectResult,
} from "./collect";
export {
  agentFailureDetail,
  isTransientAgentFailure,
  sleepUnlessAborted,
  transientAgentCause,
  AGENT_FAILURE_DETAIL_CHARS,
  TRANSIENT_RETRY_DELAY_MS,
} from "./failure";
export {
  type Agent,
  type AgentAttribution,
  type AgentInvocationTelemetry,
  type AgentInvokeOptions,
  type AgentResult,
  type AgentTerminalReason,
  type AgentToolDefinition,
  type AgentToolObservation,
  type AgentToolOutcome,
  type AgentToolset,
  type AgentTraceEvent,
  type AgentTransientCause,
  type AgentUsage,
  type FakeResponse,
  type FakeAgentSpec,
  type FakeAgent,
  type FakeAgentCall,
  type RepositoryAccessPolicy,
  agentIdentity,
  createCliAgent,
  createFakeAgent,
  repositoryAccessPreamble,
} from "./agent";
export { type AgentStatus };
export { meteredAgent, type AgentCall } from "./metered";
export { createDeepSeekAgent, createDeepSeekModel, type DeepSeekAgentSpec } from "./deepseek";
export type {
  ModelAdapter,
  ModelFinish,
  ModelTurnOutcome,
  ModelTurnRequest,
  RuntimeMessage,
  RuntimeToolCall,
  RuntimeToolExecutor,
} from "./runtime/contract";
export {
  createNativeAgent,
  runtimePolicyOf,
  type NativeAgent,
  type NativeAgentSpec,
} from "./runtime/native-agent";
export {
  DEFAULT_RUNTIME_POLICY,
  resolveRuntimePolicy,
  type NativeRuntimePolicy,
} from "./runtime/policy";
export {
  getDeepSeekCredentialStatus,
  saveDeepSeekCredential,
  removeStoredDeepSeekCredential,
  type DeepSeekCredentialSource,
  type DeepSeekCredentialStatus,
} from "./credentials";

export {
  detectAgents,
  rescan,
  invalidateAgentCache,
} from "./detect-cache";
export { resolveAgent, type ResolveAgentInput, type ResolveAgentResult } from "./resolve";
