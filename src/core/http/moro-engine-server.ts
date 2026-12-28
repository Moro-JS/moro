// Moro Engine HTTP Server Implementation (@morojs/engine)
//
// One of the HTTP backends, kept deliberately separate from the others:
//   - MoroEngineServer (this file)       -> @morojs/engine, Moro's own
//                                           from-scratch native engine
//   - MoroHttpServer   (http-server.ts)  -> Node's http module
//   - MoroHttp2Server  (http2-server.ts) -> Node's http2 module
//
// Bridges the Moro-shaped native engine API (one JS crossing per request in,
// one out - see the engine repo's docs/API.md) with Moro's HTTP abstractions.
// Every per-request fetcher (getHeaders/getQuery/getBody/...) returns a stable
// snapshot, and the body is already complete when onRequest fires. Keep-alive, Content-Length,
// Date, chunked encoding, HEAD body suppression and native 413/400 are all
// engine concerns - this adapter never sees them. Helpers shared with the
// Node servers live in ./utils.

import { setImmediate } from 'node:timers';
import { randomUUID } from 'crypto';
import { createFrameworkLogger } from '../logger/index.js';
import { HttpRequest, HttpResponse, HttpHandler, Middleware } from '../../types/http.js';
import type { SendFileOptions } from '../../types/http.js';
import { fileCacheControl, locateFile } from './utils/file-send.js';
import {
  loadNativeEngine,
  getNativeEngineLoadErrors,
  type EngineCapabilities,
} from '../utilities/package-utils.js';
import {
  parseMultipart as parseMultipartBuffer,
  type MultipartLimits,
} from './utils/multipart-parser.js';
import { DEFAULT_MAX_FORM_FIELDS, parseUrlEncodedBody } from './utils/body-parser.js';
import { DEFAULT_IDLE_TIMEOUT_MS, type HttpRuntimeLimits } from './utils/size.js';
import type { Http2ServerOptions } from './http2-server.js';
import type { Http3Config } from '../../types/config.js';
import {
  resolveCompressionSettings,
  compressBuffer,
  compressBufferSync,
  enginePlanFor,
  shouldInline,
  DEFAULT_MAX_INLINE_BYTES,
  isCompressible,
  negotiateEncoding,
  type CompressionSettings,
} from './utils/compression.js';
import {
  bodyIsText,
  isJsonMediaType,
  isMultipartMediaType,
  isUrlEncodedMediaType,
} from './utils/body-type.js';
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
import {
  atNextOf,
  dispatchMiddleware,
  failureOf,
  isPromise,
  nextOf,
  Step,
  WAIT_UNLESS_ANSWERED,
} from './utils/middleware-dispatch.js';
import {
  Apart,
  askEngine,
  AsyncContext,
  behindReply,
  callInKeptContext,
  contextAfterWaiting,
  countRequest,
  decidesContext,
  goOn,
  handedOver,
  handOver,
  heldAtReply,
  inContext,
  KEPT_CONTEXT,
  keptContext,
  keptSince,
  markContext,
  takeHeld,
  trackContextsAtFirst,
  type Held,
} from './utils/async-context.js';
import {
  attachmentDisposition,
  clearRepresentationHeaders,
  destroyUnfinishedResponse,
  locationHeaderValue,
} from './utils/response-headers.js';
import { emitsEvents, type LazyEventEmitter, type Listeners } from './utils/lazy-event-emitter.js';
import { InflightRegistry } from './utils/inflight-registry.js';
import {
  readEngineStats,
  releaseEngineWatch,
  retainEngineWatch,
  type EngineStats,
} from './utils/engine-stats.js';
import { parseRawQueryString } from './utils/query-parser.js';
import { startsLikeJson } from './utils/body-sniff.js';
import { PathMatcher } from '../routing/path-matcher.js';
import {
  ALLOWED_METHODS,
  NOT_FOUND_BODY,
  NOT_IMPLEMENTED_BODY,
  unroutedStatus,
} from './utils/unrouted.js';
import { answered, answeredForError, answeredForGood } from './utils/answered.js';
import { hasRequestHooks, hasResponseHooks } from '../utilities/hooks.js';

/** Engine method table - onRequest's methodIdx indexes into this */
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'OTHER'] as const;
// A POST that is a gRPC call, on a server that was asked to tell them apart
const METHOD_GRPC = 8;

/** Where a server's gRPC calls go (MoroEngineServer.enableGrpc). */
export interface EngineGrpcBridge {
  /** The longest message taken from a client, in bytes */
  readonly maxMessageSize: number;
  /** HTTP/2 settings it brings along; what server.http2 says wins */
  readonly http2: Record<string, number>;
  /** Calls that are not over yet */
  readonly active: number;
  /** The native server the calls will come from, before it listens */
  attach(serverId: number, secure: boolean): void;
  onCall(reqId: number, path: string): void;
  onReadable(reqId: number): void;
  onWritable(reqId: number): void;
  /** True when the request was a call */
  onAborted(reqId: number): boolean;
  /** The server closes over the calls there still are */
  endAll(): void;
}

/**
 * A WebSocket bridge's check of an upgrade request, run before the engine
 * answers it (see MoroEngineServer.enableWebSocket): nothing lets the upgrade
 * go ahead, a number is the HTTP status the handshake is refused with.
 */
export type WsVerifyUpgrade = (request: {
  ip: string;
  flat: string[] | undefined;
  query: string;
  path: string;
  method: string;
  secure: boolean;
}) => number | undefined | Promise<number | undefined>;

// Pre-cached status strings for common codes (sendStatus bodies; the engine
// derives the wire reason phrase from the numeric status itself)
const STATUS_STRINGS = new Map([
  [200, '200 OK'],
  [201, '201 Created'],
  [204, '204 No Content'],
  [301, '301 Moved Permanently'],
  [302, '302 Found'],
  [304, '304 Not Modified'],
  [400, '400 Bad Request'],
  [401, '401 Unauthorized'],
  [403, '403 Forbidden'],
  [404, '404 Not Found'],
  [500, '500 Internal Server Error'],
  [502, '502 Bad Gateway'],
  [503, '503 Service Unavailable'],
]);

// Same table as MoroHttpServer.getMimeType - kept sync here so attachment()
// stays chainable without a fire-and-forget promise
const MIME_TYPES: Record<string, string> = {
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

function mimeTypeFor(ext: string): string {
  return MIME_TYPES[ext.toLowerCase()] || 'application/octet-stream';
}

function addCharsetIfNeeded(mimeType: string): string {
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

// Files up to this size are sent with a single respond(); larger ones stream
// through writeHead/write/end with backpressure respected via 'drain'
const SENDFILE_BUFFER_LIMIT = 1024 * 1024;

// Shared flat header pair for the json() fast path - passed to respond() when
// the response has no user-set headers, so no header object or flat array is
// allocated. The engine only reads it; never mutate.
const JSON_HEADER_PAIR = ['content-type', 'application/json'];

// Prepared response templates (engine >= 1.1.6, capabilities.responseTemplates).
// The header sets the framework ITSELF emits - the JSON/text/octet-stream
// defaults and "no headers at all" - are materialised once per (kind, status)
// inside the engine (prepareResponse) and replayed per response with
// respondPrepared: no header object, no flat array, no per-response header
// walk in the engine, and the call is fast-call eligible. Used only when the
// response carries NO user-set headers (then the wire bytes are identical to
// respond() with the same pair - the engine's wire-parity suite proves it)
// and compression is off. TPL_HEADERS doubles as the respond() fallback for
// engines without templates, so both paths send exactly these headers.
const TPL_JSON = 0; // json(): 'application/json'
const TPL_JSON_UTF8 = 1; // send() of a JSON-looking string
const TPL_TEXT_UTF8 = 2; // send() of text, sendStatus()
const TPL_OCTET = 3; // send() of a Buffer
const TPL_NONE = 4; // end() with no headers set
const TPL_JSON_ENCODED = 4; // + 1 for gzip, + 2 for br: json() compressed by the engine
const TPL_HEADERS: ReadonlyArray<string[] | null> = [
  JSON_HEADER_PAIR,
  ['content-type', 'application/json; charset=utf-8'],
  ['content-type', 'text/plain; charset=utf-8'],
  ['content-type', 'application/octet-stream'],
  null,
  [...JSON_HEADER_PAIR, 'content-encoding', 'gzip', 'vary', 'Accept-Encoding'],
  [...JSON_HEADER_PAIR, 'content-encoding', 'br', 'vary', 'Accept-Encoding'],
];
const TPL_CONTENT_TYPE: ReadonlyArray<string | undefined> = TPL_HEADERS.map(h => h?.[1]);
const TPL_KINDS = TPL_HEADERS.length;

// Engine-answered static routes take the engine's method index; only the
// named methods (GET..OPTIONS) can short-circuit - 'OTHER' never does.
const STATIC_ROUTE_METHODS = 7;

// [k1, v1, k2, v2, ...] for the engine, from any header shape a caller holds.
// null when there is nothing to send, so the wire bytes equal respond(null).
function flattenHeaders(
  headers?: Record<string, string | number | string[]> | string[] | null
): string[] | null {
  if (headers === undefined || headers === null) return null;
  if (Array.isArray(headers)) return headers.length === 0 ? null : headers.map(String);
  let flat: string[] | null = null;
  for (const key in headers) {
    const value = headers[key];
    if (flat === null) flat = [];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) flat.push(key, String(value[i]));
    } else {
      flat.push(key, String(value));
    }
  }
  return flat;
}

// Response headers the engine leaves out. It refuses a field whose name is not
// a token or whose value holds a control character (CR, LF, NUL, ...), which
// is what keeps a handler from splitting the response. The field is then
// simply absent: a Content-Security-Policy written over several lines of a
// template literal is gone from every response, and nothing says so.
// The engine does not report what it refused, and looking at every value of
// every response here would cost each of them a scan (some 60 ns a header,
// a sixth of the whole response with six of them), so a sample is looked at:
// every response that carries headers until HEADER_CHECK_ALL of them have
// been, then one in 512 to 767, which is under a nanosecond a response. A
// header that is wrong on every response of a route is found at once or soon
// after; one that is wrong only now and then (a value taken from a request)
// may never be reported. Nothing about what is sent changes, and each header
// name is reported once per process.
const HEADER_CHECK_ALL = 1024;
const HEADER_REPORTS_MAX = 64;
let headerChecksDone = 0;
// Responses with headers still to pass before the next one is looked at
let headerCheckIn = 0;
const reportedHeaderNames = new Set<string>();
const HEADER_NAME_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

function reportHeadersNotSent(flat: string[], logger: any): void {
  headerChecksDone++;
  headerCheckIn = headerChecksDone < HEADER_CHECK_ALL ? 0 : 512 + (headerChecksDone & 255);
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const name = flat[i] as string;
    const nameIsValid = HEADER_NAME_TOKEN.test(name);
    if (nameIsValid && !HEADER_VALUE_CONTROL.test(flat[i + 1] as string)) continue;
    if (reportedHeaderNames.has(name) || reportedHeaderNames.size >= HEADER_REPORTS_MAX) continue;
    reportedHeaderNames.add(name);
    // The name is shown escaped and cut short: it may be the part at fault
    const shown = JSON.stringify(name.length > 64 ? `${name.slice(0, 64)}...` : name);
    logger.warn(
      nameIsValid
        ? `Response header ${shown} was not sent: its value contains a control character ` +
            '(a line break, a NUL, ...), which a header value cannot carry. A value written over ' +
            'several lines has to be joined into one. Reported once for this header.'
        : `Response header ${shown} was not sent: that is not a valid header name. ` +
            'Reported once for this header.',
      'ResponseHeaders'
    );
  }
}

// A request target in absolute-form (RFC 9112 3.2.2): `http://host[:port]/path`.
// The engine hands the target over as it was sent, with the query split off,
// so req.path would be the whole URL and no route could match it. The request
// is given the path of that URL, and its host in place of the Host header.
function useAbsoluteTarget(req: EngineRequest, target: string): void {
  const absolute = absoluteTargetOf(target);
  if (absolute === undefined) return;
  req.path = absolute.path;
  req.headers.host = absolute.host;
}

/**
 * Prototype-based request object for the engine adapter.
 *
 * Headers/query/cookies/ip/requestId are lazy: a synchronous handler that
 * never reads them pays nothing (no native crossing, no UUID). Every fetcher
 * returns a stable snapshot and reqIds are safe no-ops after the response
 * terminates, so there is no validity window.
 */
// The address of the peer a request's connection comes from. With
// server.trustProxy set, req.ip is the client instead, so the getters that
// decide whether the forwarded headers count read the peer on its own.
function peerAddressOf(req: EngineRequest): string {
  return req._server._getRemoteAddress(req._reqId) ?? '';
}

// Whether that peer is a trusted proxy
function peerIsTrusted(req: EngineRequest, trust: ProxyTrust): boolean {
  const fixed = trust.peer;
  return fixed !== undefined ? fixed : trust(peerAddressOf(req), 0);
}

