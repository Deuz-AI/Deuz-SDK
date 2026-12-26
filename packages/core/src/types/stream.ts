import type { Usage, FinishReason } from './usage';
import type { CompactionLayer } from './config';
import type { CallWarning } from './methods';
import type { ToolCallOutcome } from './tool';

/**
 * Canonical streaming delta. Open discriminated union — consumers should keep a
 * `default` case because Faz 1+ may add variants (additive). `fullStream`
 * yields these; `textStream` is the text-only convenience projection.
 */
export interface TextDeltaPart {
  type: 'text-delta';
  text: string;
  /**
   * The text block this delta belongs to (2.6.1 additive), set from the second
   * text block of a Claude reply on: a new `id` opens the next block. Plain text
   * is every block joined; a structured answer is the last one.
   */
  id?: string;
  /**
   * Provider round-trip data for the text this delta belongs to (2.3
   * additive), e.g. a Gemini `{ google: { thoughtSignature } }` on a plain
   * text part. Echoed back on the next turn; never display content.
   */
  providerMetadata?: Record<string, unknown>;
}

export interface ReasoningDeltaPart {
  type: 'reasoning-delta';
  text: string;
  signature?: string;
  /** True when `text` is an opaque encrypted reasoning payload (OpenAI Responses) — not display text. */
  encrypted?: boolean;
  /**
   * The reasoning block this delta belongs to (2.3 additive), unique within
   * one model response. Deltas with the same `id` build one block; a new `id`
   * opens the next one, so consecutive blocks are never merged. Absent: the
   * delta extends the current block (the 2.2 behaviour).
   */
  id?: string;
  /**
   * True when `text` is the opaque `data` of a provider-redacted block
   * (Anthropic `redacted_thinking`, 2.3 additive) — not display text.
   */
  redacted?: boolean;
  /**
   * The provider family that produced the block (2.3 additive), recorded on the
   * canonical part as `ReasoningPart.source`: `'anthropic'`, `'openai'`,
   * `'google'`, or the Chat Completions host's provider id.
   */
  source?: string;
}

export interface ToolCallDeltaPart {
  type: 'tool-call-delta';
  id: string;
  name?: string;
  /** Raw argument JSON fragment — accumulate as string, parse once at block end. */
  argsTextDelta: string;
  /** Provider round-trip data (e.g. Gemini thought_signature) to echo back. */
  providerMetadata?: Record<string, unknown>;
}

export interface SourcePart {
  type: 'source';
  id: string;
  url?: string;
  title?: string;
}

export interface FinishStreamPart {
  type: 'finish';
  usage: Usage;
  finishReason: FinishReason;
  /**
   * Provider-specific finish detail, e.g. `{ anthropic: { stop_details } }`, an
   * OpenAI refusal `{ openai: { refusal } }`, or Gemini's own finish reason
   * `{ google: { finishReason } }` (2.3). Additive, optional.
   */
  providerMetadata?: Record<string, unknown>;
}

export interface ErrorStreamPart {
  type: 'error';
  error: unknown;
}

// --- Agentic loop parts (Faz 2; additive to the open union) ---

export interface StepStartPart {
  type: 'step-start';
  stepIndex: number;
}

export interface StepFinishPart {
  type: 'step-finish';
  stepIndex: number;
  finishReason: FinishReason;
  usage: Usage;
  /**
   * The step's provider finish detail, exactly as on {@link FinishStreamPart}
   * (e.g. `{ anthropic: { stop_details } }` on a refusal). 2.3 additive.
   */
  providerMetadata?: Record<string, unknown>;
}

/** Final, parsed tool call (emitted after `tool-call-delta` fragments complete). */
export interface ToolCallPart {
  type: 'tool-call';
  toolCallId: string;
  toolName: string;
  input: unknown;
  /**
   * The call's provider round-trip data (2.3 additive): its `tool_use` part's
   * `providerMetadata`, e.g. Gemini's `{ google: { thoughtSignature } }`, which
   * the next request must echo back. A chat client keeps it so the `tool_use`
   * it sends back is the one the provider produced. Never display content.
   */
  providerMetadata?: Record<string, unknown>;
}

