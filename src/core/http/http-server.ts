// src/core/http-server.ts
import type { IncomingMessage, ServerResponse, Server } from 'http';
import { isMultipartMediaType } from './utils/body-type.js';
import { ALLOWED_METHODS, NOT_IMPLEMENTED_BODY, unroutedStatus } from './utils/unrouted.js';
import type { Server as HttpsServer } from 'https';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import { createFrameworkLogger } from '../logger/index.js';
import { requireBuiltin } from '../utilities/builtin.js';
import { parseBufferedBody, payloadTooLarge, type BodyParseLimits } from './utils/body-parser.js';
import { negotiateEncoding, type Encoding } from './utils/compression.js';
import { absoluteTargetOf, hostnameOf } from './utils/hostname.js';
import {
  clearCookieOptions,
  serializeCookie,
  unsignedCookieError,
} from './utils/cookie-attributes.js';
import {
  clientAddress,
  firstForwarded,
  forwardedAddresses,
  type ProxyTrust,
} from './utils/trust-proxy.js';
import { dispatchMiddleware, WAIT_FOR_NEXT } from './utils/middleware-dispatch.js';
import {
  AsyncContext,
  behindReply,
  contextAfterWaiting,
  goOn,
  heldAtReply,
  inContext,
  inOwnAsyncContext,
  keptContext,
  markContext,
  takeHeld,
  trackContextsAtFirst,
  type Held,
} from './utils/async-context.js';
import { parseRawQueryString } from './utils/query-parser.js';
import {
  attachmentDisposition,
  clearRepresentationHeaders,
  destroyUnfinishedResponse,
  locationHeaderValue,
} from './utils/response-headers.js';
import { fileCacheControl, locateFile } from './utils/file-send.js';
import type { HttpRuntimeLimits } from './utils/size.js';
import {
  HttpRequest,
  HttpResponse,
  HttpHandler,
  Middleware,
  RouteEntry,
  SendFileOptions,
} from '../../types/http.js';
import { PathMatcher, literalPathPattern } from '../routing/path-matcher.js';
import { ObjectPoolManager } from '../pooling/object-pool-manager.js';
import { answered, answeredForError } from './utils/answered.js';
import { hasRequestHooks, hasResponseHooks } from '../utilities/hooks.js';

const NOT_IMPLEMENTED_BUFFER = Buffer.from(NOT_IMPLEMENTED_BODY);

// `node:https` and `node:zlib` are resolved on first use rather than at import
// time. This module is on every app's startup path, but plaintext HTTP apps
// never touch https (~1.9 MB RSS, it drags in tls) and uncompressed responses
// never touch zlib (~0.3 MB). Builtins are always synchronously requirable, so
// the secure-server and compression paths stay fully synchronous. They load
// through requireBuiltin (core/utilities/builtin.ts), which resolves Node
// builtins and nothing else.

// `node:http` is pulled through requireBuiltin rather than `import`. In an ESM
// package the two are NOT equivalent: building the ESM facade for node:http
// drags in http2, tls, zlib and worker_threads and costs ~10.4 MB RSS, while
// require('http') costs ~0.9 MB and pulls only net. Same objects, same
// semantics - measurably less memory. See also the lazy https/zlib below.
const http = requireBuiltin('http') as typeof import('http');
const createServer = http.createServer;

let gzipFn: ((buf: Buffer) => Promise<Buffer>) | undefined;
let deflateFn: ((buf: Buffer) => Promise<Buffer>) | undefined;
let gzipSyncFn: ((buf: Buffer) => Buffer) | undefined;
let deflateSyncFn: ((buf: Buffer) => Buffer) | undefined;
function compressors() {
  if (!gzipFn) {
    const zlib = requireBuiltin('zlib') as typeof import('zlib');
    gzipFn = promisify(zlib.gzip) as (buf: Buffer) => Promise<Buffer>;
    deflateFn = promisify(zlib.deflate) as (buf: Buffer) => Promise<Buffer>;
    gzipSyncFn = (buf: Buffer) => zlib.gzipSync(buf);
    deflateSyncFn = (buf: Buffer) => zlib.deflateSync(buf);
  }
  return {
    gzip: gzipFn,
    deflate: deflateFn as (buf: Buffer) => Promise<Buffer>,
    gzipSync: gzipSyncFn as (buf: Buffer) => Buffer,
    deflateSync: deflateSyncFn as (buf: Buffer) => Buffer,
  };
}

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

// What res.json() can produce, in preference order.
const JSON_ENCODINGS: Encoding[] = ['gzip', 'deflate'];

// The encoding res.json() compresses with for an Accept-Encoding header.
// A header without parameters is decided as it always was: gzip when it is
// named, else deflate when it is. Parameters can carry q-values, and
// `gzip;q=0` is a refusal, so those headers are negotiated properly - but
// only between the encodings the header names, never one it left out.
function jsonEncodingFor(acceptEncoding: string | undefined): 'gzip' | 'deflate' | undefined {
  if (!acceptEncoding) return undefined;
  const named = acceptEncoding.includes('gzip')
    ? 'gzip'
    : acceptEncoding.includes('deflate')
      ? 'deflate'
      : undefined;
  if (named === undefined || acceptEncoding.indexOf(';') === -1) return named;
  const negotiated = negotiateEncoding(acceptEncoding, JSON_ENCODINGS);
  return negotiated === 'gzip' || negotiated === 'deflate' ? negotiated : undefined;
}

// res.sendFile(): files up to this size are read and sent in one write; larger
// files are streamed so memory use does not scale with file size.
const SEND_FILE_INLINE_MAX_BYTES = 64 * 1024;

const STATUS_MESSAGES: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

const TYPE_SHORTHANDS: Record<string, string> = {
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml',
  js: 'application/javascript',
  css: 'text/css; charset=utf-8',
  form: 'application/x-www-form-urlencoded',
};

// Canonical query parsing shared with the engine transport - identical
// req.query semantics everywhere ('+' as space, malformed escapes tolerated).
const parseQueryString = parseRawQueryString;

/**
 * req.cookies from a Cookie header. The serverless runtimes use it too, so a
 * cookie reads the same on every runtime.
 */
export function parseCookieHeader(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  const cookieParts = cookieHeader.split(';');
  const cookiePartsLen = cookieParts.length;
  for (let i = 0; i < cookiePartsLen; i++) {
    const cookie = cookieParts[i];
    if (cookie === undefined) continue;
    const equalIndex = cookie.indexOf('=');
    if (equalIndex > 0) {
      const name = cookie.substring(0, equalIndex).trim();
      const value = cookie.substring(equalIndex + 1);
      if (name && value) {
        try {
          cookies[name] = decodeURIComponent(value);
        } catch {
          // Malformed percent-encoding: keep the raw value rather than throwing a 500
          cookies[name] = value;
        }
      }
    }
  }
  return cookies;
}

// ---------------------------------------------------------------------------
// Prototype-based request/response enhancement.
//
// All helper methods live on shared prototypes (defined once per process)
// instead of being re-created as ~40 closures on every request, and derived
// request fields (query, cookies, hostname, ips, ...) are lazy memoized
// getters so a request only pays for what its handler actually reads.
// Each MoroHttpServer binds per-instance subclasses whose prototype carries
// the `_server` back-reference, so methods can reach server config (logger,
// compression settings) without any per-request allocation.
// ---------------------------------------------------------------------------

// The compiled server.trustProxy of the server a request belongs to;
// undefined when the setting is absent. Read only by the lazy getters below
// (also when the HTTP/2 server borrows them), never per request.
function proxyTrustOf(req: {
  _server?: { proxyTrust?: ProxyTrust | undefined };
}): ProxyTrust | undefined {
  const server = req._server;
  return server ? server.proxyTrust : undefined;
}

// Whether the peer this request's socket is connected to is a trusted proxy
function peerIsTrusted(req: { socket?: any }, trust: ProxyTrust): boolean {
  const fixed = trust.peer;
  if (fixed !== undefined) return fixed;
  const socket = req.socket;
  return trust((socket && socket.remoteAddress) || '', 0);
}

export class MoroIncomingMessage extends http.IncomingMessage {
  /**
   * @internal The application has cut the connection. (Node calls it as well: once the
   * body has been read, which cuts nothing; when somebody stops reading it, having
   * taken the socket away first, so the reply can still go out; and when the client
   * has gone, with an error of its own.)
   */
  declare _cut: boolean | undefined;
  override destroy(error?: Error): this {
    const cuts = !!this.socket && (!this.readableEnded || !this.complete);
    const gone = (error as NodeJS.ErrnoException | undefined)?.code === 'ECONNRESET';
    if (cuts && !gone) this._cut = true;
    return super.destroy(error);
  }

  /** Bound on the per-server subclass prototype - no per-request write needed */
  declare _server: MoroHttpServer;

  // Hot per-request fields (assigned in handleRequest; declared here for
  // stable shape). Everything else lives behind the single `_lazy` slot -
  // per-request construction pays 5 field initializations instead of 16.
  params: Record<string, string> = {};
  body: any = null;
  path = '';
  _queryString: string | null = null;
  /** Set by parseBody only when a body arrived (no per-request init on GETs) */
  declare _rawBody: Buffer | undefined;

  /** The request body exactly as received, before any parsing; null when empty. */
  get rawBody(): Buffer | null {
    return this._rawBody ?? null;
  }

  // Single slot for every lazily-computed/assigned helper value (query,
  // cookies, requestId, hostname, ...). Allocated on first access - a plain
  // JSON GET that never touches the helpers never allocates it, and the
  // request object keeps one stable hidden-class shape either way.
  _lazy: Record<string, any> | undefined = undefined;

  get query(): Record<string, string> {
    const L = this._lazy ?? (this._lazy = {});
    let q = L.query;
    if (q === undefined) {
      const qs = this._queryString;
      q = qs ? parseQueryString(qs) : {};
      L.query = q;
    }
    return q;
  }
  set query(value: Record<string, string>) {
    (this._lazy ?? (this._lazy = {})).query = value;
  }