// (Its events are those of LazyEventEmitter: emitsEvents() below.)
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, @typescript-eslint/no-empty-object-type
export interface EngineRequest extends LazyEventEmitter {}
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export class EngineRequest {
  _events: Listeners | null = null;
  method: string;
  path: string;
  body: any = null;
  /** Undecoded request body bytes (parseBody keeps the same Buffer it parsed) */
  _rawBody: Buffer | undefined = undefined;
  /** The body as the engine's one-byte string of its bytes, when it was read
   *  as text (an all-ASCII body): rawBody is made from it on first use. */
  _rawText: string | undefined = undefined;

  /** The request body exactly as received, before any parsing; null when empty. */
  get rawBody(): Buffer | null {
    let raw = this._rawBody;
    if (raw === undefined) {
      const text = this._rawText;
      if (text === undefined) return null;
      // Every byte was ASCII, so the string's code units are the bytes.
      raw = Buffer.from(text, 'latin1');
      this._rawBody = raw;
    }
    return raw;
  }

  _server: MoroEngineServer;
  _reqId: number;
  _params: Record<string, string> | undefined = undefined;
  _url: string | undefined = undefined;
  _queryString: string | undefined = undefined;
  _query: Record<string, string> | undefined = undefined;
  _headers: Record<string, string> | undefined = undefined;
  _cookies: Record<string, string> | undefined = undefined;
  _context: Record<string, any> | undefined = undefined;
  _requestId: string | undefined = undefined;
  _ip: string | undefined = undefined;
  _socket: any = undefined;

  constructor(server: MoroEngineServer, reqId: number, method: string, path: string) {
    this._server = server;
    this._reqId = reqId;
    this.method = method;
    this.path = path;
  }

  // Lazy like context: dispatch writes params through the setter only for
  // parametric routes, so a handler that never reads req.params on a static
  // route pays no allocation.
  get params(): Record<string, string> {
    let p = this._params;
    if (p === undefined) {
      p = {};
      this._params = p;
    }
    return p;
  }
  set params(value: Record<string, string>) {
    this._params = value;
  }

  private _rawQueryString(): string {
    let qs = this._queryString;
    if (qs === undefined) {
      // Safe no-op (undefined) after the response terminates - coerce to ''
      qs = this._server._getQuery(this._reqId) ?? '';
      this._queryString = qs as string;
    }
    return qs as string;
  }

  get url(): string {
    let u = this._url;
    if (u === undefined) {
      const qs = this._rawQueryString();
      u = qs ? `${this.path}?${qs}` : this.path;
      this._url = u;
    }
    return u;
  }
  set url(value: string) {
    this._url = value;
  }

  get query(): Record<string, string> {
    let q = this._query;
    if (q === undefined) {
      const qs = this._rawQueryString();
      q = qs ? parseRawQueryString(qs) : {};
      this._query = q;
    }
    return q;
  }
  set query(value: Record<string, string>) {
    this._query = value;
  }

  get headers(): Record<string, string> {
    let h = this._headers;
    if (h === undefined) {
      h = {};
      // One crossing: flat [k1,v1,k2,v2,...] with keys already lowercased.
      // Duplicate header lines are joined like Node's IncomingMessage ('; '
      // for cookie, ', ' otherwise) - last-wins would let a client hide
      // earlier X-Forwarded-For entries from IP-based middleware.
      const flat: string[] | undefined = this._server._getHeaders(this._reqId);
      if (flat) {
        for (let i = 0; i + 1 < flat.length; i += 2) {
          const key = flat[i];
          const val = flat[i + 1];
          if (key === undefined || val === undefined) continue;
          const existing = h[key];
          if (existing === undefined) {
            h[key] = val;
          } else {
            h[key] = existing + (key === 'cookie' ? '; ' : ', ') + val;
          }
        }
      }
      this._headers = h;
    }
    return h;
  }
  set headers(value: Record<string, string>) {
    this._headers = value;
  }

  /**
   * @internal `headers` when something has read them already, undefined
   * otherwise: for code that can use a header that is at hand but must not
   * fetch them all from the engine for it.
   */
  get _headersIfRead(): Record<string, string> | undefined {
    return this._headers;
  }

  get cookies(): Record<string, string> {
    let c = this._cookies;
    if (c === undefined) {
      c = {};
      const header = this.headers.cookie;
      if (header) {
        const parts = header.split(';');
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (part === undefined) continue;
          const eq = part.indexOf('=');
          if (eq > 0) {
            const name = part.substring(0, eq).trim();
            const value = part.substring(eq + 1);
            if (name && value) {
              try {
                c[name] = decodeURIComponent(value);
              } catch {
                c[name] = value;
              }
            }
          }
        }
      }
      this._cookies = c;
    }
    return c;
  }
  set cookies(value: Record<string, string>) {
    this._cookies = value;
  }

  get context(): Record<string, any> {
    let ctx = this._context;
    if (ctx === undefined) {
      ctx = {};
      this._context = ctx;
    }
    return ctx;
  }
  set context(value: Record<string, any>) {
    this._context = value;
  }

  get requestId(): string {
    let id = this._requestId;
    if (id === undefined) {
      const server = this._server;
      id = server && (server as any).requestTrackingEnabled ? randomUUID() : '';
      this._requestId = id;
    }
    return id;
  }
  set requestId(value: string) {
    this._requestId = value;
  }

  get ip(): string {
    let ip = this._ip;
    if (ip === undefined) {
      ip = this._server._getRemoteAddress(this._reqId) ?? '';
      // server.trustProxy: the client as the trusted proxies report it
      const trust = this._server.proxyTrust;
      if (trust !== undefined) {
        ip = clientAddress(ip as string, this.headers['x-forwarded-for'], trust);
      }
      this._ip = ip as string;
    }
    return ip as string;
  }
  set ip(value: string) {
    this._ip = value;
  }

  // Minimal net.Socket-shaped shim. `encrypted` reflects whether the engine
  // is terminating TLS for this server (engine >= 1.1.6); when it isn't and
  // TLS is proxy-terminated, middleware should read `x-forwarded-proto`. This
  // exists so code written against Node's IncomingMessage (req.socket.encrypted,
  // the CSRF middleware; req.connection.remoteAddress, rate-limiters) doesn't
  // throw on the engine transport. `connection` is the legacy alias for `socket`.
  get socket(): any {
    let s = this._socket;
    if (s === undefined) {
      // arrow captures this lexically (no this-alias). The address is the
      // connected peer's: req.ip, unless server.trustProxy makes that the client
      const getIp = () => (this._server.proxyTrust === undefined ? this.ip : peerAddressOf(this));
      const encrypted = Boolean((this._server as any)?.isSsl);
      s = {
        get remoteAddress() {
          return getIp() || undefined;
        },
        remotePort: undefined,
        encrypted,
        destroyed: false,
      };
      this._socket = s;
    }
    return s;
  }
  set socket(value: any) {
    this._socket = value;
  }

  get connection(): any {
    return this.socket;
  }
  set connection(value: any) {
    this._socket = value;
  }

  // ==== Express-compatible request helpers ====

  get hostname(): string {
    // server.trustProxy: X-Forwarded-Host counts when a trusted proxy sent it
    const trust = this._server ? this._server.proxyTrust : undefined;
    if (trust !== undefined) {
      const forwardedHost = firstForwarded(this.headers['x-forwarded-host']);
      if (forwardedHost !== undefined && peerIsTrusted(this, trust)) {
        return hostnameOf(forwardedHost);
      }
    }
    return hostnameOf(this.headers.host || '');
  }

  get protocol(): string {
    const forwardedProto = this.headers['x-forwarded-proto'];
    const trust = this._server ? this._server.proxyTrust : undefined;
    if (trust !== undefined) {
      // server.trustProxy is set: the header counts only from a trusted proxy
      const forwarded = firstForwarded(forwardedProto);
      if (forwarded !== undefined && peerIsTrusted(this, trust)) return forwarded;
    } else if (forwardedProto) {
      return (forwardedProto.split(',')[0] ?? '').trim();
    }
    return this._server && (this._server as any).isSsl ? 'https' : 'http';
  }

  get secure(): boolean {
    return this.protocol === 'https';
  }

  get xhr(): boolean {
    const xrw = this.headers['x-requested-with'];
    return !!xrw && xrw.toLowerCase() === 'xmlhttprequest';
  }

  get originalUrl(): string {
    return this.url;
  }

  get ips(): string[] {
    const forwardedFor = this.headers['x-forwarded-for'];
    const trust = this._server ? this._server.proxyTrust : undefined;
    if (trust !== undefined) {
      // server.trustProxy is set: the client and the trusted proxies only
      return forwardedAddresses(peerAddressOf(this), forwardedFor, trust);
    }
    return forwardedFor
      ? forwardedFor
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : [];
  }

  get subdomains(): string[] {
    const hostnameParts = this.hostname.split('.');
    return hostnameParts.length > 2 ? hostnameParts.slice(0, -2).reverse() : [];
  }

  get(name: string): string | undefined {
    const lower = name.toLowerCase();
    if (lower === 'referer' || lower === 'referrer') {
      return this.headers.referer || (this.headers as any).referrer;
    }
    return this.headers[lower];
  }

  header(name: string): string | undefined {
    return this.get(name);
  }

  is(type: string): boolean {
    const ct = this.headers['content-type'] || '';
    if (!ct) return false;
    const mime = (ct.split(';')[0] ?? '').trim().toLowerCase();
    const t = type.toLowerCase();
    if (t.indexOf('/') === -1) {
      return mime.endsWith(`/${t}`) || mime.endsWith(`+${t}`);
    }
    if (t.endsWith('/*')) {
      return mime.startsWith(t.slice(0, -1));
    }
    return mime === t;
  }

  accepts(types?: string | string[]): string | false {
    const accept = this.headers.accept || '*/*';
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
    const acceptLang = this.headers['accept-language'] || '';
    if (!langs) return acceptLang || false;
    const wanted = Array.isArray(langs) ? langs : [langs];
    if (!acceptLang) return wanted[0] || false;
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
emitsEvents(EngineRequest);

// (Its events as well)
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, @typescript-eslint/no-empty-object-type
export interface EngineResponse extends LazyEventEmitter {}
/**
 * Prototype-based response object for the engine adapter, with the
 * MoroResponseMethods surface.
 *
 * Terminal writes (json/send/end/redirect) go out as ONE respond() call -
 * status + headers + body in a single native crossing. Streaming responses
 * (writeHead/write/end) map to the engine's streaming API; the engine's
 * onWritable backpressure signal surfaces as the 'drain' event.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, no-redeclare
export class EngineResponse {
  _events: Listeners | null = null;
  public headersSent = false;
  public statusCode = 200;
  // The EngineRequest wrapper, linked by the server so lifecycle events reach
  // req.on('close') listeners (SSE cleanup, monitors)
  public _moroReq: any = null;
  /** @internal true while this response is in the server's inflight map */
  _registered = false;

  private _server: MoroEngineServer;
  private _reqId: number;
  private _logger: any;
  // Lazy: json/send/end on a response with no user-set headers never
  // materialize a header object (see _headersFlat / the json fast path)
  private _responseHeaders: Record<string, string | string[]> | undefined = undefined;
  private _locals: Record<string, any> | undefined = undefined;
  // The default content-type a template reply carried when the app set no
  // headers: send()/sendStatus()/the framework's own error replies no longer
  // materialise a header object for it, so getHeader('content-type') and a
  // late responseHeaders read answer from here (parity with the old path).
  private _impliedContentType: string | undefined = undefined;
  // The same for the encoding of a reply that went out through a template.
  private _impliedEncoding: 'gzip' | 'br' | undefined = undefined;
  // Terminal-write latch: headersSent means "head flushed" (true mid-stream
  // after writeHead/write), _ended means the body is complete
  private _ended = false;
  private _aborted = false;
  /** A reply has been given that has yet to go out (utils/answered) */
  _answering: boolean | object = false;
  /** A body is being compressed on the threadpool, for a reply given in full */
  declare _compressing: boolean | undefined;
  /** What was held as a file or a stream was given for the reply (heldAtReply()): the
   *  end of it may come out of the connection, which is nobody's context */
  declare _begun: Held;
  // Compression for this response alone, handed over by the compression
  // middleware (route-level or global): the reply then takes the same path a
  // server-level setting would, and json/send keep their shapes instead of
  // being wrapped per request. Undefined means the server's own setting.
  private _compression: CompressionSettings | undefined = undefined;
  /** The async context the rest of the request runs in, once a middleware has
   *  called next() in one of its own (utils/async-context). */
  [KEPT_CONTEXT]: AsyncContext | undefined = undefined;

  constructor(server: MoroEngineServer, reqId: number, logger: any) {
    this._server = server;
    this._reqId = reqId;
    this._logger = logger;
  }

  /** @internal The compression middleware's hand-off (built-in/compression/middleware.ts). */
  _useCompression(settings: CompressionSettings): void {
    this._compression = settings;
  }

  get responseHeaders(): Record<string, string | string[]> {
    let h = this._responseHeaders;
    if (h === undefined) {
      h = {};
      // A reply already sent through a template carried this content-type;
      // a reader materialising the object afterwards (a 'finish' listener,
      // a logger) must still see it.
      if (this._impliedContentType !== undefined) h['content-type'] = this._impliedContentType;
      if (this._impliedEncoding !== undefined) {
        h['content-encoding'] = this._impliedEncoding;
        h['vary'] = 'Accept-Encoding';
      }
      this._responseHeaders = h;
    }
    return h;
  }
  set responseHeaders(value: Record<string, string | string[]>) {
    this._responseHeaders = value;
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

  get writableEnded() {
    return this._ended;
  }

  get writableFinished() {
    return this._ended;
  }

  get finished() {
    return this._ended;
  }

  get aborted() {
    return this._aborted;
  }

  /**
   * Abandon the response. The engine has one way to finish a request, end(),
   * so that is what a response already under way gets:
   *  - one that declared a Content-Length and is short of it is cut off: the
   *    engine closes the connection instead of keeping it alive, and the
   *    client sees a truncated transfer;
   *  - a chunked one can only be terminated where it stands. The client is
   *    no longer left waiting on an open response, but nothing on the wire
   *    marks the body as incomplete.
   * A response that has not started is answered with an empty 500.
   * 'close' is emitted without 'finish', as for a response that did not
   * complete.
   */
  destroy(_error?: Error) {
    if (this._ended) return this;
    try {
      if (this.headersSent) {
        this._server._end(this._reqId, undefined);
      } else {
        this.statusCode = 500;
        this._server._respond(this._reqId, 500, null, null);
        this.headersSent = true;
      }
    } catch {
      // the request is already gone (aborted) - nothing left to end
    }
    this._ended = true;
    if (this._registered) {
      this._registered = false;
      this._server._complete(this._reqId);
    }
    if (this._events) this.emit('close');
    const req = this._moroReq;
    if (req && req._events) req.emit('close');
    return this;
  }

  // Node ServerResponse lifecycle: 'finish' then 'close' after the terminal
  // write; the request wrapper's 'close' fires too (IncomingMessage parity).
  // Also releases the reqId from the server's in-flight map.
  private _emitDone() {
    this._ended = true;
    // Sync responses end before onRequest's registration window, so they were
    // never in the inflight map - skip the wasted delete on a missing key
    if (this._registered) {
      this._registered = false;
      this._server._complete(this._reqId);
    }
    if (this._events) {
      this.emit('finish');
      this.emit('close');
    }
    const req = this._moroReq;
    if (req && req._events) req.emit('close');
  }

  // Client aborted: 'close' without 'finish' (Node semantics), plus
  // 'aborted'/'close' on the request wrapper. All later engine calls with
  // this reqId are safe no-ops, but the guards below skip them anyway.
  _handleAbort() {
    if (this._ended) return;
    this._ended = true;
    this._aborted = true;
    this._registered = false; // onAborted already dropped the map entry
    if (this._events) this.emit('close');
    const req = this._moroReq;
    if (req && req._events) {
      req.emit('aborted');
      req.emit('close');
    }
  }

  // Backpressure: the engine's onWritable relayed as the 'drain' event that
  // pipe() and manual streaming loops wait on
  _handleWritable() {
    this.emit('drain');
  }

  // Build the engine's flat [k1,v1,k2,v2,...] header array from headers
  // actually set. Multi-value headers (set-cookie) become separate pairs so
  // each goes out as its own header line.
  private _headersFlat(): string[] | null {
    const headers = this._responseHeaders;
    if (headers === undefined) return null;
    let flat: string[] | null = null;
    // Performance: for...in is the fastest way to iterate response headers
    for (const key in headers) {
      const value = headers[key];
      if (flat === null) flat = [];
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) flat.push(key, String(value[i]));
      } else {
        flat.push(key, String(value));
      }
    }
    if (flat !== null && --headerCheckIn < 0) reportHeadersNotSent(flat, this._logger);
    return flat;
  }

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string | string[]) {
    // Cache toLowerCase result to avoid repeated calls
    const lowerName = name.toLowerCase();
    this.responseHeaders[lowerName] = value;
    return this;
  }

  getHeader(name: string) {
    const headers = this._responseHeaders;
    const lower = name.toLowerCase();
    if (headers === undefined) {
      if (lower === 'content-type') return this._impliedContentType;
      if (this._impliedEncoding === undefined) return undefined;
      if (lower === 'content-encoding') return this._impliedEncoding;
      return lower === 'vary' ? 'Accept-Encoding' : undefined;
    }
    return headers[lower];
  }

  removeHeader(name: string) {
    const headers = this._responseHeaders;
    if (headers !== undefined) {
      const lowerName = name.toLowerCase();
      if (lowerName in headers) delete headers[lowerName];
    }
    return this;
  }

  // Whether it is too late for a reply: one has been given, or the client has
  // gone. What is given then goes nowhere, but it counts as given: a guard that
  // refuses such a request has refused it (utils/answered).
  private _tooLate(): boolean {
    if (this._ended) this.headersSent = true;
    return this.headersSent;
  }

  // A stream piped into the response is its reply. (It is taken away as well when the
  // client has gone: what was given stays given.)
  _pipedInto(source: object | undefined): void {
    if (source !== undefined) this._begun = heldAtReply(this);
    if (this._answering !== true) this._answering = source ?? (this._ended || this._aborted);
  }

  json(data: any) {
    if (this._tooLate()) return;

    // Fast-path JSON serialization for common API patterns
    let body: string;

    // The interpolated fast path is only valid when `success` is a real boolean
    // (a string/number would produce invalid JSON like {"success":yes,...});
    // otherwise fall through to JSON.stringify.
    if (data && typeof data === 'object' && typeof data.success === 'boolean') {
      let keyCount = 0;
      let hasData = false;
      let hasError = false;
      let hasTotal = false;

      for (const key in data) {
        if (Object.prototype.hasOwnProperty.call(data, key)) {
          keyCount++;
          if (key === 'data') hasData = true;
          else if (key === 'error') hasError = true;
          else if (key === 'total') hasTotal = true;
        }
      }

      // JSON.stringify(undefined) yields the literal token "undefined"; guard the
      // interpolated branches so an explicit `data: undefined` doesn't corrupt
      // the body (fall through to JSON.stringify, which omits the key instead).
      if (
        keyCount === 3 &&
        hasData &&
        hasError &&
        data.data !== undefined &&
        data.error !== undefined
      ) {
        body = `{"success":${data.success},"data":${JSON.stringify(data.data)},"error":${JSON.stringify(data.error)}}`;
      } else if (
        keyCount === 3 &&
        hasData &&
        hasTotal &&
        data.data !== undefined &&
        typeof data.total === 'number'
      ) {
        body = `{"success":${data.success},"data":${JSON.stringify(data.data)},"total":${data.total}}`;
      } else if (keyCount === 2 && hasData && data.data !== undefined) {
        body = `{"success":${data.success},"data":${JSON.stringify(data.data)}}`;
      } else if (keyCount === 2 && hasError && data.error !== undefined) {
        body = `{"success":${data.success},"error":${JSON.stringify(data.error)}}`;
      } else {
        body = JSON.stringify(data);
      }
    } else {
      body = JSON.stringify(data);
    }

    try {
      const rh = this._responseHeaders;
      // With compression configured (on the server or by the route), the
      // request's Accept-Encoding is read before anything else is done for
      // it: a client that sent none cannot be compressed for, and its reply
      // is then exactly the uncompressed one - same bytes, same single call.
      let accept: string | undefined;
      const compressing =
        rh === undefined && (this._compression ?? this._server._compression).enabled;
      if (compressing) {
        accept = this._server._getHeader(this._reqId, 'accept-encoding') as string | undefined;
      }
      if (rh === undefined && (!compressing || !accept)) {
        // Hot path: no user-set headers, nothing to compress for - one native
        // call. With templates (engine >= 1.1.6) the content-type pair was
        // materialised once in the engine; otherwise the shared pair goes
        // with the call. Zero per-response header work either way.
        const tpl = this._server._template(TPL_JSON, this.statusCode);
        const rp = this._server._respondPrepared;
        if (tpl > 0 && rp !== undefined) rp(this._reqId, tpl, body);
        else this._server._respond(this._reqId, this.statusCode, JSON_HEADER_PAIR, body);
        this.headersSent = true;
        this._emitDone();
        return;
      }
      if (rh === undefined && this._jsonFromEngine(body, accept as string)) return;
      if (rh === undefined || !('content-type' in rh)) {
        this.responseHeaders['content-type'] = 'application/json';
      }
      this._respondMaybeCompressed(body, 'application/json', accept);
    } catch (err) {
      this._failSafe('Failed to send JSON response', err);
    }
  }

  // A JSON reply without headers of the app's own, compressed by the engine on
  // the way out: one native call, as for one that is not compressed, and no
  // Buffer in between. False when this reply is not one for it, with nothing
  // sent.
  private _jsonFromEngine(body: string, accept: string): boolean {
    const send = this._server._respondPreparedCompressed;
    if (send === undefined || body === undefined) return false;
    const s = (this._compression ?? this._server._compression) as CompressionSettings;
    const plan = enginePlanFor(s);
    if (body.length < s.threshold || body.length > plan.maxBytes) return false;
    if (this.statusCode === 204 || this.statusCode === 304) return false;
    const encoding = negotiateEncoding(accept, s.encodings);
    const wanted = encoding === 'br' ? plan.br : encoding === 'gzip' ? plan.gzip : 0;
    if (wanted === 0) return false;
    const tpl = this._server._template(TPL_JSON_ENCODED + wanted, this.statusCode);
    if (tpl <= 0 || !send(this._reqId, tpl, body, wanted)) return false;
    this._impliedContentType = 'application/json';
    this._impliedEncoding = encoding as 'gzip' | 'br';
    this.headersSent = true;
    this._emitDone();
    return true;
  }

  // Buffered-response compression parity with the Node path. Terminal helper:
  // respond() with `body`, compressing first when enabled + compressible +
  // over threshold + the client accepts an encoding. Keeps the synchronous
  // fast path (zero extra work) whenever compression can't apply, so the
  // default (compression off) pays nothing.
  // `accept` is the request's Accept-Encoding when the caller has already
  // read it and found one; otherwise it is read here.
  private _respondMaybeCompressed(
    body: string | Buffer,
    contentType?: string,
    accept?: string
  ): void {
    const s = this._compression ?? this._server._compression;
    // HOT PATH: compression is off by default - bail before ANY per-response
    // work (byteLength scans the string; header reads allocate nothing but
    // still cost). The default config must pay zero for this feature.
    if (!s.enabled) {
      this._server._respond(this._reqId, this.statusCode, this._headersFlat(), body);
      this.headersSent = true;
      this._emitDone();
      return;
    }
    // res.json(undefined) serialises to nothing: an empty body, never a
    // candidate for compression (reading its length would throw).
    if (body === undefined || body === null) {
      this._server._respond(this._reqId, this.statusCode, this._headersFlat(), null);
      this.headersSent = true;
      this._emitDone();
      return;
    }
    // A string's UTF-8 length is at least its length, so one at or over the
    // threshold needs no scan to pass it; the exact size is taken further
    // down, once something will actually be compressed.
    let bytes = -1;
    if (typeof body !== 'string') bytes = body.length;
    else if (body.length < s.threshold) bytes = Buffer.byteLength(body);
    const rh = this._responseHeaders;
    const alreadyEncoded = rh !== undefined && 'content-encoding' in rh;
    const ctHeader = rh?.['content-type'];
    const ct = contentType ?? (Array.isArray(ctHeader) ? ctHeader[0] : ctHeader);
    if (
      alreadyEncoded ||
      (bytes !== -1 && bytes < s.threshold) ||
      !isCompressible(ct) ||
      this.statusCode === 204 ||
      this.statusCode === 304
    ) {
      this._server._respond(this._reqId, this.statusCode, this._headersFlat(), body);
      this.headersSent = true;
      this._emitDone();
      return;
    }

    const acceptEncoding =
      accept ?? (this._server._getHeader(this._reqId, 'accept-encoding') as string | undefined);
    const encoding = negotiateEncoding(acceptEncoding, s.encodings);
    if (!encoding) {
      this._server._respond(this._reqId, this.statusCode, this._headersFlat(), body);
      this.headersSent = true;
      this._emitDone();
      return;
    }
    if (bytes === -1) bytes = Buffer.byteLength(body as string);

    // The engine's own compressor, where the settings leave it the choice.
    const plan = enginePlanFor(s);
    const wanted = encoding === 'br' ? plan.br : encoding === 'gzip' ? plan.gzip : 0;
    const send = this._server._respondCompressed;
    if (wanted !== 0 && send !== undefined && bytes <= plan.maxBytes) {
      const headers = this.responseHeaders;
      const vary = headers['vary'];
      headers['content-encoding'] = encoding;
      headers['vary'] = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding';
      if (send(this._reqId, this.statusCode, this._headersFlat(), body, wanted)) {
        this.headersSent = true;
        this._emitDone();
        return;
      }
      // It would not have become smaller: below, as if it had not been asked.
      delete headers['content-encoding'];
      if (vary === undefined) delete headers['vary'];
      else headers['vary'] = vary;
    }

    // A small body is compressed on this thread: cheaper than the threadpool
    // round trip, and the reply goes out in the same native call an
    // uncompressed one would. A failure sends the body as it is.
    if (shouldInline(bytes, s)) {
      let compressed: Buffer | undefined;
      try {
        compressed = compressBufferSync(body, encoding, s.level, s);
      } catch {
        compressed = undefined;
      }
      if (compressed !== undefined) {
        this.responseHeaders['content-encoding'] = encoding;
        const vary = this.responseHeaders['vary'];
        this.responseHeaders['vary'] = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding';
      }
      this._server._respond(this._reqId, this.statusCode, this._headersFlat(), compressed ?? body);
      this.headersSent = true;
      this._emitDone();
      return;
    }

    // Async path: compress, then respond (guarding against an abort that
    // raced the await - the reqId would be invalid). The reply is given from here
    // on (utils/answered). Should the request fail meanwhile, the one that tells of
    // that goes out instead.
    this._answering = this._compressing = true;
    void compressBuffer(body, encoding, s.level, s)
      .then(compressed => {
        this._compressing = false;
        if (this.headersSent || this._ended || this._server._isAborted(this._reqId)) return;
        this.responseHeaders['content-encoding'] = encoding;
        const vary = this.responseHeaders['vary'];
        this.responseHeaders['vary'] = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding';
        this._server._respond(this._reqId, this.statusCode, this._headersFlat(), compressed);
        this.headersSent = true;
        this._emitDone();
      })
      .catch(err => {
        this._compressing = false;
        if (!this.headersSent) this._failSafe('Failed to compress response', err);
      });
  }

  // A response-send failure must never leave the request hanging open (the
  // sweep exempts active requests, so nothing else would ever close it):
  // attempt a plain 500, then release the wrapper either way.
  private _failSafe(context: string, err: unknown) {
    this._logger.error(
      `${context}: ${err instanceof Error ? err.message : String(err)}`,
      'ResponseError'
    );
    if (!this._ended) {
      try {
        this._server._respond(
          this._reqId,
          500,
          null,
          '{"success":false,"error":"Internal server error"}'
        );
        this.headersSent = true;
      } catch {
        // reqId already gone (aborted/finished) - nothing to send
      }
      this._emitDone();
    }
  }

  // Terminal reply carrying one of the framework's fixed header sets (see
  // TPL_*): through a prepared template when the engine has them, else
  // respond() with the same pair - identical bytes, no header object either
  // way. Callers guarantee the app set no headers of its own.
  private _sendTemplated(kind: number, body: any): void {
    try {
      const tpl = this._server._template(kind, this.statusCode);
      const hasBody = body !== undefined && body !== null && body !== '';
      const rp = this._server._respondPrepared;
      const rpe = this._server._respondPreparedEmpty;
      if (tpl > 0 && rp !== undefined && rpe !== undefined) {
        if (hasBody) rp(this._reqId, tpl, body);
        else rpe(this._reqId, tpl);
      } else {
        this._server._respond(
          this._reqId,
          this.statusCode,
          TPL_HEADERS[kind] ?? null,
          hasBody ? body : null
        );
      }
      this.headersSent = true;
      this._emitDone();
    } catch (err) {
      this._failSafe('Failed to send response', err);
    }
  }

  /** @internal The framework's own constant JSON replies (404/413/400/500):
   *  the same bytes as setHeader('Content-Type','application/json') + end(body)
   *  (setHeader lowercases the name), without allocating a header object when
   *  the app set none. */
  _sendConstantJson(status: number, body: string): void {
    if (this._tooLate()) return;
    this.statusCode = status;
    if (this._responseHeaders === undefined) {
      this._impliedContentType = TPL_CONTENT_TYPE[TPL_JSON];
      this._sendTemplated(TPL_JSON, body);
      return;
    }
    this._responseHeaders['content-type'] = 'application/json';
    this.end(body);
  }

  send(data: string | Buffer) {
    if (this._tooLate()) return;

    // Default a Content-Type to match the Node server (parity for the now-
    // default engine path): JSON for JSON-looking strings, octet-stream for
    // Buffers, text/plain otherwise.
    const rh = this._responseHeaders;
    if (rh === undefined || !('content-type' in rh)) {
      const kind =
        typeof data === 'string'
          ? startsLikeJson(data)
            ? TPL_JSON_UTF8
            : TPL_TEXT_UTF8
          : TPL_OCTET;
      if (
        rh === undefined &&
        this._compression === undefined &&
        !this._server._compression.enabled
      ) {
        // No app headers, no compression: the implied content-type rides a
        // prepared template (or the shared pair) - no header object at all.
        // Buffers pass through binary-safe (the engine accepts Uint8Array).
        this._impliedContentType = TPL_CONTENT_TYPE[kind];
        this._sendTemplated(kind, data);
        return;
      }
      this.responseHeaders['content-type'] = TPL_CONTENT_TYPE[kind] as string;
    }

    try {
      // Compression applies only to compressible content types (isCompressible
      // excludes octet-stream), so binary sends stay on the sync fast path.
      this._respondMaybeCompressed(data);
      // headersSent/_emitDone handled inside the helper.
    } catch (err) {
      this._failSafe('Failed to send response', err);
    }
  }

  // Flush status + headers without ending the response (Node streaming
  // entry point - SSE and manual chunked responses start here). Supports
  // both (code, headers) and (code, statusMessage, headers) signatures;
  // the engine derives the reason phrase from the status code, so a custom
  // message cannot be sent on the wire and is ignored.
  writeHead(statusCode: number, reasonOrHeaders?: any, maybeHeaders?: any) {
    if (this._tooLate()) return this;

    this.statusCode = statusCode;
    const headers =
      reasonOrHeaders && typeof reasonOrHeaders === 'object' ? reasonOrHeaders : maybeHeaders;
    if (headers) {
      for (const key of Object.keys(headers)) {
        this.setHeader(key, headers[key]);
      }
    }

    try {
      this._server._writeHead(this._reqId, statusCode, this._headersFlat());
      this.headersSent = true;
    } catch {
      this._logger.error('Failed to write response head', 'ResponseError');
    }

    return this;
  }

  // Stream a body chunk, flushing the head first if needed. Returns the
  // engine's backpressure signal like Node's Writable.write; 'drain' fires
  // (via onWritable) when the socket can accept more.
  write(chunk: any, encoding?: any, callback?: any): boolean {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (this._ended) {
      this.headersSent = true; // (see _tooLate)
      return false;
    }

    let ok = true;
    try {
      if (!this.headersSent) {
        this._server._writeHead(this._reqId, this.statusCode, this._headersFlat());
        this.headersSent = true;
      }
      ok = this._server._write(this._reqId, chunk) !== false;
    } catch {
      this._logger.error('Failed to write response chunk', 'ResponseError');
      return false;
    }

    if (typeof callback === 'function') callback();
    return ok;
  }

  end(data?: any, encoding?: any, callback?: any) {
    if (typeof data === 'function') {
      callback = data;
      data = encoding = undefined;
    } else if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    // Guard on _ended, not headersSent: in streaming mode (writeHead/write)
    // the head is already flushed and end() must still complete the body
    if (this._ended) {
      this.headersSent = true; // (see _tooLate)
      if (typeof callback === 'function') callback();
      return this;
    }

    const hasBody = data !== undefined && data !== null;
    // Behind a json() or send() that is still at it: what that sends is the reply
    if (!hasBody && this._compressing === true && !this.headersSent) {
      if (typeof callback === 'function') this.once('finish', callback);
      return this;
    }

    try {
      if (!this.headersSent) {
        // Terminal single-shot: status + headers + body in one native call.
        // No app headers: the "no headers" template (engine >= 1.1.6) or a
        // null header list - identical bytes.
        if (this._responseHeaders === undefined) {
          const tpl = this._server._template(TPL_NONE, this.statusCode);
          const rp = this._server._respondPrepared;
          const rpe = this._server._respondPreparedEmpty;
          if (tpl > 0 && rp !== undefined && rpe !== undefined) {
            if (hasBody) rp(this._reqId, tpl, data);
            else rpe(this._reqId, tpl);
          } else {
            this._server._respond(this._reqId, this.statusCode, null, hasBody ? data : null);
          }
        } else {
          this._server._respond(
            this._reqId,
            this.statusCode,
            this._headersFlat(),
            hasBody ? data : null
          );
        }
        this.headersSent = true;
      } else if (hasBody && this._server._endWith !== undefined) {
        // Streaming terminal with a chunk: the fixed-arity twin of end()
        this._server._endWith(this._reqId, data);
      } else {
        this._server._end(this._reqId, hasBody ? data : undefined);
      }
      this._emitDone();
      if (typeof callback === 'function') callback();
    } catch (err) {
      this._failSafe('Failed to end response', err);
      if (typeof callback === 'function') callback();
    }

    return this;
  }

  redirect(url: string, code?: number) {
    if (this._tooLate()) return;

    const redirectCode = code || 302;
    this.statusCode = redirectCode;
    this.setHeader('location', locationHeaderValue(url));

    try {
      this._server._respond(this._reqId, redirectCode, this._headersFlat(), null);
      this.headersSent = true;
      this._emitDone();
    } catch (err) {
      this._failSafe('Failed to send redirect', err);
    }
  }

  // Standardized response helpers
  success<T = any>(data: T, message?: string) {
    const response: any = {
      success: true,
      data,
    };
    if (message !== undefined) {
      response.message = message;
    }
    this.json(response);
  }

  error(error: string, code?: string, message?: string) {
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
  unauthorized(message: string = 'Authentication required') {
    this.statusCode = 401;
    this.json({
      success: false,
      error: 'Unauthorized',
      code: 'UNAUTHORIZED',
      message,
    });
  }

  forbidden(message: string = 'Insufficient permissions') {
    this.statusCode = 403;
    this.json({
      success: false,
      error: 'Forbidden',
      code: 'FORBIDDEN',
      message,
    });
  }

  notFound(resource: string = 'Resource') {
    this.statusCode = 404;
    this.json({
      success: false,
      error: 'Not Found',
      code: 'NOT_FOUND',
      message: `${resource} not found`,
    });
  }

  badRequest(message: string = 'Invalid request') {
    this.statusCode = 400;
    this.json({
      success: false,
      error: 'Bad Request',
      code: 'BAD_REQUEST',
      message,
    });
  }

  conflict(message: string) {
    this.statusCode = 409;
    this.json({
      success: false,
      error: 'Conflict',
      code: 'CONFLICT',
      message,
    });
  }

  internalError(message: string = 'Internal server error') {
    this.statusCode = 500;
    this.json({
      success: false,
      error: 'Internal Server Error',
      code: 'INTERNAL_ERROR',
      message,
    });
  }

  validationError(errors: Array<{ field: string; message: string; code?: string }>) {
    this.statusCode = 422;
    this.json({
      success: false,
      error: 'Validation Failed',
      code: 'VALIDATION_ERROR',
      errors,
    });
  }

  rateLimited(retryAfter?: number) {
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
  created<T = any>(data: T, location?: string) {
    this.statusCode = 201;
    if (location) {
      this.setHeader('Location', location);
    }
    this.json({
      success: true,
      data,
    });
  }

  noContent() {
    this.statusCode = 204;
    this.end();
  }

  paginated<T = any>(data: T[], pagination: { page: number; limit: number; total: number }) {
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

  cookie(name: string, value: string, options?: any) {
    // Signing is done by the cookie middleware, which replaces this method.
    // Reaching here with `signed` means no signer is registered, and the
    // value must not go out unsigned under a name the application trusts.
    if (options && options.signed) throw unsignedCookieError(name);

    // The serializer every server shares: the value percent-encoded (an
    // unencoded ';' or ',' would inject attributes, and a control character
    // would make the native header validator drop the whole header), Path
    // defaulting to '/'.
    const cookie = serializeCookie(name, value, options ?? undefined, this._moroReq);
    const lowerKey = 'set-cookie';
    const existing = this.responseHeaders[lowerKey];
    if (existing) {
      if (Array.isArray(existing)) {
        existing.push(cookie);
      } else {
        this.responseHeaders[lowerKey] = [existing as string, cookie];
      }
    } else {
      this.responseHeaders[lowerKey] = cookie;
    }

    return this;
  }

  clearCookie(name: string, options: any = {}) {
    return this.cookie(name, '', clearCookieOptions(options));
  }

  // ==== File responses ====

  // Small files go out in one respond(); larger files stream with
  // backpressure ('drain' via the engine's onWritable)
  async sendFile(filePath: string, options?: SendFileOptions): Promise<void> {
    if (this._tooLate()) return;
    this._answering = true;
    this._begun = heldAtReply(this);

    let streamRef: any = null; // read stream, so the catch can tear it down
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
          this.removeHeader('Content-Type');
          this.status(403).json({ success: false, error: 'Forbidden' });
          return;
        }
        if (located === 'not-found') throw new Error('not served');
        filePath = located;
      }

      const fs = await import('fs');
      const path = await import('path');
      const stats = await fs.promises.stat(filePath);

      const contentType = addCharsetIfNeeded(mimeTypeFor(path.extname(filePath)));
      if (!('content-type' in this.responseHeaders)) {
        this.setHeader('Content-Type', contentType);
      }
      this.setHeader('X-Content-Type-Options', 'nosniff');
      this.setHeader('Last-Modified', stats.mtime.toUTCString());
      // No Cache-Control unless the caller asked for one: how long a file
      // may be cached, and by whom, is the application's to say.
      if (options !== undefined) {
        const cacheControl = fileCacheControl(options);
        if (cacheControl !== undefined) {
          this.setHeader('Cache-Control', cacheControl);
          cacheSet = true;
        }
      }
      described = true;

      if (stats.size <= SENDFILE_BUFFER_LIMIT) {
        const data = await fs.promises.readFile(filePath);
        this.end(data);
        return;
      }

      // Explicit length so the engine skips chunked encoding for the stream.
      // (If the file shrinks mid-stream, the engine detects the short write at
      // end() and forces Connection: close - the client sees truncation, never
      // the next response's bytes as this body.)
      this.setHeader('Content-Length', String(stats.size));
      await new Promise<void>((resolve, reject) => {
        const stream = fs.createReadStream(filePath);
        streamRef = stream;
        let pendingResume: (() => void) | null = null;
        // ONE close listener for the stream's whole lifetime (not one per
        // backpressure pause), and it SETTLES the promise: a client abort
        // while the stream is paused must not leave `await sendFile()`
        // hanging forever.
        const onClose = () => {
          if (pendingResume) this.removeListener('drain', pendingResume);
          stream.destroy();
          resolve();
        };
        this.once('close', onClose);
        const cleanup = () => {
          this.removeListener('close', onClose);
          if (pendingResume) this.removeListener('drain', pendingResume);
        };
        stream.on('data', chunk => {
          if (this._ended) {
            cleanup();
            stream.destroy();
            resolve();
            return;
          }
          if (!this.write(chunk)) {
            stream.pause();
            pendingResume = () => {
              pendingResume = null;
              stream.resume();
            };
            this.once('drain', pendingResume);
          }
        });
        stream.on('end', () => {
          cleanup();
          this.end();
          resolve();
        });
        stream.on('error', (err: Error) => {
          cleanup();
          reject(err);
        });
      });
    } catch {
      // The head may already be on the wire (streaming branch). Terminate the
      // response so the client isn't left waiting on the declared
      // Content-Length, and tear down the read stream; only 404 if nothing was
      // sent yet.
      if (streamRef) streamRef.destroy();
      if (this.headersSent && !this._ended) {
        this.end();
      } else if (!this.headersSent && !this._ended) {
        // The answer is now an error body, not the file: nothing that
        // described the file may stay on it. Content-Disposition from
        // attachment()/download() would have the browser save the error under
        // the file's name, and a cache lifetime set above belongs to the
        // file. A Cache-Control the handler set itself is left alone.
        // The Content-Type goes too (attachment() takes it from the file
        // name): json() keeps one that is set, and this body is JSON.
        clearRepresentationHeaders(this, !(described && cacheSet));
        this.removeHeader('Content-Type');
        this.status(404).json({ success: false, error: 'File not found' });
      }
    }
  }

  attachment(filename?: string) {
    if (this.headersSent) return this;
    if (filename) {
      this.setHeader('Content-Disposition', attachmentDisposition(filename));
      if (!this.getHeader('Content-Type')) {
        const dot = filename.lastIndexOf('.');
        if (dot !== -1) {
          this.setHeader('Content-Type', mimeTypeFor(filename.substring(dot)));
        }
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
      // The display name goes into Content-Disposition and nowhere else: the
      // type a browser is told is the file's own, not the one its download
      // name suggests. A Content-Type the handler set before the call stays.
      const typed = 'content-type' in this.responseHeaders;
      this.attachment(filename || filePath.split('/').pop());
      if (!typed) this.removeHeader('Content-Type');
      await this.sendFile(filePath, options);
    } catch (error) {
      this._logger.error('res.download() failed', 'Download', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!this.headersSent && !this._ended) {
        clearRepresentationHeaders(this);
        this.removeHeader('Content-Type');
        this.status(500).json({ success: false, error: 'Internal server error' });
      }
    }
  }

  format(handlers: Record<string, () => any | Promise<any>>): void {
    const types = Object.keys(handlers).filter(k => k !== 'default');
    const matched = this._moroReq ? this._moroReq.accepts(types) : false;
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

  // ==== Express-compatible response helpers ====

  set(field: string | Record<string, any>, value?: any) {
    if (this.headersSent) return this;
    if (typeof field === 'string') {
      if (value !== undefined) this.setHeader(field, value);
    } else {
      for (const key in field) {
        this.setHeader(key, field[key]);
      }
    }
    return this;
  }

  get(field: string) {
    return this.getHeader(field);
  }

  hasHeader(name: string): boolean {
    return this.getHeader(name) !== undefined;
  }

  setBulkHeaders(headers: Record<string, string | number>) {
    if (this.headersSent) return this;
    for (const key in headers) {
      this.setHeader(key, String(headers[key]));
    }
    return this;
  }

  appendHeader(name: string, value: string | string[]) {
    if (this.headersSent) return this;
    const lower = name.toLowerCase();
    const existing = this.responseHeaders[lower];
    if (existing) {
      const values = Array.isArray(existing) ? existing : [existing as string];
      const incoming = Array.isArray(value) ? value : [value];
      this.responseHeaders[lower] = values.concat(incoming);
    } else {
      this.responseHeaders[lower] = value;
    }
    return this;
  }

  append(field: string, value: string | string[]) {
    return this.appendHeader(field, value);
  }

  type(contentType: string) {
    if (this.headersSent) return this;
    let ct = contentType;
    if (ct.indexOf('/') === -1) {
      const shorthands: Record<string, string> = {
        json: 'application/json; charset=utf-8',
        html: 'text/html; charset=utf-8',
        text: 'text/plain; charset=utf-8',
        txt: 'text/plain; charset=utf-8',
        xml: 'application/xml',
        js: 'application/javascript',
        css: 'text/css; charset=utf-8',
        form: 'application/x-www-form-urlencoded',
      };
      ct = shorthands[ct.toLowerCase()] || `application/${ct}`;
    }
    this.setHeader('Content-Type', ct);
    return this;
  }

  /**
   * HTTP/2 server push. The native engine does not push: RFC 9113 deprecates
   * it and browsers have removed it. To the caller that is a client that
   * turned push off, which is what this reports - null, nothing pushed - so
   * code written against the Node HTTP/2 server's `res.push()` runs
   * unchanged when the engine serves HTTP/2.
   */
  push(_path?: string, _options?: unknown): null {
    return null;
  }

  sendStatus(code: number) {
    if (this.headersSent) return;
    this.statusCode = code;
    // Reason phrase when the code is known, otherwise the code itself
    // (Node behavior) - never a fabricated "OK" for a non-2xx status.
    const statusString = STATUS_STRINGS.get(code);
    const body = statusString ? statusString.slice(String(code).length + 1) : String(code);
    if (this._responseHeaders === undefined && !this._ended) {
      this._impliedContentType = TPL_CONTENT_TYPE[TPL_TEXT_UTF8];
      this._sendTemplated(TPL_TEXT_UTF8, body);
      return;
    }
    this.setHeader('Content-Type', 'text/plain; charset=utf-8');
    this.end(body);
  }

  location(url: string) {
    if (this.headersSent) return this;
    this.setHeader('Location', locationHeaderValue(url));
    return this;
  }

  vary(field: string | string[]) {
    if (this.headersSent) return this;
    const existing = this.responseHeaders['vary'];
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
    this.responseHeaders['vary'] = existingList.join(', ');
    return this;
  }

  links(links: Record<string, string>) {
    if (this.headersSent) return this;
    const parts: string[] = [];
    for (const rel in links) {
      parts.push(`<${links[rel]}>; rel="${rel}"`);
    }
    if (parts.length > 0) {
      const existing = this.responseHeaders['link'];
      this.responseHeaders['link'] = existing
        ? `${existing}, ${parts.join(', ')}`
        : parts.join(', ');
    }
    return this;
  }

  canSetHeaders(): boolean {
    return !this.headersSent;
  }

  getResponseState() {
    return {
      headersSent: this.headersSent,
      statusCode: this.statusCode,
      headers: this.responseHeaders,
      finished: this._ended,
      writable: !this._ended,
    };
  }
}
emitsEvents(EngineResponse);

/**
 * Moro Engine HTTP Server Adapter
 * Bridges @morojs/engine with Moro's HTTP abstractions. Duck-typed to the
 * surface framework.ts/moro.ts use on every HTTP server.
 */
// What start-up leaves behind. An isolate that has just loaded the framework
// and the application holds about as much free heap as live heap (24 MB of
// heap for 14 MB of it live, measured on a clustered worker), and V8 gives
// none of it back while the server is quiet: every worker keeps it for good.
// So once per isolate, a moment after its first server is listening, the
// engine is asked for one memory-reducing collection (engine.trimMemory(),
// @morojs/engine 1.2.3). The heap grows again as load needs it.
//
// Only a small heap is trimmed: the collection is synchronous and its cost
// grows with what is live, so an application that loads hundreds of
// megabytes at start-up would pay a long pause for a saving that is small
// beside its heap (the framework and a forty-route application: 9 to 17 ms).
// It runs a quarter of a second after the first listen(): after the
// start-up that is still running when listen() returns, before a client
// that waited for the port has had time to send much.
// MORO_STARTUP_TRIM=0 turns it off.
const STARTUP_TRIM_DELAY_MS = 250;
const STARTUP_TRIM_MAX_HEAP = 64 * 1024 * 1024;
let startupTrimScheduled = false;

/** @internal Injection points for the unit test. */
// A reply that a request hook has given (MoroEngineServer.handleRequest)
interface ReplyGiven {
  finished: boolean;
  /** What was held then (heldAtReply()) */
  held: Held;
}

export interface StartupTrimDeps {
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void } | unknown;
  heapTotal?: () => number;
  env?: Record<string, string | undefined>;
}