/** Result of executing a `tool-call`, emitted after server-side execution. */
export interface ToolResultStreamPart {
  type: 'tool-result';
  toolCallId: string;
  toolName: string;
  output: unknown;
  isError?: boolean;
  /** Why the call ended in an error (2.3, `ToolCallOutcome`); absent on success. */
  outcome?: ToolCallOutcome;
}

/**
 * A tool call that needs the user's approval before it may run (client-mode
 * approval: `needsApproval` triggered and no `approveToolCall` was provided).
 * The loop breaks after emitting these; resume with `approvalResponses`.
 */
export interface ToolApprovalRequestPart {
  type: 'tool-approval-request';
  /**
   * The request's identity-bound id (2.3: `toolCallId@<digest>`, see
   * `ToolApprovalRequest`). Echo it unchanged on the verdict.
   */
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  /**
   * Present when the pending call lives inside a suspended durable sub-agent
   * (1.5 additive): the sub-agent path it belongs to. Answer with the same
   * `approvalId` — the resume leg routes the verdict back down the tree.
   */
  agentPath?: string[];
  /** HMAC-signed approval token (1.7 additive, D4) — echo it back on the verdict. */
  token?: string;
}

/**
 * Automatic compaction ran before a step (1.4 additive): `layer` names what
 * ran, token counts are ESTIMATES (the loop's calibrated heuristic).
 */
export interface CompactionPart {
  type: 'compaction';
  layer: CompactionLayer;
  tokensBefore: number;
  tokensAfter: number;
  /**
   * What asked for this compaction (2.0 additive; absent = `'threshold'`, the
   * only trigger before 2.0): `'threshold'` — the estimated fill crossed the
   * policy's ratio; `'manual'` — an explicit `compactMessages` call;
   * `'overflow'` — the provider rejected the request as too long and the loop
   * force-compacted to recover.
   */
  trigger?: 'threshold' | 'manual' | 'overflow';
}

/**
 * A sub-agent (`agentTool`) part, forwarded live into the parent stream (1.4
 * additive). `agentPath` is the full path (`['researcher']`, `['researcher',
 * 'coder']`); `part` is the sub-agent's own canonical part. Single-wrapped —
 * a 2nd-level part rides `agentPath.length === 2`, never a nested `sub-agent`.
 */
export interface SubAgentPart {
  type: 'sub-agent';
  agentPath: string[];
  part: StreamPart;
}

/**
 * App-defined typed data part (1.7 additive): the server writes it via
 * `createDeuzStream(...).writeData(name, payload)` and the UI wire frames it
 * as `data-{name}` (optionally validated against a Standard Schema while
 * streaming — see `dataSchemas`).
 */
export interface DataPart {
  type: 'data';
  name: string;
  payload: unknown;
}

/**
 * Built-in RAG citation part (1.7 additive): provenance for retrieved chunks.
 * Build from retrieve/rerank hits with `citationsFromHits` (`./rag`).
 */
export interface CitationPart {
  type: 'citation';
  id: string;
  sourceId?: string;
  url?: string;
  title?: string;
  snippet?: string;
  /** `Chunk.index` of the cited chunk (stable across BM25 indexing and RRF fusion). */
  chunkIndex?: number;
  score?: number;
}

/**
 * Live cumulative USD cost (1.7 additive, D2): emitted after every step (and
 * on single-turn finish) whenever `deps.priceProvider` is injected. `costUsd`
 * is cumulative for the run (cross-leg on durable resumes); `deltaUsd` is this
 * step's increment; `cacheSavingsUsd` is what prompt-cache reads saved vs
 * full-price input tokens (needs `PriceProvider.cacheSavings`).
 */
export interface CostPart {
  type: 'cost';
  costUsd: number;
  deltaUsd?: number;
  cacheSavingsUsd?: number;
  stepIndex?: number;
}

