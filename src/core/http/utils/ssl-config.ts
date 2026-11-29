/**
 * Unified SSL/TLS configuration.
 *
 * MoroJS historically carried TWO incompatible SSL shapes:
 *   - `config.server.ssl` = file paths         { key_file_name, cert_file_name, passphrase }
 *   - `options.https`      = node-style buffers { key, cert, ca }
 * and each reached only one runtime. This module normalizes both into ONE
 * internal shape and projects it back out for each server (the native engine,
 * Node https, HTTP/2), so a single `server.ssl` config flows everywhere.
 */
import { readFileSync } from 'fs';
import type { MoroLogger } from '../../logger/index.js';

/** Raw, un-normalized SSL config as a user may supply it (either shape). */
export interface SSLConfigInput {
  // File-path shape (also accepted: node-style keyFile/certFile)
  key_file_name?: string;
  cert_file_name?: string;
  ca_file_name?: string | string[];
  keyFile?: string;
  certFile?: string;
  caFile?: string | string[];
  // Inline shape (node-style)
  key?: string | Buffer;
  cert?: string | Buffer;
  ca?: string | Buffer | Array<string | Buffer>;
  passphrase?: string;
  minVersion?: 'TLSv1.2' | 'TLSv1.3';
  requestCert?: boolean;
  rejectUnauthorized?: boolean;
  // Handshake policy, with the meaning Node's tls.createSecureContext gives
  // each key (see TLS_POLICY_KEYS for which server applies which)
  maxVersion?: 'TLSv1.2' | 'TLSv1.3';
  ciphers?: string;
  honorCipherOrder?: boolean;
  ecdhCurve?: string;
  sigalgs?: string;
  crl?: string | Buffer | Array<string | Buffer>;
  /** Session-ticket keys: 48 bytes, or their base64 or hex text (see readTicketKeys). */
  ticketKeys?: Buffer | Uint8Array | string;
  /**
   * Watch the key/cert (and CA) files and reload the certificate when they
   * change (`app.reloadTLS()` under the hood), the way an ACME client rotates
   * them. File-path shape only. `true` = 1000 ms debounce.
   */
  watch?: boolean | { debounceMs?: number };
}

/** Canonical internal SSL config after normalization. */
export interface NormalizedSSLConfig {
  keyFile?: string | undefined;
  certFile?: string | undefined;
  caFile?: string[] | undefined;
  key?: string | Buffer | undefined;
  cert?: string | Buffer | undefined;
  ca?: Array<string | Buffer> | undefined;
  passphrase?: string | undefined;
  minVersion?: 'TLSv1.2' | 'TLSv1.3' | undefined;
  requestCert?: boolean | undefined;
  rejectUnauthorized?: boolean | undefined;
  maxVersion?: 'TLSv1.2' | 'TLSv1.3' | undefined;
  ciphers?: string | undefined;
  honorCipherOrder?: boolean | undefined;
  ecdhCurve?: string | undefined;
  sigalgs?: string | undefined;
  crl?: string | Buffer | Array<string | Buffer> | undefined;
  /** Always the 48 bytes themselves, whichever form the config gave. */
  ticketKeys?: Buffer | undefined;
}

/**
 * The handshake-policy keys of server.ssl beyond the certificate material.
 * Each is handed to Node's TLS (the Node HTTPS server and the HTTP/2 server)
 * exactly as written.
 */
export const TLS_POLICY_KEYS = [
  'minVersion',
  'maxVersion',
  'requestCert',
  'rejectUnauthorized',
  'ciphers',
  'honorCipherOrder',
  'ecdhCurve',
  'sigalgs',
  'crl',
] as const;

/**
 * Every option the Node projection (sslForNode) can carry, which is what the
 * HTTPS and HTTP/2 servers copy into tls.createServer.
 */
export const NODE_TLS_OPTION_KEYS = [
  'key',
  'cert',
  'ca',
  'passphrase',
  ...TLS_POLICY_KEYS,
  'ticketKeys',
] as const;