/**
 * Schedule this isolate's one start-up trim. Returns true when it was
 * scheduled by this call.
 * @internal
 */
export function scheduleStartupTrim(
  engine: { trimMemory?: () => void },
  deps: StartupTrimDeps = {}
): boolean {
  if (startupTrimScheduled || typeof engine.trimMemory !== 'function') return false;
  startupTrimScheduled = true;
  if ((deps.env ?? process.env).MORO_STARTUP_TRIM === '0') return false;
  const heapTotal = deps.heapTotal ?? (() => process.memoryUsage().heapTotal);
  const timer = (deps.setTimer ?? setTimeout)(() => {
    try {
      if (heapTotal() <= STARTUP_TRIM_MAX_HEAP) engine.trimMemory?.();
    } catch {
      // Housekeeping: never an error the application sees
    }
  }, STARTUP_TRIM_DELAY_MS);
  (timer as { unref?: () => void } | null)?.unref?.();
  return true;
}

/** @internal */
export function resetStartupTrimForTesting(): void {
  startupTrimScheduled = false;
}

export class MoroEngineServer {
  /** @internal read by EngineRequest/EngineResponse for lazy fetchers */
  _engine: any;
  // Hot-path native functions hoisted off the loader's module Proxy: every
  // property access on the engine module runs its `get` trap (a Set probe +
  // binding load) that V8 cannot inline-cache. Hoisted once here, each
  // per-request native call becomes a plain monomorphic field load. The
  // functions are plain N-API exports with no `this` dependence.
  /** @internal */ _respond!: (
    reqId: number,
    status: number,
    headers: string[] | null,
    body: any
  ) => void;
  /** @internal */ _writeHead!: (reqId: number, status: number, headers: string[] | null) => void;
  /** @internal */ _write!: (reqId: number, chunk: any) => boolean;
  /** @internal */ _end!: (reqId: number, data?: any) => void;
  /** @internal */ _isAborted!: (reqId: number) => boolean;
  /** @internal */ _getQuery!: (reqId: number) => string | undefined;
  /** @internal */ _getHeaders!: (reqId: number) => string[] | undefined;
  /** @internal */ _getHeader!: (reqId: number, name: string) => string | undefined;
  /** @internal */ _getBody!: (reqId: number) => ArrayBuffer | null;
  // Typed body reads (capabilities.bodyText / bodyLent), undefined on an
  // engine without them.
  private _getBodyType?: (reqId: number) => string | null;
  private _getBodyText?: (reqId: number) => string | null;
  private _getBodyLent?: (reqId: number) => ArrayBuffer | null;
  /** @internal */ _getRemoteAddress!: (reqId: number) => string | undefined;
  /** @internal */ _getMethod!: (reqId: number) => string | undefined;
  // The WebSocket natives, hoisted for the same reason: wsSend runs once per
  // frame, and through the loader's Proxy every call paid the `get` trap.
  /** @internal */ _wsSend!: (wsId: number, data: any, isBinary: boolean) => boolean;
  /** @internal */ _wsClose!: (wsId: number, code?: number, reason?: string) => void;
  /** @internal */ _upgradeToWebSocket!: (reqId: number) => number;
  // Engine-side upgrades (engine >= 1.1.15, capabilities.wsAutoUpgrade): a
  // valid handshake is answered inside the engine and onWsOpen fires without
  // the request ever reaching onRequest - no header materialisation, no
  // native round trips, no request/response objects per upgrade. The
  // handshake is read from the socket on first access (wsHandshake). Assigned
  // only when the flag AND every function are present, like the templates.
  private _setWsAutoUpgrade?: (serverId: number, on: boolean) => void;
  private _wsGetHeaders?: (wsId: number) => string[] | undefined;
  private _wsGetQuery?: (wsId: number) => string | undefined;
  private _wsGetRemoteAddress?: (wsId: number) => string | undefined;
  private _wsAutoOn = false;
  // Prepared response templates (engine >= 1.1.6): assigned only when the
  // engine advertises capabilities.responseTemplates AND the functions exist,
  // so a flag/binary mismatch can never put `undefined` into a hot call site.
  /** @internal */ _prepareResponse?: (
    serverId: number,
    status: number,
    headers: string[] | null
  ) => number;
  /** @internal */ _respondPrepared?: (reqId: number, tplId: number, body: any) => void;
  /** @internal */ _respondPreparedEmpty?: (reqId: number, tplId: number) => void;
  /** @internal */ _endWith?: (reqId: number, chunk: any) => void;
  // Replies compressed by the engine itself (engine >= 1.4.1,
  // capabilities.compression): 1 for gzip, 2 for br. They return false, with
  // nothing sent, for a body that would not become smaller.
  /** @internal */ _respondPreparedCompressed?: (
    reqId: number,
    tplId: number,
    body: any,
    encoding: number
  ) => boolean;
  /** @internal */ _respondCompressed?: (
    reqId: number,
    status: number,
    headers: string[] | null,
    body: any,
    encoding: number
  ) => boolean;
  private _templatesOn = false;
  // Engine-answered static routes (engine >= 1.1.6, capabilities.staticRoutes):
  // a fixed reply for one (method, path) that the engine sends without calling
  // into JS. Assigned only when the flag AND the function are present (the
  // same guard as templates). The list is kept because listen() after close()
  // registers a fresh native server that knows nothing of the old one's routes.
  /** @internal */ _setStaticRoute?: (
    serverId: number,
    method: number,
    path: string,
    status: number,
    headersFlat: string[] | null,
    body: any
  ) => void;
  private _staticOn = false;
  private staticRoutes: Array<{
    methodIdx: number;
    path: string;
    status: number;
    headersFlat: string[] | null;
    body: any;
  }> = [];
  // Engine-answered parameter routes (engine >= 1.1.9, capabilities.paramRoutes):
  // one variable path segment between prefix and suffix, echoed as the body,
  // sent without calling into JS. Same guard and same re-apply story as the
  // static routes above.
  /** @internal */ _setParamRoute?: (
    serverId: number,
    method: number,
    prefix: string,
    suffix: string,
    status: number,
    headersFlat: string[] | null
  ) => void;
  private _paramOn = false;
  private paramRoutes: Array<{
    methodIdx: number;
    prefix: string;
    suffix: string;
    status: number;
    headersFlat: string[] | null;
  }> = [];
  // A reply the engine sends by itself passes nothing in JS, so the engine
  // holds the two lists above only while a request would meet nothing there
  // before its handler: no global middleware, no request or response hook.
  // Once either exists the routes are taken back from the engine and their
  // requests are dispatched like any other, through the chain to the route's
  // JS handler (see _syncNativeRoutes). False while they are taken back.
  private _nativeRoutesLive = true;
  // Batched pipelined dispatch (engine >= 1.1.6, capabilities.batchDispatch):
  // the engine parses complete pipelined requests ahead and delivers them in
  // one onRequestBatch(count) call; the descriptors/control/paths buffers are
  // the engine's (getBatchBuffers), fetched once per native server.
  private _batchDesc: Uint32Array | undefined = undefined;
  private _batchCtl: Uint32Array | undefined = undefined;
  private _batchPaths: string[] | undefined = undefined;
  private _batchOn = false;
  private _getBatchBuffers?: (serverId: number) => {
    descriptors: Uint32Array;
    control: Uint32Array;
    paths: string[];
  };
  private _getPath?: (reqId: number) => string;
  // (kind -> status -> template id), prepared on first use, per engine server
  private _tpl: Array<Map<number, number>> = Array.from({ length: TPL_KINDS }, () => new Map());
  /** @internal read by EngineRequest#protocol/socket.encrypted - true when the
   *  engine is terminating TLS for this server (engine >= 1.1.6 + ssl passed) */
  isSsl = false;

