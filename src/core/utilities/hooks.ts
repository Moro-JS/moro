// Hook System for Moro
import { EventEmitter } from 'events';
import { HookFunction, HookContext } from '../../types/hooks.js';
import { createFrameworkLogger } from '../logger/index.js';

// The lifecycle events the servers actually execute. These are the exact
// strings passed to before()/after() — the before/after phase is expressed by
// which method you call, not by the event name. (Earlier versions exported
// 'before:request'-style values here that were never valid registration keys.)
export const HOOK_EVENTS = {
  /** Pre-routing, after body parse: hooks.before/after('request', ...) */
  REQUEST: 'request',
  /** After the response is flushed: hooks.before/after('response', ...) */
  RESPONSE: 'response',
  /** When a request fails at the server error boundary: hooks.before/after('error', ...) */
  ERROR: 'error',
} as const;

/** Whether anything is to run ahead of a request (a manager may be somebody else's). */
export function hasRequestHooks(manager: any): boolean {
  if (!manager) return false;
  return manager.aheadOfRequests ?? (manager.hasHooks === undefined || manager.hasHooks('request'));
}
/** ... and behind its reply */
export function hasResponseHooks(manager: any): boolean {
  if (!manager) return false;
  return manager.behindReplies ?? (manager.hasHooks === undefined || manager.hasHooks('response'));
}

export class HookManager extends EventEmitter {
  private hooks = new Map<string, HookFunction[]>();
  private beforeHooks = new Map<string, HookFunction[]>();
  private afterHooks = new Map<string, HookFunction[]>();
  private logger = createFrameworkLogger('Hooks');

  // Cached execute functions
  // When no hooks are registered, replace execute() with noop
  private executeCache = new Map<string, (context: HookContext) => Promise<HookContext>>();

  // Track if hooks are synchronous to avoid Promise overhead
  private hookSyncStatus = new Map<string, boolean>();

  // Events that currently have at least one hook registered - lets callers skip
  // execute() entirely (no context object, no promise) when nothing is registered
  private activeEvents = new Set<string>();

  // Exact union of activeEvents and events with raw EventEmitter listeners,
  // maintained on every registration change so the per-request hasHooks()
  // check is a single Set probe instead of Set + listenerCount lookups
  private hotEvents = new Set<string>();

  /**
   * Whether anything is registered for 'request', and for 'response'. The servers ask
   * for every request (hasRequestHooks), and a Set takes ten times as long.
   */
  aheadOfRequests = false;
  behindReplies = false;

  // Told whenever a hook or a raw listener is added or removed, so a decision
  // taken from hasHooks() outside the request path (which routes the native
  // engine may answer by itself) can be taken again.
  private registrationListeners: Array<() => void> = [];

  constructor() {
    super();
    // Initialize hook arrays
    const hookEventValues = Object.values(HOOK_EVENTS);
    const hookEventLen = hookEventValues.length;
    for (let i = 0; i < hookEventLen; i++) {
      const event = hookEventValues[i];
      if (event === undefined) continue;
      this.hooks.set(event, []);
      this.beforeHooks.set(event, []);
      this.afterHooks.set(event, []);
      // Initialize with noop functions
      this.updateExecuteCache(event);
    }

    // Raw EventEmitter listeners count toward hasHooks(); track additions and
    // removals so hotEvents stays the exact union ('newListener' fires just
    // before the listener lands, 'removeListener' just after removal)
    this.on('newListener', (event: string | symbol) => {
      if (typeof event === 'string') {
        this.hotEvents.add(event);
        this.notifyRegistrationChange();
      }
    });
    this.on('removeListener', (event: string | symbol) => {
      if (typeof event === 'string') {
        this.refreshHotEvent(event);
        this.notifyRegistrationChange();
      }
    });
  }

  /**
   * Call `listener` after every change to what is registered: a hook added or
   * removed, or a raw listener attached or detached. hasHooks() already
   * reflects the change when it runs.
   */
  onRegistrationChange(listener: () => void): this {
    this.registrationListeners.push(listener);
    return this;
  }

  private notifyRegistrationChange(): void {
    this.aheadOfRequests = this.hasHooks('request');
    this.behindReplies = this.hasHooks('response');
    const listeners = this.registrationListeners;
    for (let i = 0; i < listeners.length; i++) (listeners[i] as () => void)();
  }

