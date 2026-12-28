// The async context of a request: what AsyncLocalStorage.getStore() gives in
// its middleware and in its handler.
//
// A middleware has returned before the next one starts; what it does behind
// next() comes first. A context that is there only while next() is called is
// gone by then:
//
//   app.use((req, res, next) => storage.run(value, next));
//
// In Express the rest of the request runs inside that call. Here the context is
// looked at when next() is called, and the rest is run in it. What the
// middleware stores after next() is there for the rest as well (contextOfRest).
//
// Only a next() that is called while the middleware runs has a say. One that
// comes later, out of a promise or a callback, has none: the callbacks of some
// libraries run in the context of whichever request opened their connection,
// and it cannot be told from there whose context it is. The request then goes
// on in the context the middleware left, as it always did.
//
// The rule for the code that runs a request's middleware, phases and handler:
// what runs now is in the context kept last, or in a later state of it (code
// that is called directly may have changed it with enterWith()). `entered` is
// the context that was kept when it began. As long as that one still is, go on
// directly. Once another one is kept, that is the newer: go on in it. goOn()
// does that.
import {
  AsyncLocalStorage,
  AsyncResource,
  executionAsyncId,
  executionAsyncResource,
} from 'node:async_hooks';

/**
 * An async context, to go on in later. (Its end is reported to tools that watch
 * async resources, so not with requireManualDestroy: one that keeps something
 * for each, as cls-hooked does, would keep it for ever.)
 */
export class AsyncContext extends AsyncResource {
  constructor() {
    // (The second one is what Node.js takes by itself, but it takes six times as long
    // then, looking for options.)
    super('MOROREQUEST', executionAsyncId());
  }
  /** Printed with a response, it does not show what is stored: a user, a token. */
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[AsyncContext]';
  }
}

// ---- What a context holds ----

// Where Node.js keeps what the storages hold is not part of its interface, but
// it can be seen on a resource, under symbols of Node's own:
//
//  - from 24 on under one symbol, as a kind of Map from the storage to its
//    value: undefined when there is none, and the same object as long as
//    nothing is changed;
//  - before 24 (and with --no-async-context-frame) under one symbol for each
//    storage. A context is a property of the resource then: what is entered in a
//    callback is there for all that runs on the same resource.
//
// Which it is gets tried out here, once. Not on 20 and 22, where it is known:
// a storage that was used once, even if it is disabled again, leaves Node.js 20
// with slower promises. In another runtime (Bun, Deno, Cloudflare Workers)
// nothing can be seen, and a context is taken for one that holds something of its
// own.
const versions: Record<string, string | undefined> = process.versions ?? {};
const major = Number.parseInt(versions.node ?? '', 10);
/** Whether the context is kept on the resource of a callback. */
let onResource = major < 24 && isNode();
/** The symbol with all storages, where there is one. */
const STORED: symbol | undefined =
  major >= 24 || framesAskedFor()
    ? new AsyncResource('MOROREQUEST').runInAsyncScope(findStored)
    : undefined;

// Others call themselves Node.js as well (Bun, and Cloudflare Workers with
// nodejs_compat), but have nothing of its own on a resource
function isNode(): boolean {
  return Object.getOwnPropertySymbols(new AsyncResource('MOROREQUEST')).some(
    key => key.description === 'async_id_symbol'
  );
}

// Node.js 22 can be told to do as 24 does
function framesAskedFor(): boolean {
  if (!onResource) return false;
  const options = `${process.execArgv.join(' ')} ${process.env.NODE_OPTIONS ?? ''}`;
  return options.replaceAll('_', '-').includes('--experimental-async-context-frame');
}

function findStored(): symbol | undefined {
  try {
    const storage = new AsyncLocalStorage<number>();
    const make = () => new AsyncContext() as any;
    const [without, given] = [make(), make()];
    const [first, second] = storage.run(1, () => [make(), make()]);
    const other = storage.run(2, make);
    const found = Object.getOwnPropertySymbols(without).find(key => {
      if (key.description !== 'context_frame') return false;
      const value = (context: any) => context[key] && Map.prototype.get.call(context[key], storage);
      // (and one that is given it afterwards has it, as contextWith() does)
      given[key] = first[key];
      return (
        first[key] === second[key] &&
        value(first) === 1 &&
        value(other) === 2 &&
        value(without) === undefined &&
        given.runInAsyncScope(() => storage.getStore()) === 1
      );
    });
    storage.disable();
    onResource = Object.getOwnPropertySymbols(first).some(isStorage);
    return found;
  } catch {
    // Another runtime with that version number, which does not have all of it
    // (Cloudflare Workers have no disable())
    return undefined;
  }
}
function isStorage(key: symbol): boolean {
  return key.description === 'kResourceStore';
}
/** What else Node.js has on every resource. */
const NO_STORAGES = Object.getOwnPropertySymbols(new AsyncContext()).filter(key => !isStorage(key));