/** server.ssl as Node's tls.createServer / tls.createSecureContext take it. */
export interface NodeTlsOptions {
  key: string | Buffer;
  cert: string | Buffer;
  ca?: Array<string | Buffer>;
  passphrase?: string;
  minVersion?: 'TLSv1.2' | 'TLSv1.3';
  maxVersion?: 'TLSv1.2' | 'TLSv1.3';
  requestCert?: boolean;
  rejectUnauthorized?: boolean;
  ciphers?: string;
  honorCipherOrder?: boolean;
  ecdhCurve?: string;
  sigalgs?: string;
  crl?: string | Buffer | Array<string | Buffer>;
  ticketKeys?: Buffer;
}

// What the native engine applies of the handshake policy, by the capability
// that says so: `ciphers` and `ecdhCurve` with `tlsPolicy`, `maxVersion` and
// `crl` with `tlsCrl` (@morojs/engine 1.2.0). It has no option for `sigalgs`.
// The server's cipher order is the only order it has, so `honorCipherOrder:
// true` is what it does anyway and only `false` goes unapplied.
const ENGINE_TLS_POLICY_CAPABILITY_KEYS = ['ciphers', 'ecdhCurve'] as const;
const ENGINE_TLS_CRL_CAPABILITY_KEYS = ['maxVersion', 'crl'] as const;

/**
 * The keys of a normalized config that the native engine will not apply:
 * `sigalgs`, `honorCipherOrder: false`, and the keys of a capability
 * (`tlsPolicy`, `tlsCrl`) this engine build does not report. Empty when
 * everything that is set reaches the engine.
 */
export function engineUnappliedSSLKeys(
  ssl: NormalizedSSLConfig,
  caps: { tlsPolicy?: boolean; tlsCrl?: boolean }
): string[] {
  const keys: string[] = [];
  if (!caps.tlsCrl) {
    keys.push(...ENGINE_TLS_CRL_CAPABILITY_KEYS.filter(key => ssl[key] !== undefined));
  }
  if (ssl.honorCipherOrder === false) keys.push('honorCipherOrder');
  if (ssl.sigalgs !== undefined) keys.push('sigalgs');
  if (!caps.tlsPolicy) {
    keys.push(...ENGINE_TLS_POLICY_CAPABILITY_KEYS.filter(key => ssl[key] !== undefined));
  }
  return keys;
}

// Every server.ssl / options.https key that is read somewhere. A key outside
// this set is carried by neither the validator nor the per-server projections
// below, so it never reaches a TLS context.
const APPLIED_SSL_KEYS: ReadonlySet<string> = new Set([
  'key_file_name',
  'cert_file_name',
  'ca_file_name',
  'keyFile',
  'certFile',
  'caFile',
  'key',
  'cert',
  'ca',
  'passphrase',
  ...TLS_POLICY_KEYS,
  'ticketKeys',
  'library',
  'watch',
]);

/**
 * The keys of an SSL config that are set but not applied to the listener:
 * any key the framework does not read (`dhparam`, `secureOptions`,
 * `sessionTimeout`, a misspelling, ...). Empty for a config made of supported
 * keys only.
 */
export function unappliedSSLKeys(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const source = input as Record<string, unknown>;
  return Object.keys(source).filter(key => source[key] !== undefined && !APPLIED_SSL_KEYS.has(key));
}

/** One warning line naming the keys of `path` that are set but not applied. */
export function unappliedSSLKeysWarning(path: string, keys: string[]): string {
  return (
    `${path}: ${keys.map(key => `'${key}'`).join(', ')} ${keys.length > 1 ? 'are' : 'is'} set but NOT applied - ` +
    `the TLS listener runs without ${keys.length > 1 ? 'them' : 'it'}. ` +
    `Supported keys: key/cert/ca (or keyFile/certFile/caFile), passphrase, minVersion, ` +
    `maxVersion, requestCert, rejectUnauthorized, ciphers, honorCipherOrder, ecdhCurve, ` +
    `sigalgs, crl, ticketKeys, library, watch.`
  );
}