  get cookies(): Record<string, string> {
    const L = this._lazy ?? (this._lazy = {});
    let c = L.cookies;
    if (c === undefined) {
      const header = this.headers.cookie;
      c = header ? parseCookieHeader(header) : {};
      L.cookies = c;
    }
    return c;
  }
  set cookies(value: Record<string, string>) {
    (this._lazy ?? (this._lazy = {})).cookies = value;
  }

  get context(): Record<string, any> {
    const L = this._lazy ?? (this._lazy = {});
    let ctx = L.context;
    if (ctx === undefined) {
      ctx = {};
      L.context = ctx;
    }
    return ctx;
  }
  set context(value: Record<string, any>) {
    (this._lazy ?? (this._lazy = {})).context = value;
  }

  get requestId(): string {
    const L = this._lazy ?? (this._lazy = {});
    let id = L.requestId;
    if (id === undefined) {
      const server = this._server;
      id = server && server.requestTrackingEnabled ? randomUUID() : '';
      L.requestId = id;
    }
    return id;
  }
  set requestId(value: string) {
    (this._lazy ?? (this._lazy = {})).requestId = value;
  }

  get ip(): string {
    const L = this._lazy ?? (this._lazy = {});
    let v = L.ip;
    if (v === undefined) {
      v = (this.socket && this.socket.remoteAddress) || '';
      // server.trustProxy: the client as the trusted proxies report it
      const trust = proxyTrustOf(this);
      if (trust !== undefined) {
        v = clientAddress(v, this.headers['x-forwarded-for'] as string | undefined, trust);
      }
      L.ip = v;
    }
    return v;
  }
  set ip(value: string) {
    (this._lazy ?? (this._lazy = {})).ip = value;
  }

  get originalUrl(): string {
    const v = this._lazy?.originalUrl;
    return v !== undefined ? v : this.url || '';
  }
  set originalUrl(value: string) {
    (this._lazy ?? (this._lazy = {})).originalUrl = value;
  }

  get hostname(): string {
    const L = this._lazy ?? (this._lazy = {});
    let v = L.hostname;
    if (v === undefined) {
      let host = (this.headers.host || '') as string;
      // server.trustProxy: X-Forwarded-Host counts when a trusted proxy sent it
      const trust = proxyTrustOf(this);
      if (trust !== undefined) {
        const forwardedHost = firstForwarded(
          this.headers['x-forwarded-host'] as string | undefined
        );
        if (forwardedHost !== undefined && peerIsTrusted(this, trust)) host = forwardedHost;
      }
      v = hostnameOf(host);
      L.hostname = v;
    }
    return v;
  }
  set hostname(value: string) {
    (this._lazy ?? (this._lazy = {})).hostname = value;
  }

  get protocol(): string {
    const L = this._lazy ?? (this._lazy = {});
    let v = L.protocol;
    if (v === undefined) {
      const forwardedProto = this.headers['x-forwarded-proto'] as string | undefined;
      const trust = proxyTrustOf(this);
      if (trust !== undefined) {
        // server.trustProxy is set: the header counts only from a trusted proxy
        const forwarded = firstForwarded(forwardedProto);
        v =
          forwarded !== undefined && peerIsTrusted(this, trust)
            ? forwarded
            : (this.socket as any)?.encrypted
              ? 'https'
              : 'http';
      } else {
        v = forwardedProto
          ? (forwardedProto.split(',')[0] ?? '').trim()
          : (this.socket as any)?.encrypted
            ? 'https'
            : 'http';
      }
      L.protocol = v;
    }
    return v;
  }
  set protocol(value: string) {
    (this._lazy ?? (this._lazy = {})).protocol = value;
  }

  get secure(): boolean {
    const v = this._lazy?.secure;
    return v !== undefined ? v : this.protocol === 'https';
  }
  set secure(value: boolean) {
    (this._lazy ?? (this._lazy = {})).secure = value;
  }

  get xhr(): boolean {
    const L = this._lazy ?? (this._lazy = {});
    let v = L.xhr;
    if (v === undefined) {
      const xrw = this.headers['x-requested-with'] as string | undefined;
      v = !!xrw && xrw.toLowerCase() === 'xmlhttprequest';
      L.xhr = v;
    }
    return v;
  }
  set xhr(value: boolean) {
    (this._lazy ?? (this._lazy = {})).xhr = value;
  }

  get ips(): string[] {
    const L = this._lazy ?? (this._lazy = {});
    let v = L.ips;
    if (v === undefined) {
      const forwardedFor = this.headers['x-forwarded-for'] as string | undefined;
      const trust = proxyTrustOf(this);
      if (trust !== undefined) {
        // server.trustProxy is set: the client and the trusted proxies only
        v = forwardedAddresses(
          ((this.socket as any) && (this.socket as any).remoteAddress) || '',
          forwardedFor,
          trust
        );
      } else {
        v = forwardedFor
          ? forwardedFor
              .split(',')
              .map(s => s.trim())
              .filter(Boolean)
          : [];
      }
      L.ips = v;
    }
    return v;
  }
  set ips(value: string[]) {
    (this._lazy ?? (this._lazy = {})).ips = value;
  }

  get subdomains(): string[] {
    const L = this._lazy ?? (this._lazy = {});
    let v = L.subdomains;
    if (v === undefined) {
      const hostnameParts = this.hostname.split('.');
      // Matches Express: subdomains are parts before the last two (domain + tld),
      // reversed (closest subdomain first).
      v = hostnameParts.length > 2 ? hostnameParts.slice(0, -2).reverse() : [];
      L.subdomains = v;
    }
    return v;
  }
  set subdomains(value: string[]) {
    (this._lazy ?? (this._lazy = {})).subdomains = value;
  }

  // Express-compatible request helpers (shared prototype methods, not closures)
  get(name: string): string | undefined {
    const lower = name.toLowerCase();
    if (lower === 'referer' || lower === 'referrer') {
      return (this.headers.referer || (this.headers as any).referrer) as string | undefined;
    }
    const v = this.headers[lower];
    return Array.isArray(v) ? v[0] : (v as string | undefined);
  }

  header(name: string): string | undefined {
    return this.get(name);
  }

  is(type: string): boolean {
    const ct = (this.headers['content-type'] || '') as string;
    if (!ct) return false;
    const mime = (ct.split(';')[0] ?? '').trim().toLowerCase();
    const t = type.toLowerCase();
    if (t.indexOf('/') === -1) {
      // e.g. 'json' → match */json or +json suffix
      return mime.endsWith(`/${t}`) || mime.endsWith(`+${t}`);
    }
    if (t.endsWith('/*')) {
      return mime.startsWith(t.slice(0, -1));
    }
    return mime === t;
  }

  accepts(types?: string | string[]): string | false {
    const accept = (this.headers.accept || '*/*') as string;
    if (!types) return accept;
    const wanted = Array.isArray(types) ? types : [types];
    if (accept === '*/*' || accept === '') return wanted[0] || false;
    const acceptTypes = accept.split(',').map(s => (s.split(';')[0] ?? '').trim().toLowerCase());
    for (const w of wanted) {
      const wl = w.toLowerCase();
      const wMime = wl.indexOf('/') === -1 ? `application/${wl}` : wl;
      for (const at of acceptTypes) {
        if (at === '*/*') return w;
        if (at === wMime) return w;
        if (at.endsWith('/*') && wMime.startsWith(at.slice(0, -1))) return w;
      }
    }
    return false;
  }

  acceptsLanguages(langs?: string | string[]): string | false {
    const acceptLang = (this.headers['accept-language'] || '') as string;
    if (!langs) return acceptLang || false;
    const wanted = Array.isArray(langs) ? langs : [langs];
    if (!acceptLang) return wanted[0] || false;
    // Parse with q values; sort by q desc to match Express's "best match wins"
    const accepted = acceptLang
      .split(',')
      .map(s => {
        const parts = s.trim().split(';');
        const tag = (parts[0] ?? '').toLowerCase();
        const qPart = parts.find(p => p.trim().startsWith('q='));
        const q = qPart ? parseFloat(qPart.trim().slice(2)) : 1;
        return { tag, q: isNaN(q) ? 0 : q };
      })
      .filter(a => a.q > 0)
      .sort((a, b) => b.q - a.q);
    for (const { tag } of accepted) {
      for (const w of wanted) {
        const wl = w.toLowerCase();
        if (tag === '*' || tag === wl || tag.split('-')[0] === wl.split('-')[0]) return w;
      }
    }
    return false;
  }
}

// The Set-Cookie serializer every server and runtime shares
export { serializeCookie, clearCookieOptions };

export class MoroServerResponse extends http.ServerResponse {
  /** Bound on the per-server subclass prototype - no per-request write needed */
  declare _server: MoroHttpServer;

  _locals: Record<string, any> | undefined = undefined;

  // A reply has been given (utils/answered): one that is under way, or one that
  // was written or ended after the client had gone, of which Node keeps no head.
  // And whoever cuts the connection has answered as well.
  private _given: boolean | object = false;
  get _answering(): boolean | object {
    return this.writableEnded || (this.req as MoroIncomingMessage)?._cut === true || this._given;
  }
  set _answering(value: boolean | object) {
    this._given = value;
  }
  /** A body is being compressed on the threadpool, for a reply given in full */
  declare _compressing: boolean | undefined;

  // A stream piped into the response is its reply
  override emit(event: any, ...args: any[]): boolean {
    if (event === 'pipe' && this._given !== true) this._given = args[0] ?? true;
    // (That comes as well when the client has gone: what was given stays given.)
    else if (event === 'unpipe' && this._given === args[0]) this._given = this.destroyed;
    return super.emit(event, ...args);
  }

  // (Node does not call it for a client that has gone.)
  override destroy(error?: Error): this {
    this._given = true;
    return super.destroy(error);
  }

