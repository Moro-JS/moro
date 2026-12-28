// The call objects of the calls MoroJS serves itself (the 'engine' adapter).
//
// A handler is given what @grpc/grpc-js gives it: a call with the request, the
// metadata and a callback for a method with one answer, and an object-mode
// Node stream for a method that takes or gives several messages. Behind each
// of them is a CallState, which knows what of the answer has been sent, and a
// CallWire, which puts it on the network: @morojs/engine's calls, or Node's
// HTTP/2 streams where there is no engine.

import { Duplex, Readable, Writable } from 'stream';
import {
  emitsEvents,
  LazyEventEmitter,
  type Listeners,
} from '../../http/utils/lazy-event-emitter.js';
import { GrpcStatusCode } from '../types.js';
import { CallMetadata, isMetadata, linkMetadata, type MetadataLike } from './metadata.js';
import type { CallRuntime, MethodRuntime } from './runtime.js';

/** What a wire gives a streamed call to read (CallState.receive) */
export interface Received {
  /** Whole messages, each behind its prefix of five bytes */
  bytes: Buffer;
  /** There will be no more of them */
  ended: boolean;
  /** The length of the message behind them, which is more than is taken; or 0 */
  tooLong: number;
  /** The request ended in the middle of a message */
  truncated: boolean;
}

/** How calls are answered. `H` is what names a call to it. */
export interface CallWire<H> {
  /** The head of the answer, with the metadata a handler sends ahead of it. */
  sendHead(handle: H, metadata: MetadataLike | null, encoding: string | null): void;
  /** One message. False: wait for writable() before the next. */
  sendMessage(handle: H, message: Buffer, compressed: boolean): boolean;
  /** A whole answer: the head unless it was sent, one message, and that all went well. */
  sendReply(
    handle: H,
    message: Buffer,
    encoding: string | null,
    trailers: MetadataLike | null,
    headSent: boolean
  ): void;
  /** How the call ended. */
  sendStatus(
    handle: H,
    code: number,
    details: string,
    metadata: MetadataLike | null,
    headSent: boolean
  ): void;
  /** Give the call up where it is, whatever of the answer is still on its way. */
  reset(handle: H): void;
  /** What a streamed call has sent since it was last asked. Null: nothing. */
  read(handle: H): Received | null;
  /** The call is over, and nothing about it is to be told to its CallState any more. */
  forget(handle: H): void;
  /** What is known of the client by its certificate (getAuthContext). */
  auth(handle: H): Record<string, unknown>;
  /** The header fields of the request, and `:peer`, the address it came from. */
  fields(head: unknown, at: number, end: number): Iterable<[name: string, value: string]>;
}

/** The status an error stands for, by the rules of grpc-js: its own `code`, or UNKNOWN. */
export function statusOf(
  error: any,
  trailers?: MetadataLike | null
): { code: number; details: string; metadata: MetadataLike | null } {
  const coded = typeof error?.code === 'number' && Number.isInteger(error.code);
  const details =
    coded && typeof error.details === 'string'
      ? error.details
      : error !== null && typeof error === 'object' && 'message' in error
        ? String(error.message)
        : typeof error === 'string'
          ? error
          : 'Unknown Error';
  return {
    code: coded ? error.code : GrpcStatusCode.UNKNOWN,
    details,
    metadata: trailers ?? (isMetadata(error?.metadata) ? error.metadata : null),
  };
}

// How much of the answer has been sent
const NOTHING = 0;
const HEAD = 1;
const ALL = 2;

