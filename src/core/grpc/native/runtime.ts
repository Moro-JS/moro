// Runs the handlers of the calls MoroJS serves itself (the 'engine' adapter):
// the methods there are, what may be sent and received, the deadlines of the
// calls under way, and how they went.

import { requireBuiltin } from '../../utilities/builtin.js';
import { failureStatus } from '../service-support.js';
import { GrpcStatusCode, type GrpcStats } from '../types.js';
import { CallState, DuplexCall, ReadableCall, WritableCall, type Received } from './call.js';

type Logger = Parameters<typeof failureStatus>[2] & {
  debug(message: string, context?: string, meta?: any): void;
};

/** A method as it is run: its handler, with whatever is in front of it, and its messages. */
export interface MethodRuntime {
  readonly path: string;
  readonly name: string;
  readonly requestStream: boolean;
  readonly responseStream: boolean;
  readonly serialize: (value: any) => Buffer;
  readonly deserialize: (bytes: Buffer) => any;
  readonly run: (call: any, callback?: any) => unknown;
  /** Counted here, and made into GrpcStats when asked for */
  calls: number;
  errors: number;
  finished: number;
  milliseconds: number;
}

/** A message shorter than this is sent as it is: gzip would not make it smaller. */
const PACK_FROM = 1024;
/** Up to this size a message is decompressed where it arrives; longer ones on zlib's threads. */
const INFLATE_AT_ONCE = 4 * 1024;
const NO_LIMIT = 0x7fffffff;

export type Compress = (message: Buffer) => Buffer | null;

export class CallRuntime {
  readonly methods = new Map<string, MethodRuntime>();
  /** The longest message taken and sent, in bytes. */
  readonly maxReceive: number;
  readonly maxSend: number;
  /** Every client had to present a certificate, and it was verified; set by who listens. */
  verified = false;
  /** No calls are taken (stopGrpc() on the application's port): they are answered UNAVAILABLE. */
  stopped = false;
  /** Compress answers for clients that take it. Null: never. */
  compress: Compress | null = null;
  /** Calls whose handler has not answered yet. */
  active = 0;

  private readonly deadlines = new Deadlines();

  constructor(
    private readonly logger: Logger,
    limits: { maxReceive?: number | undefined; maxSend?: number | undefined } = {}
  ) {
    // (-1 is grpc-js's word for no limit)
    const bytes = (value: number | undefined): number =>
      value === undefined || value < 0 ? NO_LIMIT : Math.min(value, NO_LIMIT);
    this.maxReceive = bytes(limits.maxReceive);
    this.maxSend = bytes(limits.maxSend);
  }

  // ---- a call begins ----

  /** A call that sends one message: `size` bytes of `bytes` at `at`, the message and its prefix. */
  startWithMessage(call: CallState, bytes: Buffer, at: number, size: number): void {
    const length = size < 5 ? -1 : bytes.readUInt32BE(at + 1);
    if (length + 5 !== size) return this.notOneMessage(call, size, length);
    const message = bytes.subarray(at + 5, at + size);
    if (bytes[at] === 0) return this.runWithMessage(call, message);
    this.inflate(message, call._incoming, (error, content) => {
      if (call._over) return;
      if (error !== null) call._finish(error.code, error.details, error.metadata);
      else this.runWithMessage(call, content as Buffer);
    });
    if (!call._over && call._since === 0) this.leave(call); // (on zlib's threads)
  }

  private notOneMessage(call: CallState, size: number, length: number): void {
    const { path } = call._method;
    if (size === 0) {
      call._finish(GrpcStatusCode.UNIMPLEMENTED, `Received no request message for method ${path}`);
    } else if (length !== -1 && length + 5 < size) {
      call._finish(
        GrpcStatusCode.UNIMPLEMENTED,
        `Received a second request message for method ${path}`
      );
    } else {
      call._finish(GrpcStatusCode.INTERNAL, 'Request ended in the middle of a message');
    }
  }