  private serverId: number;
  private globalMiddleware: Middleware[] = [];
  private logger = createFrameworkLogger('EngineHttpServer');
  private hookManager: any;
  private requestCounter = 0;
  private requestTrackingEnabled = true; // Generate request IDs (read lazily by EngineRequest)
  /** @internal read by the request getters: server.trustProxy, compiled (undefined = not set) */
  proxyTrust: ProxyTrust | undefined = undefined;
  private isListening = false;
  private trackingEnds = (): void => {};
  private port?: number;
  private host?: string;
  // In-flight responses by reqId so onAborted/onWritable reach the wrappers;
  // entries are dropped on terminal writes (_complete) and aborts. Not a
  // Map of responses: see InflightRegistry for what that cost.
  private inflight = new InflightRegistry<EngineResponse>();
  // Small stable handle exposed via getServer()/getApp() (observability only)
  private handle: any;
  // Set by the engine WebSocket adapter when WS support is enabled; when
  // present, upgrade requests are routed to the engine's native WS path.
  // onOpen receives the handshake request's remote address and headers -
  // captured before the upgrade invalidates the reqId - so IP-based WS
  // rate limiting and header/token connection auth see real values.
  private _wsBridge?: {
    onOpen(
      wsId: number,
      path: string,
      info?: { ip: string; flat?: string[] | undefined; query?: string }
    ): void;
    onMessage(wsId: number, data: any, isBinary: boolean): void;
    onClose(wsId: number, code: number): void;
    verifyUpgrade?: WsVerifyUpgrade;
  };
  // Handshake info for the upgrade currently in flight: set just before
  // upgradeToWebSocket() (which fires onWsOpen synchronously), consumed there.
  private _pendingWsInfo?: { ip: string; flat: string[] | undefined; query: string } | undefined;
  // Upgrade requests waiting for an asynchronous verifyUpgrade verdict. An
  // entry leaves when the verdict arrives or when the client goes away first
  // (onAborted), after which the request id is no longer this request's.
  private _upgradesPending?: Set<number>;
  // The request being handed back to onRequest after its verdict let it
  // through and the engine found the handshake invalid: not probed again.
  private _upgradeRedispatch = -1;

  // gRPC calls of this listener (enableGrpc). The engine tells them from other
  // requests by itself, on HTTP/2 and HTTP/3 only, and hands them over with a
  // method index of their own.
  private _grpc?: EngineGrpcBridge;

