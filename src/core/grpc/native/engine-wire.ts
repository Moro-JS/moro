// The calls of @morojs/engine (its `grpc` option): how they arrive, are read
// and are answered. One of these serves one MoroEngineServer, which hands it
// every request that is a call and everything the engine has to say about one.

import { InflightRegistry } from '../../http/utils/inflight-registry.js';
import { GrpcStatusCode } from '../types.js';
import { CallState, type CallWire, type Received } from './call.js';
import { pushMetadata, type MetadataLike } from './metadata.js';
import type { CallRuntime } from './runtime.js';

/** The functions of the engine that are used here. */
export interface GrpcEngine {
  prepareResponse(serverId: number, status: number, headers: string[] | null): number;
  writeHead(reqId: number, status: number, headers: string[] | null): void;
  writeHeadPrepared(reqId: number, id: number): void;
  endWithTrailers(reqId: number, trailers: string[] | number): void;
  resetRequest(reqId: number, code: number): void;
  getGrpcInbox(serverId: number): { info: Uint32Array; chunk: ArrayBuffer };
  setGrpcStreaming(serverId: number, path: string, streamed?: boolean): void;
  grpcOpen(reqId: number): number;
  grpcRead(reqId: number): number;
  grpcTake(serverId: number): ArrayBuffer | null;
  grpcRespond(
    reqId: number,
    head: number,
    message: Buffer,
    trailers: number,
    compressed?: boolean
  ): void;
  grpcWrite(reqId: number, message: Buffer, compressed?: boolean): boolean;
  compress?(message: Buffer, encoding: 1 | 2): ArrayBuffer | undefined;
}

// The fields of the inbox's `info` (engine docs/API.md, "gRPC")
const SIZE = 0;
const HEAD = 1;
const FLAGS = 2;
const TIMEOUT = 3;
const ENCODING = 4;
const ACCEPTS = 5;
const TOO_LONG = 6;
const ENDED = 1;
const HAS_TIMEOUT = 2;
const BAD_TIMEOUT = 4;
const TRUNCATED = 8;

const CANCEL = 8; // RFC 9113 7

export const CONTENT_TYPE = 'application/grpc+proto';

export const CLOSING = 'The server is shutting down';

/** What a call is answered that no handler gets. */
export function notServed(path: string, stopped: boolean): [code: number, text: string] {
  return stopped
    ? [GrpcStatusCode.UNAVAILABLE, 'gRPC is stopped on this server']
    : [GrpcStatusCode.UNIMPLEMENTED, `The server does not implement the method ${path}`];
}

/**
 * A status text as `grpc-message` carries it: printable ASCII as it is, and
 * everything else, with "%" and a space at either end (a field value has none
 * there), percent-encoded.
 */
export function statusText(text: string): string {
  if (/^(?:[!-$&-~](?:[ -$&-~]*[!-$&-~])?)?$/.test(text)) return text;
  // (By way of its bytes: half a surrogate pair is no text and cannot be encoded.)
  return Buffer.from(text)
    .toString()
    .replace(/[^ -$&-~]+/g, part => encodeURIComponent(part))
    .replace(/^ | $/g, '%20');
}

/** The fields that say how a call ended. */
export function statusFields(
  code: number,
  details: string,
  metadata: MetadataLike | null,
  headSent: boolean
): string[] {
  const fields = headSent ? [] : ['content-type', CONTENT_TYPE];
  fields.push('grpc-status', String(code));
  if (details !== '') fields.push('grpc-message', statusText(details));
  pushMetadata(fields, metadata);
  return fields;
}

/** The fields of an answer's head. */
export function headFields(metadata: MetadataLike | null, encoding: string | null): string[] {
  const fields = ['content-type', CONTENT_TYPE];
  if (encoding !== null) fields.push('grpc-encoding', encoding);
  pushMetadata(fields, metadata);
  return fields;
}

const NOTHING = Buffer.alloc(0);