  // Update cached execute function for an event
  private updateExecuteCache(event: string): void {
    const beforeHooks = this.beforeHooks.get(event) || [];
    const hooks = this.hooks.get(event) || [];
    const afterHooks = this.afterHooks.get(event) || [];

    // If no hooks registered, use noop for zero overhead
    if (beforeHooks.length === 0 && hooks.length === 0 && afterHooks.length === 0) {
      this.executeCache.set(event, async (context: HookContext) => context);
      this.hookSyncStatus.set(event, true); // Mark as sync (noop)
      this.activeEvents.delete(event);
      this.refreshHotEvent(event);
      this.notifyRegistrationChange();
      return;
    }

    this.activeEvents.add(event);
    this.hotEvents.add(event);
    this.notifyRegistrationChange();

    // Detect if all hooks are synchronous
    const allSync = this.areHooksSynchronous(beforeHooks, hooks, afterHooks);
    this.hookSyncStatus.set(event, allSync);

    if (allSync) {
      // FAST PATH: synchronous version (no Promise overhead). Hooks run in
      // before -> main -> after order; the list is rebuilt on every
      // registration, so a snapshot is safe.
      const ordered: HookFunction[] = [...beforeHooks, ...hooks, ...afterHooks];
      const orderedLen = ordered.length;
      // Cast to Promise return type to satisfy interface
      this.executeCache.set(event, ((context: HookContext) => {
        for (let i = 0; i < orderedLen; i++) {
          const hook = ordered[i];
          if (hook === undefined) continue;
          let result: unknown;
          try {
            result = hook(context);
          } catch (error) {
            if (this.isReadOnlyHeadersSentError(error, context)) continue;
            this.logger.error('Hook execution error', 'HookExecution', {
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
          // A hook that returns a promise without being declared `async`
          // (an arrow returning a promise, a wrapped or down-levelled
          // function) is still asynchronous: await it before anything else
          // runs, and finish the remaining hooks behind it. Dropping the
          // promise let the request continue before the hook had decided and
          // turned a rejection into an unhandled one.
          if (result && typeof (result as any).then === 'function') {
            return this.resumeHooksAsync(
              result as PromiseLike<unknown>,
              ordered,
              i + 1,
              event,
              context
            );
          }
        }

        // Emit event for listeners
        this.emit(event, context);

        return context as any; // Cast to satisfy Promise return
      }) as any);
    } else {
      // SLOW PATH: Use async version only when needed
      this.executeCache.set(event, async (context: HookContext) => {
        // Execute before hooks
        const beforeLen = beforeHooks.length;
        for (let i = 0; i < beforeLen; i++) {
          const hook = beforeHooks[i];
          if (hook !== undefined) {
            await this.executeHook(hook, context);
          }
        }

        // Execute main hooks
        const hooksLen = hooks.length;
        for (let i = 0; i < hooksLen; i++) {
          const hook = hooks[i];
          if (hook !== undefined) {
            await this.executeHook(hook, context);
          }
        }

        // Execute after hooks
        const afterLen = afterHooks.length;
        for (let i = 0; i < afterLen; i++) {
          const hook = afterHooks[i];
          if (hook !== undefined) {
            await this.executeHook(hook, context);
          }
        }

        // Emit event for listeners
        this.emit(event, context);

        return context;
      });
    }
  }

  // Detect if hooks are synchronous by checking function signatures
  private areHooksSynchronous(...hookArrays: HookFunction[][]): boolean {
    for (const hooks of hookArrays) {
      for (const hook of hooks) {
        // Check if function is async or returns a Promise
        if (hook.constructor.name === 'AsyncFunction') {
          return false;
        }
        // Additional heuristic: check if function name suggests async
        if (hook.name && (hook.name.includes('async') || hook.name.includes('Async'))) {
          return false;
        }
      }
    }
    return true; // Assume synchronous by default
  }

  // Register a hook for a specific event
  hook(event: string, fn: HookFunction): this {
    if (!this.hooks.has(event)) {
      this.hooks.set(event, []);
    }
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    this.hooks.get(event)!.push(fn);
    this.updateExecuteCache(event); // Update cache
    return this;
  }

  // Register a before hook
  before(event: string, fn: HookFunction): this {
    if (!this.beforeHooks.has(event)) {
      this.beforeHooks.set(event, []);
    }
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    this.beforeHooks.get(event)!.push(fn);
    this.updateExecuteCache(event); // Update cache
    return this;
  }

  // Register an after hook
  after(event: string, fn: HookFunction): this {
    if (!this.afterHooks.has(event)) {
      this.afterHooks.set(event, []);
    }
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    this.afterHooks.get(event)!.push(fn);
    this.updateExecuteCache(event); // Update cache
    return this;
  }

  // O(1) check that lets hot paths skip execute() (and its context/promise
  // allocation) entirely when no hooks are registered for an event.
  // Note: EventEmitter listeners attached via .on(event) also count, since the
  // cached executors emit the event after running hooks. hotEvents is kept as
  // the exact union of both sources, so this is one Set probe.
  hasHooks(event: string): boolean {
    return this.hotEvents.has(event);
  }

  private refreshHotEvent(event: string): void {
    if (this.activeEvents.has(event) || this.listenerCount(event) > 0) {
      this.hotEvents.add(event);
    } else {
      this.hotEvents.delete(event);
    }
  }

  // Execute hooks for an event - optimized with cached functions
  async execute(event: string, context: HookContext = {}): Promise<HookContext> {
    const executeFn = this.executeCache.get(event);
    if (executeFn) {
      return executeFn(context);
    }

    // Fallback for events not in cache (shouldn't happen in normal operation)
    this.updateExecuteCache(event);
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    return this.executeCache.get(event)!(context);
  }

  // Execute a single hook with error handling
  private async executeHook(hook: HookFunction, context: HookContext): Promise<void> {
    try {
      await hook(context);
    } catch (error) {
      if (this.isReadOnlyHeadersSentError(error, context)) return;

      // For other errors, log and re-throw as before
      this.logger.error('Hook execution error', 'HookExecution', {
        error: error instanceof Error ? error.message : String(error),
        context: context.request?.method || 'unknown',
      });
      throw error;
    }
  }

  // Continuation of the synchronous fast path once a hook turned out to be
  // asynchronous: settle that hook, then run the rest in order.
  private async resumeHooksAsync(
    pending: PromiseLike<unknown>,
    ordered: HookFunction[],
    nextIndex: number,
    event: string,
    context: HookContext
  ): Promise<HookContext> {
    try {
      await pending;
    } catch (error) {
      if (!this.isReadOnlyHeadersSentError(error, context)) {
        this.logger.error('Hook execution error', 'HookExecution', {
          error: error instanceof Error ? error.message : String(error),
          context: context.request?.method || 'unknown',
        });
        throw error;
      }
    }

    for (let i = nextIndex; i < ordered.length; i++) {
      const hook = ordered[i];
      if (hook !== undefined) {
        await this.executeHook(hook, context);
      }
    }

    this.emit(event, context);
    return context;
  }

  // The one hook error that is expected and must not halt execution: a hook
  // assigning to the response's read-only `headersSent` (the runtime raises a
  // TypeError naming the property and its getter). Matching is restricted to
  // TypeError so that an error a hook throws on purpose - a denial whose
  // message happens to contain those words - is never swallowed.
  private isReadOnlyHeadersSentError(error: unknown, context: HookContext): boolean {
    if (!(error instanceof TypeError)) return false;
    const message = error.message;
    if (!message.includes('headersSent') || !message.includes('getter')) return false;
    this.logger.debug('Hook attempted to set read-only headersSent property', 'HookExecution', {
      error: message,
      context: context.request?.method || 'unknown',
    });
    return true;
  }

  // Remove hooks
  removeHook(event: string, fn?: HookFunction): this {
    if (!fn) {
      this.hooks.delete(event);
      this.beforeHooks.delete(event);
      this.afterHooks.delete(event);
    } else {
      const maps = [this.hooks, this.beforeHooks, this.afterHooks];
      const mapsLen = maps.length;
      for (let i = 0; i < mapsLen; i++) {
        const map = maps[i];
        if (map === undefined) continue;
        const hooks = map.get(event);
        if (hooks) {
          const index = hooks.indexOf(fn);
          if (index !== -1) {
            hooks.splice(index, 1);
          }
        }
      }
    }
    this.updateExecuteCache(event); // Update cache
    return this;
  }

  // Get all registered hooks for debugging
  getHooks(event?: string): Record<string, any> {
    if (event) {
      return {
        before: this.beforeHooks.get(event) || [],
        main: this.hooks.get(event) || [],
        after: this.afterHooks.get(event) || [],
      };
    }

    const allHooks: Record<string, any> = {};
    const allEvents = new Set([
      ...this.hooks.keys(),
      ...this.beforeHooks.keys(),
      ...this.afterHooks.keys(),
    ]);

    allEvents.forEach(event => {
      allHooks[event] = this.getHooks(event);
    });

    return allHooks;
  }
}