/**
 * What all storages hold, to be compared: what Node.js has under STORED, the same
 * object for as long as nothing is changed. Before Node.js 24 a context (or another
 * resource) that has it on itself. undefined: they hold nothing.
 */
export type Held = object | undefined;

function heldIn(context: AsyncContext): Held {
  return STORED === undefined ? context : (context as any)[STORED];
}

/** A context that holds `held`. */
function contextWith(held: Held): AsyncContext {
  if (STORED === undefined) return held as AsyncContext;
  const context = new AsyncContext();
  (context as any)[STORED] = held;
  return context;
}

/**
 * What Node.js has under STORED where this is called. To see it, it takes a
 * resource, which is given it as it is made. @morojs/engine can say so from 1.4.4
 * on, in a tenth of the time (askEngine).
 */
let storedNow = (): Held => (new AsyncResource('MOROREQUEST', 0) as any)[STORED as symbol];

/** What is held where this is called; undefined: nothing, as far as that shows at once. */
let heldNow = (): Held => {
  if (STORED !== undefined) return storedNow();
  return onResource && !inUse() ? undefined : new AsyncContext();
};

/**
 * The same ahead of a middleware (contextBefore). As it takes an object to look, only
 * once some middleware has called next() with something stored. That one itself is
 * taken to have found nothing: in the first request of a process with something
 * stored, a value it replaces after next(), or takes away before, may be the earlier
 * one of that request.
 */
let heldBefore = (): Held => (used && (onResource || STORED !== undefined) ? heldNow() : undefined);

/** Whether the engine says it: without an object, there is no reason not to look. */
let engineSays = false;

/**
 * Has the engine say what is stored, if it can: with `asyncContext`, its function
 * of that name.
 */
export function askEngine(asyncContext: unknown): void {
  if (STORED === undefined || engineSays || typeof asyncContext !== 'function') return;
  const says = asyncContext as typeof storedNow;
  const right = () => says() === heldIn(new AsyncContext());
  const storage = new AsyncLocalStorage<boolean>();
  // (In a scope of its own: run() leaves a trace behind.)
  engineSays = new AsyncContext().runInAsyncScope(
    () => right() && storage.run(true, () => says() !== undefined && right())
  );
  storage.disable();
  if (engineSays) storedNow = heldNow = heldBefore = says;
}

/** Calls `look` with each storage `held` knows of: itself, or its symbol. */
function forEachStorage(held: Held, look: (storage: unknown) => void): void {
  if (held === undefined) return;
  if (STORED !== undefined) forEach.call(held, (_value, storage) => look(storage));
  else {
    for (const key of Object.getOwnPropertySymbols(held)) {
      if (!NO_STORAGES.includes(key) && isStorage(key)) look(key);
    }
  }
}

function valueIn(held: Held, storage: unknown): unknown {
  if (held === undefined) return undefined;
  return STORED === undefined ? (held as any)[storage as symbol] : get.call(held, storage);
}
// (they are not the map's own: it has none of its methods)
const forEach: (this: object, look: (value: unknown, key: unknown) => void) => void =
  Map.prototype.forEach;
const get: (this: object, key: unknown) => unknown = Map.prototype.get;
const has: (this: object, key: unknown) => boolean = Map.prototype.has;
const size = Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get as (
  this: object
) => number;

/** `context`, but with the values `storages` have in `from`. */
function withValuesOf(from: Held, storages: unknown[], context: AsyncContext): AsyncContext {
  if (STORED === undefined) {
    // What enterWith() does. (The object is ours: it is the resource of nothing else.)
    for (const storage of storages) (context as any)[storage as symbol] = valueIn(from, storage);
    return context;
  }
  return context.runInAsyncScope(() => {
    for (const storage of storages) {
      (storage as AsyncLocalStorage<unknown>).enterWith(valueIn(from, storage));
    }
    return new AsyncContext();
  });
}

