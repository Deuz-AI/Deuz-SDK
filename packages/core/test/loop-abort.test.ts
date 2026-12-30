/**
 * loop-abort.test.ts (2.6.2): what a loop still does once its caller stopped it.
 *
 * `streamChat` ended at the turn an abort had cut: no tool, no further model
 * call, no checkpoint. `generateText` had no such check through 2.6.1. It ran
 * the cut turn's tool calls and asked the model again, and an abort while a
 * tool ran reached the natural-completion boundary: `doneWhen` and `verifyStep`
 * judged an empty answer, and the run was saved as completed. Both loops also
 * took a turn the transport itself aborted (an `AbortError` with no signal of
 * ours behind it) for a finished one.
 */
import { describe, expect, it, vi } from 'vitest';
import { generateText, streamChat } from '../src/index';
import { createAnthropic } from '../src/anthropic';
import { createInMemoryChatStore } from '../src/chat';
import type { GenerateTextOptions } from '../src/types/methods';
import type { AgentCheckpoint, SessionStore } from '../src/types/session';
import { sseResponse } from './fixtures/sse';
import { claudeTurn } from './fixtures/wire-turns';

const callTurn = claudeTurn(
  [
    { type: 'text', text: 'Charging.' },
    { type: 'tool_use', id: 'toolu_1', name: 'charge', json: '{"amount":10}' },
  ],
  'tool_use',
);
/** The whole call arrived; the turn's end did not. */
const cutTurn = callTurn.slice(0, callTurn.indexOf('event: message_delta'));
const parameters = {
  type: 'object' as const,
  properties: { amount: { type: 'number' as const } },
};
const messages = [{ role: 'user' as const, content: 'charge me' }];

/** Keeps the status of every checkpoint saved, in order. */
function sessions() {
  const saved: AgentCheckpoint['status'][] = [];
  const store: SessionStore = {
    save: (checkpoint) => void saved.push(checkpoint.status),
    load: () => undefined,
  };
  return { store, saved };
}

/** Delivers `text`, then ends the body with what `stop` returns, as an aborted transport does. */
function stopsAfter(text: string, stop: () => unknown): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(stop());
      else controller.enqueue(new TextEncoder().encode(text));
      sent = true;
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** The model over `replies`: call N gets `replies[N]`, a call whose signal is aborted is refused. */
function model(...replies: (() => Response)[]) {
  let calls = 0;
  const fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    return replies[Math.min(calls++, replies.length - 1)]!();
  }) as typeof globalThis.fetch;
  return { model: createAnthropic({ apiKey: 'k', fetch })('claude-opus-5-5'), calls: () => calls };
}

/** Runs the same call through either loop. */
const LOOPS = {
  generateText: async (options: GenerateTextOptions) => {
    const result = await generateText(options);
    return { finishReason: result.finishReason, text: result.text };
  },
  streamChat: async (options: GenerateTextOptions) => {
    const result = streamChat(options);
    let text = '';
    for await (const part of result.fullStream) {
      if (part.type === 'step-start') text = '';
      if (part.type === 'text-delta') text += part.text;
      if (part.type === 'error') throw part.error;
    }
    await result.consume?.();
    return { finishReason: await result.finishReason, text };
  },
};

