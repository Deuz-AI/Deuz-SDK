/**
 * Typed error taxonomy. Every error extends `DeuzError` (the abstract base
 * locked in Faz 0), so retry / router / breaker logic can branch on `code` and
 * `isRetryable`. Errors deliberately DO NOT carry raw request headers/bodies and
 * never put a raw `Request`/`Headers` in `cause` — that would leak the API key.
 */
import type { StopDetails } from './types/methods';
import type { FinishReason } from './types/usage';

const DEUZ_ERROR_BRAND = Symbol.for('@deuz-sdk/core/DeuzError');

export interface DeuzErrorJSON {
  name: string;
  code: string;
  message: string;
  details?: Record<string, string | number | boolean>;
}

export abstract class DeuzError extends Error {
  abstract readonly code: string;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    // Restore prototype chain for instanceof across transpile targets.
    Object.setPrototypeOf(this, new.target.prototype);
    Object.defineProperty(this, DEUZ_ERROR_BRAND, { value: true });
  }

  /** Secret-safe, stable shape for logs and JSON transports. `cause` is intentionally excluded. */
  toJSON(): DeuzErrorJSON {
    const details: Record<string, string | number | boolean> = {};
    const safeFields = [
      'statusCode',
      'isRetryable',
      'retryAfterMs',
      'provider',
      'requestId',
      'upstreamType',
      'layer',
      'toolName',
      'toolCallId',
      'modelId',
      'capability',
      'runId',
      'mime',
      'serverUrl',
      'finishReason',
    ] as const;
    const self = this as unknown as Record<string, unknown>;
    for (const field of safeFields) {
      const value = self[field];
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        details[field] = value;
      }
    }
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  }
}

/** Works across duplicate package copies/realms where `instanceof` is not reliable. */
export function isDeuzError(value: unknown): value is DeuzError {
  if (value instanceof DeuzError) return true;
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<PropertyKey, unknown>;
  return (
    candidate[DEUZ_ERROR_BRAND] === true &&
    typeof candidate.name === 'string' &&
    typeof candidate.message === 'string' &&
    typeof candidate.code === 'string'
  );
}

/**
 * The per-model circuit breaker is OPEN (1.7, D6): recent pre-first-byte
 * failures crossed the threshold, so the call fails fast without a request.
 * `withFallback`/`fallbackModels` treat it as an immediate fail-over signal.
 */
export class BreakerOpenError extends DeuzError {
  readonly code = 'breaker_open';
  readonly provider: string;
  readonly modelId: string;
  /** `deps.clock.now()` timestamp when the breaker half-opens again. */
  readonly cooldownUntil: number;
  constructor(options: { provider: string; modelId: string; cooldownUntil: number }) {
    super(
      `Circuit breaker open for '${options.provider}:${options.modelId}' — failing fast until ${options.cooldownUntil}.`,
    );
    this.provider = options.provider;
    this.modelId = options.modelId;
    this.cooldownUntil = options.cooldownUntil;
  }
}

export interface APICallErrorOptions {
  message: string;
  /** HTTP status code from the upstream provider. */
  statusCode: number;
  /** Whether a retry could plausibly succeed (drives resilience/router). */
  isRetryable: boolean;
  /** Parsed `Retry-After` (ms), if the provider sent one. */
  retryAfterMs?: number;
  /** Provider id ('anthropic' | 'openai' | 'xai' | 'google'). */
  provider?: string;
  /** Upstream request id (e.g. Anthropic `request-id`) for support tickets. */
  requestId?: string;
  /** Provider's raw error type/code string, normalized for logging. */
  upstreamType?: string;
  cause?: unknown;
}

/**
 * A non-2xx HTTP response from a provider. Base class for the specific status
 * errors below; adapters map each wire's error envelope onto one of these.
 */
export class APICallError extends DeuzError {
  readonly code: string = 'api_call_error';
  readonly statusCode: number;
  readonly isRetryable: boolean;
  readonly retryAfterMs?: number;
  readonly provider?: string;
  readonly requestId?: string;
  readonly upstreamType?: string;