// (Its events are those of LazyEventEmitter: emitsEvents() below.)
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, @typescript-eslint/no-empty-object-type
export interface CallState extends LazyEventEmitter {}
/**
 * One call, from its request to its status. For a method with one message each
 * way it is also the object the handler is given.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export class CallState {
  _events: Listeners | null = null;
  /** The request message. */
  request: any = undefined;
  private _cancelled = false;
  /** @internal The stream the handler was given, for a call that has one. */
  _stream: (Readable | Writable | Duplex) | null = null;
  /** @internal Milliseconds since the epoch; Infinity: the client waits for as long as it takes. */
  _deadline = Infinity;
  /** @internal When the handler was left to finish later; 0: it has not been. */
  _since = 0;
  /** @internal The compression the client's messages are in, and the one to answer in. */
  _incoming: string | null = null;
  _outgoing: string | null = null;
  private _sent = NOTHING;
  private _metadata: CallMetadata | null = null;
  private _drain: (() => void) | null = null;

  constructor(
    /** @internal */ readonly _runtime: CallRuntime,
    /** @internal */ readonly _wire: CallWire<any>,
    /** @internal */ readonly _handle: any,
    /** @internal */ readonly _method: MethodRuntime,
    private readonly _head: unknown,
    private readonly _headAt: number,
    private readonly _headEnd: number
  ) {}

  // ---- what a handler can ask ----

  /** The metadata the client sent. */
  get metadata(): CallMetadata {
    if (this._metadata === null) {
      linkMetadata();
      this._metadata = CallMetadata.ofRequest(this._fields());
    }
    return this._metadata;
  }
  set metadata(value: CallMetadata) {
    this._metadata = value;
  }

  /**
   * The client gave the call up, or its deadline passed; or it has been over
   * for a tick, as in grpc-js. (Not from the callback on: a handler that looks
   * behind it would take a call it has just answered for one that was lost.)
   */
  get cancelled(): boolean {
    return this._cancelled;
  }
  set cancelled(value: boolean) {
    this._cancelled = value;
  }

  // For a call with one answer, which is its own emitter. An 'error' is how a
  // handler fails a call that it cannot, or would rather not, fail by callback.
  emit(event: string, ...args: any[]): boolean {
    if (event !== 'error') return LazyEventEmitter.prototype.emit.call(this, event, ...args);
    this._answer(args[0] ?? new Error('Unknown Error'));
    return (
      this.listenerCount('error') > 0 && LazyEventEmitter.prototype.emit.call(this, event, ...args)
    );
  }
  on(event: string, listener: (...args: any[]) => void): this {
    LazyEventEmitter.prototype.on.call(this, event, listener);
    // Answered already, with nobody listening until now: _settle() left it
    if (this._sent === ALL && !this._cancelled && !this._told) this._tell();
    return this;
  }

  /** The path of the method: /package.Service/Method */
  get methodPath(): string {
    return this._method.path;
  }
  getPath(): string {
    return this._method.path;
  }
  getPeer(): string {
    return this._header(':peer') || 'unknown';
  }
  getHost(): string {
    return this._header('host') ?? '';
  }
  getDeadline(): number {
    return this._deadline;
  }
  /**
   * Who the client is by its certificate: empty unless it had to present one,
   * and it was verified. The certificate itself (`sslPeerCertificate`) is there
   * on the Node.js server only.
   */
  getAuthContext(): Record<string, unknown> {
    return this._wire.auth(this._handle);
  }

  /** Send the head of the answer now, with this metadata. Once; before any message. */
  sendMetadata(metadata?: MetadataLike | null): void {
    if (this._sent !== NOTHING) return;
    this._sent = HEAD;
    this._wire.sendHead(this._handle, metadata ?? null, this._outgoing);
  }

  private _fields(): Iterable<[string, string]> {
    return this._wire.fields(this._head, this._headAt, this._headEnd);
  }
  /** @internal A header field of the request. */
  _header(wanted: string): string | undefined {
    for (const [name, value] of this._fields()) if (name === wanted) return value;
    return undefined;
  }

  // ---- the answer ----

  /** @internal The status is out, or nobody is there to get it. */
  get _over(): boolean {
    return this._sent === ALL;
  }

  /** @internal The callback of a method with one answer. */
  _answer(error: unknown, value?: unknown, trailers?: MetadataLike | null): void {
    if (this._sent === ALL) return;
    if (error) {
      const status = statusOf(error, trailers);
      this._finish(status.code, status.details, status.metadata);
      return;
    }
    const message = this._encode(value);
    if (message === null) return;
    const headSent = this._sent === HEAD;
    this._sent = ALL;
    this._wire.sendReply(
      this._handle,
      message,
      this._packed ? this._outgoing : null,
      trailers ?? null,
      headSent
    );
    this._settle(GrpcStatusCode.OK);
  }

  /** @internal One of several messages. `done` is called when there is room for the next. */
  _send(value: unknown, done: () => void): void {
    if (this._sent === ALL) return done();
    const message = this._encode(value);
    if (message === null) return;
    if (this._sent === NOTHING) this.sendMetadata(null);
    if (this._wire.sendMessage(this._handle, message, this._packed)) done();
    else this._drain = done;
  }

  /** @internal The end of the call. */
  _finish(code: number, details: string, metadata: MetadataLike | null = null): void {
    if (this._sent === ALL) return;
    const headSent = this._sent === HEAD;
    this._sent = ALL;
    this._wire.sendStatus(this._handle, code, details, metadata, headSent);
    this._settle(code);
  }

  // Whether what _encode() returned last is compressed
  private _packed = false;

  // The bytes of a message. Null: there are none, and the call has been ended
  // for it.
  private _encode(value: unknown): Buffer | null {
    let message: Buffer;
    try {
      message = this._method.serialize(value);
    } catch (error) {
      this._runtime.report('Error serializing response', this._method, error);
      this._finish(GrpcStatusCode.INTERNAL, 'Error serializing response');
      return null;
    }
    const { maxSend } = this._runtime;
    if (message.length > maxSend) {
      this._finish(
        GrpcStatusCode.RESOURCE_EXHAUSTED,
        `Sent message larger than max (${message.length} vs. ${maxSend})`
      );
      return null;
    }
    this._packed = false;
    if (this._outgoing !== null) {
      const packed = this._runtime.pack(message);
      if (packed !== null) {
        this._packed = true;
        return packed;
      }
    }
    return message;
  }

  // ---- what becomes of it ----

  /** @internal The client has room for more. */
  _writable(): void {
    const done = this._drain;
    this._drain = null;
    if (done !== null) done();
  }

  /** @internal The client gave the call up, or is gone. */
  _aborted(): void {
    if (this._sent === ALL) return;
    this._sent = ALL;
    if (this._stream === null) this._cancelled = true;
    this._settle(GrpcStatusCode.CANCELLED);
  }

  /** @internal The time the client gave it is over. */
  _expired(): void {
    if (this._sent === ALL) return;
    // What of the answer is still waiting on the client would keep the status
    // back for as long, and the client has stopped waiting by itself
    if (this._drain !== null) {
      this._sent = ALL;
      this._wire.reset(this._handle);
      this._settle(GrpcStatusCode.DEADLINE_EXCEEDED);
    } else {
      this._finish(GrpcStatusCode.DEADLINE_EXCEEDED, 'Deadline exceeded');
    }
  }

  // The status is out. The handler hears of it as it does from grpc-js: a
  // 'cancelled' event follows every call, however it ended, and a stream whose
  // call is over takes and gives nothing more.
  private _settle(code: number): void {
    this._drain = null;
    this._runtime.settled(this, code);
    // (What the stream still has to give is of no use to a call that is over)
    (this._stream as Readable | null)?.pause?.();
    if (this._stream !== null || this._events !== null) this._tell();
  }
  private _told = false;
  private _tell(): void {
    this._told = true;
    process.nextTick(() => {
      const stream = this._stream;
      this._cancelled = true;
      if (stream === null) {
        this.emit('cancelled', 'cancelled');
      } else {
        stream.emit('cancelled', 'cancelled');
        stream.destroy();
      }
    });
  }
}
emitsEvents(CallState);