export class EngineWire implements CallWire<number> {
  private serverId = 0;
  private info: Uint32Array = new Uint32Array(8);
  private chunk: Buffer = NOTHING;
  private headId = 0;
  private doneId = 0;
  // Calls their handler has not answered yet
  private readonly calls = new InflightRegistry<CallState>();
  // The engine's functions, each a field of its own: a call makes three or
  // four of these, and through the engine's module object each would pay for
  // being looked up
  private readonly open: GrpcEngine['grpcOpen'];
  private readonly respond: GrpcEngine['grpcRespond'];
  private readonly write: GrpcEngine['grpcWrite'];

  constructor(
    private readonly engine: GrpcEngine,
    private readonly runtime: CallRuntime,
    private readonly protectChunk: (chunk: ArrayBuffer) => void
  ) {
    this.open = engine.grpcOpen;
    this.respond = engine.grpcRespond;
    this.write = engine.grpcWrite;
  }

  /** The native server the calls come from: before it listens, and again when there is another. */
  attach(serverId: number): void {
    this.serverId = serverId;
    this.headId = this.engine.prepareResponse(serverId, 200, headFields(null, null));
    this.doneId = this.engine.prepareResponse(serverId, 200, ['grpc-status', '0']);
    this.renew();
    // Calls of methods nobody knows come with their head: a client that streams
    // may be waiting for the answer before it ends its side
    this.engine.setGrpcStreaming(serverId, '*', true);
    for (const method of this.runtime.methods.values())
      this.added(method.path, method.requestStream);
  }
  /** A method there is: before the server listens, or later. */
  added(path: string, requestStream: boolean): void {
    if (this.serverId !== 0) this.engine.setGrpcStreaming(this.serverId, path, requestStream);
  }

  private renew(): void {
    const inbox = this.engine.getGrpcInbox(this.serverId);
    this.info = inbox.info;
    // Messages are read from the chunk where they lie, and a field of bytes is
    // a view of it: no transfer list may take it away from the others
    this.protectChunk(inbox.chunk);
    this.chunk = Buffer.from(inbox.chunk);
  }

  // ---- from the engine ----

  onCall(reqId: number, path: string): void {
    let at = this.open(reqId);
    if (at === -3) {
      this.renew();
      at = this.open(reqId);
    }
    if (at < -1) return; // gone already
    const info = this.info;
    const size = info[SIZE] as number;
    const end = size + (info[HEAD] as number);
    let bytes = this.chunk;
    if (at === -1) {
      const own = this.engine.grpcTake(this.serverId);
      bytes = own === null ? NOTHING : Buffer.from(own);
      at = 0;
    }

    const { runtime } = this;
    const method = runtime.methods.get(path);
    if (method === undefined || runtime.stopped) {
      const [code, text] = notServed(path, runtime.stopped);
      this.sendStatus(reqId, code, text, null, false);
      return;
    }
    method.calls++;
    const call = new CallState(runtime, this, reqId, method, bytes, at + size, at + end);
    const flags = info[FLAGS] as number;
    if (((flags & ~ENDED) | (info[ENCODING] as number) | (info[ACCEPTS] as number)) !== 0) {
      if (!this.details(call, flags)) return;
    }
    if (method.requestStream) {
      runtime.startWithStream(call, {
        bytes: bytes.subarray(at, at + size),
        ended: (flags & ENDED) !== 0,
        tooLong: info[TOO_LONG] as number,
        truncated: (flags & TRUNCATED) !== 0,
      });
    } else if (flags & TRUNCATED) {
      call._finish(GrpcStatusCode.INTERNAL, 'Request ended in the middle of a message');
    } else {
      runtime.startWithMessage(call, bytes, at, size);
    }
    if (!call._over) this.calls.set(reqId, call);
  }

  // What not every call has: a deadline, and compression. False: it was
  // answered for it.
  private details(call: CallState, flags: number): boolean {
    const info = this.info;
    if (flags & BAD_TIMEOUT) {
      call._finish(
        GrpcStatusCode.INTERNAL,
        `Invalid grpc-timeout value "${call._header('grpc-timeout')}"`
      );
      return false;
    }
    if (flags & HAS_TIMEOUT) {
      const timeout = info[TIMEOUT] as number;
      if (timeout === 0) {
        call._finish(GrpcStatusCode.DEADLINE_EXCEEDED, 'Deadline exceeded');
        return false;
      }
      call._deadline = Date.now() + timeout;
    }
    switch (info[ENCODING]) {
      case 0:
        break;
      case 1:
        call._incoming = 'gzip';
        break;
      case 2:
        call._incoming = 'deflate';
        break;
      default:
        call._incoming = call._header('grpc-encoding') ?? 'unknown';
    }
    if (this.runtime.compress !== null && (info[ACCEPTS] as number) & 1) call._outgoing = 'gzip';
    return true;
  }