  // Body size limits (bytes) - configured from server.bodySizeLimit/maxUploadSize
  private maxBodySize: number = 10 * 1024 * 1024;
  private maxUploadSize: number = 100 * 1024 * 1024;
  private reusePort = false;
  /**
   * WebSocket permessage-deflate is in force: websocket.compression was set
   * and the engine advertises capabilities.wsDeflate. It is an option of the
   * engine's serve(), so it is decided when the server is created.
   */
  readonly wsCompression: boolean = false;
  private _capabilities?: EngineCapabilities;
  private _limits?: HttpRuntimeLimits;
  // The start-up line about the idle timeout default was written (once per
  // server, not again when listen() registers a fresh native server)
  private _idleDefaultNoted = false;
  private _ssl?: Record<string, any>;
  private _http2Settings?: Http2ServerOptions;
  private _http3?: true | Http3Config;
  // It was handed to the engine
  private _http3On = false;
  private multipartLimits?: MultipartLimits;
  // server.limits.form.maxFields: the fields one urlencoded body may have
  private maxFormFields = DEFAULT_MAX_FORM_FIELDS;
  /** @internal read by EngineResponse for buffered-response compression */
  _compression: CompressionSettings = {
    enabled: false,
    threshold: 1024,
    level: 6,
    maxInlineBytes: DEFAULT_MAX_INLINE_BYTES,
    encodings: ['br', 'gzip', 'deflate'],
  };
  // Set by close(); listen() then registers a fresh native server, because the
  // old serverId's uv handles are torn down and must never be reused.
  private closed = false;

  // See _armMicrotaskDrain.
  private _drainArmed = false;

  // Direct router dispatch (set from Moro.listen via setRouterHandler)
  private routerHandler?: (req: HttpRequest, res: HttpResponse) => boolean | Promise<boolean>;

  // The router of the app this server belongs to (set by the framework when
  // it creates the server). Dispatch goes through routerHandler; this is for
  // code inside a request that needs the app's own router or configuration
  // and reaches the server through the request. Declared only: the property
  // exists once the framework sets it, and no other field moves for it.
  declare router?: import('../routing/unified-router.js').UnifiedRouter;

  // Global error handler (Moro.setErrorHandler) - shapes errors thrown from
  // global middleware, hooks and body parsing (parity with MoroHttpServer)
  private errorHandler?: (err: any, req: HttpRequest, res: HttpResponse) => any | Promise<any>;

  // Direct route table (parity with MoroHttpServer): routes registered via
  // get/post/... - the framework's registerDirectRoutes() calls these. They
  // live here, independent of the UnifiedRouter singleton, so app.post()-style
  // routes keep working even if the unified router is reset (as the test
  // harness does between cases). Checked before the unified router in dispatch.
  private directRoutes: Array<{
    method: string;
    /** A path without parameters: answered for exactly this text, and no pattern */
    literal: string | undefined;
    pattern: RegExp | undefined;
    paramNames: string[];
    handlers: Array<Middleware | HttpHandler>;
    /** The path ends in optional parameters: one the request left out has no key */
    optional?: boolean;
  }> = [];

  constructor(
    options: {
      /** Normalized SSL config projected for the engine (both shapes). */
      ssl?: Record<string, any> | null;
      /** Engine feature flags (from loadNativeEngine) - gates the ssl/http2/
       *  limit options so we never pass a key an older engine won't parse. */
      capabilities?: EngineCapabilities;
      /** Flattened runtime limits (bytes/ms) from the framework. */
      limits?: HttpRuntimeLimits;
      /** HTTP/2 settings when serving ALPN h2 natively (engine caps.http2). */
      http2Settings?: Http2ServerOptions;
      /** HTTP/3 beside the TLS listener (engine caps.http3). */
      http3?: boolean | Http3Config;
      maxBodySize?: number;
      maxUploadSize?: number;
      /** Preloaded native engine module (from loadNativeEngine) - avoids a
       * second resolution and keeps load failures at the framework's
       * synchronous preflight instead of surfacing at listen() */
      engineModule?: any;
      /** Bind with SO_REUSEPORT so cluster workers can share the port
       * (POSIX only; the framework gates Windows clustering to Node) */
      reusePort?: boolean;
      /** server.lendBodies: unparsed (binary) bodies are views over the
       *  engine's bytes, valid until the response is sent. */
      lendBodies?: boolean;
      /** websocket.compression: have the engine negotiate permessage-deflate
       *  with the WebSocket clients that offer it (engine caps.wsDeflate). */
      wsCompression?: boolean;
    } = {}
  ) {
    if (options.maxBodySize) this.maxBodySize = options.maxBodySize;
    if (options.maxUploadSize) this.maxUploadSize = options.maxUploadSize;
    this.reusePort = options.reusePort === true;
    if (options.capabilities) this._capabilities = options.capabilities;
    this.wsCompression = options.wsCompression === true && this._capabilities?.wsDeflate === true;
    if (options.limits) this._limits = options.limits;
    if (options.ssl) this._ssl = options.ssl;
    if (options.http2Settings) this._http2Settings = options.http2Settings;
    if (options.http3) this._http3 = options.http3;
    if (options.limits?.multipart) this.multipartLimits = options.limits.multipart;
    if (options.limits?.form?.maxFields !== undefined) {
      this.maxFormFields = options.limits.form.maxFields;
    }

    // The framework preloads the engine synchronously (loadNativeEngine) and
    // injects it; loading here directly covers standalone construction.
    const engineModule = options.engineModule ?? loadNativeEngine()?.module;
    if (!engineModule) {
      throw new Error(
        'No native HTTP engine available: ' +
          (getNativeEngineLoadErrors().join('; ') || 'not installed')
      );
    }
    const surface = engineModule.default || engineModule;
    if (typeof surface.serve !== 'function' || typeof surface.respond !== 'function') {
      throw new Error('Engine module does not provide the @morojs/engine API (serve/respond)');
    }
    this._engine = surface;
    this._respond = surface.respond;
    this._writeHead = surface.writeHead;
    this._write = surface.write;
    this._end = surface.end;
    this._isAborted = surface.isAborted;
    this._getQuery = surface.getQuery;
    this._getHeaders = surface.getHeaders;
    this._getHeader = surface.getHeader;
    this._getBody = surface.getBody;
    this._getRemoteAddress = surface.getRemoteAddress;
    this._getMethod = surface.getMethod;
    this._wsSend = surface.wsSend;
    this._wsClose = surface.wsClose;
    this._upgradeToWebSocket = surface.upgradeToWebSocket;
    askEngine(surface.asyncContext); // (from 1.4.4 on)
    if (
      this._capabilities?.responseTemplates === true &&
      typeof surface.prepareResponse === 'function' &&
      typeof surface.respondPrepared === 'function' &&
      typeof surface.respondPreparedEmpty === 'function' &&
      typeof surface.endWith === 'function'
    ) {
      this._prepareResponse = surface.prepareResponse;
      this._respondPrepared = surface.respondPrepared;
      this._respondPreparedEmpty = surface.respondPreparedEmpty;
      this._endWith = surface.endWith;
      this._templatesOn = true;
    }
    if (
      this._capabilities?.compression === true &&
      typeof surface.respondCompressed === 'function' &&
      typeof surface.respondPreparedCompressed === 'function'
    ) {
      this._respondCompressed = surface.respondCompressed;
      if (this._templatesOn) this._respondPreparedCompressed = surface.respondPreparedCompressed;
    }
    // Both need the matching clear function as well: a route the engine
    // could not be asked to give back is never handed to it.
    if (
      this._capabilities?.staticRoutes === true &&
      typeof surface.setStaticRoute === 'function' &&
      typeof surface.clearStaticRoutes === 'function'
    ) {
      this._setStaticRoute = surface.setStaticRoute;
      this._staticOn = true;
    }
    if (
      this._capabilities?.paramRoutes === true &&
      typeof surface.setParamRoute === 'function' &&
      typeof surface.clearParamRoutes === 'function'
    ) {
      this._setParamRoute = surface.setParamRoute;
      this._paramOn = true;
    }
    const wsAutoUpgradeAvailable =
      this._capabilities?.wsAutoUpgrade === true &&
      typeof surface.setWsAutoUpgrade === 'function' &&
      typeof surface.wsGetHeaders === 'function' &&
      typeof surface.wsGetQuery === 'function' &&
      typeof surface.wsGetRemoteAddress === 'function';
    if (wsAutoUpgradeAvailable) {
      this._wsGetHeaders = surface.wsGetHeaders;
      this._wsGetQuery = surface.wsGetQuery;
      this._wsGetRemoteAddress = surface.wsGetRemoteAddress;
    }
    if (
      this._capabilities?.bodyText === true &&
      typeof surface.getBodyType === 'function' &&
      typeof surface.getBodyText === 'function'
    ) {
      this._getBodyType = surface.getBodyType;
      this._getBodyText = surface.getBodyText;
    }
    if (
      options.lendBodies === true &&
      this._getBodyType !== undefined &&
      this._capabilities?.bodyLent === true &&
      typeof surface.getBodyLent === 'function'
    ) {
      this._getBodyLent = surface.getBodyLent;
    }
    if (
      this._capabilities?.batchDispatch === true &&
      typeof surface.getBatchBuffers === 'function' &&
      typeof surface.getPath === 'function'
    ) {
      this._getBatchBuffers = surface.getBatchBuffers;
      this._getPath = surface.getPath;
      this._batchOn = true;
    }
    // Engine-side upgrades are turned on (enableWebSocket) only when batched
    // dispatch is off, or the engine says the pair is safe
    // (capabilities.wsAutoUpgradeBatch): engines 1.1.15 to 1.1.21 upgrade a
    // handshake that arrives pipelined behind another request from inside
    // that request's response call, and abort the process. Otherwise the
    // upgrade stays with onRequest, the path every engine before 1.1.15
    // uses, which is sound under batched dispatch.
    if (
      wsAutoUpgradeAvailable &&
      (!this._batchOn || this._capabilities?.wsAutoUpgradeBatch === true)
    ) {
      this._setWsAutoUpgrade = surface.setWsAutoUpgrade;
    }

    // TLS: pass it through when the engine supports it; otherwise keep the
    // (now capability-gated) warning so a proxy/node fallback is clear.
    if (this._ssl && this._capabilities?.tls) {
      this.isSsl = true; // req.secure/protocol now report https
    } else if (this._ssl && !this._capabilities?.tls) {
      this.logger.warn(
        'This @morojs/engine build does not terminate TLS - terminate at a ' +
          "proxy, upgrade the engine, or set engine: 'node' for in-process HTTPS",
        'Init'
      );
    }

    // Register callbacks now - the engine opens sockets only at listen().
    this.serverId = this.registerWithEngine();

    // Framework observability handle exposed via getServer()/getApp(). It
    // mimics enough of a net.Server that code reaching for the raw server
    // (e.g. `app.core.httpServer.getServer().close(cb)`) works on the engine
    // path too - address() is null until listening, and close(cb) forwards to
    // the adapter's shutdown so callers never hang waiting on a missing method.
    this.handle = Object.defineProperties(
      {
        engine: '@morojs/engine',
        address: () =>
          this.isListening
            ? {
                address: this.host || '::',
                family: (this.host || '::').includes(':') ? 'IPv6' : 'IPv4',
                port: this.port || 0,
              }
            : null,
        close: (cb?: (err?: Error) => void) => {
          this.close(cb);
          return this.handle;
        },
      },
      {
        serverId: { get: () => this.serverId, enumerable: true },
        listening: { get: () => this.isListening, enumerable: true },
      }
    );

    this.logger.info('Moro engine HTTP server created', 'Init');
  }

  /** @internal terminal write/abort cleanup - drops the reqId mapping */
  _complete(reqId: number): void {
    this.inflight.delete(reqId);
  }

  /** @internal Template id for one of the framework's fixed header sets
   *  (TPL_*) at a status, materialised in the engine on first use; -1 when
   *  the engine has no templates (callers then respond() with the same
   *  headers) or the engine's per-server store is full. */
  _template(kind: number, status: number): number {
    const prep = this._prepareResponse;
    if (!this._templatesOn || prep === undefined) return -1;
    let m = this._tpl[kind];
    if (m === undefined) {
      m = new Map();
      this._tpl[kind] = m;
    }
    let id = m.get(status);
    if (id === undefined) {
      try {
        id = prep(this.serverId, status, TPL_HEADERS[kind] as string[] | null);
      } catch {
        id = -1; // store full (4096/server) - a caller bug elsewhere; respond() still works
      }
      m.set(status, id);
    }
    return id;
  }

  // Template ids belong to one native server: forget them whenever that
  // server is replaced (close() then listen() registers a fresh one).
  private _resetTemplates(): void {
    for (const m of this._tpl) m.clear();
  }

  /** Whether this engine build answers static routes itself. */
  get staticRoutesEnabled(): boolean {
    return this._staticOn;
  }

  /**
   * Register a fixed reply for one (method, path) that the engine serves
   * without calling into JS: no routing and no header building per request.
   * The bytes on the wire are those of respond(status, headers, body).
   * Returns false when this engine cannot take it (no capability, or a
   * method the engine does not index), so the caller keeps its JS handler as
   * the answer. Registering the same (method, path) again replaces the
   * earlier reply.
   *
   * The engine answers only while this server has no global middleware and
   * no request or response hook, whenever those are registered: with either
   * in place the request is dispatched like any other, so the middleware and
   * hooks run and the route's JS handler sends the reply.
   */
  setStaticRoute(
    method: string,
    path: string,
    status = 200,
    headers?: Record<string, string | number | string[]> | string[] | null,
    body?: string | Buffer | Uint8Array | ArrayBuffer | null
  ): boolean {
    const fn = this._setStaticRoute;
    if (!this._staticOn || fn === undefined) return false;
    // The engine sends the stored bytes as they are; with compression on, the
    // JS handler would negotiate an encoding, so the two replies would differ.
    if (this._compression.enabled) return false;
    const methodIdx = (METHODS as readonly string[]).indexOf(method.toUpperCase());
    if (methodIdx < 0 || methodIdx >= STATIC_ROUTE_METHODS) return false;
    const headersFlat = flattenHeaders(headers);
    const fixedBody = body === undefined ? null : body;
    const entry = { methodIdx, path, status, headersFlat, body: fixedBody };
    this._syncNativeRoutes();
    const at = this.staticRoutes.findIndex(r => r.methodIdx === methodIdx && r.path === path);
    if (at === -1) this.staticRoutes.push(entry);
    else this.staticRoutes[at] = entry;
    if (this._nativeRoutesLive) fn(this.serverId, methodIdx, path, status, headersFlat, fixedBody);
    return true;
  }

  /** Drop every engine-answered static route; the JS routes are untouched. */
  clearStaticRoutes(): void {
    this.staticRoutes.length = 0;
    if (this._staticOn && typeof this._engine.clearStaticRoutes === 'function') {
      this._engine.clearStaticRoutes(this.serverId);
    }
  }

  // Whether a request meets anything in JS before its route: the same
  // conditions onRequest reads per request, asked here only when one of them
  // may have changed.
  private _chainInFront(): boolean {
    if (this.globalMiddleware.length > 0) return true;
    const hookManager = this.hookManager;
    return !!(
      hookManager &&
      (hookManager.hasHooks === undefined ||
        hookManager.hasHooks('request') ||
        hookManager.hasHooks('response'))
    );
  }

  // Bring what the engine holds in line with _chainInFront(): every static
  // and parameter route while nothing is in front, none otherwise. Called
  // when middleware is added (use), when hooks change (setHookManager and the
  // manager's change notice), when a route is registered and from listen();
  // never per request. The engine applies a route-table change from the next
  // request on.
  private _syncNativeRoutes(): void {
    const live = !this._chainInFront();
    if (live === this._nativeRoutesLive) return;
    this._nativeRoutesLive = live;
    if (live) {
      this._applyNativeRoutes();
      return;
    }
    if (this._staticOn && this.staticRoutes.length > 0) {
      this._engine.clearStaticRoutes(this.serverId);
    }
    if (this._paramOn && this.paramRoutes.length > 0) {
      this._engine.clearParamRoutes(this.serverId);
    }
  }

  // Give the native server every static and parameter route on record: when
  // they become live again, and for the fresh native server that listen()
  // registers after close().
  private _applyNativeRoutes(): void {
    const fn = this._setStaticRoute;
    if (fn !== undefined) {
      for (const r of this.staticRoutes) {
        fn(this.serverId, r.methodIdx, r.path, r.status, r.headersFlat, r.body);
      }
    }
    const pfn = this._setParamRoute;
    if (pfn !== undefined) {
      for (const r of this.paramRoutes) {
        pfn(this.serverId, r.methodIdx, r.prefix, r.suffix, r.status, r.headersFlat);
      }
    }
  }

  /** Whether this engine build answers parameter routes itself. */
  get paramRoutesEnabled(): boolean {
    return this._paramOn;
  }

  /**
   * Register a route with one variable path segment, between `prefix` and
   * `suffix`, that the engine answers itself with that segment as the body:
   * "/user/" + "" for `/user/:id`. The segment goes out undecoded, as it is
   * on the wire. Returns false when this engine cannot take it (no
   * capability, compression on, or an unindexed method), so the caller keeps
   * its JS handler. Registering the same (method, prefix, suffix) again
   * replaces the earlier reply. As with setStaticRoute, the engine answers
   * only while this server has no global middleware and no request or
   * response hook; otherwise the route's JS handler does, behind them.
   */
  setParamRoute(
    method: string,
    prefix: string,
    suffix: string,
    status = 200,
    headers?: Record<string, string | number | string[]> | string[] | null
  ): boolean {
    const fn = this._setParamRoute;
    if (!this._paramOn || fn === undefined) return false;
    if (this._compression.enabled) return false;
    const methodIdx = (METHODS as readonly string[]).indexOf(method.toUpperCase());
    if (methodIdx < 0 || methodIdx >= STATIC_ROUTE_METHODS) return false;
    const headersFlat = flattenHeaders(headers);
    const entry = { methodIdx, prefix, suffix, status, headersFlat };
    this._syncNativeRoutes();
    const at = this.paramRoutes.findIndex(
      r => r.methodIdx === methodIdx && r.prefix === prefix && r.suffix === suffix
    );
    if (at === -1) this.paramRoutes.push(entry);
    else this.paramRoutes[at] = entry;
    if (this._nativeRoutesLive) fn(this.serverId, methodIdx, prefix, suffix, status, headersFlat);
    return true;
  }

