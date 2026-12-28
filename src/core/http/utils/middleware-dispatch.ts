// The app.use() / route middleware chain shared by the Node http server, the
// HTTP/2 server and the native engine server, so a guard behaves the same
// whichever one is serving.
//
// Express-compatible error propagation: a function declared with four
// parameters, (err, req, res, next), is an error middleware and runs only
// while an error is active; next(err) and a throw (or a rejected promise) make
// the error active and skip forward to the next error middleware. An error
// still active at the end of the chain is thrown to the caller, which answers
// through the server's error path.
//
// Sync-aware dispatch: middleware that calls next() synchronously (or throws
// synchronously) advances the chain in a plain loop with ZERO promise
// allocations. A promise is only created when a middleware actually completes
// asynchronously. Returns undefined when the whole chain ran synchronously.
//
// A next() that is called while its middleware runs says in which async context
// the rest runs (async-context.ts). The caller goes on through goOn().
import type { HttpRequest, HttpResponse, Middleware } from '../../../types/http.js';
import {
  contextAfterWaiting,
  contextBefore,
  decidesContext,
  goOnIn,
  handedOver,
  handOver,
  heldAtNext,
  keepFromNext,
  keptSince,
  type AsyncContext,
  type Held,
} from './async-context.js';
import { answered, answeredForError, answeredForGood, goesOn } from './answered.js';

// What a three-parameter middleware means when it returns having neither
// called next() nor returned a promise. Every server waits for its next();
// they differ in what a caller needs once the middleware has answered:

/** Wait for its next(): it will call it later, from a callback (Node http server). */
export const WAIT_FOR_NEXT = 0;
/** Move on to the next middleware at once (no server uses it). */
export const ADVANCE_ON_RETURN = 1;
/**
 * Wait for its next() unless it has answered the request, in which case the
 * chain is over and nothing is allocated to wait on (the native engine
 * server, the HTTP/2 server and the serverless runtimes, whose callers look
 * at res.headersSent when the chain returns).
 */
export const WAIT_UNLESS_ANSWERED = 2;

/** On a middleware that is for some paths only (app.use('/admin', fn)). */
export const MOUNTED = Symbol('moro.mounted');
export interface Mounted {
  /** Whether it is for this path. Where it is not, it is passed over. */
  covers(path: unknown): boolean;
  /** What to call where it is */
  middleware: (...args: any[]) => any;
}

// What there is to know of each middleware in a list, found out once and kept with
// the list. (V8 makes a call into C++ of every look at the length of a function,
// which for a small request was 2% of all there is to do.)
interface Link {
  /** It, as it is in the list */
  readonly entry: unknown;
  readonly call: (...args: any[]) => any;
  readonly covers: ((path: unknown) => boolean) | undefined;
  readonly isErrorHandler: boolean;
  readonly decides: boolean;
}
const LINKS = Symbol('moro.links');

function linkOf(entry: any): Link {
  const mounted: Mounted | undefined = entry[MOUNTED];
  const call = mounted === undefined ? entry : mounted.middleware;
  return {
    entry,
    call,
    covers: mounted?.covers,
    isErrorHandler: call.length >= 4,
    decides: decidesContext(call),
  };
}

function linksOf(middleware: Middleware[]): Link[] {
  const known: Link[] | undefined = (middleware as any)[LINKS];
  if (known !== undefined && known.length === middleware.length) return known;
  return ((middleware as any)[LINKS] = middleware.map(linkOf));
}

/**
 * What a middleware has thrown, or has rejected its promise with. It has failed
 * without an error as well (`return Promise.reject()`): it must not look like one
 * that lets the request go on.
 */
export function failureOf(error: unknown): unknown {
  return error === undefined ? new Error('A middleware has failed without an error') : error;
}

/**
 * Whether a value handed to next() is an error that must abort the chain.
 * Follows the standard (req, res, next) contract: any truthy argument is an
 * error, except the 'route' / 'router' skip tokens, which carry no error and
 * simply advance here. A falsy argument (next(), next(null), next(undefined))
 * is a plain advance, so next can still be passed as a Node-style callback.
 */
export function isNextError(err: unknown): boolean {
  return !!err && err !== 'route' && err !== 'router';
}

/**
 * One middleware being called: what has come of it so far. (One object, instead of
 * variables its next() shares with who calls it: each of those costs, as there may
 * be ten of them for a request.)
 */
export class Step {
  settled = false;
  error: any = undefined;
  /** Who waits for it */
  resolve: ((error: any) => void) | undefined = undefined;
  /** What was held as next() was called, if it was while the middleware ran */
  atNext: Held = undefined;

  /** What is held before it (contextBefore) */
  readonly before: Held;

  /** `kept`: the context it is called in, if it is not called directly */
  constructor(
    public decides: boolean,
    kept: AsyncContext | undefined
  ) {
    this.before = decides ? contextBefore(kept) : undefined;
  }

  settle(error: any): void {
    if (this.settled) return;
    this.settled = true;
    this.error = error;
    if (this.resolve !== undefined) this.resolve(error);
  }