  onReadable(reqId: number): void {
    const stream = this.calls.get(reqId)?._stream as { _reader?: { readable(): void } } | undefined;
    stream?._reader?.readable();
  }
  onWritable(reqId: number): void {
    this.calls.get(reqId)?._writable();
  }
  /** True when it was a call. */
  onAborted(reqId: number): boolean {
    const call = this.calls.get(reqId);
    call?._aborted();
    return call !== undefined;
  }
  /** Calls that are not over yet. */
  get active(): number {
    return this.calls.size;
  }
  /** The server closes over them: their clients can try elsewhere. */
  endAll(): void {
    this.calls.forEach(call => call._finish(GrpcStatusCode.UNAVAILABLE, CLOSING));
  }
  auth(): Record<string, unknown> {
    return this.runtime.verified ? { transportSecurityType: 'ssl' } : {};
  }

  // ---- to the engine (CallWire) ----

  sendHead(reqId: number, metadata: MetadataLike | null, encoding: string | null): void {
    if (metadata === null && encoding === null) this.engine.writeHeadPrepared(reqId, this.headId);
    else this.engine.writeHead(reqId, 200, headFields(metadata, encoding));
  }

  sendMessage(reqId: number, message: Buffer, compressed: boolean): boolean {
    return this.write(reqId, message, compressed);
  }

  sendReply(
    reqId: number,
    message: Buffer,
    encoding: string | null,
    trailers: MetadataLike | null,
    headSent: boolean
  ): void {
    if (encoding !== null && !headSent) this.sendHead(reqId, null, encoding);
    if (trailers === null) {
      this.respond(reqId, this.headId, message, this.doneId, encoding !== null);
      return;
    }
    if (!headSent && encoding === null) this.sendHead(reqId, null, null);
    this.write(reqId, message, encoding !== null);
    this.sendStatus(reqId, GrpcStatusCode.OK, '', trailers, true);
  }

  sendStatus(
    reqId: number,
    code: number,
    details: string,
    metadata: MetadataLike | null,
    headSent: boolean
  ): void {
    if (headSent && code === GrpcStatusCode.OK && details === '' && metadata === null) {
      this.engine.endWithTrailers(reqId, this.doneId);
    } else {
      this.engine.endWithTrailers(reqId, statusFields(code, details, metadata, headSent));
    }
  }

  reset(reqId: number): void {
    this.engine.resetRequest(reqId, CANCEL);
  }

  forget(reqId: number): void {
    this.calls.delete(reqId);
  }

  read(reqId: number): Received | null {
    let at = this.engine.grpcRead(reqId);
    if (at === -3) {
      this.renew();
      at = this.engine.grpcRead(reqId);
    }
    if (at < -1) return null;
    const info = this.info;
    const size = info[SIZE] as number;
    const flags = info[FLAGS] as number;
    let bytes: Buffer;
    if (at === -1) {
      const own = this.engine.grpcTake(this.serverId);
      bytes = own === null ? NOTHING : Buffer.from(own);
    } else {
      bytes = this.chunk.subarray(at, at + size);
    }
    return {
      bytes,
      ended: (flags & ENDED) !== 0,
      tooLong: info[TOO_LONG] as number,
      truncated: (flags & TRUNCATED) !== 0,
    };
  }

  *fields(head: unknown, at: number, end: number): Generator<[string, string]> {
    const text = (head as Buffer).toString('latin1', at, end);
    let from = 0;
    while (from < text.length) {
      let to = text.indexOf('\n', from);
      if (to === -1) to = text.length;
      // (A name can begin with a colon: `:peer`)
      const colon = text.indexOf(':', from + 1);
      yield [text.slice(from, colon), text.slice(colon + 1, to)];
      from = to + 1;
    }
  }
}
