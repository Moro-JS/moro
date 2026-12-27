// The calls of a node:http2 server: what engine-wire.ts is where there is no
// @morojs/engine for the platform, or the application runs on the Node.js
// server. The same call objects and the same runtime sit on it; only how a
// call arrives and is answered is Node's.

import type { IncomingHttpHeaders, ServerHttp2Stream } from 'http2';
import { GrpcStatusCode } from '../types.js';
import { CallState, tooLongText, type CallWire, type Received } from './call.js';
import { CLOSING, headFields, notServed, statusFields } from './engine-wire.js';
import type { MetadataLike } from './metadata.js';
import type { CallRuntime } from './runtime.js';

const PREFIX = 5;
const INTERNAL = 2;
const CANCEL = 8;
const NOTHING = Buffer.alloc(0);

/** `grpc-timeout` in milliseconds, rounded up; null when it is not one. */
export function timeoutOf(value: string): number | null {
  const parts = /^(\d{1,8})([HMSmun])$/.exec(value);
  if (parts === null) return null;
  const unit = { H: 3_600_000, M: 60_000, S: 1000, m: 1, u: 1e-3, n: 1e-6 }[parts[2] as 'm'];
  return Math.ceil(Number(parts[1]) * unit);
}

// Fields as Node's http2 takes them: an object, a name with several values an array
function asHeaders(fields: string[]): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const name = fields[i] as string;
    const value = fields[i + 1] as string;
    const had = headers[name];
    if (had === undefined) headers[name] = value;
    else if (Array.isArray(had)) had.push(value);
    else headers[name] = [had, value];
  }
  return headers;
}

/** Nothing can be sent on the stream any more. (Closed comes before destroyed, and Node throws in between.) */
const gone = (stream: ServerHttp2Stream): boolean => stream.destroyed || stream.closed;

/** One call: its stream, and what has come of it that has not been taken. */
class Incoming {
  // What has come is appended to a buffer that is at least doubled when it is
  // full; `bytes` is the part of it that has not been taken. (Joined afresh
  // with every frame, a long message was copied hundreds of times.) What was
  // taken is never written over.
  bytes: Buffer = NOTHING;
  private room: Buffer = NOTHING;
  private end = 0;
  private found = 0; // of `bytes`: whole messages, as far as they have been looked for
  ended = false;
  tooLong = 0;
  call: CallState | null = null;
  readonly peer: string;

  constructor(
    readonly stream: ServerHttp2Stream,
    readonly headers: IncomingHttpHeaders,
    readonly maxMessage: number
  ) {
    // (Asked for now: when the client is gone, so is its address)
    const socket = stream.session?.socket;
    this.peer = socket?.remoteAddress ? `${socket.remoteAddress}:${socket.remotePort}` : '';
  }

  add(chunk: Buffer): void {
    const have = this.bytes.length;
    if (have === 0) {
      this.bytes = chunk;
      this.room = NOTHING;
      return;
    }
    if (this.room.length - this.end < chunk.length) {
      this.room = Buffer.allocUnsafeSlow(Math.max(2 * have, have + chunk.length));
      this.bytes.copy(this.room);
      this.end = have;
    }
    chunk.copy(this.room, this.end);
    this.end += chunk.length;
    this.bytes = this.room.subarray(this.end - have - chunk.length, this.end);
  }

  /** The whole messages among them, taken. */
  take(): Buffer {
    const whole = this.whole();
    const messages = this.bytes.subarray(0, whole);
    this.bytes = this.bytes.subarray(whole);
    this.found = 0;
    return messages;
  }

  /** How many of the bytes are whole messages. */
  whole(): number {
    const { bytes } = this;
    let at = this.found;
    while (bytes.length - at >= PREFIX) {
      const length = bytes.readUInt32BE(at + 1);
      if (length > this.maxMessage) {
        this.tooLong = length;
        break;
      }
      if (bytes.length - at < PREFIX + length) break;
      at += PREFIX + length;
    }
    return (this.found = at);
  }
}

export class Http2Wire implements CallWire<Incoming> {
  // (Taken off when the stream closes, whoever closed it.)
  private readonly calls = new Set<CallState>();

  constructor(private readonly runtime: CallRuntime) {}

  /** The server closes over the calls there are: their clients can try elsewhere. */
  endAll(): void {
    for (const call of [...this.calls]) call._finish(GrpcStatusCode.UNAVAILABLE, CLOSING);
  }

  // ---- from the server ----