  override write(...args: any[]): boolean {
    if (this.destroyed) this._given = true;
    return (super.write as (...args: any[]) => boolean)(...args);
  }

  /**
   * @internal What was held as the reply was ended (heldAtReply()); null until then,
   * when somebody wants to know (the response hooks). A pipelined request may be
   * answered before the one ahead of it: its reply is sent, and 'finish' comes, out of
   * the end of that one.
   */
  _replied: Held | null = undefined;
  override end(...args: any[]): this {
    // Behind a json() that is still at it: what that sends is the reply
    if (this._compressing === true && !this.headersSent) {
      const [data] = args;
      if (data === undefined || data === null || typeof data === 'function') {
        const callback = args.find(arg => typeof arg === 'function');
        if (callback !== undefined) this.once('finish', callback);
        return this;
      }
    }
    if (this._replied === null) this._replied = heldAtReply(this);
    return (super.end as (...args: any[]) => this)(...args);
  }

  get locals(): Record<string, any> {
    let l = this._locals;
    if (l === undefined) {
      l = {};
      this._locals = l;
    }
    return l;
  }
  set locals(value: Record<string, any>) {
    this._locals = value;
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(data: any): void {
    if (this.headersSent) return;

    const jsonString = JSON.stringify(data);
    // Nothing to serialise (undefined, a function), or a status that cannot
    // carry a body: the head alone, with no length for a 204 (RFC 9110 8.6).
    if (jsonString === undefined || this.statusCode === 204) {
      this.writeHead(
        this.statusCode || 200,
        this.statusCode === 204
          ? { 'Content-Type': JSON_CONTENT_TYPE }
          : { 'Content-Type': JSON_CONTENT_TYPE, 'Content-Length': 0 }
      );
      this.end();
      return;
    }
    const server = this._server;

    // Compression - EARLY EXIT if disabled or below threshold
    if (server && server.compressionEnabled && jsonString.length > server.compressionThreshold) {
      const encoding = jsonEncodingFor((this as any).req?.headers['accept-encoding']);

      if (encoding === 'gzip') {
        const buffer = Buffer.from(jsonString, 'utf8');
        // A small body is compressed here and now rather than on the threadpool
        // (see compressionMaxInlineBytes); a failure takes the async path below.
        if (
          server.compressionMaxInlineBytes > 0 &&
          buffer.length <= server.compressionMaxInlineBytes
        ) {
          let compressed: Buffer | undefined;
          try {
            compressed = compressors().gzipSync(buffer);
          } catch {
            compressed = undefined;
          }
          if (compressed !== undefined) {
            this.writeHead(this.statusCode || 200, {
              'Content-Type': JSON_CONTENT_TYPE,
              'Content-Encoding': 'gzip',
              Vary: 'Accept-Encoding',
              'Content-Length': compressed.length,
            });
            this.end(compressed);
            return;
          }
        }
        this._answering = this._compressing = true;
        compressors()
          .gzip(buffer)
          .finally(() => (this._compressing = false))
          .then(compressed => {
            if (this.headersSent) return;
            this.writeHead(this.statusCode || 200, {
              'Content-Type': JSON_CONTENT_TYPE,
              'Content-Encoding': 'gzip',
              Vary: 'Accept-Encoding',
              'Content-Length': compressed.length,
            });
            this.end(compressed);
          })
          .catch(err => {
            server.logger.error('Response compression failed', 'HttpServer', {
              error: err instanceof Error ? err.message : String(err),
            });
            if (!this.headersSent) {
              this.writeHead(this.statusCode || 200, {
                'Content-Type': JSON_CONTENT_TYPE,
                'Content-Length': Buffer.byteLength(jsonString),
              });
              this.end(jsonString);
            } else {
              this.end();
            }
          });
        return;
      } else if (encoding === 'deflate') {
        const buffer = Buffer.from(jsonString, 'utf8');
        if (
          server.compressionMaxInlineBytes > 0 &&
          buffer.length <= server.compressionMaxInlineBytes
        ) {
          let compressed: Buffer | undefined;
          try {
            compressed = compressors().deflateSync(buffer);
          } catch {
            compressed = undefined;
          }
          if (compressed !== undefined) {
            this.writeHead(this.statusCode || 200, {
              'Content-Type': JSON_CONTENT_TYPE,
              'Content-Encoding': 'deflate',
              Vary: 'Accept-Encoding',
              'Content-Length': compressed.length,
            });
            this.end(compressed);
            return;
          }
        }
        this._answering = this._compressing = true;
        compressors()
          .deflate(buffer)
          .finally(() => (this._compressing = false))
          .then(compressed => {
            if (this.headersSent) return;
            this.writeHead(this.statusCode || 200, {
              'Content-Type': JSON_CONTENT_TYPE,
              'Content-Encoding': 'deflate',
              Vary: 'Accept-Encoding',
              'Content-Length': compressed.length,
            });
            this.end(compressed);
          })
          .catch(err => {
            server.logger.error('Response compression failed', 'HttpServer', {
              error: err instanceof Error ? err.message : String(err),
            });
            if (!this.headersSent) {
              this.writeHead(this.statusCode || 200, {
                'Content-Type': JSON_CONTENT_TYPE,
                'Content-Length': Buffer.byteLength(jsonString),
              });
              this.end(jsonString);
            } else {
              this.end();
            }
          });
        return;
      }
    }

    // SYNC PATH - no compression: single serialize, single write, no Buffer copy
    this.writeHead(this.statusCode || 200, {
      'Content-Type': JSON_CONTENT_TYPE,
      'Content-Length': Buffer.byteLength(jsonString),
    });
    this.end(jsonString);
  }

  send(data: string | Buffer): void {
    if (this.headersSent) return;

    // Auto-detect content type if not already set
    if (!this.getHeader('Content-Type')) {
      if (typeof data === 'string') {
        // Cheap JSON sniff: first non-whitespace char is '{', '[' or '"'
        // (replaces a full JSON.parse of the body just to pick a content type)
        let i = 0;
        const len = data.length;
        while (i < len) {
          const c = data.charCodeAt(i);
          if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
          i++;
        }
        const first = i < len ? data.charCodeAt(i) : 0;
        if (first === 123 /* { */ || first === 91 /* [ */ || first === 34 /* " */) {
          this.setHeader('Content-Type', JSON_CONTENT_TYPE);
        } else {
          this.setHeader('Content-Type', 'text/plain; charset=utf-8');
        }
      } else {
        this.setHeader('Content-Type', 'application/octet-stream');
      }
    }

    // A HEAD carries the Content-Length its GET would (RFC 9110 §9.3.2). Node
    // derives the header from the body it is given, and for a HEAD it is
    // given none it will send, so it is stated here.
    if (
      (this as any).req?.method === 'HEAD' &&
      !this.hasHeader('Content-Length') &&
      !this.hasHeader('Transfer-Encoding')
    ) {
      this.setHeader('Content-Length', Buffer.byteLength(data));
    }

    this.end(data);
  }

  cookie(name: string, value: string, options: any = {}): this {
    if (this.headersSent) {
      const isCritical =
        options.critical ||
        name.includes('session') ||
        name.includes('auth') ||
        name.includes('csrf');
      const message = `Cookie '${name}' could not be set - headers already sent`;

      if (isCritical || options.throwOnLateSet) {
        throw new Error(`${message}. This may cause authentication or security issues.`);
      } else {
        this._server?.logger.warn(message, 'CookieWarning', {
          cookieName: name,
          critical: isCritical,
          stackTrace: new Error().stack,
        });
      }
      return this;
    }

    // Signing is done by the cookie middleware, which replaces this method.
    // Reaching here with `signed` means no signer is registered, and the
    // value must not go out unsigned under a name the application trusts.
    if (options.signed) throw unsignedCookieError(name);

    const cookieString = serializeCookie(name, value, options, this.req);

    const existingCookies = this.getHeader('Set-Cookie') || [];
    // Avoid spread operator - direct array manipulation
    const cookies = Array.isArray(existingCookies) ? existingCookies : [existingCookies as string];
    cookies.push(cookieString);
    this.setHeader('Set-Cookie', cookies);

    return this;
  }

  clearCookie(name: string, options: any = {}): this {
    return this.cookie(name, '', clearCookieOptions(options));
  }

  redirect(url: string, status: number = 302): void {
    if (this.headersSent) return;
    this.statusCode = status;
    this.setHeader('Location', locationHeaderValue(url));
    this.end();
  }

  /**
   * @internal Where sendFile() streams a file body. The Node response is the
   * stream itself; the HTTP/2 response answers with its stream.
   */
  _bodyStream(): NodeJS.WritableStream {
    return this;
  }

  async sendFile(filePath: string, options?: SendFileOptions): Promise<void> {
    if (this.headersSent) return;
    this._answering = true;

    // True once this call has written the file's own headers
    let described = false;
    // True when this call put a Cache-Control on the response (an option
    // asked for one); a Cache-Control the handler set is not this call's.
    let cacheSet = false;
    try {
      // `root` confines the path; the dotfile policy comes with it
      if (options !== undefined && (options.root !== undefined || options.dotfiles !== undefined)) {
        const located = await locateFile(
          filePath,
          options.root,
          options.dotfiles ?? (options.root !== undefined ? 'ignore' : 'allow')
        );
        if (located === 'forbidden') {
          clearRepresentationHeaders(this, true);
          this.status(403).json({ success: false, error: 'Forbidden' });
          return;
        }
        if (located === 'not-found') throw new Error('not served');
        filePath = located;
      }

      const fs = await import('fs/promises');
      const path = await import('path');
      const extension = path.extname(filePath);
      const mime = await this._server.getMimeType(extension);

      // One open handle for stat and read, so the Content-Length always
      // describes the bytes that are sent.
      const handle = await fs.open(filePath, 'r');
      let stats;
      try {
        stats = await handle.stat();
        if (!stats.isFile()) throw new Error('not a regular file');
      } catch (error) {
        await handle.close();
        throw error;
      }

      // Add charset for text-based files
      const contentType = this._server.addCharsetIfNeeded(mime);
      this.setHeader('Content-Type', contentType);
      this.setHeader('Content-Length', stats.size);

      // Add security headers for file downloads
      this.setHeader('X-Content-Type-Options', 'nosniff');

      // No Cache-Control unless the caller asked for one: how long a file
      // may be cached, and by whom, is the application's to say.
      this.setHeader('Last-Modified', stats.mtime.toUTCString());
      if (options !== undefined) {
        const cacheControl = fileCacheControl(options);
        if (cacheControl !== undefined) {
          this.setHeader('Cache-Control', cacheControl);
          cacheSet = true;
        }
      }
      described = true;

      // A small file goes out in one write, as before.
      if (stats.size <= SEND_FILE_INLINE_MAX_BYTES) {
        let data: Buffer;
        try {
          data = await handle.readFile();
        } finally {
          await handle.close();
        }
        this.setHeader('Content-Length', data.length);
        this.end(data);
        return;
      }

      // A larger file is streamed. Reading it whole costs its full size in
      // memory per in-flight request, so a few concurrent downloads of a big
      // file - or clients that stop reading - could exhaust the process.
      if ((this as any).req?.method === 'HEAD') {
        await handle.close();
        this.end();
        return;
      }
      // (Of a client that has gone by now there is no 'close' to wait for)
      const body = this._bodyStream();
      if ((body as any).destroyed) {
        await handle.close();
        return;
      }
      await new Promise<void>(resolve => {
        const stream = handle.createReadStream({ start: 0, end: stats.size - 1 });
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          stream.destroy(); // closes the handle (autoClose)
          resolve();
        };
        // Headers are already on the wire when a read fails mid-file: the only
        // honest signal left is to drop the connection, not to end it cleanly.
        stream.once('error', () => {
          this.destroy();
          done();
        });
        this.once('close', done); // client went away, or the response finished
        stream.pipe(body);
      });
    } catch {
      if (!this.headersSent) {
        // The answer is now an error body, not the file: nothing that
        // described the file may stay on it. Content-Disposition from
        // attachment()/download() would have the browser save the error under
        // the file's name, and a cache lifetime set above belongs to the
        // file. A Cache-Control the handler set itself is left alone.
        clearRepresentationHeaders(this, !(described && cacheSet));
        this.status(404).json({ success: false, error: 'File not found' });
      }
    }
  }

