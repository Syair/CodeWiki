/**
 * The provider-neutral contract between CodeWiki's native Agent runtime and a
 * model adapter (COD-206).
 *
 * The runtime owns everything that is a CodeWiki decision: the conversation
 * state, which tools are declared, tool dispatch, round and retry budgets,
 * when to stop, and the trace. A model adapter owns only what is a provider
 * fact: authentication, the wire format, and classifying one HTTP exchange.
 * Nothing provider-shaped crosses this boundary except as `providerState`,
 * which the runtime stores and hands back without looking inside.
 *
 * So a later experiment changes one runtime policy without touching an
 * adapter, and a second provider reuses the runtime unchanged.
 */

import type {
  AgentTerminalReason,
  AgentToolDefinition,
  AgentTransientCause,
  AgentUsage,
} from "../agent";

/** One tool call as the model asked for it. */
export type RuntimeToolCall = {
  id: string;
  name: string;
  /** The model's raw JSON argument text; the tool parses it. */
  arguments: string;
};

/** The conversation, in the runtime's own terms. */
export type RuntimeMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      toolCalls: RuntimeToolCall[];
      /**
       * Whatever the adapter needs to replay this turn faithfully, such as a
       * reasoning trace a provider requires back verbatim. Opaque to the runtime.
       */
      providerState?: unknown;
    }
  | { role: "tool"; callId: string; content: string };

export type ModelTurnRequest = {
  messages: readonly RuntimeMessage[];
  /** Null declares no tools at all, which is different from an empty list. */
  tools: readonly AgentToolDefinition[] | null;
  /** `none` keeps the tools declared but forbids calling them this turn. */
  toolChoice: "auto" | "none";
  maxOutputTokens: number;
  /** Opt-in wire response cap before parsing a provider body. */
  maxResponseBytes?: number;
  signal?: AbortSignal;
};

/** Why the model stopped producing this turn, in provider-neutral words. */
export type ModelFinish = "stop" | "tool-calls" | "length" | "content-filter" | "other";

/**
 * The outcome of one request to the provider. Exactly one request: retrying
 * is the runtime's policy, not the adapter's.
 */
export type ModelTurnOutcome =
  | {
      kind: "response";
      content: string | null;
      /**
       * The calls in the order the model made them. A call the provider
       * returned in an unusable shape is `null` at its position, so the
       * runtime can fail on it exactly where it occurs.
       */
      toolCalls: (RuntimeToolCall | null)[];
      finish: ModelFinish;
      usage?: AgentUsage;
      providerState?: unknown;
    }
  /** One more identical request may succeed. `message` is shown if none does. */
  | { kind: "transient"; cause: AgentTransientCause; message: string; usage?: AgentUsage }
  /**
   * Final. `message` is curated text, never raw provider prose beyond a
   * bounded detail. `responded` marks a failure the provider answered in a
   * readable body (as opposed to an HTTP status), which the trace records as
   * a round.
   */
  | {
      kind: "failure";
      reason: AgentTerminalReason;
      message: string;
      usage?: AgentUsage;
      responded?: boolean;
    }
  | { kind: "cancelled" };

export type ModelAdapter = {
  /** The provider's display name, used in the runtime's own failure text. */
  readonly label: string;
  readonly model: string;
  /** Serialize exactly the body that turn sends, without I/O or credentials. */
  serializeRequest?(request: ModelTurnRequest): string;
  turn(request: ModelTurnRequest, serializedRequest?: string): Promise<ModelTurnOutcome>;
};

/** Executes one tool call and returns the text relayed to the model. */
export type RuntimeToolExecutor = {
  execute(name: string, rawArguments: string): Promise<string>;
};