  constructor(options: APICallErrorOptions) {
    super(options.message, { cause: options.cause });
    this.statusCode = options.statusCode;
    this.isRetryable = options.isRetryable;
    this.retryAfterMs = options.retryAfterMs;
    this.provider = options.provider;
    this.requestId = options.requestId;
    this.upstreamType = options.upstreamType;
  }
}

/**
 * A transport/DNS/TLS failure before an HTTP response exists, or a response stream
 * that ended before the answer was complete (2.6.2): the connection broke, or the
 * body closed without saying how the turn ended.
 */
export class NetworkError extends APICallError {
  override readonly code = 'network_error';
  constructor(options: Omit<APICallErrorOptions, 'statusCode' | 'isRetryable'>) {
    super({ ...options, statusCode: 0, isRetryable: true });
  }
}

type SubErrorOptions = Omit<APICallErrorOptions, 'isRetryable' | 'statusCode'> &
  Partial<Pick<APICallErrorOptions, 'isRetryable' | 'statusCode'>>;

/** HTTP 429 — rate limited. Retryable (separate from 529 overload). */
export class RateLimitError extends APICallError {
  override readonly code = 'rate_limit';
  constructor(options: SubErrorOptions) {
    super({
      ...options,
      statusCode: options.statusCode ?? 429,
      isRetryable: options.isRetryable ?? true,
    });
  }
}

/** HTTP 529 — provider overloaded. Retryable, but on a SEPARATE backoff counter. */
export class OverloadedError extends APICallError {
  override readonly code = 'overloaded';
  constructor(options: SubErrorOptions) {
    super({
      ...options,
      statusCode: options.statusCode ?? 529,
      isRetryable: options.isRetryable ?? true,
    });
  }
}

/** HTTP 401/403 — bad/insufficient credentials. Never retried. */
export class AuthenticationError extends APICallError {
  override readonly code = 'authentication';
  constructor(options: SubErrorOptions) {
    super({
      ...options,
      statusCode: options.statusCode ?? 401,
      isRetryable: options.isRetryable ?? false,
    });
  }
}

/** HTTP 400/422 — malformed request. Never retried. */
export class InvalidRequestError extends APICallError {
  override readonly code = 'invalid_request';
  constructor(options: SubErrorOptions) {
    super({
      ...options,
      statusCode: options.statusCode ?? 400,
      isRetryable: options.isRetryable ?? false,
    });
  }
}

/** HTTP 404 — model/route not found. Never retried. */
export class ModelNotFoundError extends APICallError {
  override readonly code = 'model_not_found';
  constructor(options: SubErrorOptions) {
    super({
      ...options,
      statusCode: options.statusCode ?? 404,
      isRetryable: options.isRetryable ?? false,
    });
  }
}

/** Context window exceeded (provider-specific code). Never retried. */
export class ContextOverflowError extends APICallError {
  override readonly code = 'context_overflow';
  constructor(options: SubErrorOptions) {
    super({
      ...options,
      statusCode: options.statusCode ?? 400,
      isRetryable: options.isRetryable ?? false,
    });
  }
}

/**
 * A timeout. `layer` says WHICH budget ran out, so a caller can react
 * differently to "the provider never answered" and "my own agent ran long":
 *
 * - `connect` / `ttft` / `total` — ONE model call (`timeout.ttftMs`/`totalMs`).
 *   Pre-first-byte timeouts may retry.
 * - `step` (1.9) — one AGENTIC STEP end-to-end, the model call plus its tool
 *   executions (`timeout.stepMs`). Enforced by both loops; never retried.
 * - `tool` (1.9) — one tool `execute` (`timeout.toolMs` / `Tool.timeoutMs`).
 *   Self-healing: it reaches the model as an is_error tool_result, so this
 *   instance normally surfaces only on an observation event.
 * - `chunk` (2.2) — ONE model call went silent between two stream parts after
 *   content started (`timeout.chunkMs`). Final: streaming has begun.
 *
 * `step`/`tool` are ADDITIVE members (1.9): the two deadlines existed already
 * but had to report as `'total'`, which was indistinguishable from a real
 * per-call ceiling.
 */
