// @ts-nocheck
// Unit - the async context the rest of a request runs in
// (http/utils/async-context). What it does for middleware is in
// tests/integration/middleware-context.test.ts.
import { beforeAll, describe, it, expect } from '@jest/globals';
import { AsyncLocalStorage, AsyncResource, createHook } from 'async_hooks';
import { execFile } from 'child_process';
import * as path from 'path';
import { inspect, promisify } from 'util';
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import {
  Apart,
  AsyncContext,
  callInKeptContext,
  goOnKeeping,
  goOn,
  handedOver,
  handOver,
  keepContext,
  keptContext,
} from '../../../src/core/http/utils/async-context.js';
import {
  dispatchMiddleware,
  WAIT_UNLESS_ANSWERED,
} from '../../../src/core/http/utils/middleware-dispatch.js';

const storage = new AsyncLocalStorage<string>();
const value = () => storage.getStore();
/** What storage holds in the context kept for `res`. */
const inKept = (res: object) => keptContext(res)?.runInAsyncScope(value);

describe('the context kept for a request', () => {
  it('is gone on in when another one than the current is kept', () => {
    const res = {};
    expect(goOn(res, undefined, value, undefined)).toBeUndefined();
    storage.run('kept', () => keepContext(res, new AsyncContext()));
    expect(value()).toBeUndefined();
    expect(goOn(res, undefined, value, undefined)).toBe('kept');
    // From inside it, directly: what was entered since is still there
    const kept = keptContext(res);
    kept.runInAsyncScope(() => {
      storage.enterWith('since');
      expect(goOn(res, kept, value, undefined)).toBe('since');
    });
    expect(value()).toBeUndefined();
  });

  it('passes on the receiver, the arguments, the result and what is thrown', () => {
    const res = {};
    const call = function (this: unknown, a: number, b: number) {
      return [this, a, b];
    };
    const fail = () => {
      throw new Error('mine');
    };
    for (const keep of [() => {}, () => keepContext(res, new AsyncContext())]) {
      keep();
      expect(goOn(res, undefined, call, 'self', 1, 2)).toEqual(['self', 1, 2]);
      expect(() => goOn(res, undefined, fail, undefined)).toThrow('mine');
    }
  });

  it('is handed over to a caller that goes on in one of its own', () => {
    // What a caller sees, after `act` was done in between
    const after = (act: (res: object) => void) => {
      const res = {};
      const [caller, callee] = storage.run('outer', () => [new AsyncContext(), new AsyncContext()]);
      callee.runInAsyncScope(() => {
        const held = handOver(res, undefined);
        goOnKeeping(res, undefined, act, res);
        handedOver(res, undefined, held);
      });
      return caller.runInAsyncScope(() => goOn(res, undefined, value, undefined));
    };
    expect(after(() => {})).toBe('outer');
    expect(after(() => storage.enterWith('entered'))).toBe('entered');
    // ... but not in place of one that was kept meanwhile
    const keeps = (res: object) => {
      storage.run('newer', () => keepContext(res, new AsyncContext()));
      storage.enterWith('older');
    };
    expect(after(keeps)).toBe('newer');
  });

  it('is where a middleware left it, when it was called in the one kept', () => {
    const res = {};
    const enter = (name: string) => storage.enterWith(name);
    const none = () => undefined;
    // (with none kept it is called as it is)
    new AsyncResource('REQUEST').runInAsyncScope(() => {
      callInKeptContext(res, undefined, none, enter, 'direct');
      expect([value(), keptContext(res)]).toEqual(['direct', undefined]);
      expect(goOnKeeping(res, undefined, value)).toBe('direct');
    });

    keepContext(res, new AsyncContext());
    callInKeptContext(res, keptContext(res), none, enter, 'left');
    expect([value(), inKept(res)]).toEqual([undefined, 'left']);
    // ... also when it threw
    const throws = () => {
      storage.enterWith('thrown');
      throw new Error('mine');
    };
    expect(() => goOnKeeping(res, undefined, throws)).toThrow('mine');
    expect(inKept(res)).toBe('thrown');
    // ... but not in place of one that was kept meanwhile
    const keeps = () => {
      storage.run('newer', () => keepContext(res, new AsyncContext()));
      storage.enterWith('older');
    };
    goOnKeeping(res, undefined, keeps);
    expect(inKept(res)).toBe('newer');
  });

  it('is where a query is sent that waits to be waited for', async () => {
    const res = {};
    keepContext(res, new AsyncContext());
    const seen: any[] = [];
    const lazy = () => {
      storage.enterWith('mine');
      return { then: (ok: any) => (seen.push(value()), ok('rows')) };
    };
    await expect(goOnKeeping(res, undefined, lazy)).resolves.toBe('rows');
    expect(seen).toEqual(['mine']);
  });

  it('is done without where a response takes no properties', () => {
    const res = Object.freeze({});
    expect(() => keepContext(res, new AsyncContext())).not.toThrow();
    expect(keptContext(res)).toBeUndefined();
    expect(goOn(res, undefined, () => 'went on', undefined)).toBe('went on');
  });

  it('does not show what is stored', () => {
    const res = {};
    storage.run('a token', () => keepContext(res, new AsyncContext()));
    expect(inspect(res, { depth: 9 })).not.toContain('a token');
    expect([Object.keys(res), JSON.stringify(res)]).toEqual([[], '{}']);
  });
});

