// The native engine's run-time figures (app.getEngineStats()), and the watch
// that says so when the engine has been closing connections to stay within
// its memory budget: those connections reach no handler and no access log.
import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  budgetWarning,
  listeningEngineStats,
  readEngineStats,
  releaseEngineWatch,
  resetEngineWatchForTesting,
  retainEngineWatch,
} from '../../../src/core/http/utils/engine-stats.js';

const MB = 1024 * 1024;

// An engine as probe() describes it, with totals the test moves
function fakeEngine(budget: Record<string, unknown> = {}) {
  const state = {
    held: 0,
    limit: 512 * MB,
    shed: 0,
    evicted: 0,
    refused: 0,
    connections: 0,
    sockets: 1024 * MB,
    receiveBuffer: 0,
    resized: 0,
    fresh: 0,
    ...budget,
  };
  return {
    state,
    probes: 0,
    probe() {
      this.probes++;
      return {
        ok: true,
        connections: { open: 12, resting: 9 },
        requestStates: { pooled: 3, bytes: 4096 },
        bufferBudget: { ...state },
        turns: { cut: 2, waiting: 1 },
      };
    },
  };
}

function harness() {
  let now = 1_000_000;
  const timers: Array<{ fn: () => void; ms: number; unrefed: boolean; cleared: boolean }> = [];
  const warnings: string[] = [];
  return {
    timers,
    warnings,
    logger: { warn: (message: string) => void warnings.push(message) },
    deps: {
      now: () => now,
      setTimer: (fn: () => void, ms: number) => {
        const entry = { fn, ms, unrefed: false, cleared: false };
        timers.push(entry);
        return { entry, unref: () => void (entry.unrefed = true) };
      },
      clearTimer: (timer: any) => void (timer.entry.cleared = true),
    },
    // One read of the totals, `seconds` later
    tick(seconds = 15) {
      now += seconds * 1000;
      timers[0].fn();
    },
  };
}

describe('engine stats', () => {
  it("gives the engine's figures under the framework's names", () => {
    const engine = fakeEngine({ held: 5 * MB, shed: 4, evicted: 3, refused: 2, fresh: 700 });

    expect(readEngineStats(engine)).toEqual({
      connections: { open: 12, resting: 9 },
      memoryBudget: {
        held: 5 * MB,
        limit: 512 * MB,
        shed: 4,
        evicted: 3,
        refused: 2,
        socketLimit: 1024 * MB,
        receiveBuffer: 0,
        unreadAtAccept: 700,
      },
      loop: { cut: 2, waiting: 1 },
      requestStates: { pooled: 3, bytes: 4096 },
    });
    // The module namespace of an ESM import works as the module does
    expect(readEngineStats({ default: engine })?.memoryBudget.shed).toBe(4);
  });

  it('reads an engine with no budget as unbounded, and fields it does not report as zero', () => {
    // Engine 1.2.4: no socket budget, no refusals at accept
    const engine = {
      probe: () => ({ bufferBudget: { held: 1, limit: Infinity, shed: 0, evicted: 0 } }),
    };

    expect(readEngineStats(engine)).toEqual({
      connections: { open: 0, resting: 0 },
      memoryBudget: {
        held: 1,
        limit: Infinity,
        shed: 0,
        evicted: 0,
        refused: 0,
        socketLimit: Infinity,
        receiveBuffer: 0,
        unreadAtAccept: 0,
      },
      loop: { cut: 0, waiting: 0 },
      requestStates: { pooled: 0, bytes: 0 },
    });
  });

  it('is null for an engine that keeps no budget or cannot be asked', () => {
    expect(readEngineStats({ probe: () => ({ ok: true, connections: { open: 1 } }) })).toBeNull();
    expect(
      readEngineStats({
        probe: () => {
          throw new Error('no binary');
        },
      })
    ).toBeNull();
    expect(readEngineStats({})).toBeNull();
    expect(readEngineStats(null)).toBeNull();
  });
});