/** Whether a storage has been seen in use. */
let used = false;

/**
 * The same, found out, for where the context is on the resource. A storage in use
 * has Node.js check what it is given, and refuse a resource without a type: that
 * is quick to see. While the framework has one of its own in use (trackContexts),
 * it takes a look at how many there are.
 */
function inUse(): boolean {
  if (used) return true;
  if (tracks) {
    const mine = [tracking, owner].map(storage => (storage as any)?.kResourceStore);
    forEachStorage(new AsyncContext(), storage => {
      if (!mine.includes(storage)) used = true;
    });
  } else {
    try {
      new AsyncResource('', 0);
    } catch {
      used = true;
    }
  }
  return used;
}

// ---- Requests apart from each other ----

/**
 * What a server calls for each request, with an async context of its own each
 * time. Before Node.js 24 the context is kept on the resource of a callback,
 * and Node's HTTP/1.1 server has one for all requests of a connection: what one
 * of them gave enterWith(), its user say, was there for the next one, somebody
 * else's if a proxy keeps the connection open. From Node.js 24 on each callback
 * has its own, and `handle` is returned as it is. (@morojs/engine sees to it
 * itself from 1.4.3 on.)
 *
 * `connection` gives the connection a request came on. Each starts out from what
 * there was at the first one of it, as what a request listens to (its body) is
 * told in the context of the connection, and what is entered there stays.
 */
export function inOwnAsyncContext<Args extends unknown[]>(
  handle: (...args: Args) => unknown,
  connection: (...args: Args) => object | null | undefined
): (...args: Args) => unknown {
  if (STORED !== undefined) return handle;
  return (...args) => {
    countRequest();
    const on = connection(...args) as { [CONNECTION]?: AsyncContext } | null | undefined;
    const context = on ? (on[CONNECTION] ??= make()).runInAsyncScope(make) : make();
    return context.runInAsyncScope(handle, undefined, ...args);
  };
}
const CONNECTION = Symbol('moro.connectionContext');

/**
 * For a server that waits for something (a body, a hook) before it calls the
 * code of the application: the context to go on in, taken before the wait.
 * undefined from Node.js 24 on, where a promise always brings its context along.
 *
 * Before, it does so only once some storage has been used for the first time. An
 * async function that was waiting already goes on in a context it shares with
 * all others that were, and what the first request with a login enters there,
 * they all have. (What the application itself waits for is out of reach here:
 * see trackContextsAtFirst.)
 */
export function contextAfterWaiting(): AsyncContext | undefined {
  return onResource ? new AsyncContext() : undefined;
}

/**
 * Has Node.js 20 and 22 keep track of contexts from now on, not only once a
 * storage is used for the first time (contextAfterWaiting).
 *
 * This is for the serverless runtimes. All requests come out of one loop there
 * that never ends, and what was entered before stayed with that loop: the first
 * login of a process was there for every later request without one.
 */
export function trackContexts(): void {
  if (!onResource) return;
  toGo = 0;
  if (tracks) return;
  tracks = true;
  (tracking ??= new AsyncLocalStorage()).run(true, () => {});
}
// (Not made before: with --no-async-context-frame, Node.js 24 has one in use from
// the moment it is made.)
let tracking: AsyncLocalStorage<boolean> | undefined;
let tracks = false;

/**
 * The same for a server, at first. The requests that matter are those that wait
 * at the moment a storage is used for the first time: they go on in one context
 * (in plain Node.js as well). That is most likely right after the start, when
 * all of them wait for the same thing, a connection to the database.
 *
 * It takes a request 3 to 15% more CPU, so it ends after FIRST_REQUESTS or
 * FIRST_MINUTES, whichever comes first, or with the last server: what is returned
 * is to be called when this one is closed. An application that uses a storage has
 * done so by then, and contexts are tracked for as long as it does; one that has
 * not does not need it.
 */
export function trackContextsAtFirst(): () => void {
  if (!onResource) return () => {};
  let open = true;
  servers++;
  if (!tracks && !begun) {
    begun = true;
    trackContexts();
    toGo = FIRST_REQUESTS;
    setTimeout(endOfFirst, FIRST_MINUTES * 60_000).unref();
  }
  return () => {
    if (!open) return;
    open = false;
    if (--servers !== 0) return;
    endOfFirst();
    begun = false; // (one may listen again)
  };
}
const FIRST_REQUESTS = 100_000;
const FIRST_MINUTES = 10;
/** How many requests are left of the first ones; 0 when they are not counted. */
let toGo = 0;
let begun = false;
let servers = 0;