  // Standardized response helpers
  success<T = any>(data: T, message?: string): void {
    const response: any = {
      success: true,
      data,
    };
    if (message !== undefined) {
      response.message = message;
    }
    this.json(response);
  }

  error(error: string, code?: string, message?: string): void {
    const response: any = {
      success: false,
      error,
    };
    if (code !== undefined) {
      response.code = code;
    }
    if (message !== undefined) {
      response.message = message;
    }
    this.json(response);
  }

  // Common HTTP error helpers (automatically set status code)
  unauthorized(message: string = 'Authentication required'): void {
    this.statusCode = 401;
    this.json({
      success: false,
      error: 'Unauthorized',
      code: 'UNAUTHORIZED',
      message,
    });
  }

  forbidden(message: string = 'Insufficient permissions'): void {
    this.statusCode = 403;
    this.json({
      success: false,
      error: 'Forbidden',
      code: 'FORBIDDEN',
      message,
    });
  }

  notFound(resource: string = 'Resource'): void {
    this.statusCode = 404;
    this.json({
      success: false,
      error: 'Not Found',
      code: 'NOT_FOUND',
      message: `${resource} not found`,
    });
  }

  badRequest(message: string = 'Invalid request'): void {
    this.statusCode = 400;
    this.json({
      success: false,
      error: 'Bad Request',
      code: 'BAD_REQUEST',
      message,
    });
  }

  conflict(message: string): void {
    this.statusCode = 409;
    this.json({
      success: false,
      error: 'Conflict',
      code: 'CONFLICT',
      message,
    });
  }

  internalError(message: string = 'Internal server error'): void {
    this.statusCode = 500;
    this.json({
      success: false,
      error: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
      message,
    });
  }

  validationError(errors: Array<{ field: string; message: string; code?: string }>): void {
    this.statusCode = 422;
    this.json({
      success: false,
      error: 'Validation Failed',
      code: 'VALIDATION_ERROR',
      errors,
    });
  }

  rateLimited(retryAfter?: number): void {
    this.statusCode = 429;
    if (retryAfter) {
      this.setHeader('Retry-After', retryAfter.toString());
    }
    this.json({
      success: false,
      error: 'Rate Limit Exceeded',
      code: 'RATE_LIMITED',
      message: retryAfter
        ? `Too many requests. Retry after ${retryAfter} seconds.`
        : 'Too many requests',
      retryAfter,
    });
  }

  // Common success patterns
  created<T = any>(data: T, location?: string): void {
    this.statusCode = 201;
    if (location) {
      this.setHeader('Location', location);
    }
    this.json({
      success: true,
      data,
    });
  }

  noContent(): void {
    this.statusCode = 204;
    this.end();
  }

  paginated<T = any>(data: T[], pagination: { page: number; limit: number; total: number }): void {
    const totalPages = Math.ceil(pagination.total / pagination.limit);
    this.json({
      success: true,
      data,
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total: pagination.total,
        totalPages,
        hasNext: pagination.page < totalPages,
        hasPrev: pagination.page > 1,
      },
    });
  }

  // Header management utilities
  override hasHeader(name: string): boolean {
    return this.getHeader(name) !== undefined;
  }

  setBulkHeaders(headers: Record<string, string | number>): this {
    if (this.headersSent) {
      // Only enumerate keys for warning if headers were already sent
      const attemptedHeaderKeys = [];
      for (const key in headers) {
        attemptedHeaderKeys.push(key);
      }
      this._server?.logger.warn('Cannot set headers - headers already sent', 'HeaderWarning', {
        attemptedHeaders: attemptedHeaderKeys,
      });
      return this;
    }

    for (const key in headers) {
      const value = headers[key];
      if (value !== undefined) this.setHeader(key, value);
    }
    return this;
  }

  override appendHeader(name: string, value: string | string[]): this {
    if (this.headersSent) {
      this._server?.logger.warn(
        `Cannot append to header '${name}' - headers already sent`,
        'HeaderWarning'
      );
      return this;
    }

    const existing = this.getHeader(name);
    if (existing) {
      const values = Array.isArray(existing) ? existing : [existing.toString()];
      const newValues = Array.isArray(value) ? value : [value];
      this.setHeader(name, [...values, ...newValues]);
    } else {
      this.setHeader(name, value);
    }
    return this;
  }

  // Express-compatible response helpers
  set(
    field: string | Record<string, string | string[] | number>,
    value?: string | string[] | number
  ): this {
    if (this.headersSent) return this;
    if (typeof field === 'string') {
      if (value !== undefined) {
        this.setHeader(field, value as any);
      }
    } else {
      for (const key in field) {
        this.setHeader(key, field[key] as any);
      }
    }
    return this;
  }

  get(field: string): any {
    return this.getHeader(field) as any;
  }

  append(field: string, value: string | string[]): this {
    return this.appendHeader(field, value);
  }

  type(contentType: string): this {
    if (this.headersSent) return this;
    // If no "/" treat as shorthand (e.g. "json" → "application/json")
    let ct = contentType;
    if (ct.indexOf('/') === -1) {
      ct = TYPE_SHORTHANDS[ct.toLowerCase()] || `application/${ct}`;
    }
    this.setHeader('Content-Type', ct);
    return this;
  }

  sendStatus(code: number): void {
    if (this.headersSent) return;
    this.statusCode = code;
    const body = STATUS_MESSAGES[code] || String(code);
    this.setHeader('Content-Type', 'text/plain; charset=utf-8');
    this.end(body);
  }

  location(url: string): this {
    if (this.headersSent) return this;
    this.setHeader('Location', locationHeaderValue(url));
    return this;
  }

  vary(field: string | string[]): this {
    if (this.headersSent) return this;
    const existing = this.getHeader('Vary');
    const existingList = existing
      ? String(existing)
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : [];
    const incoming = Array.isArray(field) ? field : [field];
    for (const f of incoming) {
      if (!existingList.some(e => e.toLowerCase() === f.toLowerCase())) {
        existingList.push(f);
      }
    }
    this.setHeader('Vary', existingList.join(', '));
    return this;
  }

  attachment(filename?: string): this {
    if (this.headersSent) return this;
    if (filename) {
      this.setHeader('Content-Disposition', attachmentDisposition(filename));
      // Set Content-Type from extension if not already set
      if (!this.getHeader('Content-Type')) {
        // fire-and-forget mime lookup; not awaited to keep signature chainable
        void this._server
          .getMimeType(filename.substring(filename.lastIndexOf('.')))
          .then(mime => {
            if (!this.getHeader('Content-Type') && !this.headersSent) {
              this.setHeader('Content-Type', mime);
            }
          })
          .catch(() => {
            // best-effort content-type inference
          });
      }
    } else {
      this.setHeader('Content-Disposition', 'attachment');
    }
    return this;
  }

  // Never rejects, like sendFile(): a handler may call it without awaiting,
  // and a rejection nobody is waiting for would end the process.
  async download(
    filePath: string,
    filename?: string | SendFileOptions,
    options?: SendFileOptions
  ): Promise<void> {
    try {
      // download(path, options): the name is the file's own
      if (filename !== null && typeof filename === 'object') {
        options = filename;
        filename = undefined;
      }
      this.attachment(filename || filePath.split('/').pop());
      await this.sendFile(filePath, options);
    } catch (error) {
      this._server?.logger.error('res.download() failed', 'Download', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!this.headersSent) {
        clearRepresentationHeaders(this);
        this.status(500).json({ success: false, error: 'Internal server error' });
      }
    }
  }

  format(handlers: Record<string, () => any | Promise<any>>): void {
    const types = Object.keys(handlers).filter(k => k !== 'default');
    const matched = ((this as any).req as HttpRequest).accepts(types);
    const chosen = matched ? handlers[matched as string] : handlers.default;
    if (!chosen) {
      this.statusCode = 406;
      this.setHeader('Content-Type', 'text/plain; charset=utf-8');
      this.end('Not Acceptable');
      return;
    }
    this.vary('Accept');
    if (matched && typeof matched === 'string') {
      this.type(matched);
    }
    chosen();
  }

  links(links: Record<string, string>): this {
    if (this.headersSent) return this;
    const parts: string[] = [];
    for (const rel in links) {
      parts.push(`<${links[rel]}>; rel="${rel}"`);
    }
    if (parts.length > 0) {
      const existing = this.getHeader('Link');
      const combined = existing ? `${existing}, ${parts.join(', ')}` : parts.join(', ');
      this.setHeader('Link', combined);
    }
    return this;
  }

  // Response state utilities
  canSetHeaders(): boolean {
    return !this.headersSent;
  }

  getResponseState() {
    return {
      headersSent: this.headersSent,
      statusCode: this.statusCode,
      headers: this.getHeaders ? this.getHeaders() : {},
      finished: this.finished || false,
      writable: this.writable,
    };
  }
}