/**
 * The messages of a streamed request: cut out of what the wire has, and given to
 * the handler's stream for as long as it wants more. While it does not, they stay
 * where they are, and the client is stopped by flow control.
 */
class Reader {
  private bytes: Buffer | null = null;
  private at = 0;
  private wanted = false;
  private running = false;
  private inflating = false;
  private ended = false;
  private truncated = false;
  private tooLong = 0;
  // There is something to ask the wire for
  private due = false;

  constructor(
    private readonly call: CallState,
    private readonly push: (message: unknown) => boolean
  ) {}

  /** The first of it came with the call. */
  start(received: Received): void {
    this.take(received);
  }
  /** More of it is there, or its end. */
  readable(): void {
    this.due = true;
    this.run();
  }
  /** The stream has room (Readable._read). */
  want(): void {
    this.wanted = true;
    this.run();
  }

  private take(received: Received): void {
    this.bytes = received.bytes.length !== 0 ? received.bytes : null;
    this.at = 0;
    this.ended = received.ended;
    this.truncated = received.truncated;
    this.tooLong = received.tooLong;
  }

  private run(): void {
    if (this.running || this.inflating) return; // (push() can bring us back here)
    this.running = true;
    try {
      this.go();
    } finally {
      this.running = false; // (a listener of the handler's can have thrown)
    }
  }
  private go(): void {
    const { call } = this;
    while (this.wanted && !this.inflating && !call._over) {
      const { bytes } = this;
      if (bytes !== null) {
        const compressed = bytes[this.at] === 1;
        const from = this.at + 5;
        const to = from + bytes.readUInt32BE(this.at + 1);
        this.at = to;
        if (to >= bytes.length) this.bytes = null;
        const message = bytes.subarray(from, to);
        if (compressed) this.inflate(message);
        else this.deliver(message);
      } else if (this.due) {
        this.due = false;
        const received = call._wire.read(call._handle);
        if (received !== null) this.take(received);
      } else if (this.tooLong !== 0) {
        call._finish(GrpcStatusCode.RESOURCE_EXHAUSTED, tooLongText(this.tooLong, call));
      } else if (this.ended) {
        this.wanted = false;
        if (this.truncated) {
          call._finish(GrpcStatusCode.INTERNAL, 'Request ended in the middle of a message');
        } else {
          this.push(null);
        }
      } else {
        break;
      }
    }
  }

