// @ts-nocheck
// Unit - the async context kept for a request (http/utils/async-context). What
// it does for middleware is in tests/integration/middleware-context.test.ts.
import { describe, it, expect } from '@jest/globals';
import { AsyncLocalStorage, AsyncResource, createHook } from 'async_hooks';
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import {
  callInAsyncContext,
  contextApart,
  currentAsyncContext,
  holdAsyncContext,
  inAsyncContext,
  keepAsyncContext,
  keptAsyncContext,
} from '../../../src/core/http/utils/async-context.js';

describe('the async context kept for a request', () => {
  const storage = new AsyncLocalStorage<string>();
  const value = () => storage.getStore();

  it('is the one that was current when it was kept', () => {
    const req = {};
    expect(inAsyncContext(req, value, undefined)).toBeUndefined();
    storage.run('kept', () => keepAsyncContext(req));
    expect(value()).toBeUndefined();
    expect(inAsyncContext(req, value, undefined)).toBe('kept');
    expect(value()).toBeUndefined();
  });

  it('passes on the receiver, the arguments, the result and what is thrown', () => {
    const req = {};
    const call = function (this: unknown, a: number, b: number) {
      return [this, a, b];
    };
    const fail = () => {
      throw new Error('mine');
    };
    for (const keep of [() => {}, () => keepAsyncContext(req)]) {
      keep();
      expect(inAsyncContext(req, call, 'self', 1, 2)).toEqual(['self', 1, 2]);
      expect(() => inAsyncContext(req, fail, undefined)).toThrow('mine');
    }
  });

  it('does not show on the request', () => {
    const req = { path: '/x' };
    storage.run('kept', () => keepAsyncContext(req));
    expect(keptAsyncContext(req)).toBeDefined();
    expect([Object.keys(req), JSON.stringify(req)]).toEqual([['path'], '{"path":"/x"}']);
  });

  it('is held only when there is none yet', () => {
    const req = {};
    storage.run('first', () => holdAsyncContext(req));
    storage.run('second', () => holdAsyncContext(req));
    expect(inAsyncContext(req, value, undefined)).toBe('first');
  });

  it('is where a middleware left it, unless its next() has said', () => {
    const req = {};
    const enter = (name: string) => storage.enterWith(name);
    keepAsyncContext(req);
    callInAsyncContext(req, () => false, enter, 'left');
    expect(inAsyncContext(req, value, undefined)).toBe('left');

    const before = keptAsyncContext(req);
    callInAsyncContext(req, () => true, enter, 'later');
    expect(keptAsyncContext(req)).toBe(before);

    // ... and also when it threw
    const throws = () => {
      storage.enterWith('thrown');
      throw new Error('mine');
    };
    expect(() => callInAsyncContext(req, () => false, throws)).toThrow('mine');
    expect(inAsyncContext(req, value, undefined)).toBe('thrown');
  });

  it('is its own for each of several requests in one callback', () => {
    const seen: string[] = [];
    // What each enters, if anything, and what it finds before
    const handle = function (this: unknown, name?: string) {
      seen.push(`${this}:${storage.getStore() ?? '-'}`);
      if (name) storage.enterWith(name);
    };
    const names = [undefined, 'a', undefined, 'b', 'c', undefined, undefined];
    const all = (outer: string) => {
      seen.length = 0;
      let first;
      for (const name of names) {
        const now = currentAsyncContext();
        const apart = contextApart((first ??= now), now);
        if (apart === undefined) handle.call('me', name);
        else apart.runInAsyncScope(handle, 'me', name);
      }
      expect(seen).toEqual(names.map(() => `me:${outer}`));
    };
    // The callback comes with nothing, and with something
    new AsyncResource('CALLBACK').runInAsyncScope(all, undefined, '-');
    storage.run('outer', all, 'outer');
  });

  it('is reported as gone to tools that keep something for each async resource', async () => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc');
    const alive = new Set<number>();
    const hook = createHook({
      init: (id, type) => void (type === 'MOROREQUEST' && alive.add(id)),
      destroy: id => void alive.delete(id),
    }).enable();
    try {
      for (let i = 0; i < 200; i++) keepAsyncContext({});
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
});