  private runWithMessage(call: CallState, message: Buffer): void {
    const method = call._method;
    try {
      call.request = method.deserialize(message);
    } catch (error) {
      this.report('Error deserializing request', method, error);
      call._finish(GrpcStatusCode.INTERNAL, 'Error deserializing request');
      return;
    }
    if (method.responseStream) this.run(call, new WritableCall(call), undefined);
    else this.run(call, call, answering(call));
  }

  /** A call whose messages are taken as they come; `received` is what came with it. */
  startWithStream(call: CallState, received: Received): void {
    if (call._method.responseStream) {
      const stream = new DuplexCall(call);
      stream._reader.start(received);
      this.run(call, stream, undefined);
    } else {
      const stream = new ReadableCall(call);
      stream._reader.start(received);
      this.run(call, stream, answering(call));
    }
  }

  private run(call: CallState, given: any, callback: Answer | undefined): void {
    let result: any;
    try {
      result = call._method.run(given, callback);
    } catch (error) {
      this.failed(call, given, error);
      return;
    }
    if (result !== undefined && result !== null && typeof result.then === 'function') {
      result.then(undefined, (error: unknown) => this.failed(call, given, error));
    }
    if (!call._over && call._since === 0) this.leave(call);
  }

  /** A handler, or a listener of its, threw, or its promise was rejected. */
  failed(call: CallState, given: any, error: unknown): void {
    const status = failureStatus(error, call._method.name, this.logger);
    if (call._over) return;
    if (given === call || !call._method.responseStream) call._answer(status);
    else given.emit('error', status);
  }

  /** The call is answered later: until then it can run out of time. */
  leave(call: CallState): void {
    call._since = Date.now();
    this.active++;
    if (call._deadline !== Infinity) this.deadlines.add(call);
  }

  // ---- and ends ----

  /** The status of a call is out (CallState). */
  settled(call: CallState, code: number): void {
    const method = call._method;
    method.finished++;
    if (code !== GrpcStatusCode.OK) method.errors++;
    if (call._since === 0) return; // answered where it was asked: nothing was set up for it
    method.milliseconds += Date.now() - call._since;
    this.active--;
    if (call._deadline !== Infinity) this.deadlines.remove(call);
    call._wire.forget(call._handle);
  }

  stats(): GrpcStats {
    let calls = 0;
    let errors = 0;
    let finished = 0;
    let milliseconds = 0;
    const byMethod: GrpcStats['byMethod'] = {};
    for (const method of this.methods.values()) {
      if (method.calls === 0) continue;
      calls += method.calls;
      errors += method.errors;
      finished += method.finished;
      milliseconds += method.milliseconds;
      byMethod[method.name] = {
        calls: method.calls,
        errors: method.errors,
        averageLatency: method.finished === 0 ? 0 : method.milliseconds / method.finished,
      };
    }
    return {
      totalCalls: calls,
      activeCalls: calls - finished,
      successfulCalls: finished - errors,
      failedCalls: errors,
      averageLatency: finished === 0 ? 0 : milliseconds / finished,
      byMethod,
    };
  }

  close(): void {
    this.deadlines.clear();
  }

  // ---- messages ----

  /** A client is told the short form of what went wrong with a message; this is the long one. */
  report(what: string, method: MethodRuntime, error: unknown): void {
    this.logger.error(
      `${what} of ${method.path}: ${error instanceof Error ? error.message : String(error)}`,
      'Message'
    );
  }

  /** An answer the server underneath would not send. */
  refused(error: unknown): void {
    this.logger.error(
      `Could not send an answer: ${error instanceof Error ? error.message : String(error)}`,
      'Message'
    );
  }

  /** A message compressed for a client that takes it. Null: it is sent as it is. */
  pack(message: Buffer): Buffer | null {
    if (message.length < PACK_FROM || this.compress === null) return null;
    const packed = this.compress(message);
    return packed !== null && packed.length < message.length ? packed : null;
  }