describe.each(Object.entries(LOOPS))('%s: an aborted loop', (_name, run) => {
  it('dispatches no call of the turn the abort cut', async () => {
    const abort = new AbortController();
    const { store, saved } = sessions();
    const chat = createInMemoryChatStore();
    const execute = vi.fn(() => 'charged');
    const doneWhen = vi.fn(() => true);
    const verifyStep = vi.fn(() => ({ ok: true }));
    const wire = model(
      () =>
        stopsAfter(cutTurn, () => {
          abort.abort();
          return abort.signal.reason;
        }),
      () => sseResponse([claudeTurn([{ type: 'text', text: 'done' }])]),
    );
    const result = await run({
      model: wire.model,
      messages,
      tools: { charge: { parameters, execute } },
      maxSteps: 3,
      signal: abort.signal,
      session: { store, runId: 'r' },
      chat: { store: chat, chatId: 'c', scope: {} },
      doneWhen,
      verifyStep,
    });
    // What the caller already saw of the turn is still in the result.
    expect(result).toEqual({ finishReason: 'aborted', text: 'Charging.' });
    expect(execute).not.toHaveBeenCalled();
    expect(wire.calls()).toBe(1);
    expect(doneWhen).not.toHaveBeenCalled();
    expect(verifyStep).not.toHaveBeenCalled();
    // A checkpoint is written at a completed step only, and the chat keeps completed turns.
    expect(saved).toEqual([]);
    expect((await chat.loadChat('c'))?.messages).toEqual(messages);
  });

  it('keeps the run resumable when the abort comes while a tool runs', async () => {
    const abort = new AbortController();
    const { store, saved } = sessions();
    const execute = vi.fn(() => {
      abort.abort();
      return 'charged';
    });
    const doneWhen = vi.fn(() => true);
    const verifyStep = vi.fn(() => ({ ok: true }));
    const wire = model(() => sseResponse([callTurn]));
    const result = await run({
      model: wire.model,
      messages,
      tools: { charge: { parameters, execute } },
      maxSteps: 3,
      signal: abort.signal,
      session: { store, runId: 'r' },
      doneWhen,
      verifyStep,
    });
    expect(result).toEqual({ finishReason: 'aborted', text: '' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(wire.calls()).toBe(1);
    expect(doneWhen).not.toHaveBeenCalled();
    expect(verifyStep).not.toHaveBeenCalled();
    // The step whose tool ran is saved; the run is not marked completed.
    expect(saved).toEqual(['running']);
  });

  it('dispatches nothing of a turn the transport itself aborted', async () => {
    const execute = vi.fn(() => 'charged');
    const { store, saved } = sessions();
    const wire = model(
      () => stopsAfter(cutTurn, () => new DOMException('The operation was aborted.', 'AbortError')),
      () => sseResponse([claudeTurn([{ type: 'text', text: 'done' }])]),
    );
    const result = await run({
      model: wire.model,
      messages,
      tools: { charge: { parameters, execute } },
      maxSteps: 3,
      session: { store, runId: 'r' },
    });
    expect(result.finishReason).toBe('aborted');
    expect(execute).not.toHaveBeenCalled();
    expect(wire.calls()).toBe(1);
    expect(saved).toEqual([]);
  });
});

it('generateText returns completed steps only, so its messages can be sent again', async () => {
  const abort = new AbortController();
  const wire = model(
    () => sseResponse([callTurn]),
    () =>
      stopsAfter(cutTurn, () => {
        abort.abort();
        return abort.signal.reason;
      }),
  );
  const result = await generateText({
    model: wire.model,
    messages,
    tools: { charge: { parameters, execute: () => 'charged' } },
    maxSteps: 5,
    signal: abort.signal,
  });
  expect(result.finishReason).toBe('aborted');
  expect(result.steps).toHaveLength(1);
  // The cut turn's call has no result: no provider takes that history back.
  expect(result.response.messages.map((message) => message.role)).toEqual(['assistant', 'tool']);
  expect(result.toolCalls).toHaveLength(1);
});

it('streamChat closes the cut turn for the UI: its step says aborted, its call ends in error', async () => {
  const abort = new AbortController();
  const wire = model(() =>
    stopsAfter(cutTurn, () => {
      abort.abort();
      return abort.signal.reason;
    }),
  );
  const states: string[] = [];
  const finished: string[] = [];
  const result = streamChat({
    model: wire.model,
    messages,
    tools: { charge: { parameters, execute: () => 'charged' } },
    maxSteps: 3,
    signal: abort.signal,
  });
  for await (const part of result.fullStream) {
    if (part.type === 'tool-state') states.push(part.state);
    if (part.type === 'step-finish') finished.push(part.finishReason);
  }
  // Through 2.6.1 the step ended as `stop` and the call stayed `input-streaming`.
  expect(finished).toEqual(['aborted']);
  expect(states).toEqual(['input-streaming', 'error']);
});