/** For each request a server is given. */
export function countRequest(): void {
  if (toGo !== 0 && --toGo === 0) endTracking();
}

function endOfFirst(): void {
  if (toGo !== 0) endTracking();
}

function endTracking(): void {
  toGo = 0;
  const others = inUse(); // (the application's)
  tracks = false;
  tracking?.disable();
  if (!others) owner?.disable();
}

/** Calls `fn` in `context`, or as it is without one. */
export function inContext<This, Args extends unknown[], Result>(
  context: AsyncContext | undefined,
  fn: (this: This, ...args: Args) => Result,
  self: This,
  ...args: Args
): Result {
  return context === undefined ? fn.apply(self, args) : context.runInAsyncScope(fn, self, ...args);
}

/**
 * For several requests that come in one callback: how to call the next one so that
 * it does not see what those before it gave enterWith(). Made ahead of the first.
 *
 * (To call each in a context of its own would do as well. But there may be a
 * hundred small HTTP/2 requests, and in the HttpArena benchmark they took 12 to
 * 15% more CPU then. So it is one comparison, as long as nothing has changed.)
 */
export class Apart {
  private readonly held: Held = STORED === undefined ? undefined : storedNow();

  /** The context to call the next one in; undefined: right here. */
  next(): AsyncContext | undefined {
    if (STORED === undefined) return new AsyncContext();
    const now = storedNow();
    // (The mark of the one before is no matter: the next one gets its own.)
    const same = now === this.held || (this.held === undefined && isMark(now));
    return same ? undefined : contextWith(this.held);
  }
}
const make = () => new AsyncContext();

// ---- The context the rest of a request runs in ----

/** Where the response carries it (an application may freeze or copy its request). */
export const KEPT_CONTEXT = Symbol('moro.asyncContext');
/** And what the contexts of its request are marked with (markContext). */
const MARK = Symbol('moro.contextMark');

interface Carrier {
  [KEPT_CONTEXT]?: AsyncContext | undefined;
  [MARK]?: object;
}

/** The context kept last for the request; undefined while there is none. */
export function keptContext(res: object): AsyncContext | undefined {
  return (res as Carrier)[KEPT_CONTEXT];
}

/**
 * The context kept since `entered` was, the one what runs now is in; undefined when
 * that still is the one kept. (undefined first: V8 has a quick way to compare two
 * objects, and to compare with undefined, but not for something that may be either.)
 */
export function keptSince(
  res: object,
  entered: AsyncContext | undefined
): AsyncContext | undefined {
  const kept = (res as Carrier)[KEPT_CONTEXT];
  return kept === undefined || kept === entered ? undefined : kept;
}

/** The rest of the request is to run in `context`. */
export function keepContext(res: object, context: AsyncContext): void {
  try {
    (res as Carrier)[KEPT_CONTEXT] = context;
  } catch {
    // A response that takes no properties. Whatever next() was called with
    // counts for more than the context: the request goes on where it is.
  }
}

/**
 * Goes on with a request: calls `fn` directly, or in the context kept last if
 * that is another one than `entered`, the one what runs now is in.
 */
export function goOn<This, Args extends unknown[], Result>(
  res: object,
  entered: AsyncContext | undefined,
  fn: (this: This, ...args: Args) => Result,
  self: This,
  ...args: Args
): Result {
  const kept = keptSince(res, entered);
  return kept === undefined ? fn.apply(self, args) : kept.runInAsyncScope(fn, self, ...args);
}

/**
 * For code that goes on asynchronously, and whose caller goes on in a context
 * of its own once it is done: what the middleware called between this and
 * handedOver() do to the context gets there through the response. `own` is what
 * contextAfterWaiting() gave before the wait. What is returned is for handedOver().
 *
 * From Node.js 24 on that is seen at the end (most of the time there is nothing to
 * hand over). Before, they are called in the context kept, which then is another
 * one than `entered`.
 */
export function handOver(res: object, entered: AsyncContext | undefined, own?: AsyncContext): Held {
  if (STORED !== undefined) return storedNow();
  if (keptSince(res, entered) === undefined) keepContext(res, own ?? new AsyncContext());
  return undefined;
}

