// What the native engine reports about itself at run time, and the watch that
// says so when it has been closing connections to stay within its memory
// budget (server.limits.memoryBudget).
//
// The engine keeps its figures per thread, for all the servers listening on
// that thread together: the numbers here are this isolate's. A clustered app
// has one set per worker.

/** Run-time figures of the native engine, for the calling thread. */
export interface EngineStats {
  /** Connections the engine's servers hold. */
  connections: {
    /** Open now, WebSockets and HTTP/2 connections included. */
    open: number;
    /** Of those, between requests: holding no parser and no request buffers. */
    resting: number;
  };
  /** The buffer budget (`server.limits.memoryBudget`) and what it has done. */
  memoryBudget: {
    /** Bytes held in buffers for peers now: requests still arriving,
     *  response data clients have not taken. */
    held: number;
    /** This thread's share of the budget, in bytes. `Infinity`: no budget. */
    limit: number;
    /** Connections closed while their requests were arriving, because the
     *  thread had no room for them (503, close code 1013 on a WebSocket,
     *  GOAWAY on HTTP/2). A total since the process started. */
    shed: number;
    /** Connections closed while the thread was short, for requests or unread
     *  responses of which nothing had moved. A total. */
    evicted: number;
    /** Linux: connections closed as they were accepted, with a reset and no
     *  response, for arriving with more than 16 KiB already sent while the
     *  thread was crowded. A total. */
    refused: number;
    /** Linux: this thread's share for what the kernel queues for its
     *  connections to read, in bytes. `Infinity`: none. */
    socketLimit: number;
    /** Linux: the size each connection's kernel receive buffer is held to
     *  now. 0 while the system's own size fits. */
    receiveBuffer: number;
    /** Linux: bytes that connections had waiting when they were accepted on
     *  a crowded thread and that have not been read yet. */
    unreadAtAccept: number;
  };
  /** The event loop under load (Linux; zeros elsewhere). */
  loop: {
    /** Loop turns that used up their time slice with sockets still to serve.
     *  A total; it stays at zero on a loop that is keeping up. */
    cut: number;
    /** Sockets waiting for a later turn now. */
    waiting: number;
  };
  /** Request states kept for the requests to come, and the bytes they hold. */
  requestStates: { pooled: number; bytes: number };
}

const count = (value: unknown): number =>
  typeof value === 'number' && value >= 0 && value === value ? value : 0;
// A share the engine does not report, or reports as none, is no bound
const bound = (value: unknown): number =>
  typeof value === 'number' && value >= 0 && value === value ? value : Infinity;

/**
 * The engine's figures for this thread, read from its `probe()`. Null for an
 * engine that keeps no buffer budget (before 1.2.4), or one that cannot be
 * asked.
 */
export function readEngineStats(engine: unknown): EngineStats | null {
  const surface = (engine as { default?: unknown } | null | undefined)?.default ?? engine;
  let probe: any;
  try {
    const fn = (surface as { probe?: unknown } | null | undefined)?.probe;
    if (typeof fn !== 'function') return null;
    probe = fn.call(surface);
  } catch {
    return null;
  }
  const budget = probe?.bufferBudget;
  if (!budget || typeof budget !== 'object') return null;
  return {
    connections: {
      open: count(probe.connections?.open),
      resting: count(probe.connections?.resting),
    },
    memoryBudget: {
      held: count(budget.held),
      limit: bound(budget.limit),
      shed: count(budget.shed),
      evicted: count(budget.evicted),
      refused: count(budget.refused),
      socketLimit: bound(budget.sockets),
      receiveBuffer: count(budget.receiveBuffer),
      unreadAtAccept: count(budget.fresh),
    },
    loop: { cut: count(probe.turns?.cut), waiting: count(probe.turns?.waiting) },
    requestStates: {
      pooled: count(probe.requestStates?.pooled),
      bytes: count(probe.requestStates?.bytes),
    },
  };
}

// ---------------------------------------------------------------------------
// The watch
// ---------------------------------------------------------------------------
//
// A connection the engine closes for its budget never reaches the
// application: no handler runs, no middleware, no access log. The totals move
// in probe() and nowhere else. So while an engine server is listening on this
// thread, the totals are read every quarter of a minute, and a warning says
// what was closed - at most one a minute, carrying everything since the last.

const WATCH_INTERVAL_MS = 15_000;
const WARN_INTERVAL_MS = 60_000;

type Closed = { shed: number; evicted: number; refused: number };

interface WatchLogger {
  warn(message: string, context?: string): void;
}

/** @internal Injection points for the unit test. */
export interface EngineWatchDeps {
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
}

interface Watch {
  engine: unknown;
  logger: WatchLogger;
  users: number;
  timer: unknown;
  clearTimer: (timer: unknown) => void;
  now: () => number;
  seen: Closed;
  unreported: Closed;
  /** When the totals were last read */
  checkedAt: number;
  /** Since when `unreported` has been counting */
  since: number;
  warnedAt: number;
}

