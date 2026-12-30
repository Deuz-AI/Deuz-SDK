import type { CommonCallOptions } from '../types/config';
import { createWarningSink } from '../internal/warnings';
import type { CallWarning, GenerateTextResult } from '../types/methods';
import type { Message } from '../types/message';
import type { Usage } from '../types/usage';
import type { ToolCall, ToolSet, StepResult, ToolApprovalRequest } from '../types/tool';
import type { ResolvedMcpRuntime } from '../mcp/resolve';
import { runOneStep, blocksToolDispatch, type OneStep } from './run-step';
import { EMPTY_USAGE, withTotal } from '../core/metering';
import { resolveDependencies } from '../internal/resolve-deps';
import { resolveSignal } from '../internal/resolve-call';
import { createStepTimeout, resolveTimeouts, type StepTimeoutHandle } from '../core/timeout';
import type { ObservationRuntime } from '../internal/observe-runtime';
import {
  buildWireTools,
  filterWireTools,
  rootStaticWire,
  stabilizeStepWire,
  offeredTools,
  applyPrepareStep,
  setupMcp,
  mergeMcpTools,
  refreshMcpTools,
  catalogChangePolicy,
  legacyCatalogVerdict,
  MCP_CATALOG_CHANGED_STOPPED_BY,
  closeMcp,
  setupCompaction,
  runCompaction,
  retargetCompaction,
  calibrateCompaction,
  recoverFromOverflow,
  isContextOverflow,
  executeTools,
  toToolResultPart,
  toStepResult,
  bumpErrorGuard,
  normalizeStop,
  needsCost,
  shouldStop,
  sumUsage,
  planToolDispatch,
  settlePendingApprovals,
  setupDurable,
  continueStoredRun,
  saveCheckpoint,
  prepareChatPersistence,
  persistChat,
  planRecall,
  withSystemBlock,
  startMemoryExtract,
  durableUsage,
  signApprovalRequests,
  preserveClientContext,
  beginLoopObserve,
  endLoopObserve,
  emitStepStarted,
  emitStepCompleted,
  evaluateVerifyStep,
  evaluateDoneWhen,
  falseFinishMessage,
  warnFalseFinishConfig,
  FALSE_FINISH_STOPPED_BY,
  verifyFeedbackMessage,
  evaluateInputGuardrails,
  evaluateOutputGuardrails,
  logGuardrailParts,
  rewriteAssistantText,
  isEmptyTurn,
  GUARDRAIL_INPUT_STOPPED_BY,
  GUARDRAIL_OUTPUT_STOPPED_BY,
  collectHandoffTools,
  hasHandoffTools,
  mergeResultsInCallOrder,
  applyHandoffSwap,
  resumeHandoffState,
  SubAgentSuspension,
  modelGate,
  setModelGate,
  type ActiveAgentState,
  type CompactionTrigger,
  type DurableResume,
  type ExecuteExtras,
  type GuardrailLogEntry,
  type HandoffLogEntry,
  type LoopOutcome,
  type ModelGate,
} from './loop-shared';
import type { CompactionEvent } from './compaction';
import type { UsageCostSnapshot } from '../internal/usage-cost';

/**
 * Internal-only knobs (NOT public surface): `resumeFrom` seeds the cross-leg
 * step/usage counters when `resumeFromCheckpoint` re-drives the loop.
 */
export interface ToolLoopInternal {
  resumeCost?: UsageCostSnapshot;
  resumeFrom?: DurableResume;
  /**
   * Handoff (2.0): the checkpoint's active agent, re-applied before the first
   * step of a resume leg (`durable.ts` reads it off `AgentCheckpoint.handoff`).
   */
  resumeHandoff?: { to: string; count: number };
  /** Observation (1.6): resume-leg correlation for run.started. */
  observeResume?: { stepId: string; stepIndex: number; checkpointAgeMs?: number };
  /** Observation (1.6): pre-created runtime (checkpoint.loaded precedes run.started). */
  observeRuntime?: ObservationRuntime;
}

/**
 * The agentic loop: run a model step, execute any tool calls (parallel + capped,
 * self-healing on error), feed results back as a NEW immutable message array,
 * repeat until no tool calls (NOT finishReason — Gemini stop-bug guard) or a
 * stop condition / runaway guard fires. With `session` it checkpoints at every
 * step boundary (1.5): the result's usage stays THIS call's usage, while the
 * checkpoint carries the cumulative across all resume legs.
 */