export function handedOver(res: object, entered: AsyncContext | undefined, held: Held): void {
  if (STORED === undefined || storedNow() === held) return;
  if (keptSince(res, entered) === undefined) keepContext(res, new AsyncContext());
}

/** What is held here, for leaveContext(). */
export function heldHere(): Held {
  return STORED === undefined ? undefined : storedNow();
}

/**
 * handedOver() for code that has not called others in the context kept, but in `own`
 * behind its waits (contextAfterWaiting()). `held` is what heldHere() gave at first.
 */
export function leaveContext(res: object, held: Held, own: AsyncContext | undefined): void {
  if (STORED === undefined || storedNow() !== held) keepContext(res, own ?? new AsyncContext());
}

/**
 * Goes on with a list of middleware in `kept`, the context kept last: calls `fn`
 * with `args` and with `kept` itself, for what is `entered` then. What they do to it
 * is handed over, as it ends with this call.
 */
export function goOnIn<Args extends unknown[], Result>(
  res: object,
  kept: AsyncContext,
  fn: (...args: [...Args, AsyncContext]) => Result,
  ...args: Args
): Result {
  return kept.runInAsyncScope(() => {
    // (Before Node.js 24 that is `kept` itself, and it is changed.)
    const held = STORED === undefined ? undefined : heldIn(kept);
    try {
      return fn(...args, kept);
    } finally {
      handedOver(res, kept, held);
    }
  });
}

// ---- Whose context it is ----

/** The mark of the request something runs for. */
let owner: AsyncLocalStorage<object> | undefined;

/**
 * From here on a context of the request of `res` can be told from one of another
 * request (heldAtReply). Not on Node.js 20 and 22 while nobody uses a storage: it
 * would have Node.js keep track of contexts for good.
 *
 * (The mark is not `res` itself: a promise somebody caches, or a connection, would
 * keep the whole request with it.)
 */
export function markContext(res: object): void {
  if (onResource && !tracks && !inUse()) return;
  try {
    (owner ??= new AsyncLocalStorage()).enterWith(((res as Carrier)[MARK] = {}));
  } catch {
    // (Cloudflare Workers have no enterWith())
  }
}

/** Whether `held` is nothing but the mark of a request. */
function isMark(held: Held): boolean {
  return (
    owner !== undefined && held !== undefined && size.call(held) === 1 && has.call(held, owner)
  );
}

/** What is held here, to call something with later (behindReply). */
export function takeHeld(): Held {
  return STORED === undefined ? new AsyncContext() : storedNow();
}

/**
 * The same as a reply is given. undefined when it is given in the context of another
 * request, or of none: the callbacks of some database drivers run in the context of
 * whoever opened the connection, and what a hook found there would be somebody
 * else's.
 */
export function heldAtReply(res: object): Held {
  const mark = (res as Carrier)[MARK];
  return mark !== undefined && owner?.getStore() === mark ? takeHeld() : undefined;
}

/**
 * Calls `fn`, which comes behind the reply of `res`, with what was held as that was
 * given: `reply`, what heldAtReply() gave. If that is undefined, in the context kept
 * for the request, or else with what was held `first`, before its middleware.
 */
export function behindReply<Result>(
  res: object,
  reply: Held,
  first: Held,
  fn: () => Result
): Result {
  const kept = reply === undefined ? keptContext(res) : undefined;
  if (kept !== undefined) return kept.runInAsyncScope(fn);
  const held = reply ?? first;
  return STORED !== undefined && storedNow() === held
    ? fn()
    : contextWith(held).runInAsyncScope(fn);
}

// ---- Calling a middleware ----

const SAME_CONTEXT = Symbol('moro.sameContext');

/**
 * Marks a middleware of the framework's own that leaves the context as it is
 * and calls next() in it: there is nothing to look at then. (Every application
 * that logs its requests has one.)
 */
export function inSameContext<T extends (...args: any[]) => any>(middleware: T): T {
  (middleware as any)[SAME_CONTEXT] = true;
  return middleware;
}

/** Whether next() of this middleware is to be looked at. */
export function decidesContext(middleware: unknown): boolean {
  return engineSays || (middleware as any)[SAME_CONTEXT] !== true;
}

/**
 * What is held when a middleware is about to be called, for keepFromNext(). `kept`: the context it will be called in, if it is not called
 * directly.
 */