const toArray = <T>(v: T | T[] | undefined): T[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v : [v];

const TICKET_KEYS_BYTES = 48;

/**
 * `ticketKeys` as the 48 bytes every TLS layer takes (Node's layout: a
 * 16-byte key name, a 16-byte HMAC secret, a 16-byte AES key). Given as the
 * bytes themselves, or as text for a value that arrives through an
 * environment variable: 64 characters of base64 (`openssl rand -base64 48`)
 * or 96 of hex. Anything else throws, naming `path` and never the value.
 */
export function readTicketKeys(value: unknown, path: string): Buffer {
  let bytes: Buffer | undefined;
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^[0-9a-fA-F]{96}$/.test(text)) bytes = Buffer.from(text, 'hex');
    else if (/^[A-Za-z0-9+/_-]{64}$/.test(text)) bytes = Buffer.from(text, 'base64');
  } else if (value instanceof Uint8Array) {
    bytes = Buffer.from(value);
  }
  if (!bytes || bytes.length !== TICKET_KEYS_BYTES) {
    throw new Error(
      `${path} must be exactly ${TICKET_KEYS_BYTES} bytes: a Buffer, or those bytes as ` +
        `base64 (64 characters) or hex (96 characters)`
    );
  }
  return bytes;
}

/**
 * Normalize the two historical SSL shapes into one. `serverSsl`
 * (config.server.ssl) wins over `optionsHttps` (options.https) when both are
 * present, matching the pre-existing precedence in framework.ts. Returns null
 * when neither carries any key/cert material (TLS simply off).
 */
export function normalizeSSLConfig(
  serverSsl?: SSLConfigInput | null,
  optionsHttps?: SSLConfigInput | null,
  logger?: MoroLogger
): NormalizedSSLConfig | null {
  if (serverSsl && optionsHttps) {
    logger?.warn('Both server.ssl and options.https are set; server.ssl takes precedence', 'SSL');
  }
  const src = serverSsl ?? optionsHttps;
  if (!src) return null;

  // server.ssl has been through the config validator, which reports and drops
  // these keys itself; this covers a config handed over directly
  // (options.https, app.reloadTLS()).
  if (logger) {
    const unapplied = unappliedSSLKeys(src);
    if (unapplied.length > 0) {
      logger.warn(
        unappliedSSLKeysWarning(serverSsl ? 'server.ssl' : 'options.https', unapplied),
        'SSL'
      );
    }
  }

  const out: NormalizedSSLConfig = {
    keyFile: src.keyFile ?? src.key_file_name,
    certFile: src.certFile ?? src.cert_file_name,
    caFile: toArray(src.caFile ?? src.ca_file_name),
    key: src.key,
    cert: src.cert,
    ca: toArray(src.ca),
    passphrase: src.passphrase,
    minVersion: src.minVersion,
    requestCert: src.requestCert,
    rejectUnauthorized: src.rejectUnauthorized,
    maxVersion: src.maxVersion,
    ciphers: src.ciphers,
    honorCipherOrder: src.honorCipherOrder,
    ecdhCurve: src.ecdhCurve,
    sigalgs: src.sigalgs,
    crl: src.crl,
    ticketKeys:
      src.ticketKeys === undefined || src.ticketKeys === null
        ? undefined
        : readTicketKeys(
            src.ticketKeys,
            `${serverSsl ? 'server.ssl' : 'options.https'}.ticketKeys`
          ),
  };

  const hasKey = Boolean(out.key || out.keyFile);
  const hasCert = Boolean(out.cert || out.certFile);
  if (!hasKey && !hasCert) return null; // nothing usable -> TLS off
  return out;
}

/** True when the config actually carries a key+cert (complete TLS material). */
export function sslIsComplete(ssl: NormalizedSSLConfig): boolean {
  return Boolean((ssl.key || ssl.keyFile) && (ssl.cert || ssl.certFile));
}

/**
 * Project for the Node http/https and HTTP/2 servers: node's tls API wants
 * key/cert/ca as strings or Buffers, so any file paths are read here.
 */