export class TimeoutError extends DeuzError {
  readonly code = 'timeout';
  readonly layer: 'connect' | 'ttft' | 'total' | 'step' | 'tool' | 'chunk';
  constructor(
    layer: 'connect' | 'ttft' | 'total' | 'step' | 'tool' | 'chunk',
    message?: string,
    options?: { cause?: unknown },
  ) {
    super(message ?? `Request timed out (${layer}).`, options);
    this.layer = layer;
  }
}

/** Caller-initiated cancellation. Never retried, never falls back. */
export class AbortError extends DeuzError {
  readonly code = 'aborted';
  constructor(message = 'The operation was aborted.', options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** `generateObject` could not produce a valid object after repair. */
export class NoObjectGeneratedError extends DeuzError {
  readonly code = 'no_object_generated';
  /** The raw model text that failed to parse/validate (model output, not secret). */
  readonly text?: string;
  /**
   * How the last attempt ended (2.3), e.g. `'content_filter'` when the model
   * refused or `'length'` when it was cut off: why no object came back.
   */
  readonly finishReason?: FinishReason;
  /** The provider's explanation of the last attempt's stop (2.3), e.g. a refusal's category. */
  readonly stopDetails?: StopDetails;
  constructor(
    message: string,
    options?: {
      text?: string;
      cause?: unknown;
      finishReason?: FinishReason;
      stopDetails?: StopDetails;
    },
  ) {
    super(message, { cause: options?.cause });
    this.text = options?.text;
    if (options?.finishReason !== undefined) this.finishReason = options.finishReason;
    if (options?.stopDetails !== undefined) this.stopDetails = options.stopDetails;
  }
}

/**
 * A model/provider does not support a requested capability (Faz 3) — e.g. xAI
 * has no embeddings endpoint. Thrown BEFORE any network call so a bad model is
 * never silently routed to the wrong base URL. Never retried.
 */
export class UnsupportedCapabilityError extends DeuzError {
  readonly code = 'unsupported_capability';
  readonly provider: string;
  readonly capability: string;
  readonly modelId?: string;
  constructor(options: {
    provider: string;
    capability: string;
    modelId?: string;
    message?: string;
  }) {
    super(
      options.message ??
        `Provider '${options.provider}' does not support '${options.capability}'${
          options.modelId ? ` (model '${options.modelId}')` : ''
        }.`,
    );
    this.provider = options.provider;
    this.capability = options.capability;
    this.modelId = options.modelId;
  }
}

/**
 * An MCP server demands OAuth and no usable tokens exist yet (2.0). Thrown
 * instead of the SDK's bare `UnauthorizedError`, because a 401 from an MCP
 * server is not a dead end — it is step one of a two-step flow:
 *
 * 1. `createMcpClient({ transport, auth })` rejects with THIS error, whose
 *    `authorizationUrl` the user must visit (the SDK has already run discovery,
 *    dynamic client registration and PKCE by then).
 * 2. `createMcpClient({ transport, auth, authorizationCode })` finishes the
 *    exchange with the `?code=` from the redirect and connects.
 *
 * `authorizationUrl` is a STRING, not a `URL`: this error crosses process and
 * transport boundaries (a CLI prints it, a server hands it to a browser), so it
 * must survive `JSON.stringify`. It is deliberately absent from `toJSON()`'s
 * details — a live authorization request carries `state` and `code_challenge`
 * and does not belong in every log line; read it off the instance.
 */
export class McpAuthorizationRequiredError extends DeuzError {
  readonly code = 'mcp_authorization_required';
  /** Where to send the user to consent. Absent when no OAuth provider was configured. */
  readonly authorizationUrl?: string;
  /** The MCP server that answered 401. */
  readonly serverUrl: string;
  constructor(options: {
    serverUrl: string;
    authorizationUrl?: string;
    message?: string;
    cause?: unknown;
  }) {
    super(
      options.message ??
        `The MCP server '${options.serverUrl}' requires authorization. ` +
          (options.authorizationUrl
            ? 'Send the user to `authorizationUrl`, then reconnect with `authorizationCode` set to the `?code=` you get back.'
            : 'Pass `auth` (see `createOAuthProvider`) so the SDK can run the OAuth flow, or supply a valid bearer token via `transport.headers`.'),
      { cause: options.cause },
    );
    this.authorizationUrl = options.authorizationUrl;
    this.serverUrl = options.serverUrl;
  }
}

/** A tool function threw while executing (Faz 2 tool loop). */
export class ToolExecutionError extends DeuzError {
  readonly code = 'tool_execution';
  readonly toolName: string;
  readonly toolCallId?: string;
  constructor(
    toolName: string,
    options?: { toolCallId?: string; message?: string; cause?: unknown },
  ) {
    super(options?.message ?? `Tool '${toolName}' threw during execution.`, {
      cause: options?.cause,
    });
    this.toolName = toolName;
    this.toolCallId = options?.toolCallId;
  }
}

// ===================================================================
// 2.4 codes: context budgets, the new stores' conflicts, store support
// ===================================================================

/**
 * Content the next model call cannot go without does not fit its budget
 * (2.4): host instructions, the user input the call needs, an open tool
 * call/result pair, a mandatory constraint or the working memory's critical
 * fields. The context compiler never truncates those silently; it throws this
 * instead, before the model is called. `phase` says when: compiling the
 * package for a step, or recompiling it under the smaller budget of an
 * overflow retry. Never retried.
 */
export class ContextBudgetExceededError extends DeuzError {
  readonly code = 'context_budget_exceeded';
  /** Estimated tokens of the mandatory content. */
  readonly requiredTokens: number;
  /** Tokens the request budget leaves for it. */
  readonly availableTokens: number;
  readonly phase: 'compile' | 'overflow-retry';
  constructor(options: {
    requiredTokens: number;
    availableTokens: number;
    phase: 'compile' | 'overflow-retry';
    message?: string;
  }) {
    super(
      options.message ??
        `Mandatory context needs ${options.requiredTokens} tokens but only ${options.availableTokens} fit the request budget (${options.phase}).`,
    );
    this.requiredTokens = options.requiredTokens;
    this.availableTokens = options.availableTokens;
    this.phase = options.phase;
  }

  override toJSON(): DeuzErrorJSON {
    return {
      ...super.toJSON(),
      details: {
        requiredTokens: this.requiredTokens,
        availableTokens: this.availableTokens,
        phase: this.phase,
      },
    };
  }
}

/**
 * The 2.4 stores whose writes are compare-and-set: versioned memory, the
 * conditional chat store, the durable stream store, process operations and V3
 * runs. (Goal runtime conflicts stay `GoalError`, as in 2.3.)
 */
export type ConflictSubsystem = 'memory' | 'chat' | 'stream' | 'process' | 'run';

/**
 * A write whose expected revision is no longer the stored one (2.4): another
 * writer got there first. Thrown once the caller's own retries are spent
 * (versioned memory and the conditional chat store re-read and reconcile up to
 * three times first); nothing of the write was applied.
 */
export class RevisionConflictError extends DeuzError {
  readonly code = 'revision_conflict';
  readonly subsystem: ConflictSubsystem;
  /** The record, chat, stream, operation or run whose revision moved. */
  readonly key: string;
  readonly expectedRevision?: number;
  /** The stored revision; absent when the record does not exist. */
  readonly actualRevision?: number;
  /** How many times the write was tried, the first included. */
  readonly attempts?: number;
  constructor(options: {
    subsystem: ConflictSubsystem;
    key: string;
    expectedRevision?: number;
    actualRevision?: number;
    attempts?: number;
    message?: string;
  }) {
    super(
      options.message ??
        `Revision conflict on ${options.subsystem} '${options.key}': expected ${String(options.expectedRevision)}, found ${String(options.actualRevision)}.`,
    );
    this.subsystem = options.subsystem;
    this.key = options.key;
    if (options.expectedRevision !== undefined) this.expectedRevision = options.expectedRevision;
    if (options.actualRevision !== undefined) this.actualRevision = options.actualRevision;
    if (options.attempts !== undefined) this.attempts = options.attempts;
  }

  override toJSON(): DeuzErrorJSON {
    return {
      ...super.toJSON(),
      details: {
        subsystem: this.subsystem,
        key: this.key,
        ...(this.expectedRevision !== undefined ? { expectedRevision: this.expectedRevision } : {}),
        ...(this.actualRevision !== undefined ? { actualRevision: this.actualRevision } : {}),
        ...(this.attempts !== undefined ? { attempts: this.attempts } : {}),
      },
    };
  }
}

/**
 * An operation ID used again with a different request (2.4). The same ID with
 * the same request replays the stored receipt; a different request under it
 * is refused, and nothing is applied. The digests are the canonical-JSON
 * `sha256:<hex>` of each request, when the store keeps them.
 */
export class OperationConflictError extends DeuzError {
  readonly code = 'operation_conflict';
  readonly subsystem: ConflictSubsystem;
  readonly operationId: string;
  readonly storedDigest?: string;
  readonly requestDigest?: string;
  constructor(options: {
    subsystem: ConflictSubsystem;
    operationId: string;
    storedDigest?: string;
    requestDigest?: string;
    message?: string;
  }) {
    super(
      options.message ??
        `Operation '${options.operationId}' was already used with a different ${options.subsystem} request.`,
    );
    this.subsystem = options.subsystem;
    this.operationId = options.operationId;
    if (options.storedDigest !== undefined) this.storedDigest = options.storedDigest;
    if (options.requestDigest !== undefined) this.requestDigest = options.requestDigest;
  }

  override toJSON(): DeuzErrorJSON {
    return {
      ...super.toJSON(),
      details: {
        subsystem: this.subsystem,
        operationId: this.operationId,
        ...(this.storedDigest !== undefined ? { storedDigest: this.storedDigest } : {}),
        ...(this.requestDigest !== undefined ? { requestDigest: this.requestDigest } : {}),
      },
    };
  }
}

/**
 * A vector from another embedding model or of another size than the store's
 * active embedding generation (2.4). Versioned memory never scores such a
 * vector as zero: the query or write is refused. Re-embed the records
 * (`MemorySession.reembed`) or embed with the generation's model.
 */
export class EmbeddingMismatchError extends DeuzError {
  readonly code = 'embedding_mismatch';
  readonly expected: {
    readonly modelId: string;
    readonly dims: number;
    readonly generation?: number;
  };
  readonly actual: { readonly modelId: string; readonly dims: number };
  constructor(options: {
    expected: { modelId: string; dims: number; generation?: number };
    actual: { modelId: string; dims: number };
    message?: string;
  }) {
    super(
      options.message ??
        `Embedding mismatch: the store expects ${options.expected.modelId} (${options.expected.dims} dimensions), got ${options.actual.modelId} (${options.actual.dims}).`,
    );
    this.expected = { ...options.expected };
    this.actual = { ...options.actual };
  }

  override toJSON(): DeuzErrorJSON {
    return {
      ...super.toJSON(),
      details: {
        expectedModelId: this.expected.modelId,
        expectedDims: this.expected.dims,
        ...(this.expected.generation !== undefined
          ? { expectedGeneration: this.expected.generation }
          : {}),
        actualModelId: this.actual.modelId,
        actualDims: this.actual.dims,
      },
    };
  }
}

/** The 2.4 features a store backend may not carry. */
export type StoreFeature =
  | 'agent-run-v3'
  | 'versioned-memory'
  | 'goal-runtime'
  | 'conditional-chat'
  | 'transcript-index'
  | 'process-operations';

/**
 * A store backend that cannot carry a 2.4 feature (2.4), refused at
 * configuration time, before anything is read or written: in 2.4 Redis backs
 * only the durable stream store, so a Redis `AgentRunStore` with
 * `checkpointVersion: 3` is refused with this. Fatal: never a tool error a
 * model could retry.
 */
export class UnsupportedStoreError extends DeuzError {
  readonly code = 'unsupported_store';
  readonly fatalExecution = true;
  /** The backend, e.g. `'redis'`. */
  readonly backend: string;
  readonly feature: StoreFeature;
  constructor(options: { backend: string; feature: StoreFeature; message?: string }) {
    super(
      options.message ??
        `The ${options.backend} store does not support ${options.feature} in this build.`,
    );
    this.backend = options.backend;
    this.feature = options.feature;
  }

  override toJSON(): DeuzErrorJSON {
    return {
      ...super.toJSON(),
      details: { backend: this.backend, feature: this.feature },
    };
  }
}