  /** The content of a compressed message, at once for a short one. */
  inflate(
    message: Buffer,
    encoding: string | null,
    done: (error: InflateError | null, content?: Buffer) => void
  ): void {
    if (encoding !== 'gzip' && encoding !== 'deflate') {
      done(
        encoding === null
          ? {
              code: GrpcStatusCode.INTERNAL,
              details: 'Received a compressed message without grpc-encoding',
              metadata: null,
            }
          : {
              code: GrpcStatusCode.UNIMPLEMENTED,
              details: `Received message compressed with unsupported encoding "${encoding}"`,
              metadata: ACCEPTED,
            }
      );
      return;
    }
    const zlib = requireBuiltin('zlib') as typeof import('zlib');
    const options = { maxOutputLength: Math.max(this.maxReceive, 1) };
    const failed = (error: any): void =>
      done(
        error?.code === 'ERR_BUFFER_TOO_LARGE'
          ? {
              code: GrpcStatusCode.RESOURCE_EXHAUSTED,
              details: `Received message that decompresses to a size larger than ${this.maxReceive}`,
              metadata: null,
            }
          : {
              code: GrpcStatusCode.INTERNAL,
              details: 'Failed to decompress message',
              metadata: null,
            }
      );
    if (message.length <= INFLATE_AT_ONCE) {
      let content: Buffer;
      try {
        content =
          encoding === 'gzip'
            ? zlib.gunzipSync(message, options)
            : zlib.inflateSync(message, options);
      } catch (error) {
        failed(error);
        return;
      }
      done(null, content);
      return;
    }
    const inflated = (error: Error | null, content: Buffer): void => {
      if (error) failed(error);
      else done(null, content);
    };
    if (encoding === 'gzip') zlib.gunzip(message, options, inflated);
    else zlib.inflate(message, options, inflated);
  }
}

export interface InflateError {
  code: number;
  details: string;
  metadata: typeof ACCEPTED | null;
}

/** What a client is told that used a compression there is no telling apart (compression.md). */
const ACCEPTED = {
  toHttp2Headers: (): Record<string, string> => ({
    'grpc-accept-encoding': 'identity,deflate,gzip',
  }),
};

type Answer = (error: unknown, value?: unknown, trailers?: any) => void;
function answering(call: CallState): Answer {
  return (error, value, trailers) => call._answer(error, value, trailers);
}

/**
 * The calls that have been given until a certain time. They are kept in slots of
 * a few milliseconds with one timer for the next slot: a timer for each call
 * would be made and thrown away for nothing nearly every time. A call is ended
 * up to a slot's length after its time, never before it.
 */
export class Deadlines {
  private static readonly SLOT = 4;
  // What setTimeout() can wait for; a deadline beyond it is looked at again then
  private static readonly LONGEST = 0x7fffffff;
  private readonly slots = new Map<number, Set<CallState>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private next = Infinity;

  private static slotOf(call: CallState): number {
    return Math.ceil(call._deadline / Deadlines.SLOT);
  }

  add(call: CallState): void {
    const slot = Deadlines.slotOf(call);
    const calls = this.slots.get(slot);
    if (calls === undefined) this.slots.set(slot, new Set([call]));
    else calls.add(call);
    if (slot < this.next) this.arm(slot);
  }

  remove(call: CallState): void {
    const slot = Deadlines.slotOf(call);
    const calls = this.slots.get(slot);
    if (calls === undefined) return;
    calls.delete(call);
    // (The timer stays as it is: at worst it finds nothing to do.)
    if (calls.size === 0) this.slots.delete(slot);
  }

  clear(): void {
    this.slots.clear();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.next = Infinity;
  }

  private arm(slot: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.next = slot;
    const wait = Math.min(Math.max(slot * Deadlines.SLOT - Date.now(), 0), Deadlines.LONGEST);
    this.timer = setTimeout(() => this.due(), wait);
    this.timer.unref?.();
  }

  private due(): void {
    this.timer = null;
    this.next = Infinity;
    const now = Date.now();
    const over: CallState[] = [];
    let next = Infinity;
    for (const [slot, calls] of this.slots) {
      if (slot * Deadlines.SLOT <= now) {
        this.slots.delete(slot);
        for (const call of calls) over.push(call); // (there can be more than a call has arguments)
      } else if (slot < next) {
        next = slot;
      }
    }
    if (next !== Infinity) this.arm(next);
    for (const call of over) call._expired();
  }
}