  /** Drop every engine-answered parameter route; the JS routes are untouched. */
  clearParamRoutes(): void {
    this.paramRoutes.length = 0;
    if (this._paramOn && typeof this._engine.clearParamRoutes === 'function') {
      this._engine.clearParamRoutes(this.serverId);
    }
  }

  /**
   * Serve gRPC on this listener, beside HTTP: `bridge` is given every call. Has
   * to come before listen(). HTTP/2 is turned on for it, with the defaults
   * where the application has not set it up: gRPC is spoken over nothing older.
   *
   * What a native server takes is settled when it is made, which was when this
   * object was: the one there is, which has served nothing yet, is given up for
   * another.
   */
  enableGrpc(bridge: EngineGrpcBridge): void {
    if (this.isListening) throw new Error('enableGrpc: the server is already listening');
    if (this._capabilities?.grpc !== true) {
      throw new Error('enableGrpc: this version of @morojs/engine has no gRPC (engine >= 1.4.2)');
    }
    this._grpc = bridge;
    this._http2Settings ??= {};
    if (!this.closed) {
      this._engine.close(this.serverId);
      this.closed = true;
    }
  }
  /** Whether HTTP/2 is served beside HTTP/1.1. */
  get servesHttp2(): boolean {
    return this._http2Settings !== undefined && this._capabilities?.http2 === true;
  }
  /** Whether enableGrpc() can be used: the engine that is loaded has gRPC. */
  get canServeGrpc(): boolean {
    return this._capabilities?.grpc === true;
  }

  // Register callbacks + limits with the native engine, returning the new
  // serverId. Called from the constructor and again by listen() after a
  // close() (the old native server is gone; a restart needs a fresh one).
  // The engine buffers bodies natively and 413s over its limit; it cannot
  // see content types, so it gets the larger upload limit and parseBody
  // enforces the tighter non-multipart limit (mirrors the other servers).
  //
  // Every option beyond maxBodySize/reusePort is gated on engine capabilities
  // so this never hands a key an older engine build cannot parse (an unknown
  // option would just be ignored, but gating keeps the intent explicit).
  private registerWithEngine(): number {
    const caps = this._capabilities;
    const limits = this._limits;
    const t = limits?.timeouts ?? {};
    const serveOptions: Record<string, any> = {
      maxBodySize: Math.max(this.maxBodySize, this.maxUploadSize),
      reusePort: this.reusePort,
    };
    // Timeouts + connection cap: understood since the engine's first release.
    // The engine reads 0 as "disabled", so 0 is only ever passed when the
    // configuration says 0. An app's limits arrive with the request timeout
    // resolved (server.timeouts.request, 5 minutes by default) and the idle
    // timeout as configured: unset means the framework default, set once here
    // at listen time. Without limits (this class constructed directly) the
    // engine's own defaults apply.
    // The default is for an engine whose idle sweep leaves a connection with
    // a response still to deliver alone (capabilities.idleSparesDrainingResponse).
    // One without it closes a slow reader in the middle of a response that
    // was written in one piece, so there an unset idle timeout stays off,
    // and only a configured one is handed over, as given.
    let idle = t.idle;
    if (idle === undefined && limits) {
      if (caps?.idleSparesDrainingResponse === true) {
        idle = DEFAULT_IDLE_TIMEOUT_MS;
      } else {
        idle = 0;
        if (!this._idleDefaultNoted) {
          this._idleDefaultNoted = true;
          this.logger.info(
            `server.timeouts.idle is not set, and the ${DEFAULT_IDLE_TIMEOUT_MS / 1000} s default is not applied ` +
              'on this version of @morojs/engine: its idle timeout also closes a connection that is still ' +
              'receiving a response. No idle timeout is in force; set server.timeouts.idle (ms) to apply one.',
            'Init'
          );
        }
      }
    }
    if (idle !== undefined) serveOptions.idleTimeoutMs = idle;
    if (t.request !== undefined) serveOptions.requestTimeoutMs = t.request;
    if (limits?.maxConnections && limits.maxConnections > 0) {
      serveOptions.maxConnections = limits.maxConnections;
    }
    if (limits?.maxPendingBytes !== undefined) {
      serveOptions.maxPendingBytes = limits.maxPendingBytes;
    }
    // Full limit surface (engine >= 1.1.0).
    if (caps?.limits) {
      if (limits?.maxHeaderSize !== undefined) serveOptions.maxHeadSize = limits.maxHeaderSize;
      if (limits?.maxHeaders !== undefined) serveOptions.maxHeaders = limits.maxHeaders;
      if (limits?.wsMaxMessageSize !== undefined)
        serveOptions.wsMaxMessageSize = limits.wsMaxMessageSize;
      if (limits?.wsBackpressureLimit !== undefined)
        serveOptions.wsBackpressureLimit = limits.wsBackpressureLimit;
      if (limits?.writeHighWaterMark !== undefined)
        serveOptions.writeHighWaterMark = limits.writeHighWaterMark;
      if (limits?.backlog !== undefined) serveOptions.backlog = limits.backlog;
    }
    // server.limits.responseBackpressureLimit: the bytes one connection may
    // have queued and not yet sent before the engine closes it. Handed over
    // only when configured; the engine's own default is no limit.
    if (caps?.responseLimits && limits?.responseBackpressureLimit !== undefined) {
      serveOptions.responseBackpressureLimit = limits.responseBackpressureLimit;
    }
    // server.limits.allowNonAsciiTarget: handed over only when set. An
    // engine before 1.2.2 does not read it and takes such targets anyway.
    if (limits?.allowNonAsciiTarget !== undefined) {
      serveOptions.allowNonAsciiTarget = limits.allowNonAsciiTarget;
    }
    // server.limits.memoryBudget: the bytes the process may hold in buffers
    // for its peers, across all connections. Handed over only when set, and
    // only to an engine that keeps such a budget (capabilities.bufferBudget):
    // a size in bytes, or Infinity for `false` (no budget). Left out, the
    // engine sets its own, an eighth of the memory the process may use.
    if (caps?.bufferBudget && limits?.memoryBudget !== undefined) {
      serveOptions.memoryBudget = limits.memoryBudget === false ? Infinity : limits.memoryBudget;
    }
    // TLS: gated on the engine's own capability flag (caps.tls), not a version
    // number, so a mismatched engine build is never handed an ssl option it
    // can't parse.
    if (caps?.tls && this._ssl) {
      serveOptions.ssl = this._ssl;
    }
    // HTTP/2: likewise gated on caps.http2.
    if (caps?.http2 && this._http2Settings) {
      serveOptions.http2 = {
        ...(this._http2Settings.settings ?? {}),
      };
    }
    // gRPC (enableGrpc), with what it adds to the HTTP/2 settings: signs of
    // life, how long a connection may last.
    if (this._grpc) {
      serveOptions.grpc = { maxMessageSize: this._grpc.maxMessageSize };
      serveOptions.http2 = { ...this._grpc.http2, ...serveOptions.http2 };
    }
    // HTTP/3: only an engine that has it is given the option, and only with
    // TLS (one without either refuses to start: it was asked for by name).
    if (caps?.http3 && caps.tls && this._ssl && this._http3) {
      serveOptions.http3 = this._http3;
      this._http3On = true;
    }
    // websocket.compression: the engine negotiates permessage-deflate with a
    // client that offers it, at either upgrade (its own, or the one asked for
    // in onRequest), and with no other client.
    // sharedCompressor: what the server sends is compressed by one stream of
    // its own, message by message, where the engine's default keeps a
    // compressor per connection, allocated at the handshake (measured: about
    // 230 KB a connection against about 14 KB).
    // An inflated message is capped by the engine at maxDecompressedSize,
    // which it takes from wsMaxMessageSize when left out, so a configured
    // message limit is handed over as both and compression cannot carry a
    // message past it.
    if (this.wsCompression) {
      serveOptions.wsDeflate = {
        sharedCompressor: true,
        ...(limits?.wsMaxMessageSize !== undefined
          ? { maxDecompressedSize: limits.wsMaxMessageSize }
          : {}),
      };
    }
    const callbacks: Record<string, any> = {
      onRequest: (reqId: number, methodIdx: number, path: string) =>
        this.dispatchOne(reqId, methodIdx, path),
      onAborted: (reqId: number) => this.onAborted(reqId),
      onWritable: (reqId: number) => this.onWritable(reqId),
      onWsOpen: (wsId: number, path: string) =>
        this._wsBridge?.onOpen(wsId, path, this._pendingWsInfo),
      onWsMessage: (wsId: number, data: any, isBinary: boolean) =>
        this._wsBridge?.onMessage(wsId, data, isBinary),
      onWsClose: (wsId: number, code: number) => this._wsBridge?.onClose(wsId, code),
    };
    if (this._batchOn) callbacks.onRequestBatch = (count: number) => this.onRequestBatch(count);
    const grpc = this._grpc;
    if (grpc) callbacks.onReadable = (reqId: number) => grpc.onReadable(reqId);
    const serverId: number = this._engine.serve(callbacks, serveOptions);
    grpc?.attach(serverId, this.isSsl || Boolean(serveOptions.ssl));
    if (this._batchOn && this._getBatchBuffers) {
      const b = this._getBatchBuffers(serverId);
      this._batchDesc = b.descriptors;
      this._batchCtl = b.control;
      this._batchPaths = b.paths;
    }
    return serverId;
  }

  // Batched pipelined dispatch: `count` requests are ready, described three
  // Uint32 per slot (reqId, methodIdx, pathIdx). Dispatch in order; after
  // each, the control cell says which slot the engine has activated (the next
  // one only if this handler completed synchronously) - continue there, or
  // stop when it still points at the slot just dispatched (async handler;
  // the engine re-delivers the rest once that response completes).
  private onRequestBatch(count: number): number {
    const d = this._batchDesc;
    const ctl = this._batchCtl;
    const paths = this._batchPaths;
    const getPath = this._getPath;
    if (d === undefined || ctl === undefined || paths === undefined || getPath === undefined)
      return 0;
    // Those that come together are still each a request of its own to an
    // AsyncLocalStorage: what one of them is given with enterWith(), its user say, is
    // not there for the next. (One that comes alone has the context of the engine's
    // callback for itself.)
    const apart = count === 1 ? undefined : new Apart();
    let i = 0;
    for (;;) {
      const reqId = d[3 * i] as number;
      const methodIdx = d[3 * i + 1] as number;
      const pi = d[3 * i + 2] as number;
      const path = pi === 0xffffffff ? getPath(reqId) : (paths[pi] as string);
      const own = apart?.next();
      if (own === undefined) this.dispatchOne(reqId, methodIdx, path);
      else own.runInAsyncScope(this.dispatchOne, this, reqId, methodIdx, path);
      const next = ctl[0] as number;
      if (next === i) return i + 1;
      if (next >= count) return count;
      i = next;
    }
  }

  // One request from the engine (single dispatch or a batch slot).
  private dispatchOne(reqId: number, methodIdx: number, path: string): void {
    try {
      this.onRequest(reqId, methodIdx, path);
    } catch (err) {
      // A synchronous throw out of dispatch must not stall the pipelined
      // requests behind this one: answer 500 here (the async paths have
      // their own error boundary inside handleRequest).
      this.logger.error(
        `Unhandled error dispatching ${path}: ${(err as Error)?.message ?? err}`,
        'Request'
      );
      try {
        this._respond(
          reqId,
          500,
          ['content-type', 'application/json'],
          '{"error":"Internal Server Error"}'
        );
      } catch {
        // already answered or gone
      }
    }
  }

  // ---- WebSocket bridge (used by EngineWebSocketAdapter) ----

  /**
   * Register the engine WebSocket bridge; upgrade requests then route natively.
   *
   * A bridge with `verifyUpgrade` decides each handshake before it is
   * answered: the function gets the upgrade request and returns nothing to
   * let it through, or the HTTP status to refuse it with (or a promise of
   * either). The upgrade then stays in onRequest, where the request can
   * still be answered as plain HTTP.
   */
  enableWebSocket(bridge: {
    onOpen(wsId: number, path: string): void;
    onMessage(wsId: number, data: any, isBinary: boolean): void;
    onClose(wsId: number, code: number): void;
    verifyUpgrade?: WsVerifyUpgrade;
  }): void {
    this._wsBridge = bridge;
    // With the capability the engine answers valid handshakes itself; the
    // onRequest branch below stays for an invalid one (surfaced as a plain
    // request, answered 400 by the router) and for older engines. Not with
    // verifyUpgrade: a handshake the engine answered can no longer be refused.
    if (this._setWsAutoUpgrade && bridge.verifyUpgrade === undefined) {
      this._setWsAutoUpgrade(this.serverId, true);
      this._wsAutoOn = true;
    }
  }

  // The bridge's verdict on an upgrade request. True when the request is
  // finished with here: refused, or parked until an asynchronous verdict.
  private verifyUpgradeRequest(
    verify: WsVerifyUpgrade,
    reqId: number,
    methodIdx: number,
    path: string,
    info: { ip: string; flat: string[] | undefined; query: string }
  ): boolean {
    let verdict: number | undefined | Promise<number | undefined>;
    try {
      verdict = verify({
        ip: info.ip,
        flat: info.flat,
        query: info.query,
        path,
        method: (methodIdx === 7
          ? (this._getMethod(reqId) || 'OTHER').toUpperCase()
          : METHODS[methodIdx]) as string,
        secure: this.isSsl,
      });
    } catch {
      verdict = 500;
    }
    if (verdict !== null && typeof verdict === 'object' && typeof verdict.then === 'function') {
      const pending = (this._upgradesPending ??= new Set<number>());
      pending.add(reqId);
      verdict.then(
        status => this.settleUpgrade(reqId, methodIdx, path, info, status),
        () => this.settleUpgrade(reqId, methodIdx, path, info, 500)
      );
      return true;
    }
    if (verdict) {
      this.refuseUpgrade(reqId, verdict as number);
      return true;
    }
    return false;
  }

  // An asynchronous verdict arrived: refuse, or upgrade as onRequest would
  // have done on the spot.
  private settleUpgrade(
    reqId: number,
    methodIdx: number,
    path: string,
    info: { ip: string; flat: string[] | undefined; query: string },
    status: number | undefined
  ): void {
    // The client went away while the check ran: nothing to answer.
    if (!this._upgradesPending?.delete(reqId)) return;
    if (status) {
      this.refuseUpgrade(reqId, status);
      return;
    }
    this._pendingWsInfo = info;
    const wsId = this._upgradeToWebSocket(reqId);
    this._pendingWsInfo = undefined;
    if (wsId !== -1) return;
    // Not a valid handshake: a plain request, as when it is found out at once.
    this._upgradeRedispatch = reqId;
    try {
      this.dispatchOne(reqId, methodIdx, path);
    } finally {
      this._upgradeRedispatch = -1;
    }
  }

  // A refused handshake is an ordinary HTTP response; the connection never
  // becomes a WebSocket.
  private refuseUpgrade(reqId: number, status: number): void {
    const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403;
    const error = code === 403 ? 'Forbidden' : code === 401 ? 'Unauthorized' : 'Upgrade refused';
    try {
      this._respond(
        reqId,
        code,
        ['content-type', 'application/json'],
        `{"success":false,"error":"${error}"}`
      );
    } catch {
      // already answered or gone
    }
  }

  /**
   * The handshake of a WebSocket the engine upgraded itself: the peer's
   * address, the request headers as the engine's flat list and the raw query
   * string. undefined without the capability, or once the socket is gone
   * (the engine keeps it for the socket's lifetime, through onWsClose).
   */
  wsHandshake(wsId: number): { ip: string; flat: string[] | undefined; query: string } | undefined {
    if (!this._wsGetHeaders || !this._wsGetQuery || !this._wsGetRemoteAddress) return undefined;
    const flat = this._wsGetHeaders(wsId);
    if (flat === undefined) return undefined;
    return { ip: this._wsGetRemoteAddress(wsId) || '', flat, query: this._wsGetQuery(wsId) || '' };
  }

  /** Send a frame on a WebSocket. Returns false on backpressure. */
  wsSend(wsId: number, data: string | ArrayBuffer | Buffer, isBinary: boolean): boolean {
    return this._wsSend(wsId, data, isBinary) !== false;
  }

  /** Close a WebSocket (RFC 6455 close frame). */
  wsClose(wsId: number, code?: number, reason?: string): void {
    this._wsClose(wsId, code, reason);
  }

  // Direct router dispatch - called after global middleware without the
  // per-middleware promise machinery (mirrors MoroHttpServer.setRouterHandler)
  setRouterHandler(fn: (req: HttpRequest, res: HttpResponse) => boolean | Promise<boolean>): void {
    this.routerHandler = fn;
  }

  // Register a global error handler (called from Moro.setErrorHandler)
  setErrorHandler(fn: (err: any, req: HttpRequest, res: HttpResponse) => any | Promise<any>): void {
    this.errorHandler = fn;
  }

  // Request/response decorations (app.decorateRequest/decorateReply). Applied
  // per request/response since EngineRequest/EngineResponse are shared classes
  // (decorating their prototype would leak across apps in one process). Empty
  // by default, so the common path pays only a `> 0` length check.
  private requestDecorationKeys: string[] = [];
  private requestDecorations: Record<string, any> = {};
  private responseDecorationKeys: string[] = [];
  private responseDecorations: Record<string, any> = {};

  setRequestDecorations(decorations: Record<string, any>): void {
    this.requestDecorations = decorations;
    this.requestDecorationKeys = Object.keys(decorations);
  }

  setResponseDecorations(decorations: Record<string, any>): void {
    this.responseDecorations = decorations;
    this.responseDecorationKeys = Object.keys(decorations);
  }

  // Direct route registration (mirrors MoroHttpServer). The framework's
  // registerDirectRoutes() invokes these as httpServer[method](path, handler).
  private addDirectRoute(
    method: string,
    path: string,
    handlers: Array<Middleware | HttpHandler>
  ): void {
    const compiled = PathMatcher.compile(path);
    const paramNames = compiled.paramNames;
    if (paramNames.length === 0 || compiled.pattern === null) {
      // No parameter: the path is matched as it is written, character for
      // character, as the Node server's table matches it. '*', '.', '+' and
      // the like stand for themselves ('/files/*' is not '/files', and
      // '/v1.0' is not '/v1x0').
      const literal = path.split('?')[0] ?? '';
      this.directRoutes.push({ method, literal, pattern: undefined, paramNames, handlers });
      return;
    }
    this.directRoutes.push({
      method,
      literal: undefined,
      pattern: compiled.pattern,
      paramNames,
      handlers,
      ...(compiled.variableLength === true && { optional: true }),
    });
  }

