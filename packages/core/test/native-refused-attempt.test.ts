/**
 * native-refused-attempt.test.ts (2.6.2): what an attempt that did no work
 * costs a budget.
 *
 * A budgeted call reserves its worst case before every attempt, and the hold
 * closes on what the provider reported. An attempt whose outcome nobody knows
 * keeps its hold: the provider may still bill it. Through 2.6.1 that was also
 * the answer for an attempt the provider turned away as overloaded (529, 503)
 * and for a connection that never opened. On a model with a large output limit
 * the hold is most of a small budget, so the retry was refused and the run
 * ended `budget_exceeded` with nothing spent. Those attempts now close at zero,
 * as a 429 always did.
 */
import { describe, expect, it } from 'vitest';
import { runAgent } from '../src/agent-run';
import { createAnthropic } from '../src/anthropic';
import { createExecutionContext } from '../src/execution-policy';
import { generateText } from '../src/generate';
import type { PriceProvider } from '../src/types/deps';
import { immediateClock } from './fixtures/immediate-clock';
import { claudeTurn, overloaded, scriptedFetch, type ScriptStep } from './fixtures/wire-turns';

/** Claude Opus 5.6's list price: a full 128,000-token answer is $2.56. */
const priceProvider: PriceProvider = {
  priceUsage: (_model, usage) => (usage.inputTokens * 4 + usage.outputTokens * 20) / 1_000_000,
};
const answer = claudeTurn([{ type: 'text', text: 'done' }]);
const status = (code: number) => (): Response =>
  new Response(JSON.stringify({ type: 'error', error: { type: 'x', message: String(code) } }), {
    status: code,
    headers: { 'content-type': 'application/json' },
  });
const claude = (script: ScriptStep[]) => {
  const wire = scriptedFetch(script);
  return {
    model: createAnthropic({ apiKey: 'k', fetch: wire.fetch })('claude-opus-5-6'),
    calls: wire.calls,
  };
};
/** A clock whose backoff waits end at once. */
function hurried() {
  const { clock } = immediateClock();
  return {
    now: clock.now,
    setTimeout: (callback: () => void, ms: number) => {
      if (ms >= 60_000) return () => {};
      const timer = setImmediate(callback);
      return () => clearImmediate(timer);
    },
  };
}

/** The states one failed attempt and its retry leave in the ledger. */
async function states(first: ScriptStep): Promise<string[]> {
  const execution = createExecutionContext({});
  const { model } = claude([first, answer]);
  await generateText({
    model,
    prompt: 'hi',
    execution,
    maxRetries: 1,
    deps: { priceProvider, clock: hurried() },
  }).catch(() => {});
  return execution.ledger.snapshot().reservations.map((entry) => entry.state);
}

/** What undici rejects with: a bare `fetch failed` around the socket's own error. */
const fetchFailed = (code?: string) => ({
  throws: Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(code ?? 'other side closed'), code ? { code } : {}),
  }),
});

describe('an attempt the provider turned away', () => {
  it.each([
    ['a 529', overloaded],
    ['a 503', status(503)],
  ])('%s leaves room for the retry on a budget one call fits', async (_label, refusal) => {
    const { model, calls } = claude([refusal, answer]);
    const result = await runAgent({
      model,
      prompt: 'hi',
      budget: { usd: 3 },
      deps: { priceProvider, clock: hurried() },
    });
    expect(result).toMatchObject({ status: 'completed', output: 'done' });
    expect(calls()).toBe(2);
    // Ten input and five output tokens; nothing is held for the refused attempt.
    expect(result.accounting).toMatchObject({ spent: { usd: 0.00014 }, unknownUsd: 0 });
    expect(result.accounting?.committed.usd).toBeCloseTo(0.00014, 8);
  });

  it.each([429, 503, 529])('%i closes its hold at zero', async (code) => {
    expect(await states(status(code))).toEqual(['released', 'settled']);
  });

  it('413 closes its hold too: the request was too large to run', async () => {
    // A prompt that is too long is final here, so there is no retry to settle.
    expect(await states(status(413))).toEqual(['released']);
  });

  it.each([500, 502, 504])('%i keeps it: the provider may have run the call', async (code) => {
    expect(await states(status(code))).toEqual(['unknown', 'settled']);
  });
});

describe('an attempt that never reached the provider', () => {
  it.each([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EADDRNOTAVAIL',
    'UND_ERR_CONNECT_TIMEOUT',
    'CERT_HAS_EXPIRED',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ])('%s closes its hold at zero', async (code) => {
    expect(await states(fetchFailed(code))).toEqual(['released', 'settled']);
  });

  it('reads the code from the error itself too, as node:http reports it', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(await states({ throws: refused })).toEqual(['released', 'settled']);
  });

  it('goes by the system call when the error names one', async () => {
    // The same code can come from opening the connection or from using it.
    const socket = (code: string, syscall: string) => ({
      throws: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error(`${syscall} ${code}`), { code, syscall }),
      }),
    });
    expect(await states(socket('ETIMEDOUT', 'connect'))).toEqual(['released', 'settled']);
    expect(await states(socket('ETIMEDOUT', 'read'))).toEqual(['unknown', 'settled']);
    expect(await states(socket('EHOSTUNREACH', 'write'))).toEqual(['unknown', 'settled']);
  });

  it('counts a host with several addresses only when none of them connected', async () => {
    const attempts = (...syscalls: string[]) => ({
      throws: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(
          new AggregateError(
            syscalls.map((syscall) =>
              Object.assign(new Error(syscall), { code: 'ETIMEDOUT', syscall }),
            ),
          ),
          { code: 'ETIMEDOUT' },
        ),
      }),
    });
    expect(await states(attempts('connect', 'connect'))).toEqual(['released', 'settled']);
    expect(await states(attempts('connect', 'read'))).toEqual(['unknown', 'settled']);
  });

  it.each(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT'])(
    '%s keeps it: the request may have arrived',
    async (code) => {
      expect(await states(fetchFailed(code))).toEqual(['unknown', 'settled']);
    },
  );

  it('an error that names no code keeps it', async () => {
    expect(await states(fetchFailed())).toEqual(['unknown', 'settled']);
    expect(await states({ throws: new TypeError('Failed to fetch') })).toEqual([
      'unknown',
      'settled',
    ]);
  });
});