export function contextBefore(kept?: AsyncContext): Held {
  return kept === undefined ? heldBefore() : heldIn(kept);
}

/** What is held as a middleware calls next(); undefined: nothing, as far as that shows. */
export function heldAtNext(): Held {
  const held = heldNow();
  if (held !== undefined) used = true;
  return held;
}

/**
 * The context the rest of a request runs in, after a middleware that found
 * `before`, called next() with `atNext` and has left `left`; undefined when that is
 * it. A value it called next() with that was not there before is there for the rest:
 * next() was called inside a run(), which has ended since, or behind an
 * enterWith(). Of everything else it is what the middleware has left, as it may
 * have used enterWith() after next().
 */
function contextOfRest(before: Held, atNext: Held, left: Held): AsyncContext | undefined {
  if (atNext === before || atNext === undefined) return undefined;
  if (STORED === undefined && !onResource) return contextWith(atNext); // (it cannot be told)
  if (left === atNext) return undefined;
  if (left === before) return contextWith(atNext);

  let ended = false;
  const later: unknown[] = [];
  const look = (storage: unknown) => {
    const given = valueIn(atNext, storage);
    if (given === valueIn(left, storage)) return;
    if (given !== valueIn(before, storage)) ended = true;
    else if (!later.includes(storage)) later.push(storage);
  };
  forEachStorage(atNext, look);
  forEachStorage(left, look); // (exit() takes a storage away altogether, before Node.js 24)
  if (!ended) return undefined;
  const next = contextWith(atNext);
  return later.length === 0 ? next : withValuesOf(left, later, next);
}

/**
 * After a middleware that was called directly: keeps the context the rest is to
 * run in, if that is another one than there is now. `before` is what
 * contextBefore() gave when it was called, `atNext` what heldAtNext() gave when it
 * called next().
 */
export function keepFromNext(res: object, before: Held, atNext: Held): void {
  if (atNext === before) return;
  const left = STORED !== undefined ? storedNow() : executionAsyncResource();
  const rest = contextOfRest(before, atNext, left);
  if (rest !== undefined) keepContext(res, rest);
}

/**
 * Calls a middleware in the context kept for its request. What it does to that
 * context would end with the call, so the one the rest is to run in is kept. (On
 * the resource, that is the same one: it is changed itself.)
 * `atNext`: what was held as it called next(), once it has.
 */
export function callInKeptContext(
  res: object,
  kept: AsyncContext | undefined,
  atNext: () => Held,
  middleware: (...args: any[]) => any,
  ...args: any[]
): any {
  if (kept === undefined) return middleware(...args); // (nothing could be kept)
  return kept.runInAsyncScope(callAndKeep, undefined, res, kept, atNext, middleware, args);
}

function callAndKeep(
  res: object,
  kept: AsyncContext,
  atNext: () => Held,
  middleware: (...args: any[]) => any,
  args: any[]
): any {
  // (on the resource, `kept` itself is changed)
  const before = onResource && atNext !== never ? heldNow() : heldIn(kept);
  try {
    return sentHere(middleware(...args));
  } finally {
    const next = atNext();
    // (What was called may be the router, which has kept a newer one then.)
    if (next !== undefined || keptContext(res) === kept) {
      const same = onResource || (STORED !== undefined && storedNow() === before);
      const left = same ? kept : new AsyncContext();
      keepContext(res, contextOfRest(before, next, heldIn(left)) ?? left);
    }
  }
}

/**
 * What code of the application has returned. A query that is only sent when
 * somebody waits for it is sent here, that is in this context. (Its class may
 * extend Promise, with a then() of its own.)
 */
export function sentHere(result: any): any {
  return result && typeof result.then === 'function' && result.then !== Promise.prototype.then
    ? new Promise((resolve, reject) => result.then(resolve, reject))
    : result;
}

/**
 * goOn() for code of the application that something of the same request comes
 * behind (an error handler, a hook): the context it leaves is handed over.
 */
export function goOnKeeping<Args extends unknown[], Result>(
  res: object,
  entered: AsyncContext | undefined,
  fn: (...args: Args) => Result,
  ...args: Args
): Result {
  const kept = keptSince(res, entered);
  return kept === undefined ? fn(...args) : callInKeptContext(res, kept, never, fn, ...args);
}
const never = (): undefined => undefined;