/**
 * A `budget: { usd, tokens }` guardrail tripped (1.7 additive, D3). Emitted
 * right before the terminal `finish` part; `providerMetadata.deuz.stoppedBy`
 * carries the matching `budget.usd` / `budget.tokens` marker.
 */
export interface BudgetExceededPart {
  type: 'budget-exceeded';
  kind: 'usd' | 'tokens';
  limit: number;
  value: number;
}

/**
 * A `verifyStep` verdict (1.8 additive): emitted on the streaming loop at every
 * natural-completion verification. `willRetry` is true when the loop will
 * re-drive with `feedback` (bounded by `maxVerifyAttempts`).
 */
export interface VerifyPart {
  type: 'verify';
  stepIndex: number;
  attempt: number;
  ok: boolean;
  willRetry: boolean;
  feedback?: string;
}

/**
 * The false-finish guard rejected a natural completion (1.9 additive, N2):
 * `doneWhen` reported that the work is not actually done. ONE part per
 * REJECTION, always before the terminal `finish`. `willRetry` is true when the
 * loop re-drives with a "keep working" turn; the rejection that spends the last
 * of `falseFinishGuard` carries `willRetry: false`, and the run's `finish` then
 * reports `providerMetadata.deuz.stoppedBy = 'false-finish'`.
 *
 * Adding it to `StreamPart` is legal precisely because the union is documented
 * as OPEN (see the header of this file): consumers are required to keep a
 * `default` case, so a new member cannot break an exhaustive switch.
 */
export interface FalseFinishPart {
  type: 'false-finish';
  /** Index of the step whose completion was rejected. */
  stepIndex: number;
  /** Re-drives already spent when this rejection was raised (0 on the first). */
  attempt: number;
  /** True when the loop re-drives; false when the guard's budget is spent. */
  willRetry: boolean;
}

/** One task in a plan snapshot (structural — mirrors `Task` in `./plan`). */
export interface PlanTaskSnapshot {
  id: string;
  title: string;
  /** 'pending' | 'in_progress' | 'done' | 'failed' — kept loose for the wire. */
  status: string;
  notes?: string;
}

/**
 * A live plan snapshot (1.8 additive): an autonomous run pushes its `TaskList`
 * as it changes so a UI can render a to-do panel. Emit via `emitPlanUpdate`
 * (`@deuz-sdk/core/runtime`) from a tool's `ctx.emitPart`.
 */
export interface PlanUpdatePart {
  type: 'plan-update';
  goal?: string;
  tasks: PlanTaskSnapshot[];
}

/**
 * A live activity log line (1.8 additive): the "Computer" feed of what an
 * autonomous agent is doing (opened a page, ran code, wrote a file). Emit via
 * `emitActivity` (`@deuz-sdk/core/runtime`).
 */
export interface ActivityPart {
  type: 'activity';
  message: string;
  level?: 'info' | 'warn' | 'error';
  /** Optional structured payload (a url, a file path, a command, …). */
  data?: unknown;
  /** Sub-agent path this activity came from, when inside an `agentTool`. */
  agentPath?: string[];
}

/** Tool-call lifecycle states surfaced by the streaming loop (1.7 additive). */
export type ToolRunState =
  | 'input-streaming'
  | 'input-complete'
  | 'awaiting-approval'
  | 'executing'
  | 'complete'
  | 'error';

/**
 * Tool state machine (1.7 additive): the streaming loop emits one of these at
 * every lifecycle transition of a tool call, so UIs render status ("running
 * getWeather…") without re-deriving it from part ordering.
 */
