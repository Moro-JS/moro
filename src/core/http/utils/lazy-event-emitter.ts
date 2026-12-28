// Minimal Node-compatible event emitter with lazy listener storage: nothing
// allocates until the first listener is added, so request/response objects on
// the plain JSON fast path pay a single null field for the capability.
// Backs req.on('close') (SSE/monitor cleanup) and the response lifecycle
// events ('finish'/'close'/'drain') that stream-oriented middleware needs.
//
// Transport-neutral; used by the Moro engine adapter (moro-engine-server.ts).
//
// Not to be extended by a class of which an object is made for every request: such
// a class takes its methods with emitsEvents() instead, and has `_events` as a field
// of its own. V8 makes an object of a class that extends another one in a call, one
// of a class by itself in place: for a small request that was 7% of all there was
// to do.
export type Listeners = Record<string, Array<(...args: any[]) => void>>;

/** Gives a class the methods of LazyEventEmitter, those it has itself excepted. */
export function emitsEvents(of: { prototype: object }): void {
  const methods = Object.getOwnPropertyDescriptors(LazyEventEmitter.prototype);
  for (const [name, method] of Object.entries(methods)) {
    if (!Object.hasOwn(of.prototype, name)) Object.defineProperty(of.prototype, name, method);
  }
}

export class LazyEventEmitter {
  _events: Listeners | null = null;

  on(event: string, listener: (...args: any[]) => void): this {
    const events = (this._events ??= {});
    (events[event] ??= []).push(listener);
    return this;
  }

  addListener(event: string, listener: (...args: any[]) => void): this {
    return this.on(event, listener);
  }

  prependListener(event: string, listener: (...args: any[]) => void): this {
    this.on(event, listener);
    const listeners = this._events?.[event];
    if (listeners && listeners.length > 1) listeners.unshift(listeners.pop() as typeof listener);
    return this;
  }

  listeners(event: string): Array<(...args: any[]) => void> {
    return (this._events?.[event] ?? []).map(l => (l as any)._original ?? l);
  }

  eventNames(): string[] {
    const events = this._events;
    return events === null ? [] : Object.keys(events).filter(name => events[name]?.length);
  }

  /** (There is no warning to raise the limit of.) */
  setMaxListeners(_n: number): this {
    return this;
  }

  once(event: string, listener: (...args: any[]) => void): this {
    const wrapper = (...args: any[]) => {
      this.removeListener(event, wrapper);
      listener.apply(this, args);
    };
    (wrapper as any)._original = listener;
    return this.on(event, wrapper);
  }

  /** @internal A stream is piped into it, or (undefined) no longer is */
  _pipedInto(_source: object | undefined): void {}

  emit(event: string, ...args: any[]): boolean {
    if (event === 'pipe') this._pipedInto(args[0]);
    else if (event === 'unpipe') this._pipedInto(undefined);
    const listeners = this._events?.[event];
    if (!listeners || listeners.length === 0) {
      // Node EventEmitter contract: an unhandled 'error' event throws instead
      // of vanishing - code relying on that backstop must not silently no-op.
      if (event === 'error') {
        throw args[0] instanceof Error
          ? args[0]
          : new Error(`Unhandled 'error' event: ${String(args[0])}`);
      }
      return false;
    }
    // Copy so listeners removing themselves (once) don't skip siblings
    for (const listener of listeners.slice()) listener.apply(this, args);
    return true;
  }

  removeListener(event: string, listener: (...args: any[]) => void): this {
    const listeners = this._events?.[event];
    if (listeners) {
      const index = listeners.findIndex(l => l === listener || (l as any)._original === listener);
      if (index !== -1) listeners.splice(index, 1);
    }
    return this;
  }

  off(event: string, listener: (...args: any[]) => void): this {
    return this.removeListener(event, listener);
  }

  removeAllListeners(event?: string): this {
    if (this._events) {
      if (event) delete this._events[event];
      else this._events = null;
    }
    return this;
  }

  listenerCount(event: string): number {
    return this._events?.[event]?.length ?? 0;
  }
}