  private deliver(message: Buffer): void {
    const { call } = this;
    let value: unknown;
    try {
      value = call._method.deserialize(message);
    } catch (error) {
      call._runtime.report('Error deserializing request', call._method, error);
      call._finish(GrpcStatusCode.INTERNAL, 'Error deserializing request');
      return;
    }
    if (!this.push(value)) this.wanted = false;
  }

  private inflate(message: Buffer): void {
    this.inflating = true;
    const { call } = this;
    call._runtime.inflate(message, call._incoming, (error, content) => {
      this.inflating = false;
      if (call._over) return;
      if (error !== null) call._finish(error.code, error.details, error.metadata);
      else this.deliver(content as Buffer);
      this.run();
    });
  }
}

export function tooLongText(length: number, call: { _runtime: CallRuntime }): string {
  return `Received message larger than max (${length} vs ${call._runtime.maxReceive})`;
}

// ---- the streams a handler is given ----
//
// What can be asked of a call is the same on all of them, and is put on the
// three classes below in one go (surface()).

interface StreamedCall {
  _call: CallState;
}

function surface(target: { prototype: object }): void {
  for (const name of [
    'getPath',
    'getPeer',
    'getHost',
    'getDeadline',
    'getAuthContext',
    'sendMetadata',
  ] as const) {
    Object.defineProperty(target.prototype, name, {
      value(this: StreamedCall, ...args: any[]) {
        return (this._call[name] as (...a: any[]) => unknown)(...args);
      },
      configurable: true,
      writable: true,
    });
  }
  for (const name of ['metadata', 'request', 'cancelled', 'methodPath'] as const) {
    Object.defineProperty(target.prototype, name, {
      get(this: StreamedCall) {
        return this._call[name];
      },
      set(this: StreamedCall, value: any) {
        (this._call as any)[name] = value;
      },
      configurable: true,
      enumerable: true,
    });
  }
}

/**
 * `for await (const message of call)`. Node destroys a stream when such a loop is
 * done with it, however it ended, and with it the side that is written to: the
 * answers a bidirectional handler gives after the loop, and the end of the call,
 * would be lost. The call is over when it has its status, and not before.
 */
function messagesOf(stream: Readable): NodeJS.AsyncIterator<any> {
  return stream.iterator({ destroyOnReturn: false });
}

// A message for the 'data' listeners. When one of them throws there is nobody
// above it to catch that: the call fails, as with a handler that throws, and
// not the process.
function given(stream: Readable & StreamedCall, message: unknown): boolean {
  try {
    return Readable.prototype.emit.call(stream, 'data', message);
  } catch (error) {
    stream._call._runtime.failed(stream._call, stream, error);
    return true;
  }
}

/** A client-streaming call: the messages are read from it, the answer goes through the callback. */
export class ReadableCall extends Readable implements StreamedCall {
  readonly _call: CallState;
  readonly _reader: Reader;