describe('memory budget watch', () => {
  beforeEach(() => resetEngineWatchForTesting());

  it('reads the totals every quarter of a minute on a timer that holds nothing open', () => {
    const engine = fakeEngine();
    const h = harness();

    retainEngineWatch(engine, h.logger, h.deps);

    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(15_000);
    expect(h.timers[0].unrefed).toBe(true);
    h.tick();
    h.tick();
    expect(h.warnings).toEqual([]);
  });

  it('says what was closed, by the read that finds it', () => {
    // Totals from before this server listened are not this watch's news
    const engine = fakeEngine({ shed: 100, refused: 7 });
    const h = harness();
    retainEngineWatch(engine, h.logger, h.deps);
    h.tick();
    expect(h.warnings).toEqual([]);

    engine.state.shed += 1200;
    engine.state.evicted += 30;
    engine.state.refused += 1;
    engine.state.held = 480 * MB;
    h.tick();

    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toBe(
      'The native engine closed 1,231 connections in the last 15 s to stay within its memory budget: ' +
        '1,200 while a request was still arriving (503, or close code 1013 on a WebSocket), ' +
        '30 that had stopped sending or reading, ' +
        '1 as they were accepted (reset, no response). ' +
        'This thread holds 480 MB in buffers; its share of the budget is 512 MB. ' +
        'If these clients were legitimate, raise server.limits.memoryBudget; ' +
        'app.getEngineStats() has the live figures.'
    );
  });

  it('names only the kinds of closure that happened', () => {
    const stats = readEngineStats(fakeEngine({ held: MB / 2, limit: 8 * MB }))!;

    const message = budgetWarning({ shed: 0, evicted: 0, refused: 1 }, stats, 15);

    expect(message).toContain('closed 1 connection in the last 15 s');
    expect(message).toContain('budget: 1 as they were accepted (reset, no response). ');
    expect(message).toContain('holds 0.5 MB in buffers; its share of the budget is 8 MB');
    expect(message).not.toContain('still arriving');
    expect(message).not.toContain('stopped sending');
  });

  it('warns at most once a minute, and the next warning carries what came in between', () => {
    const engine = fakeEngine();
    const h = harness();
    retainEngineWatch(engine, h.logger, h.deps);

    engine.state.shed = 5;
    h.tick();
    expect(h.warnings).toHaveLength(1);

    // Three more reads inside the minute, each finding more
    for (const total of [9, 14, 20]) {
      engine.state.shed = total;
      h.tick();
    }
    expect(h.warnings).toHaveLength(1);

    h.tick();
    expect(h.warnings).toHaveLength(2);
    expect(h.warnings[1]).toContain('closed 15 connections in the last 60 s');

    // Nothing new: nothing said, however long it stays quiet
    for (let i = 0; i < 10; i++) h.tick();
    expect(h.warnings).toHaveLength(2);

    // The window of a later warning starts at the last quiet read
    engine.state.refused = 3;
    h.tick();
    expect(h.warnings).toHaveLength(3);
    expect(h.warnings[2]).toContain('closed 3 connections in the last 15 s');
  });

  it('is one watch for all the servers of a thread, ended by the last to close', () => {
    const engine = fakeEngine();
    const h = harness();

    expect(listeningEngineStats()).toBeNull();
    retainEngineWatch(engine, h.logger, h.deps);
    retainEngineWatch(engine, h.logger, h.deps);
    expect(h.timers).toHaveLength(1);
    expect(listeningEngineStats()?.connections.open).toBe(12);

    releaseEngineWatch();
    expect(h.timers[0].cleared).toBe(false);
    expect(listeningEngineStats()).not.toBeNull();

    releaseEngineWatch();
    expect(h.timers[0].cleared).toBe(true);
    expect(listeningEngineStats()).toBeNull();
    // A close with no listen before it changes nothing
    releaseEngineWatch();
    expect(listeningEngineStats()).toBeNull();
  });

  it('starts no timer for an engine without a budget, and survives a logger that throws', () => {
    const h = harness();
    retainEngineWatch({ probe: () => ({ ok: true }) }, h.logger, h.deps);
    expect(h.timers).toHaveLength(0);
    releaseEngineWatch();

    const engine = fakeEngine();
    retainEngineWatch(
      engine,
      {
        warn: () => {
          throw new Error('logger down');
        },
      },
      h.deps
    );
    engine.state.shed = 1;
    expect(() => h.tick()).not.toThrow();
  });
});
