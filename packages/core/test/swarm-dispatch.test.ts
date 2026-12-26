/**
 * swarm-dispatch.test.ts (2.6.1) — an executor starts each task once.
 *
 * A task keeps its saved status, `pending`, until the commit that starts it
 * lands. Before 2.6.1 the scheduler went by that status alone, so a task whose
 * start was still being written was started again whenever another task finished
 * in the meantime: two agents did the same work, and a refund went out twice.
 */
import { describe, expect, it } from 'vitest';
import { createAgent } from '../src/agent';
import { createAnthropic } from '../src/anthropic';
import { createInMemorySwarmStore, createSwarm } from '../src/swarm';
import { sseResponse } from '../src/testing';
import type { SwarmCommit, SwarmEvent, SwarmStore } from '../src/types/swarm';
import { claudeTurn } from './fixtures/wire-turns';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Let everything that is ready to run do so. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (predicate()) return;
    await settle();
  }
  throw new Error('Condition not reached');
}

const count = (values: readonly string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
};

/** What `count` returns when every one of these happened exactly once. */
const once = (ids: readonly string[]): Record<string, number> =>
  Object.fromEntries(ids.map((id) => [id, 1]));

/** The IDs of the tasks that have an event of this type, one per event. */
async function tasksWith(events: AsyncIterable<SwarmEvent>, type: SwarmEvent['type']) {
  const ids: string[] = [];
  for await (const event of events) if (event.type === type) ids.push(event.taskId!);
  return ids;
}

/** A store that takes a moment to write, as one behind a network does. */
function slowStore(): SwarmStore {
  const inner = createInMemorySwarmStore();
  return {
    ...inner,
    async commit(change) {
      await settle();
      return inner.commit(change);
    },
  };
}

/** A store whose commits wait until the test lets each one through. */
function steppedStore() {
  const inner = createInMemorySwarmStore();
  const waiting: { change: SwarmCommit; open: () => void }[] = [];
  let free = false;
  const store: SwarmStore = {
    ...inner,
    async commit(change) {
      if (!free) await new Promise<void>((open) => waiting.push({ change, open }));
      return inner.commit(change);
    },
  };
  return {
    store,
    /** Let the next commit through and return what it writes. */
    async step(): Promise<SwarmCommit> {
      await until(() => waiting.length > 0);
      const { change, open } = waiting.shift()!;
      open();
      await settle();
      return change;
    },
    /** Stop holding commits back. */
    release() {
      free = true;
      for (const { open } of waiting.splice(0)) open();
    },
  };
}

describe('swarm dispatch (2.6.1)', () => {
  it('starts a task once when others finish before its start is recorded', async () => {
    const ran: string[] = [];
    const swarm = createSwarm({
      agents: {},
      store: createInMemorySwarmStore(),
      concurrency: 5,
      reducers: {
        work: {
          execute(_results, context) {
            ran.push(context.taskId);
            return 1;
          },
        },
      },
    });
    const ids = Array.from({ length: 30 }, (_, index) => `task-${index}`);
    const handle = await swarm.run({
      scope: 'tenant',
      tasks: ids.map((id) => ({ id, reducer: 'work' })),
    });
    const outcome = await handle.result;
    expect(outcome.run.status).toBe('completed');
    expect(count(ran)).toEqual(once(ids));
    expect(count(await tasksWith(handle.events(), 'task.started'))).toEqual(once(ids));
  });

  it("runs an agent's tool once when two other agents finish together", async () => {
    const refunded: string[] = [];
    // The model asks for the refund its prompt names, then answers.
    const model = createAnthropic({
      apiKey: 'test',
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = String(init?.body);
        const orderId = /order-\d+/.exec(body)![0];
        const refund = JSON.stringify({ orderId });
        return sseResponse([
          body.includes('tool_result')
            ? claudeTurn([{ type: 'text', text: 'Refunded.' }])
            : claudeTurn(
                [{ type: 'tool_use', id: `toolu_${orderId}`, name: 'refund', json: refund }],
                'tool_use',
              ),
        ]);
      }) as typeof fetch,
    })('claude-opus-5-5');
    const agent = createAgent({
      model,
      tools: {
        refund: {
          description: 'Refund an order.',
          parameters: { type: 'object', properties: { orderId: { type: 'string' } } },
          execute: (args) => {
            refunded.push((args as { orderId: string }).orderId);
            return 'refunded';
          },
        },
      },
    });
    let ended = 0;
    const together = gate();
    const swarm = createSwarm({
      agents: {
        clerk: {
          agent,
          // The last thing an agent task waits for: the first two end as one.
          async spawn() {
            if (++ended === 2) together.resolve();
            await together.promise;
            return [];
          },
        },
      },
      store: slowStore(),
      concurrency: 2,
    });
    const orders = ['order-1', 'order-2', 'order-3'];
    const handle = await swarm.run({
      scope: 'tenant',
      tasks: orders.map((id) => ({ id, agent: 'clerk', prompt: `Refund ${id}.` })),
    });
    const outcome = await handle.result;
    expect(outcome.tasks.map((task) => task.status)).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
    expect(count(refunded)).toEqual(once(orders));
  });

  it('cancels a task once when its start is still being written', async () => {
    const { store, step, release } = steppedStore();
    const finish: Record<string, () => void> = {};
    const swarm = createSwarm({
      agents: {},
      store,
      concurrency: 2,
      reducers: {
        work: {
          execute: (_results, context) =>
            new Promise((resolve) => {
              finish[context.taskId] = () => resolve(1);
              // Work that starts after the cancellation stops at once.
              if (context.signal.aborted) resolve(1);
            }),
        },
      },
    });
    const starting = swarm.run({
      scope: 'tenant',
      tasks: ['a', 'b', 'c'].map((id) => ({ id, reducer: 'work' })),
    });
    await step(); // the run's execution state
    const handle = await starting;
    await step(); // a starts
    await step(); // b starts
    await until(() => !!finish.a && !!finish.b);

    // Queued in this order: a's end, the cancellation, b's end.
    finish.a!();
    await settle();
    const cancelled = handle.cancel();
    finish.b!();
    await settle();
    expect((await step()).tasks).toMatchObject([{ task: { id: 'a' }, status: 'completed' }]);
    // a's end freed a slot, so c was taken up: its start waits behind these two.
    expect((await step()).run).toMatchObject({ cancelRequested: true });
    expect((await step()).tasks).toMatchObject([{ task: { id: 'b' }, status: 'completed' }]);
    release();

    await cancelled;
    const outcome = await handle.result;
    expect(outcome.run.status).toBe('cancelled');
    expect(outcome.tasks.map((task) => [task.task.id, task.status])).toEqual([
      ['a', 'completed'],
      ['b', 'completed'],
      ['c', 'cancelled'],
    ]);
    expect(await tasksWith(handle.events(), 'task.cancelled')).toEqual(['c']);
  });
});
