// @ts-nocheck
// Whether Node.js keeps track of async contexts: before a server listens, once it
// does, before the end of the first requests (or minutes), after it, and when
// another server listens. And ('close') once two listen, once one of them is
// closed, once both are, and when one listens again.
// Prints one JSON list. (A process of its own: under jest, a storage has been
// used, and contexts are tracked for as long as it is.)
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import {
  countRequest,
  trackContexts,
  trackContextsAtFirst,
} from '../../../src/core/http/utils/async-context.js';

const what = process.argv[2];
// (It refuses a resource without a type then.)
const tracked = () => {
  try {
    new AsyncResource('');
    return false;
  } catch {
    return true;
  }
};
const states = [tracked()];

// The timer that ends it must not keep the process alive
let minutes: (() => void) | undefined;
const { setTimeout: real } = globalThis;
globalThis.setTimeout = ((fn: () => void, ms: number) => {
  const timer = real(fn, ms);
  if (ms !== 600_000) return timer;
  minutes = fn;
  return timer;
}) as any;
const closed = trackContextsAtFirst();
globalThis.setTimeout = real;
states.push(tracked());

if (what === 'close') {
  const other = trackContextsAtFirst();
  for (const close of [closed, closed, other]) {
    close();
    states.push(tracked());
  }
  trackContextsAtFirst();
  states.push(tracked());
  console.log(`RESULT ${JSON.stringify(states)}`);
  process.exit(0);
}
if (what === 'own') new AsyncLocalStorage().run(1, () => {});
if (what === 'serverless') trackContexts();
for (let i = 1; i < 100_000; i++) countRequest();
states.push(tracked());
if (what === 'time') minutes?.();
else countRequest();
states.push(tracked());
minutes?.();
trackContextsAtFirst();
states.push(tracked());
console.log(`RESULT ${JSON.stringify(states)}`);