export async function runToolLoop(
  options: CommonCallOptions,
  internal?: ToolLoopInternal,
): Promise<GenerateTextResult> {
  // `let`, because zero-config MCP (2.0) merges the connected servers' tools in
  // before the first step and can REPLACE the set mid-run when a server sends
  // `tools/list_changed`.
  let tools: ToolSet = options.tools ?? {};
  /**
   * The LOCAL half of `tools` (everything that is not an MCP catalog): the
   * caller's `tools` until a handoff (2.0) swaps in the active agent's set. Every
   * later merge re-derives `tools` from THIS, so an MCP hot-refresh cannot undo a
   * transfer.
   */
  let ownTools: ToolSet = options.tools ?? {};
  const deps = resolveDependencies(options.deps);
  // ONE sink per RUN (1.9): the loop re-derives capabilities every step, so a
  // per-step sink would report a single stripped setting once per step. The
  // sink's own dedupe only works if every step shares it.
  const warnings = createWarningSink(deps.logger);
  /** MCP name collisions (2.3) reach the same sink. */
  const warn = (warning: CallWarning): void => {
    warnings.add(warning);
  };
  // A USD budget needs the accumulator even without a price provider (2.3):
  // every model is then unpriced, and `budget.unknownPrice` decides.
  const usageCost =
    !options.execution &&
    (deps.priceProvider || internal?.resumeCost || options.budget?.usd !== undefined)
      ? (await import('../internal/usage-cost')).createUsageCostAccumulator({
          priceProvider: deps.priceProvider,
          snapshot: internal?.resumeCost,
          unpricedBaseUsage:
            !internal?.resumeCost && (internal?.resumeFrom?.usage.totalTokens ?? 0) > 0,
          budget: options.budget,
          warnings,
        })
      : undefined;
  if (usageCost)
    options = preserveClientContext(options, {
      ...options,
      onUsage: usageCost.wrap(options.onUsage ?? deps.onUsage),
    });
  // Decision 4 (2.3): every model this run calls, compaction summaries
  // included, passes its own unknown-price gate and that of the loop whose
  // `agentTool` started it. Kept on `deps`, so the tools' copy carries it on.
  const parentGate = modelGate(deps);
  const admitModel: ModelGate | undefined =
    usageCost || parentGate
      ? async (modelId) => {
          await usageCost?.admit(modelId);
          await parentGate?.(modelId);
        }
      : undefined;
  setModelGate(deps, admitModel);
  /**
   * The run's MCP connections (2.0), resolved inside the try below so a failure
   * still reports run.failed. Declared out here because the `finally` has to
   * close whatever was opened, on EVERY exit path.
   */
  let mcp: ResolvedMcpRuntime | undefined;
  // Loop start timestamp for `durationExceeds` (injected clock — never Date.now).
  const startedAt = deps.clock.now();
  // 1.9: the timeout layers resolve ONCE, exactly as the streaming twin does —
  // the same `timeout` input must mean the same thing in both loops. Only
  // `stepMs` is the loop's business: ttft/total belong to each model call (the
  // inner runStream resolves them from the same `options.timeout`), `toolMs` to
  // loop-shared's executeTools.
  const timeouts = resolveTimeouts(options.timeout);
  /** The caller's own cancel (2.6.2), read as the streaming twin reads it. */
  const userSignal = resolveSignal(options);
  /** The CURRENT step's deadline — undefined (zero cost) when stepMs is unset. */
  let stepTimeout: StepTimeoutHandle | undefined;
  /**
   * A deadline that fires while the step's TOOLS run cannot abort them (that is
   * `timeout.toolMs` / `Tool.timeoutMs`, in loop-shared), so the loop checks it
   * at its own step boundaries. An expiry is a FAILURE — the throw rejects this
   * call with a `TimeoutError`, never a 'aborted' finish (the G2 distinction).
   */
  const assertStepDeadline = (): void => {
    if (stepTimeout?.expired()) throw stepTimeout.error;
  };
  const durable = setupDurable(options, deps, internal?.resumeFrom);
  if (durable) durable.cost = usageCost;
  // Observation (1.6): the loop owns the run — inner runStream calls emit only
  // model.* events. `lo` is undefined without an observer (fast path).
  const lo = beginLoopObserve(deps, options, {
    operation: 'generate-text',
    runId: durable?.runId,
    resumed: internal?.resumeFrom !== undefined,
    resumeFromStepId: internal?.observeResume?.stepId,
    resumeFromStepIndex: internal?.observeResume?.stepIndex,
    runtime: internal?.observeRuntime,
  });
  if (durable && lo) durable.observe = { rt: lo.rt, runSpanId: lo.runSpanId };
  // Cross-leg step offset: prepareStep must see the same continuing indices
  // the streaming loop reports on a resume leg (loop-symmetry invariant).
  const stepBase = internal?.resumeFrom?.stepIndex ?? 0;
  let messages: Message[] = [...options.messages];
  const chatPersistence = await prepareChatPersistence(
    options,
    deps,
    messages,
    internal?.resumeFrom !== undefined,
  );
  let chatMessages = chatPersistence.messages;
  // Messages this call appends — returned as response.messages. Tracked as a
  // list (not a base-length slice) so prepareStep/compaction history rewrites
  // can never skew what the caller receives.
  const appended: Message[] = [];
  const steps: StepResult[] = [];
  const stopConditions = normalizeStop(options.stopWhen, options.maxSteps ?? 1, options.budget);
  const wantCost = needsCost(stopConditions);
  if (wantCost && !deps.priceProvider) {
    deps.logger.warn('costExceeds: no deps.priceProvider injected — the condition never fires');
  }
  warnFalseFinishConfig(options, deps.logger);
  const errorCounters = new Map<string, number>();
  const compactionRunner = setupCompaction(options, deps);
  let totalUsage: Usage = EMPTY_USAGE;
  let lastStep: OneStep | undefined;
  let pendingApprovals: ToolApprovalRequest[] | undefined;
  let stoppedBy: string | undefined;
  let endReason: LoopOutcome['endReason'] = 'natural';
  let suspend: LoopOutcome['suspend'] | undefined;
  // Verified generation (1.8): attempt counter + final verdict for metadata.
  let verifyAttempts = 0;
  let verified: boolean | undefined;
  let falseFinishRetries = 0;
  let falseFinishAccepted = false;
  // Guardrails (2.0): the buffered loop has no stream, so every non-pass verdict
  // is recorded HERE and surfaces in bulk on `providerMetadata.deuz.guardrails`
  // (the streaming twin records the same list AND emits live `guardrail` parts).
  const guardrailLog: GuardrailLogEntry[] = [];
  // Handoff (2.0): `undefined` = the ROOT agent is driving. Every accepted
  // transfer REPLACES this snapshot (model + local tools + budget counter); the
  // streaming twin keeps the identical state under the same name.
  let active: ActiveAgentState | undefined;
  /** Every `transfer_to_*` tool of the run, captured once from the ROOT set. */
  let handoffTools: ToolSet = {};
  /** One entry per accepted transfer — surfaces on `providerMetadata.deuz.handoffs`. */
  const handoffLog: HandoffLogEntry[] = [];
  /** Set by an `onOutput` rewrite/block — what `finish()` returns instead of the model's text. */
  let guardrailText: string | undefined;
  /** True once `onInput` refused the run: no model call, and no memory write. */
  let inputBlocked = false;

  // Mutated per iteration so tool events parent under the current step span;
  // settle-phase executions run step-less under the run span.
  const observeCtx = lo
    ? {
        rt: lo.rt,
        parentSpanId: lo.runSpanId as string | undefined,
        stepIndex: undefined as number | undefined,
        counters: errorCounters,
        approvalWaitMs: internal?.observeResume?.checkpointAgeMs,
      }
    : undefined;

  const extras: ExecuteExtras = {
    // Inject the EFFECTIVE onUsage (call-level wins over deps-level, G10) so a
    // sub-agent can forward its usage to the same callback the caller set.
    deps: { ...deps, onUsage: options.onUsage ?? deps.onUsage },
    // Sub-agent usage counts toward the parent total (result + budget stops).
    reportUsage: (u) => {
      totalUsage = sumUsage(totalUsage, u);
    },
    // Durable seam (1.5): lets an agentTool checkpoint a child run and settle
    // its suspended approvals on a resume leg.
    ...(durable
      ? {
          session: {
            store: durable.store,
            runId: durable.runId,
            durability: options.session?.durability,
          },
        }
      : {}),
    ...(options.approvalResponses ? { approvalResponses: options.approvalResponses } : {}),
    ...(observeCtx ? { observe: observeCtx } : {}),
    // onToolResult verdicts (2.2) join the same `deuz.guardrails` log.
    onGuardrail: (parts) => logGuardrailParts(guardrailLog, parts),
  };

  const finish = (): GenerateTextResult => {
    const lastToolStep = [...steps].reverse().find((s) => s.toolCalls.length > 0);
    return {
      // An `onOutput` verdict (2.0) is authoritative: the same text is also
      // written into the appended assistant message, the checkpoint and the
      // chat record, so nothing the caller can reach disagrees with it.
      text: guardrailText ?? lastStep?.text ?? '',
      usage: withTotal(totalUsage),
      finishReason: lastStep?.finishReason ?? 'stop',
      ...(lastStep?.stopDetails ? { stopDetails: lastStep.stopDetails } : {}),
      response: { messages: appended },
      steps,
      ...(warnings.list().length ? { warnings: warnings.list() } : {}),
      ...(lastToolStep
        ? { toolCalls: lastToolStep.toolCalls, toolResults: lastToolStep.toolResults }
        : {}),
      ...(pendingApprovals ? { pendingApprovals } : {}),
      ...(deuzMetadata() ? { providerMetadata: { deuz: deuzMetadata()! } } : {}),
      ...(durable ? { runId: durable.runId } : {}),
    };
  };

  /** SDK-level metadata (`stoppedBy`, `verified`, `guardrails`, `handoffs`) — undefined when empty. */
  const deuzMetadata = (): Record<string, unknown> | undefined => {
    const meta: Record<string, unknown> = {};
    if (stoppedBy) meta.stoppedBy = stoppedBy;
    if (verified !== undefined) meta.verified = verified;
    if (guardrailLog.length > 0) meta.guardrails = guardrailLog;
    if (handoffLog.length > 0) meta.handoffs = handoffLog;
    return Object.keys(meta).length > 0 ? meta : undefined;
  };

  /** Terminal observe event + chat persist + result — the single exit for every path. */
  const done = async (): Promise<GenerateTextResult> => {
    if (lo) {
      endLoopObserve(lo, deps, options, {
        finishReason: lastStep?.finishReason ?? 'stop',
        endReason,
        stoppedBy,
        stepCount: steps.length,
        usage: withTotal(totalUsage),
        ...(durable ? { cumulativeUsage: withTotal(durableUsage(durable, totalUsage)) } : {}),
        suspend,
      });
    }
    await persistChat(options, deps, chatMessages, chatPersistence.writable);
    const result = finish();
    // Memory extraction (1.7, D1): non-blocking. Suspended runs skip the
    // incomplete turn but retain a settled empty promise for stream parity.
    // A run an input guardrail REFUSED is incomplete in the same sense — and
    // writing the refused turn to long-term memory would be the one thing the
    // guardrail was installed to prevent.
    const incomplete = suspend !== undefined || inputBlocked;
    const memoryPromise = incomplete
      ? options.memory && options.memory.extract !== false
        ? Promise.resolve([])
        : undefined
      : // Memory operations parent under the RUN span, not the last step's: the
        // extraction covers the whole turn and outlives every step boundary.
        startMemoryExtract(
          options,
          deps,
          appended,
          lo ? { rt: lo.rt, parentSpanId: lo.runSpanId } : undefined,
          warn,
        );
    if (memoryPromise) result.memory = memoryPromise;
    // Settlement (1.6.1): the cost enrichment was registered synchronously
    // inside endLoopObserve above — settled() drains it.
    if (lo) result.observation = { settled: lo.rt.settled() };
    return result;
  };

  /** Checkpoint correlation for run.suspended (stepIndex bumped inside saveCheckpoint). */
  const checkpointRef = (): { checkpointStepId?: string; checkpointStepIndex?: number } =>
    durable
      ? {
          checkpointStepId: `${durable.runId}#${durable.stepIndex}`,
          checkpointStepIndex: durable.stepIndex,
        }
      : {};

  try {
    // A plain leg of a stored durable run continues its step counter (2.3), so
    // no approval is bound to a step the run already used.
    const suspendedAt =
      durable && !internal?.resumeFrom
        ? await continueStoredRun(durable, options, deps)
        : undefined;
    // What a mid-run MCP catalog change does (2.3); an unknown value fails the call.
    const catalogPolicy = catalogChangePolicy(options);
    // Zero-config MCP (2.0): connect BEFORE the wire is built, so the servers'
    // tools are part of the very first model call. Explicit `tools` are merged
    // LAST and always win a name collision.
    mcp = await setupMcp(options, deps, warn);
    tools = mergeMcpTools(mcp, ownTools, warn);
    // Handoff (2.0): the transfer catalog is read from the ROOT set, ONCE — an
    // agent's own set never carries a transfer to itself, so re-deriving it
    // later would lose targets one by one.
    handoffTools = collectHandoffTools(tools);
    // A resume leg re-applies the checkpoint's overlay BEFORE the wires are
    // built and before the pending approvals settle: those settled calls belong
    // to the agent that issued them, and it is no longer the root one. The
    // system message needs nothing — it rode in with the checkpointed history.
    if (internal?.resumeHandoff) {
      active = resumeHandoffState(
        internal.resumeHandoff,
        ownTools,
        handoffTools,
        options.model,
        deps.logger,
      );
      ownTools = active.tools;
      tools = mergeMcpTools(mcp, ownTools, warn);
      if (durable) durable.handoff = internal.resumeHandoff;
      retargetCompaction(compactionRunner, options, deps, active.model);
    }
    let fullWire = await buildWireTools(tools, options.toolChoice, options.maxToolConcurrency);
    let staticWire = filterWireTools(fullWire, options.activeTools, deps.logger);
    // The tools array a request to a model that binds thinking to the prefix
    // carries on every step of the leg (2.3, F22): the ROOT agent's static wire,
    // also on a leg that resumes as a handoff target.
    const declaredWire = active ? await rootStaticWire(options, mcp) : staticWire;

    // Resume: settle the previous break's pending approvals BEFORE the first
    // model call — the new tool message flows into response.messages. A durable
    // sub-agent that re-suspends here suspends THIS run again immediately.
    try {
      const settled = await settlePendingApprovals(
        messages,
        // The pending calls were issued BEFORE the transfer, by an agent whose
        // tools the overlay above has already replaced. Settling them against
        // the active set alone would report a human-APPROVED call as a
        // hallucinated name, so the settle — and only the settle — also sees the
        // set the call came in with.
        active ? mergeMcpTools(mcp, { ...(options.tools ?? {}), ...active.tools }) : tools,
        options,
        extras,
        undefined,
        { ...(active ? { active } : {}), tools: handoffTools },
        // The identity the suspended leg bound its approvals to (2.3).
        {
          runId: durable?.runId,
          step: internal?.resumeFrom?.stepIndex ?? suspendedAt,
          approvalRequestCounts: durable?.approvalRequestCounts,
        },
        // On a stable prefix (2.3, F22) a pending call resolves against the set
        // its step offered, as it would have in the step.
        { model: active?.model ?? options.model, tools: declaredWire.tools },
      );
      if (settled) {
        messages = settled.messages;
        // Not `messages.at(-1)`: a break that committed a handoff may have left
        // the target's instructions after it (2.3, F22).
        const toolMessage = settled.toolMessage;
        appended.push(toolMessage);
        chatMessages = [...chatMessages, toolMessage];
        logGuardrailParts(guardrailLog, settled.guardrails);
        // A transfer that was left unanswered by an earlier leg is applied HERE:
        // from this point the resume leg is the target agent.
        if (settled.handoff?.accepted) {
          const swap = applyHandoffSwap(
            settled.handoff.accepted,
            active,
            handoffTools,
            messages,
            stepBase,
          );
          active = swap.active;
          messages = swap.messages;
          handoffLog.push(swap.entry);
          ownTools = active.tools;
          tools = mergeMcpTools(mcp, ownTools, warn);
          fullWire = await buildWireTools(tools, options.toolChoice, options.maxToolConcurrency);
          staticWire = filterWireTools(fullWire, options.activeTools, deps.logger);
          retargetCompaction(compactionRunner, options, deps, active.model);
          if (durable) durable.handoff = { to: active.name!, count: active.handoffCount };
        }
        // A synthesized transfer answer is a verdict, not a tool failure — the
        // same exclusion the in-step path applies.
        const handoffIds = new Set(settled.handoff?.results.map((r) => r.toolCallId) ?? []);
        bumpErrorGuard(
          errorCounters,
          settled.results.filter(
            (r) => !settled.deniedIds.has(r.toolCallId) && !handoffIds.has(r.toolCallId),
          ),
        );
      }
    } catch (err) {
      if (!(err instanceof SubAgentSuspension)) throw err;
      pendingApprovals = err.approvals;
      if (durable) {
        await saveCheckpoint(
          durable,
          deps,
          options,
          'suspended',
          messages,
          totalUsage,
          err.approvals,
        );
      }
      suspend = {
        reason: 'sub-agent-approval',
        pendingApprovalCount: err.approvals.length,
        pendingToolCount: 0,
        ...checkpointRef(),
      };
      return done();
    }

    // Memory recall (1.7, D1): computed once per leg. On a model that binds
    // thinking to the prefix (2.3, F22) it is one appended system message (see
    // `planRecall`); elsewhere it is spliced in at the model-call site only and
    // canonical history/checkpoints/persistence stay recall-free. The run's
    // first model decides which, on every leg: a leg that resumes as a handoff
    // target reads its recall where the first leg put it.
    // Its observation parents under the RUN span (no step is open yet).
    const recall = await planRecall(
      options,
      deps,
      messages,
      options.model,
      observeCtx,
      internal?.resumeFrom !== undefined,
      warn,
    );
    const recallBlock = recall.splice;
    // Recall overhead (2.0): a spliced block never enters `messages`, but the
    // provider counts it. Both the compaction threshold and the EMA calibration
    // have to see the same total, or every step's estimate is short by one block.
    const recallOverheadTokens =
      recallBlock && compactionRunner
        ? compactionRunner.estimator.estimate([{ role: 'system', content: recallBlock }])
        : 0;

    // Input guardrails (2.0): ONCE per run leg — after the resume settle and the
    // recall computation, before the first model call. A BLOCK is a graceful
    // stop, not a throw: no request ever reaches the provider, the answer is
    // empty, and `stoppedBy` says why. A rewrite replaces the history the run
    // starts from.
    {
      const guarded = await evaluateInputGuardrails(options, messages);
      logGuardrailParts(guardrailLog, guarded.parts);
      if (guarded.outcome === 'block') {
        inputBlocked = true;
        stoppedBy = GUARDRAIL_INPUT_STOPPED_BY;
        endReason = 'stop-condition';
        if (durable) {
          // 'completed', not 'suspended': nothing is pending and there is
          // nothing to resume — the run reached a deliberate end.
          await saveCheckpoint(durable, deps, options, 'completed', messages, totalUsage);
        }
        return done();
      }
      messages = guarded.messages;
    }
    // The stable-prefix recall message (2.3): after the guardrails, which judge
    // the caller's input, and before the first model call.
    if (recall.message) {
      messages = [...messages, recall.message];
      appended.push(recall.message);
      chatMessages = [...chatMessages, recall.message];
    }

    for (;;) {
      // Previous step overran its budget? Fail before starting another one.
      assertStepDeadline();
      stepTimeout?.clear();
      stepTimeout = createStepTimeout(deps.clock, timeouts.stepMs);
      const stepIndex = stepBase + steps.length;
      const stepSpan = lo?.rt.startSpan();
      if (observeCtx && stepSpan) {
        // Compaction + tool events of THIS iteration parent under the step span.
        observeCtx.parentSpanId = stepSpan.spanId;
        observeCtx.stepIndex = stepIndex;
      }
      // onToolResult guardrails (2.2) report the step their tools ran in.
      extras.stepIndex = stepIndex;
      const addCompactionUsage = (u: Usage): void => {
        totalUsage = sumUsage(totalUsage, u);
      };
      const logCompaction = (e: CompactionEvent, trigger: CompactionTrigger): void => {
        deps.logger.info(`compaction[${trigger}]: ${e.layer} ${e.tokensBefore}->${e.tokensAfter}`);
      };
      // MCP hot-swap (2.0): a server that announced `tools/list_changed` since
      // the last step gets re-read HERE, first thing in the step, so the new
      // catalog is on the wire from the very next call. Rebuilding both wires
      // (not just the full one) keeps `activeTools` applied to the refreshed
      // set, and `prepareStep` below still has the last word. A catalog that
      // really changed is reported, or ends the run before any model sees it
      // (2.3, `onCatalogChange: 'stop'`).
      if (mcp?.changed()) {
        const before = mcp.tools;
        // `ownTools`, not `options.tools`: after a handoff the local half of the
        // set belongs to the ACTIVE agent, and re-merging the caller's would
        // silently undo the transfer.
        tools = await refreshMcpTools(mcp, ownTools, deps, warn);
        const verdict = legacyCatalogVerdict(before, mcp.tools, catalogPolicy);
        for (const warning of verdict.warnings) warnings.add(warning);
        if (verdict.stop) {
          stoppedBy = MCP_CATALOG_CHANGED_STOPPED_BY;
          endReason = 'stop-condition';
          if (durable) {
            await saveCheckpoint(durable, deps, options, 'completed', messages, totalUsage);
          }
          break;
        }
        fullWire = await buildWireTools(tools, options.toolChoice, options.maxToolConcurrency);
        staticWire = filterWireTools(fullWire, options.activeTools, deps.logger);
      }
      // Compaction first, so prepareStep sees (and has the last word on) the
      // compacted history.
      if (compactionRunner) {
        messages = await runCompaction(
          compactionRunner,
          options,
          deps,
          messages,
          addCompactionUsage,
          logCompaction,
          observeCtx,
          recallOverheadTokens,
        );
      }
      const prepared = await applyPrepareStep(
        // Handoff (2.0): the active agent's model drives every step after the
        // transfer — and `prepareStep` still has the LAST word, because it runs
        // inside this call and overrides whatever it is handed.
        active ? { ...options, model: active.model } : options,
        { stepIndex, messages, usage: durableUsage(durable, totalUsage) },
        fullWire,
        staticWire,
        deps.logger,
      );
      messages = prepared.messages;
      // A step that offers another tool set than the one in effect appends the
      // change instead of sending another tools array (2.3, F22); its calls
      // resolve against the set it offered.
      const stepWire = stabilizeStepWire(
        prepared.options.model,
        declaredWire,
        prepared.wire,
        messages,
      );
      if (stepWire.change) {
        // Conversation content, like the recall message: the next call replays
        // it where the model saw it.
        messages = [...messages, stepWire.change];
        appended.push(stepWire.change);
        chatMessages = [...chatMessages, stepWire.change];
      }
      const stepTools = offeredTools(tools, stepWire.offered);
      const estimateAtCall = (): number =>
        (compactionRunner?.estimator.estimate(messages) ?? 0) + recallOverheadTokens;
      let estimatedAtCall = estimateAtCall();
      if (lo && stepSpan) {
        emitStepStarted(
          lo,
          options,
          stepSpan,
          stepIndex,
          prepared.options.model.modelId,
          messages.length,
          compactionRunner ? estimatedAtCall : undefined,
          prepared.wire.tools.length,
          durableUsage(durable, totalUsage),
        );
      }
      // A model with no price under a USD budget (2.3): reported once, or
      // refused before the call with `budget.unknownPrice: 'reject'`.
      await admitModel?.(prepared.options.model.modelId);
      // Overflow auto-recovery (2.0): ONE retry per step. The provider rejected
      // the request as too long, so force a compaction pass and re-run the same
      // step against the shrunk history — recall block included, exactly as the
      // first attempt spliced it. A SECOND overflow in the same step propagates
      // verbatim: compaction already gave what it could, and looping on it would
      // only burn summarize calls.
      let overflowRetried = false;
      let step: OneStep;
      for (;;) {
        try {
          step = await runOneStep(
            preserveClientContext(options, {
              ...prepared.options,
              messages: withSystemBlock(messages, recallBlock),
            }),
            {
              tools: stepWire.wire,
              warnings,
              // stepMs rides in as a FAILURE signal, never as the user's cancel
              // signal: the inner pump reports a TimeoutError instead of resolving
              // 'aborted' (see InternalRunOptions.failSignal).
              ...(stepTimeout ? { failSignal: stepTimeout.signal } : {}),
              ...(lo && stepSpan
                ? { observe: { runtime: lo.rt, parentSpanId: stepSpan.spanId, stepIndex } }
                : {}),
            },
          );
          break;
        } catch (err) {
          if (overflowRetried || !isContextOverflow(err)) throw err;
          overflowRetried = true;
          const recovered = await recoverFromOverflow(
            compactionRunner,
            options,
            deps,
            messages,
            addCompactionUsage,
            logCompaction,
            observeCtx,
            active?.model ?? options.model,
          );
          if (!recovered) throw err;
          messages = recovered;
          // Re-measure: calibrating the EMA against the PRE-compaction estimate
          // would teach it that the history is far bigger than what was sent.
          estimatedAtCall = estimateAtCall();
        }
      }
      lastStep = step;
      totalUsage = sumUsage(totalUsage, step.usage);
      calibrateCompaction(compactionRunner, estimatedAtCall, step.usage);

      if (userSignal?.aborted || step.finishReason === 'aborted') {
        // The streaming loop's rule (2.6.2): an abort cut this turn, so nothing
        // of it is dispatched, judged, recorded or checkpointed. The result
        // still carries the text that arrived.
        lastStep = { ...step, finishReason: 'aborted' };
        if (lo && stepSpan) {
          emitStepCompleted(
            lo,
            options,
            stepSpan,
            stepIndex,
            toStepResult(lastStep, [], [], steps.length),
            undefined,
            durableUsage(durable, totalUsage),
          );
        }
        break;
      }

      // *** GEMINI GUARD: continue on tool_use parts, NOT finishReason ***
      // A refused or cut-off turn arrives here too (2.3, F16): `runOneStep`
      // already dropped its tool_use parts, so nothing of it is dispatched.
      if (step.toolUseParts.length === 0) {
        const cutOff = blocksToolDispatch(step.finishReason);
        const sr = toStepResult(step, [], [], steps.length);
        steps.push(sr);
        if (lo && stepSpan) {
          emitStepCompleted(
            lo,
            options,
            stepSpan,
            stepIndex,
            sr,
            undefined,
            durableUsage(durable, totalUsage),
          );
        }
        // Rebase effective model history for the completed checkpoint; the
        // raw ChatStore history and response delta are tracked separately. An
        // empty turn is not recorded: no provider accepts `content: []` back.
        const stored = !isEmptyTurn(step.assistantMessage);
        if (stored) {
          messages = [...messages, step.assistantMessage];
          appended.push(step.assistantMessage);
          chatMessages = [...chatMessages, step.assistantMessage];
        }

        // False-finish guard (1.9, N2): consulted BEFORE verifyStep at this same
        // natural-completion boundary — the cheaper, narrower question — and a
        // rejection that re-drives SHORT-CIRCUITS verification for this round
        // (nothing worth verifying in an answer the caller calls incomplete).
        // The two retry budgets never mix. Mirrors the streaming loop exactly;
        // the buffered path has no stream, so there is no `false-finish` part.
        // Neither hook re-drives a refused or cut-off turn (2.3).
        const completion = cutOff
          ? undefined
          : await evaluateDoneWhen(options, {
              stepIndex,
              attempt: falseFinishRetries,
              text: step.text,
              messages,
              usage: durableUsage(durable, totalUsage),
            });
        if (completion) {
          if (completion.done) {
            // A later round genuinely finished: an earlier give-up must not mark
            // THIS answer as accepted-over-an-objection.
            falseFinishAccepted = false;
          } else if (completion.retry) {
            falseFinishRetries += 1;
            const nudge = falseFinishMessage();
            messages = [...messages, nudge];
            appended.push(nudge);
            chatMessages = [...chatMessages, nudge];
            if (durable) {
              await saveCheckpoint(durable, deps, options, 'running', messages, totalUsage);
            }
            // No stepIndex bump: unlike the streaming loop's mutable counter,
            // here `stepIndex` derives from `steps.length` each iteration, so a
            // re-drive advances it exactly the way the verify retry does.
            continue;
          } else {
            // Budget spent: the answer stands as final, but the run records WHY.
            falseFinishAccepted = true;
          }
        }

        // Verified generation (1.8): a rejected verdict feeds feedback back as
        // a user turn and re-drives the loop (bounded by maxVerifyAttempts).
        const verification = cutOff
          ? undefined
          : await evaluateVerifyStep(options, {
              stepIndex,
              attempt: verifyAttempts,
              text: step.text,
              messages,
              usage: durableUsage(durable, totalUsage),
            });
        if (verification) {
          verified = verification.verdict.ok;
          if (verification.retry) {
            verifyAttempts += 1;
            const feedback = verifyFeedbackMessage(verification.verdict);
            messages = [...messages, feedback];
            appended.push(feedback);
            chatMessages = [...chatMessages, feedback];
            if (durable) {
              await saveCheckpoint(durable, deps, options, 'running', messages, totalUsage);
            }
            continue;
          }
        }
        if (falseFinishAccepted) stoppedBy = FALSE_FINISH_STOPPED_BY;

        // Output guardrails (2.0): the LAST word at a natural completion, run
        // only once `doneWhen` AND `verifyStep` have both accepted — a re-driven
        // round `continue`s above, so the text a guardrail sees is the one the
        // run is about to return. A verdict rewrites the appended assistant
        // message too, BEFORE the checkpoint below, so the caller's `text`, the
        // durable state and the chat record can never disagree.
        const outputVerdict = await evaluateOutputGuardrails(options, {
          text: step.text,
          messages,
          stepIndex,
        });
        logGuardrailParts(guardrailLog, outputVerdict.parts);
        if (outputVerdict.outcome === 'block') {
          guardrailText = outputVerdict.replacement ?? '';
          stoppedBy = GUARDRAIL_OUTPUT_STOPPED_BY;
        } else if (outputVerdict.text !== step.text) {
          guardrailText = outputVerdict.text;
        }
        if (guardrailText !== undefined) {
          const rewritten = rewriteAssistantText(step.assistantMessage, guardrailText);
          // A block with nothing left to say empties the turn, and an empty
          // content array is not a message any wire accepts (see isEmptyTurn) —
          // so the turn is DROPPED rather than persisted in an unsendable shape.
          const drop = isEmptyTurn(rewritten);
          if (stored) {
            messages = drop ? messages.slice(0, -1) : [...messages.slice(0, -1), rewritten];
            chatMessages = drop
              ? chatMessages.slice(0, -1)
              : [...chatMessages.slice(0, -1), rewritten];
            if (drop) appended.pop();
            else appended[appended.length - 1] = rewritten;
          } else if (!drop) {
            // A replacement gives an empty turn something to say: record it now.
            messages = [...messages, rewritten];
            appended.push(rewritten);
            chatMessages = [...chatMessages, rewritten];
          }
          // The SAME step must agree: a consumer auditing `steps[]` would
          // otherwise still read the text the guardrail removed.
          steps[steps.length - 1] = {
            ...sr,
            text: guardrailText,
            response: { messages: drop ? [] : [rewritten] },
          };
        }

        if (durable) {
          await saveCheckpoint(durable, deps, options, 'completed', messages, totalUsage);
        }
        break;
      }

      let toolCalls: ToolCall[] = step.toolUseParts.map((p) => ({
        toolCallId: p.id,
        toolName: p.name,
        args: p.input,
      }));
      messages = [...messages, step.assistantMessage]; // assistant FIRST (OpenAI ordering)
      appended.push(step.assistantMessage);
      chatMessages = [...chatMessages, step.assistantMessage];

      // The dispatch contract (2.3): ONE plan for the batch, shared with the
      // streaming loop and the resume settle — the execution policy, the
      // `onToolCall` guardrails and the approval gate for every call, then the
      // transfer decision (made by looking at the call, never by an exception out
      // of an `execute`). Everything ELSE in the batch runs completely normally: a
      // model that calls `search` and `transfer_to_billing` in one step gets both
      // honored.
      const plan = await planToolDispatch({
        calls: toolCalls,
        tools: stepTools,
        options,
        messages,
        stepIndex,
        ...(hasHandoffTools(handoffTools)
          ? { handoff: { tools: handoffTools, ...(active ? { active } : {}) } }
          : {}),
        // An approval is bound to the run and to the checkpoint its suspension
        // writes next (2.3); a call without a session binds neither.
        approval: { runId: durable?.runId, step: durable ? durable.stepIndex + 1 : undefined },
        clock: deps.clock,
        ...(observeCtx ? { observe: observeCtx } : {}),
      });
      logGuardrailParts(guardrailLog, plan.guardrails);
      /** What actually reaches `executeTools` (transfers excluded). */
      const execCalls = plan.execCalls;
      // The REPORTED calls stay in the model's own order and include the
      // transfers, so `StepResult.toolCalls` describes the step the model took —
      // with any guardrail rewrite applied.
      toolCalls = plan.calls;

      // The transfer verdict is part of the plan — made before the approval
      // gate and `executeTools` can leave the step early. A break that left a
      // transfer's `tool_use` id unanswered would hand the provider an
      // unanswerable turn on the next request AND silently drop the routing
      // decision, so the decision is made once and committed on every exit.
      const handoffDecision = plan.handoff;
      /**
       * Apply the transfer on a path that executes NOTHING else. Returns the
       * `{role:'tool'}` turn that answers the transfer ids so the caller can
       * report it on the step; no wire rebuild, because the loop is leaving.
       */
      const commitHandoffOnBreak = (): Message | undefined => {
        if (!handoffDecision) return undefined;
        const message: Message = {
          role: 'tool',
          content: handoffDecision.results.map(toToolResultPart),
        };
        messages = [...messages, message];
        appended.push(message);
        chatMessages = [...chatMessages, message];
        if (handoffDecision.accepted) {
          const swap = applyHandoffSwap(
            handoffDecision.accepted,
            active,
            handoffTools,
            messages,
            stepIndex,
          );
          active = swap.active;
          // The rewritten system turn has to be in `messages` BEFORE the
          // checkpoint below, or the resume leg would carry on as the target
          // agent while still reading the outgoing agent's instructions.
          messages = swap.messages;
          handoffLog.push(swap.entry);
          ownTools = active.tools;
          if (durable) durable.handoff = { to: active.name!, count: active.handoffCount };
        }
        return message;
      };

      // Guardrail blocks and approval denials share ONE denial map — one
      // machinery for every "this call does not run" verdict.
      const denied = plan.denied;
      const pendingApproval = plan.pendingApproval;
      const clientCalls = plan.clientCalls;

      // Pending approvals and client tools (no execute) can't be auto-continued —
      // ONE break, executing nothing from the batch; the resume settles the rest.
      if (pendingApproval.length > 0 || clientCalls.length > 0) {
        if (pendingApproval.length > 0) {
          pendingApprovals = await signApprovalRequests(
            plan.requests,
            options,
            deps,
            durable?.runId,
          );
        }
        const handoffMessage = commitHandoffOnBreak();
        const sr = toStepResult(
          step,
          toolCalls,
          handoffDecision?.results ?? [],
          steps.length,
          handoffMessage,
        );
        steps.push(sr);
        options.onStepFinish?.(sr);
        if (lo && stepSpan) {
          emitStepCompleted(
            lo,
            options,
            stepSpan,
            stepIndex,
            sr,
            denied,
            durableUsage(durable, totalUsage),
          );
        }
        if (durable) {
          await saveCheckpoint(
            durable,
            deps,
            options,
            'suspended',
            messages,
            totalUsage,
            pendingApprovals,
          );
        }
        suspend = {
          reason: pendingApproval.length > 0 ? 'approval' : 'client-tool',
          pendingApprovalCount: pendingApprovals?.length ?? 0,
          // Only REAL client tools are pending on the caller (1.9) — a
          // hallucinated name self-healed inside the step instead, and a blocked
          // one never became the caller's problem (2.0).
          pendingToolCount: clientCalls.length,
          ...checkpointRef(),
        };
        break;
      }

      let toolResults;
      try {
        toolResults = await executeTools(execCalls, stepTools, options, messages, denied, extras);
      } catch (err) {
        if (!(err instanceof SubAgentSuspension)) throw err;
        // A durable sub-agent suspended: no tool message is appended for the
        // EXECUTED calls — their tool_use stays unanswered and the resume leg's
        // settle re-executes them, which resumes the child checkpoint. The
        // transfer is not one of them: it never executes, so its answer (and the
        // swap) is committed here rather than deferred to a leg that would find
        // no producer for it.
        pendingApprovals = err.approvals;
        const handoffMessage = commitHandoffOnBreak();
        const sr = toStepResult(
          step,
          toolCalls,
          handoffDecision?.results ?? [],
          steps.length,
          handoffMessage,
        );
        steps.push(sr);
        options.onStepFinish?.(sr);
        if (lo && stepSpan) {
          emitStepCompleted(
            lo,
            options,
            stepSpan,
            stepIndex,
            sr,
            denied,
            durableUsage(durable, totalUsage),
          );
        }
        if (durable) {
          await saveCheckpoint(
            durable,
            deps,
            options,
            'suspended',
            messages,
            totalUsage,
            err.approvals,
          );
        }
        suspend = {
          reason: 'sub-agent-approval',
          pendingApprovalCount: err.approvals.length,
          pendingToolCount: 0,
          ...checkpointRef(),
        };
        break;
      }
      // The step's own budget covers its tool executions (1.9): if it expired
      // while they ran, the step is over — fail here rather than feeding results
      // back into a model call that can no longer be paid for.
      assertStepDeadline();
      // Handoff (2.0): every transfer `tool_use_id` is answered from the decision
      // taken above — the first with the transfer confirmation, its siblings (and
      // everything, once the budget is spent) with a self-healing is_error.
      // Merged back into the model's own call order so the turn reads the way it
      // was issued.
      if (handoffDecision) {
        toolResults = mergeResultsInCallOrder(toolCalls, toolResults, handoffDecision.results);
      }
      const toolResultMessage: Message = {
        role: 'tool',
        content: toolResults.map(toToolResultPart),
      };
      messages = [...messages, toolResultMessage]; // EVERY tool_use answered (Anthropic 400 guard)
      appended.push(toolResultMessage);
      chatMessages = [...chatMessages, toolResultMessage];

      // The SWAP, once the turn is complete: from here the run is a different
      // agent. `messages` is REWRITTEN (new system turn) rather than appended to
      // — `appended`/`chatMessages` must not grow a turn the caller never sent —
      // and both wires are rebuilt so the next call carries the new catalog.
      if (handoffDecision?.accepted) {
        const swap = applyHandoffSwap(
          handoffDecision.accepted,
          active,
          handoffTools,
          messages,
          stepIndex,
        );
        active = swap.active;
        messages = swap.messages;
        handoffLog.push(swap.entry);
        ownTools = active.tools;
        tools = mergeMcpTools(mcp, ownTools, warn);
        fullWire = await buildWireTools(tools, options.toolChoice, options.maxToolConcurrency);
        staticWire = filterWireTools(fullWire, options.activeTools, deps.logger);
        // Compaction is measured against — and summarized by — whoever is
        // driving: the target's context window is not the outgoing agent's.
        retargetCompaction(compactionRunner, options, deps, active.model);
        if (durable) durable.handoff = { to: active.name!, count: active.handoffCount };
      }

      const sr = toStepResult(step, toolCalls, toolResults, steps.length, toolResultMessage);
      steps.push(sr);
      options.onStepFinish?.(sr);
      if (lo && stepSpan) {
        emitStepCompleted(
          lo,
          options,
          stepSpan,
          stepIndex,
          sr,
          denied,
          durableUsage(durable, totalUsage),
        );
      }

      // Denials are deliberate, not tool failures — exclude from the runaway
      // guard. A refused HANDOFF (budget spent, or a sibling transfer in the
      // same batch) is the same kind of verdict, so it is excluded too: the
      // model is being told to carry on, not failing at anything.
      const handoffIds = handoffDecision
        ? new Set(handoffDecision.results.map((r) => r.toolCallId))
        : undefined;
      if (
        bumpErrorGuard(
          errorCounters,
          toolResults.filter((r) => !denied.has(r.toolCallId) && !handoffIds?.has(r.toolCallId)),
        )
      ) {
        endReason = 'runaway-tool-errors';
        if (durable) {
          await saveCheckpoint(durable, deps, options, 'completed', messages, totalUsage);
        }
        break;
      }
      const runUsage = durableUsage(durable, totalUsage);
      const costUSD = options.execution
        ? options.execution.ledger.totals().committed.usd
        : wantCost && usageCost
          ? (await usageCost.flush()).costUsd
          : undefined;
      const stop = await shouldStop(stopConditions, steps, {
        usage: runUsage,
        costUSD,
        elapsedMs: deps.clock.now() - startedAt,
      });
      if (stop.stop) {
        stoppedBy = stop.stoppedBy;
        endReason = stop.stoppedBy !== undefined ? 'stop-condition' : 'max-steps';
        if (durable) {
          await saveCheckpoint(durable, deps, options, 'completed', messages, totalUsage);
        }
        break;
      }
      if (durable) {
        await saveCheckpoint(durable, deps, options, 'running', messages, totalUsage);
      }
    }

    return done();
  } catch (err) {
    if (lo) {
      endLoopObserve(lo, deps, options, {
        finishReason: 'error',
        endReason,
        stepCount: steps.length,
        usage: withTotal(totalUsage),
        error: err,
      });
    }
    throw err;
  } finally {
    // Release the step deadline on EVERY exit (break, return, throw): an
    // un-cancelled host timer keeps a Node process (and a test run) alive.
    stepTimeout?.clear();
    // Same reason, one layer up (2.0): every exit — completion, suspension,
    // throw — releases the connections THIS run opened. Borrowed and pooled
    // clients are never touched, and a failing teardown only logs.
    await closeMcp(mcp, deps);
  }
}
