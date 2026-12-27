// The metadata of a gRPC call, for the calls MoroJS serves itself (the
// 'engine' adapter): the same methods, and the same rules for keys and
// values, as the Metadata class of @grpc/grpc-js, which handlers are written
// against. Metadata objects of that package are taken wherever one of these
// is: what both have is getMap() and toHttp2Headers(). And the other way: a
// handler that passes the metadata of its call on to a grpc-js client passes
// that package something it knows for its own (linkMetadata).

import { createRequire } from 'module';
import { isPackageAvailable, resolveUserPackage } from '../../utilities/package-utils.js';

export type MetadataValue = string | Buffer;

export interface MetadataOptions {
  waitForReady?: boolean;
  idempotentRequest?: boolean;
  cacheableRequest?: boolean;
  corked?: boolean;
}

const LEGAL_KEY = /^[:0-9a-z_.-]+$/;
const LEGAL_VALUE = /^[ -~]*$/;

const isBinary = (key: string): boolean => key.endsWith('-bin');

// Fields of the request that carry the call and not what its caller had to say
const TRANSPORT_FIELDS = new Set([
  'accept-encoding',
  'content-length',
  'content-type',
  'grpc-accept-encoding',
  'grpc-encoding',
  'grpc-timeout',
  'host',
  'te',
]);

function checked(key: string, value: unknown): void {
  if (!LEGAL_KEY.test(key)) {
    throw new Error(`Metadata key "${key}" contains illegal characters`);
  }
  if (value === null || value === undefined) return;
  if (isBinary(key)) {
    if (!Buffer.isBuffer(value)) {
      throw new Error(`Metadata key "${key}" ends in -bin, so its value has to be a Buffer`);
    }
    return;
  }
  if (Buffer.isBuffer(value)) {
    throw new Error(`Metadata key "${key}" does not end in -bin, so its value has to be a string`);
  }
  if (!LEGAL_VALUE.test(String(value))) {
    throw new Error(`Metadata value "${String(value)}" of "${key}" contains illegal characters`);
  }
}

export class CallMetadata {
  // (Its name in grpc-js, whose merge() reads it off the other object)
  private readonly internalRepr = new Map<string, MetadataValue[]>();
  private options: MetadataOptions;
  private opaque?: Map<string, unknown>;

  constructor(options: MetadataOptions = {}) {
    this.options = options;
  }

  /** The values of a key, in the order they came; an empty list when there are none. */
  get(key: string): MetadataValue[] {
    return this.internalRepr.get(key.toLowerCase()) ?? [];
  }

  /** Give a key this value, in place of any it has. */
  set(key: string, value: MetadataValue): void {
    const name = key.toLowerCase();
    checked(name, value);
    this.internalRepr.set(name, [value]);
  }

  /** Give a key one more value. */
  add(key: string, value: MetadataValue): void {
    const name = key.toLowerCase();
    checked(name, value);
    const values = this.internalRepr.get(name);
    if (values === undefined) this.internalRepr.set(name, [value]);
    else values.push(value);
  }

  remove(key: string): void {
    this.internalRepr.delete(key.toLowerCase());
  }

  /** Every key with the first of its values. */
  getMap(): Record<string, MetadataValue> {
    const map: Record<string, MetadataValue> = {};
    for (const [key, values] of this.internalRepr) {
      const first = values[0];
      if (first !== undefined) map[key] = Buffer.isBuffer(first) ? Buffer.from(first) : first;
    }
    return map;
  }

  clone(): CallMetadata {
    const copy = new CallMetadata(this.options);
    for (const [key, values] of this.internalRepr) {
      copy.internalRepr.set(
        key,
        values.map(value => (Buffer.isBuffer(value) ? Buffer.from(value) : value))
      );
    }
    return copy;
  }

  /** Add the values of another metadata object behind the ones there are. */
  merge(other: CallMetadata): void {
    for (const [key, values] of Object.entries(other.toJSON())) {
      this.internalRepr.set(key, [...(this.internalRepr.get(key) ?? []), ...values]);
    }
  }

  setOptions(options: MetadataOptions): void {
    this.options = options;
  }

  getOptions(): MetadataOptions {
    return this.options;
  }

  /** Keep something of any kind with the metadata, which is not sent and not copied with it. */
  setOpaque(key: string, value: unknown): void {
    (this.opaque ??= new Map()).set(key, value);
  }

  getOpaque(key: string): unknown {
    return this.opaque?.get(key);
  }