// What the rest of a request sees in two storages, after a middleware that did
// this. The first one had a value when it was called.
describe('the rest of a request sees', () => {
  const one = new AsyncLocalStorage<string>();
  const two = new AsyncLocalStorage<string>();
  // (The first request that has something stored is not looked at as closely.)
  beforeAll(() => {
    const first: any = (_q: any, _r: any, next: any) => one.run('first', next);
    dispatchMiddleware([first], {} as any, {} as any, 0, undefined, WAIT_UNLESS_ANSWERED);
  });
  type Next = () => void;
  const CASES: Array<[string, (next: Next) => void, string | undefined, string | undefined]> = [
    ['next()', next => next(), 'before', undefined],
    ['run(new, next)', next => two.run('new', next), 'before', 'new'],
    ['run(new, next), over a value', next => one.run('new', next), 'new', undefined],
    ['enterWith(new), next()', next => (two.enterWith('new'), next()), 'before', 'new'],
    [
      'enterWith(new), next(), over a value',
      next => (one.enterWith('new'), next()),
      'new',
      undefined,
    ],
    ['next(), enterWith(new)', next => (next(), two.enterWith('new')), 'before', 'new'],
    [
      'next(), enterWith(new), over a value',
      next => (next(), one.enterWith('new')),
      'new',
      undefined,
    ],
    [
      'run(new, next), and enterWith() behind it',
      next => (one.run('new', next), two.enterWith('later')),
      'new',
      'later',
    ],
    [
      'run(new, next) of the other, and enterWith() behind it',
      next => (two.run('new', next), one.enterWith('later')),
      'later',
      'new',
    ],
    [
      'enterWith(), and run(new, next) behind it',
      next => (two.enterWith('first'), one.run('new', next)),
      'new',
      'first',
    ],
    [
      'enterWith(), and run(new, next) of the same',
      next => (one.enterWith('first'), one.run('new', next)),
      'new',
      undefined,
    ],
    ['two runs', next => one.run('new', () => two.run('newer', next)), 'new', 'newer'],
    ['a run that is over', next => (one.run('new', () => {}), next()), 'before', undefined],
    ['exit(next)', next => one.exit(next), undefined, undefined],
    [
      'enterWith(undefined), next()',
      next => (one.enterWith(undefined), next()),
      undefined,
      undefined,
    ],
    [
      'next(), enterWith(undefined)',
      next => (next(), one.enterWith(undefined)),
      undefined,
      undefined,
    ],
    // (It was given both, and next() says which.)
    [
      'enterWith(new), next(), enterWith()',
      next => (one.enterWith('new'), next(), one.enterWith('later')),
      'new',
      undefined,
    ],
  ];
  for (const behind of [false, true]) {
    it.each(CASES)(
      `${behind ? 'behind a middleware with run(), ' : ''}%s`,
      (_name, middleware, first, second) => {
        const res: any = {};
        const seen: any[] = [];
        const other = new AsyncLocalStorage<string>();
        const chain: any[] = [
          (_q: any, _r: any, next: Next) => middleware(next),
          (_q: any, _r: any, next: Next) => {
            seen.push(one.getStore(), two.getStore());
            next();
          },
        ];
        if (behind) chain.unshift((_q: any, _r: any, next: Next) => other.run('kept', next));
        new AsyncResource('REQUEST').runInAsyncScope(() => {
          one.enterWith('before');
          dispatchMiddleware(chain, {} as any, res, 0, undefined, WAIT_UNLESS_ANSWERED);
          // ... and what comes behind the chain
          goOn(
            res,
            undefined,
            () => seen.push(one.getStore(), two.getStore(), other.getStore()),
            undefined
          );
        });
        const kept = behind ? 'kept' : undefined;
        expect(seen).toEqual([first, second, first, second, kept]);
        expect([one.getStore(), two.getStore()]).toEqual([undefined, undefined]);
      }
    );
  }
});

// (Before Node.js 24 what a scope was given is on the object of that scope, and not
// yet on what the request came in.)
it('the rest of a request sees what was entered in a scope of the middleware', () => {
  for (const user of ['ann', 'bob']) {
    const fresh = new AsyncLocalStorage<string>();
    const res = {};
    const scoped: any = (_req: any, _res: any, next: () => void) =>
      new AsyncResource('SCOPE').runInAsyncScope(() => {
        fresh.enterWith(user);
        next();
      });
    new AsyncResource('REQUEST').runInAsyncScope(() => {
      dispatchMiddleware([scoped], {} as any, res as any, 0, undefined, WAIT_UNLESS_ANSWERED);
      expect(goOn(res, undefined, () => fresh.getStore(), undefined)).toBe(user);
      expect(fresh.getStore()).toBeUndefined();
    });
  }
});