  next(err: any, res: object): void {
    if (this.settled) return;
    goesOn(res);
    if (this.decides) this.atNext = heldAtNext();
    this.settle(isNextError(err) ? err : undefined);
  }

  /** It has returned, or thrown. `direct`: it was called directly. */
  returned(res: object, direct: boolean): void {
    this.decides = false; // (next() has no say any more)
    if (direct && this.atNext !== undefined) keepFromNext(res, this.before, this.atNext);
  }
}
/** Whether a middleware has returned one. (Most return nothing: that is asked first.) */
export function isPromise(result: any): result is PromiseLike<unknown> {
  return result !== undefined && result !== null && typeof result.then === 'function';
}

/**
 * Resolved once `step` is settled: by its next(), by who called the middleware, or as
 * `result` settles, the promise that has returned.
 */
export function settledLater(step: Step, result: PromiseLike<unknown> | undefined): Promise<void> {
  return new Promise<void>(resolve => {
    step.resolve = () => resolve();
    result?.then(
      () => step.settle(undefined),
      (error: unknown) => step.settle(failureOf(error))
    );
  });
}

export const nextOf = (step: Step, res: object) => (err?: any) => step.next(err, res);
export const atNextOf = (step: Step) => () => step.atNext;

/**
 * Run `middleware` from `startIndex`, with `initialError` active when given.
 * `onReturn` is one of the three constants above; an error middleware is
 * never moved past (ADVANCE_ON_RETURN applies to three-parameter middleware).
 *
 * What next() is called with is an error or not as for route-level middleware
 * (isNextError).
 */
export function dispatchMiddleware(
  middleware: Middleware[],
  req: HttpRequest,
  res: HttpResponse,
  startIndex: number,
  initialError: any,
  onReturn: number,
  /** The async context what runs now is in, as far as it was kept */
  entered?: AsyncContext
): void | Promise<void> {
  const links = linksOf(middleware);
  let activeError: any = initialError;

  for (let i = startIndex; i < links.length; i++) {
    if (activeError === undefined ? answered(res) : answeredForError(res)) return;

    // Another one has been kept: by the middleware before, say
    const kept = keptSince(res, entered);
    if (kept !== undefined) {
      return goOnIn(res, kept, dispatchMiddleware, middleware, req, res, i, activeError, onReturn);
    }

    let link = links[i] as Link;
    if (link.entry !== middleware[i]) link = links[i] = linkOf(middleware[i]);
    const { call, covers, isErrorHandler, decides } = link;

    // Non-error middleware is skipped while an error is active; error middleware
    // is skipped while no error is active. Matches Express semantics.
    if (isErrorHandler === (activeError === undefined)) continue;
    if (covers !== undefined && !covers(req.path)) continue;

    const step = new Step(decides, undefined);
    const next = nextOf(step, res);
    let result: any;
    try {
      result = isErrorHandler ? call(activeError, req, res, next) : call(req, res, next);
    } catch (err) {
      step.settle(failureOf(err));
    }
    step.returned(res, true);

    if (step.settled) {
      // Completed synchronously (next() called sync, or threw sync).
      // Matches the old behavior: a still-pending returned promise no longer
      // gates the chain once next() has been called; swallow late rejections.
      if (isPromise(result)) result.then(undefined, () => {});
      activeError = step.error;
      continue;
    }

    const later = isPromise(result) ? result : undefined;
    if (later === undefined) {
      if (onReturn === ADVANCE_ON_RETURN && !isErrorHandler) {
        // Treated as done. A next() it calls later finds the chain already
        // past it and does nothing.
        step.settled = true;
        continue;
      }
      // Terminal middleware (Express style): it answered the request and
      // deliberately never calls next(). The chain is finished - skip
      // allocating a promise that nothing would ever settle.
      if (onReturn === WAIT_UNLESS_ANSWERED && answeredForGood(res)) return;
    }
    return waitFor(step, later, middleware, req, res, i + 1, onReturn, entered);
  }

  // If an error is still unhandled after the chain, re-throw so the server's
  // error path can invoke the registered error handler / default 500.
  if (activeError !== undefined) {
    throw activeError;
  }
}

// The rest of a chain, behind a middleware that has yet to be done: `result` is the
// promise it has returned. Then it is done with next() or as that settles,
// whichever happens first. Without one it will call next() later (from an event
// callback, say).
function waitFor(
  step: Step,
  result: PromiseLike<unknown> | undefined,
  middleware: Middleware[],
  req: HttpRequest,
  res: HttpResponse,
  resumeIndex: number,
  onReturn: number,
  entered: AsyncContext | undefined
): Promise<void> {
  const own = contextAfterWaiting();
  return new Promise<any>(resolve => {
    step.resolve = resolve;
    // (A rejection is an error whatever its reason; only what next() is given goes
    // through the contract above.)
    result?.then(
      () => step.settle(undefined),
      (err: any) => step.settle(failureOf(err))
    );
  }).then(err => {
    const held = handOver(res, entered, own);
    try {
      return dispatchMiddleware(middleware, req, res, resumeIndex, err, onReturn, entered);
    } finally {
      handedOver(res, entered, held);
    }
  });
}
