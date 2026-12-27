// The async context of a request: what AsyncLocalStorage.getStore() gives in
// its middleware and in its handler.
//
// What comes after a middleware runs in the context next() was called in. In
// Express it does because it runs inside that call; here a middleware has
// returned before the next one starts (whatever it does after next() comes
// first), so the context is kept at next() and entered again for the rest:
//
//   app.use((req, res, next) => storage.run(value, next));
//
// next() says so while the middleware runs, and until the promise it returned
// settles. A next() that a plain callback calls later does not: the callbacks
// of some libraries run in the context of whichever request opened their
// connection, and the rest of this one would have that request's user. It
// keeps the context the middleware itself left.
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';

/**
 * Where a request carries it. A symbol: a request that an application lists the
 * keys of, or writes as JSON (on a serverless runtime it is a plain object), is
 * what it was.
 */
export const ASYNC_CONTEXT = Symbol('moro.asyncContext');

interface Carrier {
  [ASYNC_CONTEXT]?: AsyncResource | undefined;
}

/**
 * The context that is current now, to go on in later. (Its end is reported to
 * tools that watch async resources, so not with requireManualDestroy: one that
 * keeps something for each, as cls-hooked does, would keep it for ever.)
 */
export function currentAsyncContext(): AsyncResource {
  return new AsyncResource('MOROREQUEST');
}

// Most applications have no AsyncLocalStorage, and to enter a context that
// holds nothing costs as much as one that does. From Node.js 24 on a resource
// has the storages of its context under a symbol of Node's own, undefined when
// there are none. What that symbol says is tried out here, once; where it does
// not say so (--no-async-context-frame, another runtime) every context is taken
// for one that holds something. So it is on Node.js 20 and 22, and nothing is
// tried out there: a storage that was used once, even if it is disabled again,
// leaves Node.js 20 with slower promises.
const STORED: symbol | undefined =
  Number.parseInt(process.versions?.node ?? '', 10) >= 24
    ? new AsyncResource('MOROREQUEST').runInAsyncScope(findStored)
    : undefined;

function findStored(): symbol | undefined {
  try {
    const storage = new AsyncLocalStorage<number>();
    const without = new AsyncResource('MOROREQUEST') as any;
    const within = storage.run(1, () => new AsyncResource('MOROREQUEST')) as any;
    storage.disable();
    return Object.getOwnPropertySymbols(without).find(
      key =>
        key.description === 'context_frame' &&
        without[key] === undefined &&
        within[key] !== undefined
    );
  } catch {
    // Another runtime with that version number, which does not have all of it
    // (Cloudflare Workers have no disable())
    return undefined;
  }
}

/**
 * What a server calls for each request, with an async context of its own each
 * time. Before Node.js 24 the context is kept on the resource of a callback,
 * and Node's HTTP/1.1 server has one for all requests of a connection: what one
 * of them gave enterWith(), its user say, was there for the next one, somebody
 * else's if a proxy keeps the connection open. From Node.js 24 on each callback
 * has its own, and `handle` is returned as it is. (@morojs/engine sees to it
 * itself from 1.4.3 on.)
 */
export function inOwnAsyncContext<Args extends unknown[]>(
  handle: (...args: Args) => unknown
): (...args: Args) => unknown {
  if (STORED !== undefined) return handle;
  return (...args) => currentAsyncContext().runInAsyncScope(handle, undefined, ...args);
}

/** Whether no storage has a value in `context`. false where that does not show. */
export function holdsNothing(context: AsyncResource): boolean {
  return STORED !== undefined && (context as any)[STORED] === undefined;
}

/**
 * For several requests that come in one callback: where to call the next one so
 * that it does not see what those before it gave enterWith(). undefined: right
 * here. `first` is the context the first one came in, `now` the current one.
 *
 * (A context of its own for every one would do as well, but a small HTTP/2
 * request took an eighth more CPU then. So the ones that come after requests
 * which left nothing are called as they are, and only what comes after one that
 * did leave something is called in the context the first one came in. Where
 * that does not show, each does get its own.)
 */
export function contextApart(first: AsyncResource, now: AsyncResource): AsyncResource | undefined {
  if (STORED === undefined) return now;
  return holdsNothing(now) ? undefined : first;
}

/**
 * The rest of the request runs in the context that is current now. (With none
 * kept so far it runs in the one the request came in, and a context that holds
 * nothing adds nothing to that.)
 */
export function keepAsyncContext(req: object): void {
  const context = currentAsyncContext();
  if ((req as Carrier)[ASYNC_CONTEXT] === undefined && holdsNothing(context)) return;
  (req as Carrier)[ASYNC_CONTEXT] = context;
}

/**
 * Keeps the context that is current now unless one is kept. For a chain that
 * goes on asynchronously: its caller goes on in a context of its own once it is
 * done, so what its middleware do from here on has to be handed over.
 */
export function holdAsyncContext(req: object): void {
  if ((req as Carrier)[ASYNC_CONTEXT] === undefined) {
    (req as Carrier)[ASYNC_CONTEXT] = currentAsyncContext();
  }
}

const SAME_CONTEXT = Symbol('moro.sameContext');

/**
 * Marks a middleware of the framework's own that leaves the context as it is
 * and calls next() in it: there is nothing to keep then. (Every application
 * that logs its requests has one.)
 */
export function inSameContext<T extends (...args: any[]) => any>(middleware: T): T {
  (middleware as any)[SAME_CONTEXT] = true;
  return middleware;
}

/** Whether next() of this middleware says in which context the rest runs. */
export function decidesAsyncContext(middleware: unknown): boolean {
  return (middleware as any)[SAME_CONTEXT] !== true;
}

/** The context kept last for the request; undefined while there is none. */
export function keptAsyncContext(req: object): AsyncResource | undefined {
  return (req as Carrier)[ASYNC_CONTEXT];
}

/** Calls `fn` in the context kept last for the request, or as it is without one. */
export function inAsyncContext<This, Args extends unknown[], Result>(
  req: object,
  fn: (this: This, ...args: Args) => Result,
  self: This,
  ...args: Args
): Result {
  const context = (req as Carrier)[ASYNC_CONTEXT];
  return context === undefined ? fn.apply(self, args) : context.runInAsyncScope(fn, self, ...args);
}

/**
 * Calls a middleware in the context kept last for its request. What it does to
 * that context itself, with enterWith(), would end with the call: unless its
 * next() has said by then where the rest runs (`decided`), that is where the
 * middleware left it.
 */
export function callInAsyncContext(
  req: object,
  decided: () => boolean,
  middleware: (...args: any[]) => any,
  ...args: any[]
): any {
  const context = (req as Carrier)[ASYNC_CONTEXT];
  if (context === undefined) return middleware(...args);
  return context.runInAsyncScope(callAndKeep, undefined, req, decided, middleware, args);
}

function callAndKeep(
  req: object,
  decided: () => boolean,
  middleware: (...args: any[]) => any,
  args: any[]
): any {
  try {
    return middleware(...args);
  } finally {
    if (!decided()) keepAsyncContext(req);
  }
}