  get(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('GET', path, handlers);
  }
  post(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('POST', path, handlers);
  }
  put(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('PUT', path, handlers);
  }
  delete(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('DELETE', path, handlers);
  }
  patch(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('PATCH', path, handlers);
  }
  options(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('OPTIONS', path, handlers);
  }
  head(path: string, ...handlers: Array<Middleware | HttpHandler>): void {
    this.addDirectRoute('HEAD', path, handlers);
  }

  // Match + run a direct route. Returns true if one handled the request.
  private async dispatchDirectRoute(
    httpReq: EngineRequest,
    httpRes: EngineResponse
  ): Promise<boolean> {
    if (this.directRoutes.length === 0) return false;
    const method = httpReq.method;
    const path = httpReq.path;
    for (const route of this.directRoutes) {
      if (route.method !== method) continue;
      const pattern = route.pattern;
      if (pattern === undefined) {
        if (route.literal !== path) continue;
      } else {
        const matches = path.match(pattern);
        if (!matches) continue;
        const params: Record<string, string> = {};
        for (let i = 0; i < route.paramNames.length; i++) {
          const paramName = route.paramNames[i];
          if (paramName === undefined) continue;
          const raw = matches[i + 1];
          if (raw === undefined) {
            if (route.optional === true) continue;
            params[paramName] = '';
          } else {
            // Malformed escapes (e.g. /users/%zz) keep the raw text - a
            // URIError here would turn an odd URL into a 500
            try {
              params[paramName] = decodeURIComponent(raw);
            } catch {
              params[paramName] = raw;
            }
          }
        }
        httpReq.params = { ...httpReq.params, ...params };
      }

      // Run the handler chain: middleware-style (req,res,next) links run in
      // order; the final handler's return value (if any) is sent as JSON.
      const entered = keptContext(httpRes);
      const held = handOver(httpRes, entered);
      try {
        for (let i = 0; i < route.handlers.length; i++) {
          if (answered(httpRes)) break;
          const handler = route.handlers[i] as any;
          if (i < route.handlers.length - 1) {
            await this.runDirectMiddleware(handler, httpReq, httpRes, entered);
            continue;
          }
          const answer = (value: unknown) => {
            if (value !== undefined && !answered(httpRes)) (httpRes as any).json(value);
          };
          const last = () => {
            const result = handler(httpReq as any, httpRes as any);
            return result && typeof result.then === 'function'
              ? result.then(answer)
              : answer(result);
          };
          await goOn(httpRes, entered, last, undefined);
        }
      } finally {
        handedOver(httpRes, entered, held);
      }
      return true;
    }
    return false;
  }