  toHttp2Headers(): Record<string, string | string[]> {
    const headers: Record<string, string | string[]> = {};
    for (const [key, values] of this.internalRepr) {
      if (key.charCodeAt(0) === 58 /* : */) continue;
      const texts = values.map(value =>
        Buffer.isBuffer(value) ? value.toString('base64') : value
      );
      headers[key] = texts.length === 1 ? (texts[0] as string) : texts;
    }
    return headers;
  }

  toJSON(): Record<string, MetadataValue[]> {
    return Object.fromEntries(this.internalRepr);
  }

  /**
   * The metadata of a request, from its header fields. Fields that describe
   * the request itself (te, content-type, grpc-timeout, ...) are left out, as
   * grpc-js leaves them out. A value that metadata cannot hold is, too: it
   * came from the network, and one such field is no reason to fail the call.
   */
  static ofRequest(fields: Iterable<[name: string, value: string]>): CallMetadata {
    const metadata = new CallMetadata();
    for (const [name, value] of fields) {
      if (name.charCodeAt(0) === 58 /* : */ || TRANSPORT_FIELDS.has(name)) continue;
      if (!LEGAL_KEY.test(name)) continue;
      let values = metadata.internalRepr.get(name);
      if (values === undefined) metadata.internalRepr.set(name, (values = []));
      if (isBinary(name)) {
        // A client may join the values of a binary key with commas
        // (PROTOCOL-HTTP2.md, "Custom-Metadata")
        for (const part of value.split(',')) values.push(Buffer.from(part.trim(), 'base64'));
      } else if (LEGAL_VALUE.test(value)) {
        // Several fields of a name are one value, as they are to a grpc-js
        // server (RFC 9110 5.3)
        if (values.length === 0) values.push(value);
        else values[0] = `${String(values[0])}, ${value}`;
      }
      if (values.length === 0) metadata.internalRepr.delete(name);
    }
    return metadata;
  }
}

/** Anything a handler can hand over as metadata: ours, or grpc-js's. */
export interface MetadataLike {
  toHttp2Headers?(): Record<string, string | string[] | number | undefined>;
  getMap?(): Record<string, MetadataValue>;
}

export function isMetadata(value: unknown): value is MetadataLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    (typeof (value as MetadataLike).toHttp2Headers === 'function' ||
      typeof (value as MetadataLike).getMap === 'function')
  );
}

let grpcJs: { cache: Record<string, any>; path: string } | null | undefined;

/**
 * Make CallMetadata a kind of grpc-js's Metadata once the application has that
 * package loaded: a grpc-js client tells metadata from call options and
 * callbacks by `instanceof`, and would drop, or refuse, what it does not know.
 * (It is not loaded here for that: most services have no use for it.)
 */
export function linkMetadata(): void {
  if (grpcJs === null) return;
  if (grpcJs === undefined) {
    grpcJs = null;
    try {
      if (!isPackageAvailable('@grpc/grpc-js')) return;
      const path = resolveUserPackage('@grpc/grpc-js');
      grpcJs = { cache: createRequire(path).cache as Record<string, any>, path };
    } catch {
      return;
    }
  }
  const theirs = grpcJs.cache[grpcJs.path]?.exports?.Metadata;
  if (typeof theirs !== 'function') return;
  Object.setPrototypeOf(CallMetadata.prototype, theirs.prototype);
  grpcJs = null;
}

// Fields that are the answer's own, or the connection's. A client of grpc-js
// gives its errors the metadata they came with, `content-type` and all, and a
// handler that passes one on would send it twice.
const NOT_METADATA = new Set([
  'connection',
  'content-length',
  'content-type',
  'grpc-encoding',
  'grpc-message',
  'grpc-status',
  'host',
  'http2-settings',
  'keep-alive',
  'proxy-connection',
  'te',
  'transfer-encoding',
  'upgrade',
]);

/** Append metadata to a flat [name, value, ...] list of header fields. */
export function pushMetadata(flat: string[], metadata: MetadataLike | null | undefined): void {
  if (!metadata) return;
  const headers =
    typeof metadata.toHttp2Headers === 'function'
      ? metadata.toHttp2Headers()
      : typeof metadata.getMap === 'function'
        ? metadata.getMap()
        : {};
  for (const name of Object.keys(headers)) {
    const value = headers[name] as unknown;
    if (value === undefined || value === null || NOT_METADATA.has(name.toLowerCase())) continue;
    for (const one of Array.isArray(value) ? value : [value]) {
      // (A field value has no space at either end: RFC 9113 8.2.1)
      flat.push(name, Buffer.isBuffer(one) ? one.toString('base64') : String(one).trim());
    }
  }
}