export function sslForNode(ssl: NormalizedSSLConfig): NodeTlsOptions {
  const key = ssl.key ?? (ssl.keyFile ? readFileSync(ssl.keyFile) : undefined);
  const cert = ssl.cert ?? (ssl.certFile ? readFileSync(ssl.certFile) : undefined);
  const ca = ssl.ca ?? (ssl.caFile ? ssl.caFile.map(p => readFileSync(p)) : undefined);
  if (!key || !cert) {
    throw new Error('sslForNode requires both a key and a certificate');
  }
  return {
    key,
    cert,
    ...(ca && { ca }),
    ...(ssl.passphrase && { passphrase: ssl.passphrase }),
    ...(ssl.minVersion && { minVersion: ssl.minVersion }),
    ...(ssl.requestCert !== undefined && { requestCert: ssl.requestCert }),
    ...(ssl.rejectUnauthorized !== undefined && {
      rejectUnauthorized: ssl.rejectUnauthorized,
    }),
    ...(ssl.maxVersion && { maxVersion: ssl.maxVersion }),
    ...(ssl.ciphers && { ciphers: ssl.ciphers }),
    ...(ssl.honorCipherOrder !== undefined && { honorCipherOrder: ssl.honorCipherOrder }),
    ...(ssl.ecdhCurve && { ecdhCurve: ssl.ecdhCurve }),
    ...(ssl.sigalgs && { sigalgs: ssl.sigalgs }),
    ...(ssl.crl !== undefined && { crl: ssl.crl }),
    ...(ssl.ticketKeys && { ticketKeys: ssl.ticketKeys }),
  };
}

/** Several PEM blocks (certificates, revocation lists) as one PEM bundle. */
function pemBundle(parts: Array<string | Buffer>): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(typeof part === 'string' ? Buffer.from(part) : part, Buffer.from('\n'));
  }
  return Buffer.concat(chunks);
}

/**
 * A `ciphers` value as Node reads it: names that start with `TLS_` select
 * the TLS 1.3 suites, everything else is the OpenSSL cipher list for TLS 1.2
 * and below. The engine takes the two as separate options.
 */
function splitCiphers(ciphers: string): { list: string; suites: string } {
  const list: string[] = [];
  const suites: string[] = [];
  for (const name of ciphers.split(':')) {
    if (name === '') continue;
    (name.startsWith('TLS_') || name.startsWith('!TLS_') ? suites : list).push(name);
  }
  return { list: list.join(':'), suites: suites.join(':') };
}

/**
 * Project for the native @morojs/engine serve() options.ssl, which accepts
 * BOTH shapes (file paths and inline PEM) and prefers inline. Everything the
 * engine has an option for is passed through; the engine decides.
 *
 * The engine takes ONE CA per slot (`ca_file_name` / `ca`). A list of
 * certificates is handed over as one PEM bundle, which the engine reads in
 * full, so every CA of the list is trusted as on the Node servers; a list of
 * CA files is read here for the same reason.
 */
export function sslForEngine(ssl: NormalizedSSLConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (ssl.keyFile) out.key_file_name = ssl.keyFile;
  if (ssl.certFile) out.cert_file_name = ssl.certFile;
  if (ssl.key) out.key = ssl.key;
  if (ssl.cert) out.cert = ssl.cert;
  if (ssl.ca && ssl.ca[0]) {
    out.ca = ssl.ca.length === 1 ? ssl.ca[0] : pemBundle(ssl.ca);
  } else if (ssl.caFile && ssl.caFile[0]) {
    if (ssl.caFile.length === 1) out.ca_file_name = ssl.caFile[0];
    else out.ca = pemBundle(ssl.caFile.map(file => readFileSync(file)));
  }
  if (ssl.passphrase) out.passphrase = ssl.passphrase;
  if (ssl.minVersion) out.minVersion = ssl.minVersion;
  if (ssl.maxVersion) out.maxVersion = ssl.maxVersion;
  if (ssl.requestCert !== undefined) out.requestCert = ssl.requestCert;
  if (ssl.rejectUnauthorized !== undefined) out.rejectUnauthorized = ssl.rejectUnauthorized;
  // Revocation lists: the engine takes one PEM value holding one list or
  // several, so a list of them is handed over as one bundle, like `ca`.
  if (ssl.crl !== undefined) {
    const lists = toArray(ssl.crl) ?? [];
    if (lists.length === 1 && lists[0] !== undefined) out.crl = lists[0];
    else if (lists.length > 1) out.crl = pemBundle(lists);
  }
  if (ssl.ticketKeys) out.ticketKeys = ssl.ticketKeys;
  // Cipher and curve policy. What an engine build does not apply of the
  // policy, engineUnappliedSSLKeys() names for the start-up warning.
  if (ssl.ciphers) {
    const { list, suites } = splitCiphers(ssl.ciphers);
    if (list) out.ciphers = list;
    if (suites) out.ciphersuites = suites;
  }
  if (ssl.ecdhCurve) out.ecdhCurve = ssl.ecdhCurve;
  return out;
}