export class MoroHttpServer {
  private server: Server | HttpsServer;
  /** Multipart and form limits threaded to parseBufferedBody at the call
   *  site; a limit that is absent is the parser's own default. */
  private bodyLimits: BodyParseLimits = {};
  /** TCP backlog for listen(), when configured. */
  private listenBacklog?: number;
  private routes: RouteEntry[] = [];
  private globalMiddleware: Middleware[] = [];
  /** @internal read by MoroServerResponse prototype methods */
  compressionEnabled = true;
  /** @internal read by MoroServerResponse prototype methods */
  compressionThreshold = 1024;
  // Bodies at or below this size compress on the calling thread (Content-Length
  // response); larger ones on the threadpool. 0 sends everything to the pool.
  compressionMaxInlineBytes = 16384;
  /** @internal read by MoroIncomingMessage prototype methods */
  requestTrackingEnabled = true; // Generate request IDs
  /** @internal read by the request getters: server.trustProxy, compiled (undefined = not set) */
  proxyTrust: ProxyTrust | undefined = undefined;
  /** @internal read by MoroServerResponse prototype methods */
  logger = createFrameworkLogger('HttpServer');
  private hookManager: any;
  private requestCounter = 0;
  private errorHandler?: (err: any, req: HttpRequest, res: HttpResponse) => any | Promise<any>;
  private requestDecorations: Record<string, any> = {};
  private responseDecorations: Record<string, any> = {};

  // Per-server request/response subclasses; their prototype carries the
  // `_server` back-reference plus user decorations (applied once, not per request)
  private RequestClass!: typeof MoroIncomingMessage;
  private ResponseClass!: typeof MoroServerResponse;

  // Direct router dispatch slot - runs after global middleware without the
  // per-middleware promise machinery (set from Moro.listen via setRouterHandler)
  private routerHandler?: (req: HttpRequest, res: HttpResponse) => boolean | Promise<boolean>;

  // The router of the app this server belongs to (set by the framework when
  // it creates the server). Dispatch goes through routerHandler; this is for
  // code inside a request that needs the app's own router or configuration
  // and reaches the server through the request. Declared only: the property
  // exists once the framework sets it, and no other field moves for it.
  declare router?: import('../routing/unified-router.js').UnifiedRouter;

  // Body size limits - defaults overridden by config in constructor
  private maxBodySize: number = 10 * 1024 * 1024; // Default 10MB (overridden by server.bodySizeLimit config)
  private maxUploadSize: number = 100 * 1024 * 1024; // Default 100MB for file uploads (future: configurable)

  // Use shared object pool manager
  private poolManager = ObjectPoolManager.getInstance();

  // Interned method strings for fast reference equality comparison
  private static readonly METHOD_POST = 'POST';
  private static readonly METHOD_PUT = 'PUT';
  private static readonly METHOD_PATCH = 'PATCH';
  private static readonly METHOD_GET = 'GET';
  private static readonly METHOD_DELETE = 'DELETE';
  private static readonly METHOD_HEAD = 'HEAD';
  private static readonly METHOD_OPTIONS = 'OPTIONS';

  // Pre-compiled response templates for common responses
  private static readonly RESPONSE_TEMPLATES = {
    notFound: Buffer.from('{"success":false,"error":"Not found"}'),
    unauthorized: Buffer.from('{"success":false,"error":"Unauthorized"}'),
    forbidden: Buffer.from('{"success":false,"error":"Forbidden"}'),
    internalError: Buffer.from('{"success":false,"error":"Internal server error"}'),
    methodNotAllowed: Buffer.from('{"success":false,"error":"Method not allowed"}'),
    rateLimited: Buffer.from('{"success":false,"error":"Rate limit exceeded"}'),
  };

  constructor(options?: {
    maxBodySize?: number;
    maxUploadSize?: number;
    /** node-style TLS material (from the unified ssl normalizer). When present
     *  the server is created via https.createServer. */
    ssl?: {
      key: string | Buffer;
      cert: string | Buffer;
      ca?: Array<string | Buffer>;
      passphrase?: string;
      minVersion?: string;
      requestCert?: boolean;
      rejectUnauthorized?: boolean;
      ticketKeys?: Buffer;
    };
    limits?: HttpRuntimeLimits;
  }) {
    // Per-instance subclasses so prototype methods can reach this server's
    // config (logger, compression) with zero per-request allocation.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const boundServer = this;
    class BoundRequest extends MoroIncomingMessage {}
    class BoundResponse extends MoroServerResponse {}
    BoundRequest.prototype._server = boundServer;
    BoundResponse.prototype._server = boundServer;
    this.RequestClass = BoundRequest;
    this.ResponseClass = BoundResponse;

    const limits = options?.limits;
    // maxHeaderSize is a createServer option (not a mutable property), so it
    // must be passed here.
    const serverOpts: any = {
      IncomingMessage: BoundRequest as any,
      ServerResponse: BoundResponse as any,
      ...(limits?.maxHeaderSize && { maxHeaderSize: limits.maxHeaderSize }),
    };

    const onRequest = inOwnAsyncContext(
      this.handleRequest.bind(this) as (req: IncomingMessage, res: ServerResponse) => unknown,
      req => req.socket
    ) as any;
    if (options?.ssl) {
      // In-process HTTPS. The https ServerOptions extends the http one, so the
      // IncomingMessage/ServerResponse subclass injection carries over.
      const https = requireBuiltin('https') as typeof import('https');
      this.server = https.createServer({ ...serverOpts, ...options.ssl }, onRequest);
      this.logger.info('HTTPS server created (in-process TLS)', 'HttpServer');
    } else {
      this.server = createServer(serverOpts, onRequest);
    }

    // Configure body size limits from options
    if (options?.maxBodySize) {
      this.maxBodySize = options.maxBodySize;
    }
    if (options?.maxUploadSize) {
      this.maxUploadSize = options.maxUploadSize;
    }
    if (limits?.multipart) this.bodyLimits.multipart = limits.multipart;
    if (limits?.form) this.bodyLimits.form = limits.form;

    // Timeouts: the previous hardcodes (keepAlive 5000, headers 6000) become
    // the documented defaults; a configured value overrides them. Socket idle
    // timeout stays 0 (disabled) unless set - a non-zero value arms a
    // per-request timer that shows up in CPU profiles under load, and it is
    // Node's socket inactivity timeout: it also destroys a connection whose
    // handler or stream is silent for that long. An idle connection is closed
    // without it: by keepAliveTimeout between requests, and by headersTimeout
    // when no request ever arrives. The request timeout reaches this server
    // resolved (5 minutes by default, Node's own value); 0 leaves Node's.
    const t = limits?.timeouts ?? {};
    this.server.keepAliveTimeout = t.keepAlive ?? 5000;
    this.server.headersTimeout = t.headers ?? 6000;
    this.server.timeout = t.idle ?? 0;
    if (t.request) this.server.requestTimeout = t.request;
    if (limits?.maxConnections && limits.maxConnections > 0) {
      this.server.maxConnections = limits.maxConnections;
    }
    if (limits?.maxHeaders) this.server.maxHeadersCount = limits.maxHeaders;
    if (limits?.backlog !== undefined) this.listenBacklog = limits.backlog;
  }

  // Direct router dispatch - called after global middleware, before the legacy
  // route table. Returning true (or a promise of true) means the request was handled.
  setRouterHandler(fn: (req: HttpRequest, res: HttpResponse) => boolean | Promise<boolean>): void {
    this.routerHandler = fn;
  }

  // Configure server for maximum performance (can disable all overhead)
  configurePerformance(
    config: {
      compression?: { enabled: boolean; threshold?: number; maxInlineBytes?: number };
      minimal?: boolean;
    } = {}
  ) {
    if (config.compression !== undefined) {
      this.compressionEnabled = config.compression.enabled;
      if (config.compression.threshold !== undefined) {
        this.compressionThreshold = config.compression.threshold;
      }
      if (config.compression.maxInlineBytes !== undefined) {
        this.compressionMaxInlineBytes = config.compression.maxInlineBytes;
      }
    }

    // Minimal mode - disable ALL overhead for pure speed
    if (config.minimal) {
      this.compressionEnabled = false;
      this.compressionThreshold = Infinity; // Never compress
    }
  }

  // Configure request tracking (ID generation)
  setRequestTracking(enabled: boolean): void {
    this.requestTrackingEnabled = enabled;
  }

  /**
   * Apply server.trustProxy (compiled by compileTrustProxy). With undefined,
   * req.ip / req.ips / req.protocol / req.hostname are derived as they were
   * before the setting existed.
   */
  setTrustProxy(trust: ProxyTrust | undefined): void {
    this.proxyTrust = trust;
  }