  // One of a direct route's middleware. Resolved once it is done: with next(), or as
  // the promise it has returned settles, or once it has answered.
  private runDirectMiddleware(
    middleware: any,
    httpReq: EngineRequest,
    httpRes: EngineResponse,
    entered: AsyncContext | undefined
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const kept = keptSince(httpRes, entered);
      const step = new Step(decidesContext(middleware), kept);
      step.resolve = error => (error === undefined ? resolve() : reject(error));
      const next = nextOf(step, httpRes);
      let result: any;
      try {
        result =
          kept === undefined
            ? middleware(httpReq, httpRes, next)
            : callInKeptContext(httpRes, kept, atNextOf(step), middleware, httpReq, httpRes, next);
      } catch (error) {
        step.settle(failureOf(error));
      }
      step.returned(httpRes, kept === undefined);
      if (isPromise(result)) {
        result.then(
          () => step.settle(undefined),
          (error: unknown) => step.settle(failureOf(error))
        );
      } else if (answeredForGood(httpRes)) {
        // A middleware that ended the response without calling next()
        // would otherwise leave this await unresolved - unblock the chain.
        step.settle(undefined);
      }
    });
  }

  private onRequest(reqId: number, methodIdx: number, path: string): void {
    if (methodIdx === METHOD_GRPC && this._grpc !== undefined) {
      this._grpc.onCall(reqId, path);
      return;
    }
    // WebSocket upgrade: when a WS bridge is registered and this is an upgrade
    // request, hand the connection to the engine's native WS path. The engine
    // sends the 101 handshake and drives onWsOpen/Message/Close.
    // Not when the engine upgrades by itself (_wsAutoOn): a valid handshake
    // never reaches this callback then, and an invalid one has already been
    // refused by the same check upgradeToWebSocket would repeat, so the probe
    // would be one native call per request on the listener for nothing.
    if (this._wsBridge && !this._wsAutoOn) {
      const upgrade = this._getHeader(reqId, 'upgrade');
      if (upgrade && upgrade.toLowerCase() === 'websocket' && reqId !== this._upgradeRedispatch) {
        // Snapshot handshake data now - the upgrade invalidates the reqId,
        // after which these fetchers return empty values. The headers stay
        // the engine's flat [name, value, ...] list: the adapter builds the
        // object (joining duplicates like EngineRequest.headers) the first
        // time a handler reads socket.headers, so an upgrade whose handlers
        // never look pays for no object at all.
        const ip: string = this._getRemoteAddress(reqId) || '';
        const flat: string[] | undefined = this._getHeaders(reqId);
        // Capture the query string too (invalidated by the upgrade like the
        // rest), so handlers can read handshake query params (e.g. orgId).
        const query: string = this._getQuery(reqId) || '';
        // A bridge that checks handshakes gives its verdict first; a refused
        // one is answered with its HTTP status and is never upgraded.
        const verify = this._wsBridge.verifyUpgrade;
        if (
          verify !== undefined &&
          this.verifyUpgradeRequest(verify, reqId, methodIdx, path, { ip, flat, query })
        ) {
          return;
        }
        this._pendingWsInfo = { ip, flat, query };
        const wsId = this._upgradeToWebSocket(reqId);
        this._pendingWsInfo = undefined;
        if (wsId !== -1) return; // WS took over this connection
        // else: not a valid upgrade - fall through to normal HTTP handling
      }
    }

    // methodIdx 7 (OTHER) needs the extra crossing; the seven common methods
    // resolve from the static table. A token that is not one of the seven is
    // upper-cased here, once: the router matches methods case-insensitively,
    // so `delete /x` reaches the DELETE handler, and every hook and middleware
    // in front of it must see the same 'DELETE' the router acted on - a guard
    // comparing req.method against 'DELETE' would otherwise be skipped.
    const method = (
      methodIdx === 7 ? (this._getMethod(reqId) || 'OTHER').toUpperCase() : METHODS[methodIdx]
    ) as string;

    const httpReq = new EngineRequest(this, reqId, method, path);
    // Every target a route can match starts with '/'. One that does not may
    // be in absolute-form ("GET http://host/path"), which a server has to
    // accept (RFC 9112 3.2.2): it is routed by its path, with its host.
    if (path.charCodeAt(0) !== 47 /* / */) useAbsoluteTarget(httpReq, path);
    const httpRes = new EngineResponse(this, reqId, this.logger);
    httpRes._moroReq = httpReq;

    // Apply app.decorateRequest/decorateReply values (rare; opt-in)
    if (this.requestDecorationKeys.length > 0) {
      for (const key of this.requestDecorationKeys) {
        (httpReq as any)[key] = this.requestDecorations[key];
      }
    }
    if (this.responseDecorationKeys.length > 0) {
      for (const key of this.responseDecorationKeys) {
        (httpRes as any)[key] = this.responseDecorations[key];
      }
    }

    this.requestCounter++;
    countRequest();

    // SYNC FAST PATH (parity with MoroHttpServer's handleRequest split): with
    // no request/response hooks, the body parse, the global middleware chain
    // and the router dispatch all run synchronously in this frame whenever
    // they can - the async handleRequest below would allocate a promise and
    // an async context per request only to reach zero awaits. The engine
    // buffered the body before onRequest fired, so parsing it is synchronous;
    // a middleware chain whose members call next() synchronously costs no
    // promise either (executeMiddleware returns undefined then), and only a
    // chain that genuinely goes async hands the rest of the request to a
    // continuation. Only the framework's own frame is de-asynced: an async
    // route handler still returns its promise through the router and is
    // driven to completion here.
    const hookManager = this.hookManager;
    const hooked = hasRequestHooks(hookManager) || hasResponseHooks(hookManager);
    if (!hooked && this.routerHandler) {
      let proceed = true;
      if (
        method.charCodeAt(0) === 80 && // 'P' char code
        (method === 'POST' || method === 'PUT' || method === 'PATCH')
      ) {
        try {
          this.parseBody(httpReq);
        } catch (error) {
          proceed = false;
          void this.handleDispatchError(error, httpReq, httpRes);
        }
      }
      if (proceed) {
        if (this.globalMiddleware.length === 0) this.dispatchRouter(httpReq, httpRes);
        else this.runGlobalMiddleware(httpReq, httpRes);
      }
    } else {
      void this.handleRequest(httpReq, httpRes);
    }

    // Register for onAborted/onWritable routing only when the response is
    // still in flight after the synchronous dispatch window. Sync handlers
    // have already ended by here, and the engine never fires those callbacks
    // for a completed reqId - registering every request just churns this
    // long-lived Map's old-space backing store, and entries alive at a
    // scavenge promote the whole request/response graph (at ~570k pipelined
    // req/s that meant full GCs every ~400ms and a ~150 MB heap vs ~30 MB).
    if (!httpRes.writableEnded) {
      httpRes._registered = true;
      this.inflight.set(reqId, httpRes);
      this._armMicrotaskDrain();
    }
  }

  // The global middleware chain, and behind it the router. Never throws.
  // executeMiddleware returns undefined when the whole chain completed
  // synchronously, so a sync chain costs zero promise allocations.
  private runGlobalMiddleware(httpReq: EngineRequest, httpRes: EngineResponse): void {
    if (this.globalMiddleware.length > 0) {
      let chain: void | Promise<void>;
      try {
        chain = this.executeMiddleware(
          this.globalMiddleware,
          httpReq as any as HttpRequest,
          httpRes as any as HttpResponse
        );
      } catch (error) {
        this.failInContext(error, httpReq, httpRes);
        return;
      }
      if (chain) {
        // The chain went async: route once it settles, unless it answered.
        chain.then(
          () => {
            if (!answered(httpRes)) this.routeInContext(httpReq, httpRes);
          },
          error => this.failInContext(error, httpReq, httpRes)
        );
        return;
      }
      if (answered(httpRes)) return; // a middleware answered the request itself
    }
    this.routeInContext(httpReq, httpRes);
  }

  // What comes after the global middleware chain - the router with the handler,
  // or the error path - runs in the async context a middleware called next()
  // in, if that was one of its own (utils/async-context).
  private routeInContext(httpReq: EngineRequest, httpRes: EngineResponse): void {
    const kept = httpRes[KEPT_CONTEXT];
    if (kept === undefined) this.dispatchRouter(httpReq, httpRes);
    else kept.runInAsyncScope(this.dispatchRouter, this, httpReq, httpRes);
  }
  private failInContext(error: unknown, httpReq: EngineRequest, httpRes: EngineResponse): void {
    void goOn(httpRes, undefined, this.handleDispatchError, this, error, httpReq, httpRes);
  }

  // The router dispatch, once the global middleware has let a request
  // through: the unified router first, which carries the full route feature
  // set (per-route middleware, validation, auth, ...), then the direct route
  // table and the 404 behind it. The table is only a fallback for when the
  // unified router singleton was reset out from under a listening app (as the
  // test harness does), so it must never shadow the richer path.
  private dispatchRouter(httpReq: EngineRequest, httpRes: EngineResponse): void {
    const routerHandler = this.routerHandler;
    if (!routerHandler) {
      void this.finishUnrouted(httpReq, httpRes);
      return;
    }
    let handled: boolean | Promise<boolean> = true;
    try {
      handled = routerHandler(httpReq as any as HttpRequest, httpRes as any as HttpResponse);
    } catch (error) {
      // Error path owns the response from here (handled stays true)
      void this.handleDispatchError(error, httpReq, httpRes);
    }
    if (handled !== true) {
      if (handled && typeof (handled as any).then === 'function') {
        (handled as Promise<boolean>).then(
          ok => {
            if (!ok) void this.finishUnrouted(httpReq, httpRes);
          },
          error => void this.handleDispatchError(error, httpReq, httpRes)
        );
      } else {
        // Sync miss from the router - direct-route fallback, then 404
        void this.finishUnrouted(httpReq, httpRes);
      }
    }
  }

  // The engine invokes onRequest with a plain V8 call from its own uv
  // callback, outside a Node callback scope, so microtasks queued during
  // dispatch - an await on an already-settled promise, a .then chain, the
  // router's own async 404 continuation - do not run when the callback
  // returns. They run at the next Node-managed callback, which on a quiet
  // server is whatever timer fires next: seconds away. A no-op immediate is
  // that callback: Node drains nextTicks and microtasks when its scope
  // closes, in this loop iteration's check phase. One per burst is enough,
  // so it is armed once and re-armed only after it has fired.
  private _armMicrotaskDrain(): void {
    // An engine that opens a Node callback scope around every callback
    // (capabilities.callbackScope) drains the queue itself on return.
    if (this._drainArmed || this._capabilities?.callbackScope === true) return;
    this._drainArmed = true;
    setImmediate(() => {
      this._drainArmed = false;
    });
  }

  private onAborted(reqId: number): void {
    const httpRes = this.inflight.take(reqId);
    if (httpRes) httpRes._handleAbort();
    else if (this._grpc?.onAborted(reqId)) return;
    else if (this._upgradesPending !== undefined) this._upgradesPending.delete(reqId);
  }

  private onWritable(reqId: number): void {
    const httpRes = this.inflight.get(reqId);
    if (httpRes) httpRes._handleWritable();
    else this._grpc?.onWritable(reqId);
  }
  // Requests and calls that have yet to be answered
  private get _underWay(): number {
    return this.inflight.size + (this._grpc?.active ?? 0);
  }

  // The reply to a request no route and no middleware answered (unroutedStatus).
  private answerUnrouted(httpReq: EngineRequest, httpRes: EngineResponse): void {
    const status = unroutedStatus(httpReq.method, httpReq.path);
    if (status === 404) {
      httpRes._sendConstantJson(404, NOT_FOUND_BODY);
    } else if (status === 501) {
      httpRes._sendConstantJson(501, NOT_IMPLEMENTED_BODY);
    } else {
      httpRes.setHeader('Allow', ALLOWED_METHODS);
      httpRes.statusCode = 204;
      httpRes.end();
    }
  }

  // Router-miss continuation shared by the sync fast path: direct-route
  // fallback, then 404 - with the same error shaping as handleRequest.
  private async finishUnrouted(httpReq: EngineRequest, httpRes: EngineResponse): Promise<void> {
    const entered = keptContext(httpRes);
    try {
      if (await this.dispatchDirectRoute(httpReq, httpRes)) return;
      if (!answered(httpRes) && !httpRes.writableEnded) this.answerUnrouted(httpReq, httpRes);
    } catch (error) {
      await goOn(httpRes, entered, this.handleDispatchError, this, error, httpReq, httpRes);
    }
  }

  private async handleRequest(httpReq: EngineRequest, httpRes: EngineResponse): Promise<void> {
    const { hookManager } = this;
    // The response hooks: whether a request hook gives the reply, and in which async
    // context
    const reply: ReplyGiven | undefined = hasResponseHooks(hookManager)
      ? { finished: false, held: undefined }
      : undefined;
    if (reply !== undefined) markContext(httpRes);
    let own: AsyncContext | undefined;
    try {
      const method = httpReq.method;

      // Parse body only for body methods (all start with 'P'). The engine
      // buffered the body before onRequest fired, so this is synchronous.
      if (
        method.charCodeAt(0) === 80 && // 'P' char code
        (method === 'POST' || method === 'PUT' || method === 'PATCH')
      ) {
        this.parseBody(httpReq);
      }

      // Execute hooks before request processing - skipped entirely when none registered
      if (hasRequestHooks(hookManager)) {
        if (reply !== undefined) {
          httpRes.once('finish', () => {
            reply.finished = true;
            reply.held = heldAtReply(httpRes) ?? httpRes._begun;
          });
        }
        try {
          const hooked = hookManager.execute('request', {
            request: httpReq,
            response: httpRes,
          });
          own = contextAfterWaiting();
          await hooked;
        } finally {
          // (one of them may have registered the first response hook)
          if (reply !== undefined || hasResponseHooks(hookManager)) {
            inContext(own, this.runResponseHooks, this, httpReq, httpRes, reply);
          }
        }
      } else if (reply !== undefined) this.runResponseHooks(httpReq, httpRes, reply);
      inContext(own, this.handleHooked, this, httpReq, httpRes);
    } catch (error) {
      inContext(own, this.failInContext, this, error, httpReq, httpRes);
    }
  }

  // Behind the request hooks, whatever they did: the response hooks (session
  // persistence, auth session refresh, CDN invalidation) run once the reply is
  // flushed, off the critical path, in the async context it was given in - if that
  // is one of this request, else in the one kept for it. When a request hook has
  // given the reply, that may have been already.
  private runResponseHooks(
    httpReq: EngineRequest,
    httpRes: EngineResponse,
    reply: ReplyGiven | undefined
  ): void {
    const first = takeHeld();
    const hooks = () =>
      void Promise.resolve(
        this.hookManager.execute('response', { request: httpReq, response: httpRes })
      ).catch((error: any) =>
        this.logger?.error?.(`Response hook error: ${error?.message || error}`, 'Hooks')
      );
    const run = (held: Held) => behindReply(httpRes, held, first, hooks);
    if (reply?.finished ?? httpRes.writableFinished) run(reply?.held);
    else httpRes.once('finish', () => run(heldAtReply(httpRes) ?? httpRes._begun));
  }

  // A request its hooks have seen. Never throws.
  private handleHooked(httpReq: EngineRequest, httpRes: EngineResponse): void {
    // A request hook may have answered the request itself (rate limiting, auth
    // rejection)
    if (answered(httpRes)) return;
    this.runGlobalMiddleware(httpReq, httpRes);
  }

  // Error shaping shared by the async pipeline and the sync fast path. A
  // client error (400: a body that failed to parse; 413: a body over a size,
  // multipart or form-field limit) goes to the app's error handler first and
  // gets the fixed 400/413 answer when the handler leaves it unanswered; the
  // error hooks do not run for it. Any other error runs the error hooks, then
  // the handler, then 500. The handler sees a 400 first because the app may
  // know the request better (a route that only takes multipart answers a
  // JSON body with 415 whatever the bytes were).
  //
  // The Node and HTTP/2 servers differ for client errors: they run the error
  // hooks for both, call the handler for a 400, and answer a 413 with the
  // fixed body without calling it. Each side is what working apps' handlers
  // see today, so neither is changed; docs/API.md ("Request bodies") states
  // the difference.
  private async handleDispatchError(
    error: unknown,
    httpReq: EngineRequest,
    httpRes: EngineResponse
  ): Promise<void> {
    {
      answeredForError(httpRes); // (lets go of a stream that has brought nothing)
      const clientStatus = (error as any)?.statusCode;
      const isClientError = clientStatus === 400 || clientStatus === 413;

      if (isClientError && this.errorHandler && !httpRes.writableEnded && !httpRes.headersSent) {
        try {
          await this.errorHandler(
            error,
            httpReq as any as HttpRequest,
            httpRes as any as HttpResponse
          );
          if (answered(httpRes) || httpRes.writableEnded) return;
        } catch (handlerError) {
          this.logger.error(
            `Error handler threw: ${handlerError instanceof Error ? handlerError.message : String(handlerError)}`,
            'ErrorHandler'
          );
        }
      }

      // Payload-too-large: respond 413 rather than a generic 500
      if (clientStatus === 413 && !httpRes.writableEnded && !httpRes.headersSent) {
        httpRes._sendConstantJson(413, '{"success":false,"error":"Request entity too large"}');
        return;
      }

      // Malformed body (parseBody): a client error, not a server error
      if (clientStatus === 400 && !httpRes.writableEnded && !httpRes.headersSent) {
        httpRes._sendConstantJson(400, '{"success":false,"error":"Invalid request body"}');
        return;
      }
      if (isClientError) return;

      this.logger.error(
        `Request handling error: ${error instanceof Error ? error.message : String(error)}`,
        'RequestError'
      );

      // Error hooks are observational: fire-and-forget so a slow or throwing
      // observer can never delay or alter the error response.
      const errorHooks = this.hookManager;
      if (errorHooks && (errorHooks.hasHooks === undefined || errorHooks.hasHooks('error'))) {
        void Promise.resolve(
          errorHooks.execute('error', { request: httpReq, response: httpRes, error })
        ).catch((hookError: any) =>
          this.logger?.error?.(`Error hook error: ${hookError?.message || hookError}`, 'Hooks')
        );
      }

      // The app's global error handler (Moro.setErrorHandler) gets first shot
      // at shaping the response - same contract as the Node server.
      if (this.errorHandler && !httpRes.writableEnded && !httpRes.headersSent) {
        try {
          await this.errorHandler(
            error,
            httpReq as any as HttpRequest,
            httpRes as any as HttpResponse
          );
          if (answered(httpRes) || httpRes.writableEnded) return;
        } catch (handlerError) {
          this.logger.error(
            `Error handler threw: ${handlerError instanceof Error ? handlerError.message : String(handlerError)}`,
            'ErrorHandler'
          );
        }
      }

      // Send error response if not already sent
      if (!httpRes.writableEnded && !httpRes.headersSent) {
        try {
          // What the handler had set described the body it meant to send
          clearRepresentationHeaders(httpRes);
          httpRes._sendConstantJson(500, '{"success":false,"error":"Internal server error"}');
        } catch {
          this.logger.error('Failed to send error response', 'ResponseError');
        }
      } else {
        // The failure came after the response had started: nothing can be
        // answered any more, and an unfinished response would keep the client
        // waiting for the rest of a body that is not coming.
        destroyUnfinishedResponse(httpRes);
      }
    }
  }

  // Parse the engine-buffered body (JSON/urlencoded/multipart/text - identical
  // semantics to the Node server's readBody). getBody returns a STABLE
  // ArrayBuffer copy, so Buffer.from() views it with no aliasing hazard.
  //
  // With the engine's typed reads (getBodyType/getBodyText) a body the
  // framework decodes anyway - JSON, a form, text - is read as a string in
  // the first place when it is ASCII, which such bodies overwhelmingly are:
  // one heap string instead of an ArrayBuffer, a Buffer over it and the
  // string decoded from that. The difference is more than the two objects.
  // An ArrayBuffer's bytes live outside the JS heap, and V8 counts them
  // against the old-generation limit until a collection frees them; a server
  // taking a few kilobytes of body per request ran a full mark-compact every
  // few thousand requests because of it, however short-lived each body was.
  // A string is collected with the rest of the young generation.
  // `req.rawBody` is unchanged for the caller: the exact bytes, made from
  // the string the first time it is read.
  private parseBody(httpReq: EngineRequest): void {
    const reqId = httpReq._reqId;
    const getBodyType = this._getBodyType;
    let raw: ArrayBuffer | null;
    let contentType: string;
    let isMultipart: boolean;
    if (getBodyType !== undefined && this._getBodyText !== undefined) {
      // The media type and "is there a body" in one crossing.
      const type = getBodyType(reqId);
      if (type === null) return;
      contentType = type;
      isMultipart = isMultipartMediaType(contentType);
      const isJson = !isMultipart && isJsonMediaType(contentType);
      const isForm = !isMultipart && !isJson && isUrlEncodedMediaType(contentType);
      const decoded = isJson || isForm || (!isMultipart && bodyIsText(contentType));
      if (decoded) {
        const text = this._getBodyText(reqId);
        if (text !== null) {
          // ASCII: one code unit per byte, so the length is the size.
          if (text.length > this.maxBodySize) {
            const error: any = new Error('Request body too large');
            error.statusCode = 413;
            throw error;
          }
          httpReq._rawText = text;
          if (isJson) {
            try {
              httpReq.body = JSON.parse(text);
            } catch (parseError) {
              const error: any = new Error(
                `Invalid request body: ${parseError instanceof Error ? parseError.message : String(parseError)}`
              );
              error.statusCode = 400;
              throw error;
            }
          } else if (isForm) {
            // Over server.limits.form.maxFields this throws a 413, which
            // handleRequest answers like the size limit above.
            httpReq.body = parseUrlEncodedBody(text, this.maxFormFields);
          } else {
            httpReq.body = text;
          }
          return;
        }
        // Not ASCII: decoded from the bytes, below.
      }
      // A body the framework hands on as it came (not decoded, not
      // multipart, whose parts are views that outlive the request) is lent
      // when the app asked for that (server.lendBodies).
      raw =
        !decoded && !isMultipart && this._getBodyLent !== undefined
          ? this._getBodyLent(reqId)
          : this._getBody(reqId);
      if (!raw || raw.byteLength === 0) return;
    } else {
      raw = this._getBody(reqId);
      if (!raw || raw.byteLength === 0) return;

      // One header through one crossing: materialising the header object here
      // would cost every request with a body a string per header line.
      contentType =
        (httpReq._headers !== undefined
          ? httpReq._headers['content-type']
          : this._getHeader(reqId, 'content-type')) || '';
      isMultipart = isMultipartMediaType(contentType);
    }
    const maxSize = isMultipart ? this.maxUploadSize : this.maxBodySize;

    // The engine natively enforces the larger of the two limits; the tighter
    // non-multipart limit is enforced here (responds 413 via handleRequest)
    if (raw.byteLength > maxSize) {
      const error: any = new Error(
        isMultipart ? 'File upload too large' : 'Request body too large'
      );
      error.statusCode = 413;
      throw error;
    }

    const buffer = Buffer.from(raw);
    // getBody() handed us a stable copy, so the raw bytes cost nothing to keep
    // (webhook signature checks need them even for JSON bodies)
    httpReq._rawBody = buffer;

    try {
      if (isJsonMediaType(contentType)) {
        httpReq.body = JSON.parse(buffer.toString('utf-8'));
      } else if (isUrlEncodedMediaType(contentType)) {
        httpReq.body = parseUrlEncodedBody(buffer.toString('utf-8'), this.maxFormFields);
      } else if (isMultipart) {
        // Shared parser (same as the Node server) - stringifying
        // multipart would corrupt binary uploads and lose fields/files
        httpReq.body = parseMultipartBuffer(buffer, contentType, this.multipartLimits);
      } else {
        // Text decodes to a string; binary (octet-stream, images, protobuf,
        // ...) stays a Buffer - decoding it would corrupt it irreversibly.
        httpReq.body = bodyIsText(contentType) ? buffer.toString('utf-8') : buffer;
      }
    } catch (parseError) {
      // A limit error (multipart maxParts/maxFiles/maxFileSize, form
      // maxFields) carries its own 413 - preserve it rather than masking it
      // as a generic 400 malformed.
      if (parseError && typeof (parseError as any).statusCode === 'number') {
        throw parseError;
      }
      // A malformed body must fail the request (Node-path parity), not slip a
      // silent `body = null` past handlers that then treat it as "no input".
      const error: any = new Error(
        `Invalid request body: ${parseError instanceof Error ? parseError.message : String(parseError)}`
      );
      error.statusCode = 400;
      throw error;
    }
  }

  // Middleware execution with Express-compatible error propagation.
  // Supports: 3-arg (req, res, next), 4-arg (err, req, res, next) error middlewares,
  // and next(err) to skip forward to the next error middleware.
  //
  // Sync-aware dispatch (utils/middleware-dispatch, shared with the Node
  // servers): middleware
  // that calls next() synchronously (or throws synchronously) advances the
  // chain in a plain loop with ZERO promise allocations. A promise is only
  // created when a middleware actually completes asynchronously. Returns
  // undefined when the whole chain ran synchronously, so the caller can skip
  // its await - one sync global middleware used to cost a promise, a closure
  // and an async-context suspension on every single request.
  private executeMiddleware(
    middleware: Middleware[],
    req: HttpRequest,
    res: HttpResponse
  ): void | Promise<void> {
    // A middleware that answered the request without calling next() ends the
    // chain; one that has done neither yet is waited for.
    return dispatchMiddleware(middleware, req, res, 0, undefined, WAIT_UNLESS_ANSWERED);
  }

  // Public API - matches the MoroHttpServer interface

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
    // Routes the engine was answering by itself now have this in front of them
    this._syncNativeRoutes();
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

  // Note: Route registration methods (get, post, etc.) are not used by the
  // engine adapter - all routing is handled by UnifiedRouter via setRouterHandler

  setHookManager(hookManager: any): void {
    this.hookManager = hookManager;
    // A hook registered later (app.hooks.before('request', ...), a hook-based
    // middleware installed after listen()) must be in front of every route,
    // including the ones the engine was answering by itself.
    if (hookManager && typeof hookManager.onRegistrationChange === 'function') {
      hookManager.onRegistrationChange(() => this._syncNativeRoutes());
    }
    this._syncNativeRoutes();
  }

  configurePerformance(config: any): void {
    // The engine's request hot path is batched natively; the one thing it
    // does NOT do itself is response compression, so wire that here (parity
    // with the Node path). Buffered responses only - streaming stays raw.
    this._compression = resolveCompressionSettings(config);
    this.logger.debug(
      `Performance configured (compression ${this._compression.enabled ? 'on' : 'off'})`,
      'Config'
    );
  }

  listen(port: number, callback?: () => void): void;
  listen(port: number, host: string, callback?: () => void): void;
  listen(port: number, hostOrCallback?: string | (() => void), callback?: () => void): void {
    if (this.isListening) {
      this.logger.warn('Server is already listening', 'Listen');
      return;
    }

    // No host = every interface, dual-stack, exactly like Node's
    // server.listen(port): a client that resolves `localhost` to ::1 first
    // must not be refused. Hosts without IPv6 fall back to IPv4-any below.
    const host = typeof hostOrCallback === 'string' ? hostOrCallback : '::';
    const cb = typeof hostOrCallback === 'function' ? hostOrCallback : callback;
    this.trackingEnds = trackContextsAtFirst();

    try {
      // listen() after close(): the old native server's handles are torn
      // down (its serverId is dead) - register a fresh one, like a Node
      // http.Server supports close() -> listen() cycles.
      if (this.closed) {
        this.serverId = this.registerWithEngine();
        this._resetTemplates();
        // The fresh native server holds no routes yet
        this._nativeRoutesLive = false;
        if (this._wsAutoOn && this._setWsAutoUpgrade) this._setWsAutoUpgrade(this.serverId, true);
        this.closed = false;
      }
      // The last look before requests arrive: a hook manager that cannot
      // announce its changes is asked here.
      this._syncNativeRoutes();
      // Synchronous bind; throws on bind errors, returns the actual port
      // (meaningful when port 0 asks for an ephemeral one)
      let boundHost = host;
      let actualPort: number;
      try {
        actualPort = this._engine.listen(this.serverId, host, port);
      } catch (error) {
        const code = (error as any)?.code;
        if (host !== '::' || (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL')) throw error;
        // IPv6 not configured on this host - IPv4-any is what Node does too
        boundHost = '0.0.0.0';
        actualPort = this._engine.listen(this.serverId, boundHost, port);
      }
      this.port = typeof actualPort === 'number' ? actualPort : port;
      this.host = boundHost;
      this.isListening = true;
      scheduleStartupTrim(this._engine);
      retainEngineWatch(this._engine, this.logger);
      this.logger.info(`Moro engine HTTP server listening on ${boundHost}:${this.port}`, 'Listen');
      if (cb) cb();
    } catch (error) {
      this.logger.error(
        `Failed to listen on port ${port}: ${error instanceof Error ? error.message : String(error)}`,
        'Listen'
      );
      throw error;
    }
  }

  /** Bounded drain window for in-flight responses during close(), unless
   *  the caller gives one (server.shutdown.timeout) */
  private static readonly CLOSE_DRAIN_MS = 2000;

  close(callback?: (error?: Error) => void, drainMs?: number): void {
    if (!this.isListening) {
      if (callback) callback();
      return;
    }

    try {
      this.isListening = false;
      this.closed = true;
      this.trackingEnds();
      releaseEngineWatch();

      // Graceful shutdown: stop accepting first, give in-flight responses a
      // bounded window to finish, then tear down. Requests still open at
      // teardown get onAborted -> 'close' events, so SSE intervals/monitors
      // registered on req.on('close') are released, not leaked.
      // Middleware is intentionally kept: close() -> listen() must serve with
      // the same cors/auth/compression stack (Node http.Server parity).
      if (typeof this._engine.stopListening === 'function') {
        this._engine.stopListening(this.serverId);
      }

      const deadline =
        Date.now() +
        (typeof drainMs === 'number' && drainMs >= 0 ? drainMs : MoroEngineServer.CLOSE_DRAIN_MS);

      const finish = () => {
        // The answers given over HTTP/3 are still on their way when the last
        // request is done, and no kernel goes on sending them for a process
        // that ends. The engine says when the clients have them: at once when
        // there are none, a round trip later otherwise, and after three seconds
        // when a client is gone. What is left of the drain window is theirs.
        const waits = this._http3On && this._capabilities?.closeCallback === true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let told = false;
        const done = () => {
          if (told) return;
          told = true;
          if (timer) clearTimeout(timer);
          if (callback) callback();
        };
        // Calls that are still open have a client that can try elsewhere, and
        // is told so. (The engine would reset them: an internal error, to it.)
        this._grpc?.endAll();
        try {
          if (waits) this._engine.close(this.serverId, done);
          else this._engine.close(this.serverId);
        } catch (error) {
          told = true;
          this.logger.error('Error closing server', 'Close', {
            error: error instanceof Error ? error.message : String(error),
          });
          if (callback) callback(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        this.inflight.clear();
        this._resetTemplates();
        this.logger.info('Moro engine HTTP server closed', 'Close');
        if (callback && !told) {
          // Give the event loop time to process the engine's socket teardown
          // before invoking the callback
          timer = setTimeout(done, waits ? Math.max(50, deadline - Date.now()) : 50);
        }
      };

      if (this._underWay === 0) {
        finish();
        return;
      }
      const poll = setInterval(() => {
        if (this._underWay === 0 || Date.now() >= deadline) {
          clearInterval(poll);
          finish();
        }
      }, 25);
      // The drain poll must never keep the process alive by itself
      (poll as any).unref?.();
    } catch (error) {
      this.logger.error('Error closing server', 'Close', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (callback) callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * Replace the TLS certificate/key for every handshake from now on
   * (engine capabilities.tlsReload). Established connections keep the context
   * they handshaked with. Validated by the engine before the swap: a bad
   * config throws and the current certificate keeps serving.
   */
  updateSsl(ssl: Record<string, any>): void {
    if (!this._ssl || !this.isSsl) {
      throw new Error('updateSsl: this server was not started with TLS (server.ssl)');
    }
    if (!this._capabilities?.tlsReload || typeof this._engine.updateSsl !== 'function') {
      throw new Error(
        'TLS reload needs @morojs/engine with capabilities.tlsReload (engine >= 1.1.8)'
      );
    }
    this._engine.updateSsl(this.serverId, ssl);
    // A later close() -> listen() cycle re-registers with the new material
    this._ssl = ssl;
  }

  /**
   * The engine's run-time figures for this thread: connections, the buffer
   * budget and what it has closed, the loop under load. Null for an engine
   * that keeps no buffer budget (before 1.2.4).
   */
  getStats(): EngineStats | null {
    return readEngineStats(this._engine);
  }

  getServer(): any {
    // Stable observability handle (listening/address) - there is no app object
    return this.handle;
  }

  getApp(): any {
    return this.handle;
  }

  forceCleanup(): void {
    // Cleanup method for compatibility
    this.logger.debug('Force cleanup called', 'Cleanup');
  }
}