// The same for chains of middleware that store, run and call next() in any order.
// What the next one has to see follows from what really was there when one was
// called, when it called next() and when it returned.
it('the rest of a request sees what next() was given, or else what was left', () => {
  let seed = 1;
  const any = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const storages = [0, 1, 2].map(() => new AsyncLocalStorage<number>());
  const look = () => storages.map(s => s.getStore());
  let value = 0;
  // Up to three steps, one of which is next(), maybe inside a run()
  const act = (next: (() => void) | undefined, depth = 0) => {
    const steps = any(3);
    const at = next ? any(steps + 1) : -1;
    for (let i = 0; i <= steps; i++) {
      const s = storages[any(3)];
      const v = any(4) ? ++value : undefined;
      if (i !== at) any(3) || depth > 1 ? s.enterWith(v) : s.run(v, act, undefined, depth + 1);
      else any(2) && depth < 2 ? s.run(v, act, next, depth + 1) : next();
    }
  };
  for (let chain = 0; chain < 3000; chain++) {
    const wanted: any[] = [];
    const seen: any[] = [];
    const middleware = (_req: any, _res: any, next: () => void) => {
      const before = look();
      seen.push(before);
      let given: any[] = [];
      act(() => ((given = look()), next()));
      wanted.push(look().map((left, i) => (given[i] !== before[i] ? given[i] : left)));
    };
    new AsyncResource('REQUEST').runInAsyncScope(() => {
      act(undefined);
      wanted.push(look());
      const res: any = {};
      const list = Array.from({ length: 1 + any(4) }, () => middleware);
      dispatchMiddleware(list as any, {} as any, res, 0, undefined, WAIT_UNLESS_ANSWERED);
      goOn(res, undefined, () => seen.push(look()), undefined);
    });
    expect({ chain, seen }).toEqual({ chain, seen: wanted });
  }
});

// Node.js 20 and 22 keep track of contexts only once a storage has been used. (In
// a process of its own: under jest, one has been.)
describe('contexts are tracked from the start', () => {
  const run = async (what: string) => {
    const fixture = path.join(__dirname, '../../fixtures/context/tracking.ts');
    const args = [require.resolve('tsx/cli'), fixture, what];
    const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 25000 });
    return JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? 'null');
  };
  // (From 24 on they always are, and nothing is done for it. Both can be told to
  // do as the other does, so it is looked at how this one does.)
  const needed = storage.run('any', () =>
    Object.getOwnPropertySymbols(new AsyncResource('ANY')).some(
      key => key.description === 'kResourceStore'
    )
  );
  it.each([
    ['requests', 'for the first requests of a server', [false, true, true, false, false]],
    ['time', 'for its first minutes', [false, true, true, false, false]],
    ['own', 'and on, if the application has a storage', [false, true, true, true, true]],
    ['serverless', 'and on, on a serverless runtime', [false, true, true, true, true]],
    // (told twice about the first)
    ['close', 'until the last one is closed', [false, true, true, true, false, true]],
  ])('%s: %s', async (what, _name, states) => {
    expect(await run(what)).toEqual(needed ? states : states.map(() => false));
  });
});

it('several requests in one callback do not see each other', () => {
  const seen: string[] = [];
  // What each enters, if anything, and what it finds before
  const handle = function (this: unknown, name?: string) {
    seen.push(`${this}:${value() ?? '-'}`);
    if (name) storage.enterWith(name);
  };
  const names = [undefined, 'a', undefined, 'b', 'c', undefined, undefined];
  const all = (outer: string) => {
    seen.length = 0;
    const apart = new Apart();
    for (const name of names) {
      const own = apart.next();
      if (own === undefined) handle.call('me', name);
      else own.runInAsyncScope(handle, 'me', name);
    }
    expect(seen).toEqual(names.map(() => `me:${outer}`));
  };
  // The callback comes with nothing, and with something
  new AsyncResource('CALLBACK').runInAsyncScope(all, undefined, '-');
  storage.run('outer', all, 'outer');
});

it('a context is reported as gone to tools that keep something for each async resource', async () => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc');
  const alive = new Set<number>();
  const hook = createHook({
    init: (id, type) => void (type === 'MOROREQUEST' && alive.add(id)),
    destroy: id => void alive.delete(id),
  }).enable();
  try {
    for (let i = 0; i < 200; i++) keepContext({}, new AsyncContext());
    expect(alive.size).toBe(200);
    for (let i = 0; i < 100 && alive.size > 0; i++) {
      gc();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(alive.size).toBe(0);
  } finally {
    hook.disable();
  }
});