  // Register a global error handler (called from Moro.setErrorHandler)
  setErrorHandler(fn: (err: any, req: HttpRequest, res: HttpResponse) => any | Promise<any>): void {
    this.errorHandler = fn;
  }

  // Apply request/response decoration maps (called from Moro.decorateRequest/Reply).
  // Decorations are installed on the per-server prototypes once, so requests pay
  // nothing for them; per-request writes to the same key simply shadow the prototype.
  setRequestDecorations(decorations: Record<string, any>): void {
    this.requestDecorations = decorations;
    for (const key in decorations) {
      Object.defineProperty(this.RequestClass.prototype, key, {
        value: decorations[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  setResponseDecorations(decorations: Record<string, any>): void {
    this.responseDecorations = decorations;
    for (const key in decorations) {
      Object.defineProperty(this.ResponseClass.prototype, key, {
        value: decorations[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  // Middleware management
  use(middleware: Middleware): void {
    // Defensive check: Don't add MiddlewareInterface objects to globalMiddleware
    // MiddlewareInterface objects should only be handled by MiddlewareManager
    if (
      middleware &&
      typeof middleware === 'object' &&
      (middleware as any).install &&
      (middleware as any).metadata
    ) {
      this.logger?.warn?.(
        `Attempted to add MiddlewareInterface "${(middleware as any).metadata?.name}" to HTTP server globalMiddleware. ` +
          `This should be handled by MiddlewareManager instead. Skipping.`,
        'Middleware'
      );
      return;
    }

    this.globalMiddleware.push(middleware);
  }

  // Set hooks manager for request processing
  setHookManager(hookManager: any): void {
    this.hookManager = hookManager;
  }

  // Routing methods
  get(path: string, ...handlers: (Middleware | HttpHandler)[]): void {
    this.addRoute('GET', path, handlers);
  }

  post(path: string, ...handlers: (Middleware | HttpHandler)[]): void {
    this.addRoute('POST', path, handlers);
  }

  put(path: string, ...handlers: (Middleware | HttpHandler)[]): void {
    this.addRoute('PUT', path, handlers);
  }

  delete(path: string, ...handlers: (Middleware | HttpHandler)[]): void {
    this.addRoute('DELETE', path, handlers);
  }

  patch(path: string, ...handlers: (Middleware | HttpHandler)[]): void {
    this.addRoute('PATCH', path, handlers);
  }

  private addRoute(method: string, path: string, handlers: (Middleware | HttpHandler)[]): void {
    const { pattern, paramNames } = this.pathToRegex(path);
    const handler = handlers.pop() as HttpHandler;
    const middleware = handlers as Middleware[];

    const route = {
      method,
      path,
      pattern,
      paramNames,
      handler,
      middleware,
    };

    this.routes.push(route);

    // Organize routes for optimal lookup
    if (paramNames.length === 0) {
      // Static route - O(1) lookup
      const staticKey = `${method}:${path}`;
      this.staticRoutes.set(staticKey, route);
    } else {
      // Dynamic route - organize by segment count for faster matching
      this.dynamicRoutes.push(route);

      // Trailing optional parameters or a wildcard: the request paths such a
      // route matches have no one segment count
      if (PathMatcher.compile(path).variableLength) {
        this.variableRoutes.push(route);
        return;
      }

      const segmentCount = PathMatcher.countSegments(path);

      if (!this.routesBySegmentCount.has(segmentCount)) {
        this.routesBySegmentCount.set(segmentCount, []);
      }
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      this.routesBySegmentCount.get(segmentCount)!.push(route);
    }
  }

  private pathToRegex(path: string): { pattern: RegExp; paramNames: string[] } {
    // Use shared PathMatcher for consistent path compilation
    const compiled = PathMatcher.compile(path);
    return {
      pattern: compiled.pattern || literalPathPattern(path),
      paramNames: compiled.paramNames,
    };
  }

  // Request entry point. Deliberately NOT an async function: the common case
  // (no body, no hooks, no global middleware, sync route handler) completes
  // fully synchronously with zero promise allocations and zero microtask
  // hops. Anything that genuinely needs to await routes through
  // handleRequestSlow.
  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // req/res arrive as the per-server subclasses (MoroIncomingMessage /
    // MoroServerResponse) - all helpers are already on their prototypes.
    const httpReq = req as unknown as HttpRequest & MoroIncomingMessage;
    const httpRes = res as unknown as HttpResponse & MoroServerResponse;

    // URL split - query string parsing is lazy (MoroIncomingMessage#query getter)
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const urlString = req.url!;
    const queryIndex = urlString.indexOf('?');

    if (queryIndex === -1) {
      httpReq.path = urlString;
    } else {
      httpReq.path = urlString.substring(0, queryIndex);
      httpReq._queryString = urlString.substring(queryIndex + 1);
    }

    // Every target a route can match starts with '/'. One that does not may
    // be in absolute-form ("GET http://host/path"), which a server has to
    // accept (RFC 9112 3.2.2): it is routed by its path, with its host.
    if (httpReq.path.charCodeAt(0) !== 47 /* / */) {
      const absolute = absoluteTargetOf(httpReq.path);
      if (absolute !== undefined) {
        httpReq.path = absolute.path;
        req.url =
          queryIndex === -1 ? absolute.path : absolute.path + urlString.substring(queryIndex);
        req.headers.host = absolute.host;
      }
    }

    // Intern method string for fast reference equality comparison (50-100% faster)
    switch (req.method) {
      case 'POST':
        httpReq.method = MoroHttpServer.METHOD_POST;
        break;
      case 'PUT':
        httpReq.method = MoroHttpServer.METHOD_PUT;
        break;
      case 'PATCH':
        httpReq.method = MoroHttpServer.METHOD_PATCH;
        break;
      case 'GET':
        httpReq.method = MoroHttpServer.METHOD_GET;
        break;
      case 'DELETE':
        httpReq.method = MoroHttpServer.METHOD_DELETE;
        break;
      case 'HEAD':
        httpReq.method = MoroHttpServer.METHOD_HEAD;
        break;
      case 'OPTIONS':
        httpReq.method = MoroHttpServer.METHOD_OPTIONS;
        break;
    }

    const needsBody =
      httpReq.method === MoroHttpServer.METHOD_POST ||
      httpReq.method === MoroHttpServer.METHOD_PUT ||
      httpReq.method === MoroHttpServer.METHOD_PATCH;
    const hasHooks = hasRequestHooks(this.hookManager) || hasResponseHooks(this.hookManager);

    if (needsBody || hasHooks) {
      // Slow path: real awaits ahead (body parse / hooks).
      // Errors are fully handled inside - the returned promise never rejects.
      void this.handleRequestSlow(httpReq, httpRes, req, needsBody, hasHooks);
      return;
    }

    // FAST PATH - no promises unless a middleware or the route handler is async
    if (this.globalMiddleware.length > 0) this.handleHooked(httpReq, httpRes, req);
    else this.routeRequest(httpReq, httpRes, req);
  }

  // The routing of a request, once the global middleware has let it through:
  // the unified router directly, with no middleware-chain promise wrapper, then
  // the direct route table. Never throws; an async handler's failure reaches
  // onRequestError as well.
  private routeRequest(
    httpReq: HttpRequest & MoroIncomingMessage,
    httpRes: HttpResponse & MoroServerResponse,
    req: IncomingMessage
  ): void {
    try {
      const routerHandler = this.routerHandler;
      if (routerHandler) {
        const handled = routerHandler(httpReq, httpRes);
        if (handled) {
          if (typeof (handled as any).then === 'function') {
            (handled as Promise<boolean>).then(
              wasHandled => {
                if (!wasHandled && !answered(httpRes)) {
                  try {
                    this.dispatchLegacyRoute(httpReq, httpRes, req);
                  } catch (error) {
                    void this.onRequestError(error, httpReq, httpRes, req);
                  }
                }
              },
              error => void this.onRequestError(error, httpReq, httpRes, req)
            );
          }
          return;
        }
        if (answered(httpRes)) return;
      }

      this.dispatchLegacyRoute(httpReq, httpRes, req);
    } catch (error) {
      void this.onRequestError(error, httpReq, httpRes, req);
    }
  }

  // Full async pipeline for requests that need it: bodied methods and hook
  // consumers.
  private async handleRequestSlow(
    httpReq: HttpRequest & MoroIncomingMessage,
    httpRes: HttpResponse & MoroServerResponse,
    req: IncomingMessage,
    needsBody: boolean,
    hasHooks: boolean
  ): Promise<void> {
    const behind = hasHooks && hasResponseHooks(this.hookManager);
    if (behind) markContext(httpRes);
    // The async context to go on in behind the waits (utils/async-context)
    let own: AsyncContext | undefined;
    try {
      if (needsBody) {
        const body = this.parseBody(req);
        own = contextAfterWaiting();
        httpReq.body = await body;
      }

      if (behind) httpRes._replied = null;
      if (hasHooks && hasRequestHooks(this.hookManager)) {
        try {
          const hooked = inContext(own, this.hookManager.execute, this.hookManager, 'request', {
            request: httpReq,
            response: httpRes,
          });
          own ??= contextAfterWaiting();
          await hooked;
        } finally {
          // (one of them may have registered the first)
          if (behind || hasResponseHooks(this.hookManager)) {
            inContext(own, this.runResponseHooks, this, httpReq, httpRes);
          }
        }
      } else if (behind) inContext(own, this.runResponseHooks, this, httpReq, httpRes);
      inContext(own, this.handleHooked, this, httpReq, httpRes, req);
    } catch (error) {
      await inContext(own, this.onRequestError, this, error, httpReq, httpRes, req);
    }
  }

  // Behind the request hooks, whatever they did: the response hooks (session
  // persistence, auth session refresh, CDN invalidation) run once the reply is
  // flushed, off the request's critical path - in the async context it was ended
  // in. When a request hook has given the reply, that may have been already.
  private runResponseHooks(
    httpReq: HttpRequest & MoroIncomingMessage,
    httpRes: HttpResponse & MoroServerResponse
  ): void {
    const first = takeHeld();
    const hooks = () =>
      void Promise.resolve(
        this.hookManager.execute('response', { request: httpReq, response: httpRes })
      ).catch((error: any) =>
        this.logger?.error?.(`Response hook error: ${error?.message || error}`, 'Hooks')
      );
    const run = () => behindReply(httpRes, httpRes._replied ?? undefined, first, hooks);
    if (httpRes.writableFinished) run();
    else httpRes.once('finish', run);
  }

  // A request whose body is there and whose hooks have seen it: the global
  // middleware chain, then the routing. Never throws.
  private handleHooked(
    httpReq: HttpRequest & MoroIncomingMessage,
    httpRes: HttpResponse & MoroServerResponse,
    req: IncomingMessage
  ): void {
    // A request hook may have answered the request itself (rate limiting, auth
    // rejection)
    if (answered(httpRes)) return;

    // What comes behind the chain runs in the async context a middleware called
    // next() in, if that was one of its own (utils/async-context).
    const fail = (error: unknown) =>
      void goOn(httpRes, undefined, this.onRequestError, this, error, httpReq, httpRes, req);
    const route = () => {
      // If middleware handled the request, don't continue
      if (answered(httpRes)) return;
      goOn(httpRes, undefined, this.routeRequest, this, httpReq, httpRes, req);
    };

    // executeMiddleware returns undefined when the whole chain completed
    // synchronously, so a sync chain costs zero promise allocations.
    let chain: void | Promise<void> = undefined;
    if (this.globalMiddleware.length > 0) {
      try {
        chain = this.executeMiddleware(this.globalMiddleware, httpReq, httpRes);
      } catch (error) {
        fail(error);
        return;
      }
    }
    if (chain) chain.then(route, fail);
    else route();
  }

  // Legacy direct-route table dispatch + 404 fallback. Synchronous; async
  // route middleware/handlers are continued via promise callbacks wired to
  // onRequestError so the sync fast path stays promise-free.
  private dispatchLegacyRoute(
    httpReq: HttpRequest & MoroIncomingMessage,
    httpRes: HttpResponse & MoroServerResponse,
    req: IncomingMessage
  ): void {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const route = this.findRoute(req.method!, httpReq.path);
    if (!route) {
      // The reply to a request nothing answered (unroutedStatus); the 404 is
      // a pre-compiled buffer.
      const status = unroutedStatus(req.method, httpReq.path);
      if (status === 204) {
        httpRes.statusCode = 204;
        httpRes.setHeader('Allow', ALLOWED_METHODS);
        httpRes.end();
        return;
      }
      const body =
        status === 501 ? NOT_IMPLEMENTED_BUFFER : MoroHttpServer.RESPONSE_TEMPLATES.notFound;
      httpRes.statusCode = status;
      httpRes.setHeader('Content-Type', 'application/json; charset=utf-8');
      httpRes.setHeader('Content-Length', body.length);
      httpRes.end(body);
      return;
    }

    // Extract path parameters
    const matches = httpReq.path.match(route.pattern);
    if (matches) {
      const params: Record<string, string> = {};
      const paramNames = route.paramNames;
      const paramNamesLen = paramNames.length;
      for (let i = 0; i < paramNamesLen; i++) {
        const paramName = paramNames[i];
        const value = matches[i + 1];
        if (paramName !== undefined && value !== undefined) {
          params[paramName] = value;
        }
      }
      httpReq.params = params;
    }

    const runHandler = () => {
      // Execute handler - Don't await sync handlers
      const handlerResult = route.handler(httpReq, httpRes);
      if (handlerResult && typeof handlerResult.then === 'function') {
        (handlerResult as Promise<void>).catch(
          error => void this.onRequestError(error, httpReq, httpRes, req)
        );
      }
    };

    // Execute middleware chain - EARLY EXIT if no route middleware
    const entered = keptContext(httpRes);
    if (route.middleware.length > 0) {
      const mwResult = this.executeMiddleware(route.middleware, httpReq, httpRes);
      if (mwResult) {
        mwResult.then(
          () => goOn(httpRes, entered, runHandler, undefined),
          error =>
            void goOn(httpRes, entered, this.onRequestError, this, error, httpReq, httpRes, req)
        );
        return;
      }
    }

    goOn(httpRes, entered, runHandler, undefined);
  }

  // Shared error handling for all request paths (sync throw, slow-path catch,
  // and promise rejections from async handlers/middleware). Never throws.
  private async onRequestError(
    error: unknown,
    httpReq: HttpRequest & MoroIncomingMessage,
    httpRes: HttpResponse & MoroServerResponse,
    req: IncomingMessage
  ): Promise<void> {
    // Error hooks are observational (Sentry-style reporting, audit trails):
    // fire-and-forget so a slow or throwing observer can never delay or
    // alter the error response.
    if (
      this.hookManager &&
      (this.hookManager.hasHooks === undefined || this.hookManager.hasHooks('error'))
    ) {
      void Promise.resolve(
        this.hookManager.execute('error', { request: httpReq, response: httpRes, error })
      ).catch((hookError: any) =>
        this.logger?.error?.(`Error hook error: ${hookError?.message || hookError}`, 'Hooks')
      );
    }

    answeredForError(httpRes); // (lets go of a stream that has brought nothing)
    try {
      // Debug: Log the actual error and where it came from
      this.logger.debug('Request error details', 'RequestHandler', {
        errorType: typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : 'No stack trace',
        requestPath: req.url,
        requestMethod: req.method,
      });

      // Payload-too-large from parseBody: respond 413 (matches the old bodySize
      // middleware semantics, now enforced in-server)
      if ((error as any)?.statusCode === 413 && !httpRes.headersSent) {
        httpRes.statusCode = 413;
        httpRes.json({
          success: false,
          error: 'Request entity too large',
        });
        return;
      }

      this.logger.error('Request error', 'RequestHandler', {
        error: error instanceof Error ? error.message : String(error),
        requestId: httpReq.requestId,
        method: req.method,
        path: req.url,
      });

      // User-registered global error handler takes precedence over the default 500.
      if (this.errorHandler && !httpRes.headersSent) {
        try {
          const handlerResult = this.errorHandler(error, httpReq, httpRes);
          if (handlerResult && typeof (handlerResult as any).then === 'function') {
            await handlerResult;
          }
          if (answered(httpRes)) return;
        } catch (handlerErr) {
          this.logger.error('Error handler itself threw', 'RequestHandler', {
            error: handlerErr instanceof Error ? handlerErr.message : String(handlerErr),
          });
        }
      }

      if (httpRes.headersSent) {
        // The failure came after the response had started: there is no way
        // left to report it, and an unfinished response would keep the client
        // waiting for the rest of a body that is not coming.
        destroyUnfinishedResponse(httpRes);
      } else {
        // A malformed body is a client error: default to 400 (parity with the
        // engine transport), not the generic 500.
        const isBadRequest = (error as any)?.statusCode === 400;
        const defaultStatus = isBadRequest ? 400 : 500;
        const defaultError = isBadRequest ? 'Invalid request body' : 'Internal server error';
        // Ensure response is properly enhanced before using custom methods
        if (typeof httpRes.status === 'function' && typeof httpRes.json === 'function') {
          // What the handler had set described the body it meant to send
          clearRepresentationHeaders(httpRes);
          httpRes.status(defaultStatus).json({
            success: false,
            error: defaultError,
            requestId: httpReq.requestId,
          });
        } else {
          // Defensive fallback - check each method individually
          if (typeof httpRes.setHeader === 'function') {
            httpRes.statusCode = defaultStatus;
            httpRes.setHeader('Content-Type', 'application/json');
          } else {
            // Even setHeader doesn't exist - object is completely wrong
            this.logger.error('Response object is not a proper ServerResponse', 'RequestHandler', {
              responseType: typeof httpRes,
              responseKeys: Object.keys(httpRes),
            });
          }

          if (typeof httpRes.end === 'function') {
            httpRes.end(
              JSON.stringify({
                success: false,
                error: defaultError,
                requestId: httpReq.requestId,
              })
            );
          } else {
            this.logger.error(
              'Cannot send error response - end() method missing',
              'RequestHandler'
            );
          }
        }
      }
    } catch (fatalError) {
      // Error handling itself failed (e.g. the connection died mid-response) -
      // never let this escape as an unhandled rejection
      this.logger.error('Failed while handling request error', 'RequestHandler', {
        error: fatalError instanceof Error ? fatalError.message : String(fatalError),
      });
    }
  }

  // Force cleanup of all pooled objects
  private forceCleanupPools(): void {
    // Use shared pool manager cleanup
    this.poolManager.clearAll();

    // Force garbage collection if available
    if (globalThis?.gc) {
      globalThis.gc();
    }
  }

  private acquireBuffer(size: number): Buffer {
    return this.poolManager.acquireBuffer(size);
  }

  private releaseBuffer(buffer: Buffer): void {
    this.poolManager.releaseBuffer(buffer);
  }

  private streamLargeResponse(res: any, data: any): void {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');

    // Stream large JSON responses to prevent memory issues
    if (Array.isArray(data) && data.length > 100) {
      // Stream large arrays element by element
      res.write('[');

      // Stream each array element
      let first = true;
      for (const item of data) {
        if (!first) res.write(',');
        res.write(JSON.stringify(item));
        first = false;
      }

      // Write closing bracket and end
      res.end(']');
    } else if (typeof data === 'object' && data !== null && Object.keys(data).length > 50) {
      // For large objects, stream key-value pairs
      res.write('{');
      const keys = Object.keys(data);
      let first = true;

      for (const key of keys) {
        if (!first) res.write(',');
        // Properly escape the key using JSON.stringify
        res.write(`${JSON.stringify(key)}:${JSON.stringify(data[key])}`);
        first = false;
      }

      res.end('}');
    } else {
      // For smaller data, still avoid the old chunking approach
      const jsonString = JSON.stringify(data);
      res.end(jsonString);
    }
  }

  private normalizePath(path: string): string {
    // Check cache first
    if (this.pathNormalizationCache.has(path)) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      return this.pathNormalizationCache.get(path)!;
    }

    // Normalization: remove trailing slash (except root), decode once
    let normalized = path;
    if (normalized.length > 1 && normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1);
    }

    // Cache result (limit cache size)
    if (this.pathNormalizationCache.size < 200) {
      this.pathNormalizationCache.set(path, normalized);
    }

    return normalized;
  }

  /** @internal called by MoroServerResponse prototype methods */
  async getMimeType(ext: string): Promise<string> {
    const mimeTypes: Record<string, string> = {
      '.html': 'text/html',
      '.css': 'text/css',
      '.js': 'application/javascript',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain',
      '.xml': 'application/xml',
    };

    return mimeTypes[ext.toLowerCase()] || 'application/octet-stream';
  }

  /** @internal called by MoroServerResponse prototype methods */
  addCharsetIfNeeded(mimeType: string): string {
    // Add charset for text-based content types - optimized with early exit
    // Check most common cases first
    if (
      mimeType.startsWith('text/') ||
      mimeType.startsWith('application/json') ||
      mimeType.startsWith('application/javascript') ||
      mimeType.startsWith('application/xml') ||
      mimeType.startsWith('image/svg+xml')
    ) {
      if (!mimeType.includes('charset')) {
        return `${mimeType}; charset=utf-8`;
      }
    }

    return mimeType;
  }

  private async parseBody(req: IncomingMessage): Promise<any> {
    const contentType = req.headers['content-type'] || '';
    const contentLength = parseInt(req.headers['content-length'] || '0');

    // Use different limits based on content type
    // Multipart (file uploads) need much larger limits than JSON/form data
    const isMultipart = isMultipartMediaType(contentType);
    const maxSize = isMultipart
      ? this.maxUploadSize // Configurable file upload limit (default 100MB)
      : this.maxBodySize; // Configurable body size limit (default 10MB, from server.bodySizeLimit config)

    // Early rejection from the declared Content-Length - nothing is read off the wire
    if (contentLength > maxSize) {
      return Promise.reject(payloadTooLarge('Request entity too large', maxSize, contentLength));
    }

    // Buffer every body up to maxSize and parse it into its real shape. The
    // incremental limit check below already bounds memory, and every other
    // backend (the engine) returns the parsed body here - previously bodies
    // between maxSize/2 and maxSize resolved to a { type, parser } descriptor
    // object instead, so handlers/validation on the Node backend silently saw
    // a bogus shape for the exact same request that parsed normally elsewhere.
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalLength = 0;

      req.on('data', (chunk: Buffer) => {
        totalLength += chunk.length;
        if (totalLength > maxSize) {
          const errorMessage = isMultipart
            ? `File upload too large. Maximum ${Math.floor(maxSize / (1024 * 1024))}MB allowed.`
            : 'Request body too large';
          reject(payloadTooLarge(errorMessage, maxSize));
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        try {
          // Single-chunk fast path (most JSON bodies arrive in one chunk);
          // otherwise concat with the known total length to avoid a re-scan
          const firstChunk = chunks[0];
          const body =
            chunks.length === 1 && firstChunk !== undefined
              ? firstChunk
              : Buffer.concat(chunks, totalLength);
          if (totalLength > 0) (req as MoroIncomingMessage)._rawBody = body;

          // JSON, urlencoded and multipart become objects, text a string, and
          // binary stays a Buffer. A body that cannot be parsed is thrown as
          // a client error (400), which the request-error path answers.
          resolve(parseBufferedBody(body, contentType, this.bodyLimits, true));
        } catch (error) {
          reject(error);
        }
      });

      req.on('error', reject);
    });
  }

  // Legacy methods for backward compatibility - the hot path now parses query
  // strings lazily via the MoroIncomingMessage#query getter (no pooling: a fresh
  // object literal is cheaper than pool bookkeeping)
  private parseQueryString(queryString: string): Record<string, string> {
    return parseQueryString(queryString);
  }

  private parseQueryStringPooled(queryString: string): Record<string, string> {
    return parseQueryString(queryString);
  }

  // Advanced route optimization: cache + static routes + segment grouping
  private routeCache = new Map<string, RouteEntry | null>();
  private staticRoutes = new Map<string, RouteEntry>();
  private dynamicRoutes: RouteEntry[] = [];
  private routesBySegmentCount = new Map<number, RouteEntry[]>();
  // Routes with trailing optional parameters or a wildcard, in the order added
  private variableRoutes: RouteEntry[] = [];
  private pathNormalizationCache = new Map<string, string>();

  // CPU cache-friendly optimizations
  private routeHitCount = new Map<string, number>(); // Track route popularity for cache optimization
  private static readonly HOT_ROUTE_THRESHOLD = 100; // Routes accessed 100+ times get hot path treatment

  private findRoute(method: string, path: string): RouteEntry | null {
    // Skip normalization and hit tracking for cached routes
    const cacheKey = `${method}:${path}`;

    // Check cache first (hot path optimization) - BEFORE any other work
    if (this.routeCache.has(cacheKey)) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      return this.routeCache.get(cacheKey)!;
    }

    // Normalize path for consistent matching (only if not cached)
    const normalizedPath = this.normalizePath(path);
    const normalizedCacheKey = normalizedPath !== path ? `${method}:${normalizedPath}` : cacheKey;

    // Check cache again with normalized path
    if (normalizedPath !== path && this.routeCache.has(normalizedCacheKey)) {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      return this.routeCache.get(normalizedCacheKey)!;
    }

    // O(1) static route lookup
    const staticRoute = this.staticRoutes.get(normalizedCacheKey);
    if (staticRoute) {
      this.routeCache.set(normalizedCacheKey, staticRoute);
      if (normalizedPath !== path) {
        this.routeCache.set(cacheKey, staticRoute);
      }
      return staticRoute;
    }

    // Dynamic route matching by segment count
    let route: RouteEntry | null = null;
    const dynamicRoutesLen = this.dynamicRoutes.length;
    if (dynamicRoutesLen > 0) {
      // Use shared utility for DRY principle
      const segmentCount = PathMatcher.countSegments(normalizedPath);

      const candidateRoutes = this.routesBySegmentCount.get(segmentCount) || this.dynamicRoutes;
      const candidateLen = candidateRoutes.length;

      // Only test routes with matching method and segment count
      for (let i = 0; i < candidateLen; i++) {
        const candidateRoute = candidateRoutes[i];
        if (candidateRoute === undefined) continue;
        if (candidateRoute.method === method && candidateRoute.pattern.test(normalizedPath)) {
          route = candidateRoute;
          break;
        }
      }
    }
    if (route === null && this.variableRoutes.length > 0) {
      for (const candidateRoute of this.variableRoutes) {
        if (candidateRoute.method === method && candidateRoute.pattern.test(normalizedPath)) {
          route = candidateRoute;
          break;
        }
      }
    }

    // Cache result (limit cache size to prevent memory leaks)
    if (this.routeCache.size < 500) {
      this.routeCache.set(normalizedCacheKey, route);
      if (normalizedPath !== path) {
        this.routeCache.set(cacheKey, route);
      }
    }

    return route;
  }

  // Middleware execution with Express-compatible error propagation.
  // Supports: 3-arg (req, res, next), 4-arg (err, req, res, next) error middlewares,
  // and next(err) to skip forward to the next error middleware.
  //
  // Sync-aware dispatch: middleware that calls next() synchronously (or throws
  // synchronously) advances the chain in a plain loop with ZERO promise
  // allocations. A promise is only created when a middleware actually completes
  // asynchronously. Returns undefined when the whole chain ran synchronously.
  private executeMiddleware(
    middleware: Middleware[],
    req: HttpRequest,
    res: HttpResponse
  ): void | Promise<void> {
    // A middleware that has not called next() yet is waited for
    return dispatchMiddleware(middleware, req, res, 0, undefined, WAIT_FOR_NEXT);
  }

  listen(port: number, callback?: () => void): void;
  listen(port: number, host: string, callback?: () => void): void;
  listen(port: number, host?: string | (() => void), callback?: () => void): void {
    // Handle overloaded parameters (port, callback) or (port, host, callback)
    if (typeof host === 'function') {
      callback = host;
      host = undefined;
    }
    this.server.once('close', trackContextsAtFirst());

    const backlog = this.listenBacklog;
    if (host && backlog) {
      this.server.listen(port, host, backlog, callback);
    } else if (host) {
      this.server.listen(port, host, callback);
    } else {
      this.server.listen(port, callback);
    }
  }

  close(): Promise<void> {
    return new Promise(resolve => {
      this.server.close(() => resolve());
    });
  }

  // Public method to force cleanup
  forceCleanup(): void {
    this.forceCleanupPools();
  }

  /**
   * Replace the TLS certificate/key for new handshakes (node's
   * tls.Server#setSecureContext). Throws when the server is plain HTTP.
   */
  updateSsl(ssl: {
    key: string | Buffer;
    cert: string | Buffer;
    ca?: Array<string | Buffer>;
    passphrase?: string;
    minVersion?: string;
    requestCert?: boolean;
    rejectUnauthorized?: boolean;
    ticketKeys?: Buffer;
  }): void {
    const server = this.server as any;
    if (typeof server.setSecureContext !== 'function') {
      throw new Error('updateSsl: this server was not started with TLS (server.ssl)');
    }
    server.setSecureContext(ssl);
  }

  getServer(): Server {
    return this.server;
  }

  // Performance statistics
  getPerformanceStats() {
    const poolStats = this.poolManager.getStats();
    return {
      paramObjectPoolSize: poolStats.paramPool.poolSize,
      queryObjectPoolSize: poolStats.queryPool.poolSize,
      headerObjectPoolSize: poolStats.headerPool.poolSize,
      poolManager: poolStats,
    };
  }
}