  constructor(call: CallState) {
    // (It ends with the call, not with the client's last message: 'close' is
    // what many handlers take for a client that is gone.)
    super({ objectMode: true, autoDestroy: false });
    this._call = call;
    call._stream = this;
    this._reader = new Reader(call, message => this.push(message));
    // A handler can fail its call by emitting an error on it as well
    this.on('error', error => {
      const answer = () => call._answer(error ?? new Error('Unknown Error'));
      // Destroyed with one, as pipeline() does it to its source: the handler
      // is about to hear of that, and may have an answer of its own
      if (this.destroyed) setTimeout(answer, 0);
      else answer();
    });
  }
  override _read(): void {
    this._reader.want();
  }
  override emit(event: string | symbol, ...args: any[]): boolean {
    return event === 'data' ? given(this, args[0]) : super.emit(event, ...args);
  }
  override [Symbol.asyncIterator](): NodeJS.AsyncIterator<any> {
    return messagesOf(this);
  }
}
surface(ReadableCall);

// The writing side of the two kinds below: how it ends
class Ending {
  status: { code: number; details: string; metadata: MetadataLike | null } | null = null;
  trailers: MetadataLike | null = null;

  constructor(private readonly call: CallState) {}

  /** A handler fails its call by emitting an error on it, or destroying it with one. */
  fail(error: unknown): void {
    this.status ??= statusOf(error);
  }
  send(): void {
    const { status, call } = this;
    if (status === null) call._finish(GrpcStatusCode.OK, '', this.trailers);
    else call._finish(status.code, status.details, status.metadata ?? this.trailers);
  }
}

/** end(metadata) as in grpc-js; and end(message), as any other Node stream has it. */
function endArguments(ending: Ending, args: any[]): any[] {
  if (!isMetadata(args[0])) return args;
  ending.trailers = args[0];
  return args.slice(1);
}

/** A server-streaming call: the answers are written to it. */
export class WritableCall extends Writable implements StreamedCall {
  readonly _call: CallState;
  private readonly _ending: Ending;

  constructor(call: CallState) {
    super({ objectMode: true });
    this._call = call;
    call._stream = this;
    this._ending = new Ending(call);
    this.on('error', error => {
      this._ending.fail(error);
      if (!this.destroyed) this.end();
    });
  }
  override _write(message: unknown, _encoding: string, done: () => void): void {
    this._call._send(message, done);
  }
  override _final(done: () => void): void {
    // ('finish' first: it tells a handler that is told 'cancelled' behind it
    // that the call was completed)
    done();
    this._ending.send();
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    if (!this._call._over) {
      if (error) this._ending.fail(error);
      else this._ending.fail({ code: GrpcStatusCode.CANCELLED, message: 'Call destroyed' });
      this._ending.send();
    }
    done(error);
  }
  override end(...args: any[]): this {
    return super.end(...(endArguments(this._ending, args) as []));
  }
}
surface(WritableCall);

/** A bidirectional call. */
export class DuplexCall extends Duplex implements StreamedCall {
  readonly _call: CallState;
  readonly _reader: Reader;
  private readonly _ending: Ending;

  constructor(call: CallState) {
    super({ objectMode: true });
    this._call = call;
    call._stream = this;
    this._reader = new Reader(call, message => this.push(message));
    this._ending = new Ending(call);
    this.on('error', error => {
      this._ending.fail(error);
      if (!this.destroyed) this.end();
    });
  }
  override _read(): void {
    this._reader.want();
  }
  override emit(event: string | symbol, ...args: any[]): boolean {
    return event === 'data' ? given(this, args[0]) : super.emit(event, ...args);
  }
  override [Symbol.asyncIterator](): NodeJS.AsyncIterator<any> {
    return messagesOf(this);
  }
  override _write(message: unknown, _encoding: string, done: () => void): void {
    this._call._send(message, done);
  }
  override _final(done: () => void): void {
    // ('finish' first: it tells a handler that is told 'cancelled' behind it
    // that the call was completed)
    done();
    this._ending.send();
  }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    if (!this._call._over) {
      if (error) this._ending.fail(error);
      else this._ending.fail({ code: GrpcStatusCode.CANCELLED, message: 'Call destroyed' });
      this._ending.send();
    }
    done(error);
  }
  override end(...args: any[]): this {
    return super.end(...(endArguments(this._ending, args) as []));
  }
}
surface(DuplexCall);