  onStream(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void {
    const { runtime } = this;
    const path = String(headers[':path'] ?? '');
    const handle = new Incoming(stream, headers, runtime.maxReceive);
    stream.on('error', () => {}); // (what there is to know of it comes with 'close')
    const method = runtime.methods.get(path);
    if (method === undefined || runtime.stopped) {
      const [code, text] = notServed(path, runtime.stopped);
      this.sendStatus(handle, code, text, null, false);
      return;
    }
    method.calls++;
    const call = new CallState(runtime, this, handle, method, handle, 0, 0);
    handle.call = call;
    this.calls.add(call);
    stream.once('close', () => {
      this.calls.delete(call);
      call._aborted();
    });
    if (!this.details(call, headers)) return;

    if (method.requestStream) {
      stream.on('readable', () =>
        (call._stream as { _reader?: { readable(): void } } | null)?._reader?.readable()
      );
      stream.once('end', () => {
        if (stream.closed) return; // (Node ends a stream that was reset as well)
        handle.ended = true;
        (call._stream as { _reader?: { readable(): void } } | null)?._reader?.readable();
      });
      runtime.startWithStream(call, this.read(handle) ?? EMPTY);
      return;
    }
    runtime.leave(call); // (its time runs while its message comes)
    stream.on('data', (chunk: Buffer) => {
      if (call._over) return;
      handle.add(chunk);
      handle.whole();
      if (handle.tooLong !== 0) {
        call._finish(GrpcStatusCode.RESOURCE_EXHAUSTED, tooLongText(handle.tooLong, call));
      }
    });
    stream.once('end', () => {
      if (!call._over && !stream.closed)
        runtime.startWithMessage(call, handle.bytes, 0, handle.bytes.length);
    });
  }

  private details(call: CallState, headers: IncomingHttpHeaders): boolean {
    const timeout = headers['grpc-timeout'];
    if (typeof timeout === 'string') {
      const milliseconds = timeoutOf(timeout);
      if (milliseconds === null) {
        call._finish(GrpcStatusCode.INTERNAL, `Invalid grpc-timeout value "${timeout}"`);
        return false;
      }
      if (milliseconds === 0) {
        call._finish(GrpcStatusCode.DEADLINE_EXCEEDED, 'Deadline exceeded');
        return false;
      }
      call._deadline = Date.now() + milliseconds;
    }
    const encoding = headers['grpc-encoding'];
    if (typeof encoding === 'string' && encoding !== 'identity' && encoding !== '') {
      call._incoming = encoding;
    }
    const accepts = String(headers['grpc-accept-encoding'] ?? '');
    if (this.runtime.compress !== null && accepts.split(',').some(one => one.trim() === 'gzip')) {
      call._outgoing = 'gzip';
    }
    return true;
  }

  // ---- to the client (CallWire) ----

  sendHead(handle: Incoming, metadata: MetadataLike | null, encoding: string | null): void {
    const { stream } = handle;
    if (gone(stream) || stream.headersSent) return;
    this.attempt(stream, () =>
      stream.respond(
        { ':status': 200, ...asHeaders(headFields(metadata, encoding)) },
        { waitForTrailers: true }
      )
    );
  }

  // Node refuses some fields by throwing (two values where there may be one),
  // and it is called from events, where that would end the process.
  private attempt(stream: ServerHttp2Stream, send: () => void): void {
    try {
      send();
    } catch (error) {
      this.runtime.refused(error);
      if (!gone(stream)) stream.close(INTERNAL);
    }
  }

  sendMessage(handle: Incoming, message: Buffer, compressed: boolean): boolean {
    const { stream } = handle;
    if (gone(stream) || !stream.headersSent) return true;
    const framed = Buffer.allocUnsafe(PREFIX + message.length);
    framed[0] = compressed ? 1 : 0;
    framed.writeUInt32BE(message.length, 1);
    framed.set(message, PREFIX);
    if (stream.write(framed)) return true;
    stream.once('drain', () => handle.call?._writable());
    return false;
  }

  sendReply(
    handle: Incoming,
    message: Buffer,
    encoding: string | null,
    trailers: MetadataLike | null,
    headSent: boolean
  ): void {
    if (!headSent) this.sendHead(handle, null, encoding);
    this.sendMessage(handle, message, encoding !== null);
    this.sendStatus(handle, GrpcStatusCode.OK, '', trailers, true);
  }

  sendStatus(
    handle: Incoming,
    code: number,
    details: string,
    metadata: MetadataLike | null,
    headSent: boolean
  ): void {
    const { stream } = handle;
    if (gone(stream)) return;
    const fields = asHeaders(statusFields(code, details, metadata, headSent));
    if (headSent) {
      stream.once('wantTrailers', () => this.attempt(stream, () => stream.sendTrailers(fields)));
      stream.end();
    } else {
      this.attempt(stream, () =>
        stream.respond({ ':status': 200, ...fields }, { endStream: true })
      );
      if (gone(stream)) return;
    }
    // What is still to come of the request is read past, until the client ends
    // it. (A reset would say so sooner, and Node lets it overtake the answer.)
    stream.removeAllListeners('readable');
    stream.resume();
  }

  reset(handle: Incoming): void {
    if (!gone(handle.stream)) handle.stream.close(CANCEL);
  }

  forget(): void {
    // (Its stream closing is what takes it off the list.)
  }

  auth(handle: Incoming): Record<string, unknown> {
    const socket = handle.stream.session?.socket as
      { authorized?: boolean; getPeerCertificate?(): Record<string, unknown> } | undefined;
    if (socket?.authorized !== true || !socket.getPeerCertificate) return {};
    const certificate = socket.getPeerCertificate();
    return Object.keys(certificate).length === 0
      ? {}
      : { transportSecurityType: 'ssl', sslPeerCertificate: certificate };
  }

  read(handle: Incoming): Received | null {
    if (handle.tooLong === 0) {
      const chunk = handle.stream.read() as Buffer | null;
      if (chunk !== null) handle.add(chunk);
    }
    const bytes = handle.take();
    const { ended } = handle;
    if (bytes.length === 0 && !ended && handle.tooLong === 0) return null;
    return {
      bytes,
      ended,
      tooLong: handle.tooLong,
      truncated: ended && handle.bytes.length !== 0,
    };
  }

  *fields(head: unknown): Generator<[string, string]> {
    const { headers, peer } = head as Incoming;
    yield [':peer', peer];
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (name === ':authority') yield ['host', String(value)];
      for (const one of Array.isArray(value) ? value : [value]) yield [name, one];
    }
  }
}

const EMPTY: Received = { bytes: NOTHING, ended: false, tooLong: 0, truncated: false };