let watch: Watch | undefined;

const closedOf = (stats: EngineStats): Closed => ({
  shed: stats.memoryBudget.shed,
  evicted: stats.memoryBudget.evicted,
  refused: stats.memoryBudget.refused,
});

const plural = (n: number, noun: string): string =>
  `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;

function megabytes(bytes: number): string {
  if (bytes === Infinity) return 'no limit';
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
}

/**
 * The warning for what the engine closed over `seconds`. Exported for the
 * test; the wording is what an operator reads with no other context.
 * @internal
 */
export function budgetWarning(closed: Closed, stats: EngineStats, seconds: number): string {
  const total = closed.shed + closed.evicted + closed.refused;
  const parts: string[] = [];
  if (closed.shed > 0) {
    parts.push(
      `${closed.shed.toLocaleString('en-US')} while a request was still arriving ` +
        `(503, or close code 1013 on a WebSocket)`
    );
  }
  if (closed.evicted > 0) {
    parts.push(`${closed.evicted.toLocaleString('en-US')} that had stopped sending or reading`);
  }
  if (closed.refused > 0) {
    parts.push(
      `${closed.refused.toLocaleString('en-US')} as they were accepted (reset, no response)`
    );
  }
  const budget = stats.memoryBudget;
  return (
    `The native engine closed ${plural(total, 'connection')} in the last ${Math.round(seconds)} s ` +
    `to stay within its memory budget: ${parts.join(', ')}. ` +
    `This thread holds ${megabytes(budget.held)} in buffers; its share of the budget is ` +
    `${megabytes(budget.limit)}. ` +
    `If these clients were legitimate, raise server.limits.memoryBudget; ` +
    `app.getEngineStats() has the live figures.`
  );
}

function check(w: Watch): void {
  const at = w.now();
  const stats = readEngineStats(w.engine);
  if (!stats) return;
  const pending = () => w.unreported.shed + w.unreported.evicted + w.unreported.refused;
  // Nothing waiting to be reported: what this read finds was closed since
  // the read before it
  if (pending() === 0) w.since = w.checkedAt;
  w.checkedAt = at;
  const totals = closedOf(stats);
  // A total below the one last seen is a new count: nothing is added for it
  w.unreported.shed += Math.max(0, totals.shed - w.seen.shed);
  w.unreported.evicted += Math.max(0, totals.evicted - w.seen.evicted);
  w.unreported.refused += Math.max(0, totals.refused - w.seen.refused);
  w.seen = totals;

  if (pending() === 0 || at - w.warnedAt < WARN_INTERVAL_MS) return;
  try {
    w.logger.warn(budgetWarning(w.unreported, stats, (at - w.since) / 1000), 'Engine');
  } catch {
    // A logger that throws must not end the watch
  }
  w.unreported = { shed: 0, evicted: 0, refused: 0 };
  w.warnedAt = at;
}

/**
 * An engine server started listening on this thread: start the watch, or
 * count one more server on the one that is running. Every call is matched by
 * one releaseEngineWatch() when that server closes.
 * @internal
 */
export function retainEngineWatch(
  engine: unknown,
  logger: WatchLogger,
  deps: EngineWatchDeps = {}
): void {
  if (watch) {
    watch.users++;
    return;
  }
  const stats = readEngineStats(engine);
  // No budget kept by this engine: nothing to watch, but the server is
  // counted so that release stays balanced
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const w: Watch = {
    engine,
    logger,
    users: 1,
    timer: undefined,
    clearTimer: deps.clearTimer ?? (timer => clearInterval(timer as NodeJS.Timeout)),
    now,
    seen: stats ? closedOf(stats) : { shed: 0, evicted: 0, refused: 0 },
    unreported: { shed: 0, evicted: 0, refused: 0 },
    checkedAt: startedAt,
    since: startedAt,
    // The first closures are reported by the read that finds them
    warnedAt: -Infinity,
  };
  if (stats) {
    w.timer = (deps.setTimer ?? setInterval)(() => check(w), WATCH_INTERVAL_MS);
    // Housekeeping never keeps a process alive
    (w.timer as { unref?: () => void } | null)?.unref?.();
  }
  watch = w;
}

/** @internal */
export function releaseEngineWatch(): void {
  if (!watch) return;
  if (--watch.users > 0) return;
  if (watch.timer !== undefined) watch.clearTimer(watch.timer);
  watch = undefined;
}

/**
 * The figures of the engine serving on this thread, or null when no engine
 * server is listening on it. For code that has no application at hand (the
 * metrics middleware); an application asks `app.getEngineStats()`.
 * @internal
 */
export function listeningEngineStats(): EngineStats | null {
  return watch ? readEngineStats(watch.engine) : null;
}

/** @internal */
export function resetEngineWatchForTesting(): void {
  if (watch?.timer !== undefined) watch.clearTimer(watch.timer);
  watch = undefined;
}