export interface ToolStatePart {
  type: 'tool-state';
  toolCallId: string;
  toolName?: string;
  state: ToolRunState;
  /**
   * Set together with `state: 'error'` when the terminal cause was an APPROVAL
   * DENIAL, not a thrown tool (1.9 additive). Without it a denied call renders
   * as "getWeather failed" — the wrong last frame for the approval flow, which
   * is one of this SDK's strongest features. `ToolRunState` deliberately does
   * NOT gain a 7th member: it is a root export pinned in the api contract, and
   * a new member would break any consumer with an exhaustive switch.
   */
  denied?: boolean;
  deniedReason?: string;
  /**
   * What the dispatch contract decided (2.3): set with `state: 'error'` (a tool
   * error, a policy or approval denial, an unknown effect) and with
   * `'awaiting-approval'` (`'approval-pending'`); absent on success. It names the
   * cause `denied` alone cannot: a guardrail block and an approver's no both set
   * `denied`, but report `'permission-denied'` and `'approval-denied'`.
   */
  outcome?: ToolCallOutcome;
}

/**
 * A non-fatal execution notice, emitted live as it is discovered (1.9 additive)
 * — a dropped sampling param, a clamped `maxOutputTokens`, an unknown slug on
 * the fallback capability row. Purely informational: it NEVER ends the stream
 * (that is `error`) and it never replaces a delta. The same set resolves in
 * bulk on `StreamChatResult.warnings`.
 *
 * Adding it to `StreamPart` is legal precisely because the union is documented
 * as OPEN (see the header of this file): consumers are required to keep a
 * `default` case, so a new member cannot break an exhaustive switch.
 */
export interface WarningPart {
  type: 'warning';
  warning: CallWarning;
}

/**
 * Control passed from one agent to another (2.0 additive): the model called a
 * `transfer_to_<name>` tool and the loop swapped the active agent — system
 * prompt, tool set and model become the target's for every following step.
 * Emitted once per accepted handoff, before the next `step-start`.
 *
 * Adding it to `StreamPart` is legal precisely because the union is documented
 * as OPEN (see the header of this file): consumers are required to keep a
 * `default` case, so a new member cannot break an exhaustive switch.
 */
export interface HandoffPart {
  type: 'handoff';
  /** The agent handing over. Absent on the first handoff out of the root agent. */
  from?: string;
  /** The agent taking over. */
  to: string;
  /** The `transfer_to_*` call that triggered it — its `tool_result` is still emitted. */
  toolCallId: string;
  /** The model's stated reason, when the transfer tool asked for one. */
  reason?: string;
  /** Index of the step whose tool batch contained the transfer. */
  stepIndex: number;
}

/**
 * A guardrail fired (2.0 additive): one part per NON-PASS verdict, so a UI can
 * show that a rule blocked or rewrote something instead of silently receiving
 * different content than the model produced. Passes emit nothing.
 *
 * The same verdicts resolve in bulk on `providerMetadata.deuz.guardrails`.
 *
 * Adding it to `StreamPart` is legal precisely because the union is documented
 * as OPEN (see the header of this file): consumers are required to keep a
 * `default` case, so a new member cannot break an exhaustive switch.
 */
export interface GuardrailPart {
  type: 'guardrail';
  /** Which hook produced the verdict. */
  hook: 'input' | 'output' | 'tool-call' | 'tool-result';
  /** Passes are not emitted, so only the two acting verdicts appear here. */
  action: 'block' | 'rewrite';
  /** The guardrail's `name`, when it declared one. */
  name?: string;
  /** The verdict's stated reason, when given. */
  reason?: string;
  /** Set on `hook: 'tool-call'` / `'tool-result'` — the call that was blocked or rewritten. */
  toolCallId?: string;
  /** Index of the step being evaluated (absent on the pre-run input hook). */
  stepIndex?: number;
}

export type StreamPart =
  | TextDeltaPart
  | ReasoningDeltaPart
  | ToolCallDeltaPart
  | SourcePart
  | FinishStreamPart
  | ErrorStreamPart
  | StepStartPart
  | StepFinishPart
  | ToolCallPart
  | ToolResultStreamPart
  | ToolApprovalRequestPart
  | CompactionPart
  | SubAgentPart
  | DataPart
  | CitationPart
  | ToolStatePart
  | CostPart
  | BudgetExceededPart
  | VerifyPart
  | FalseFinishPart
  | PlanUpdatePart
  | ActivityPart
  | WarningPart
  | HandoffPart
  | GuardrailPart;
