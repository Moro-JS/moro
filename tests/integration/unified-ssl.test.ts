// @ts-nocheck
// Integration - the unified server.ssl config flows to whichever runtime
// serves. One config (inline PEM and file-path variants) is driven over HTTPS
// against the native engine and the Node https server, asserting parity, that
// req.secure/protocol report https, and that a plain HTTP request to the TLS
// port is rejected. The engine leg self-skips when the engine is absent.
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { createApp } from '../../src/index.js';
import { loadConfigWithOptions, resetConfig } from '../../src/core/config/index.js';
import {
  engineUnappliedSSLKeys,
  normalizeSSLConfig,
  sslForEngine,
  sslForNode,
} from '../../src/core/http/utils/ssl-config.js';
import { MoroLogger, logger as globalLogger } from '../../src/core/logger/index.js';
import { closeApp, createTestPort } from '../setup.js';
import { describeEngine, engineLoadable } from './engine-test-utils.js';
import { loadNativeEngine } from '../../src/core/utilities/package-utils.js';
import { httpsRequest, tlsProbe, fixture, fixturePath } from '../utils/tls-client.js';
import * as http from 'http';

const testPort = () => createTestPort();
const listen = (app: any, port: number) =>
  new Promise<void>(resolve => app.listen(port, () => resolve()));

const inlineSSL = () => ({ key: fixture('localhost.key'), cert: fixture('localhost.pem') });
const fileSSL = () => ({
  keyFile: fixturePath('localhost.key'),
  certFile: fixturePath('localhost.pem'),
});
// The underscore spelling of the file-path shape, still accepted by server.ssl
const underscoreFileSSL = () => ({
  key_file_name: fixturePath('localhost.key'),
  cert_file_name: fixturePath('localhost.pem'),
});

function registerRoutes(app: any) {
  app.get('/who', (req: any) => ({ secure: req.secure, protocol: req.protocol }));
  app.post('/echo', (req: any) => ({ received: req.body }));
}

describeEngine('Unified SSL config on the native engine', () => {
  let app: any;
  afterEach(async () => {
    resetConfig();
    if (app) {
      await closeApp(app);
      app = null;
    }
  });

  for (const [label, ssl] of [
    ['inline PEM', inlineSSL],
    ['file paths', fileSSL],
    ['key_file_name/cert_file_name paths', underscoreFileSSL],
  ] as const) {
    it(`serves HTTPS with ${label} ssl config ON THE ENGINE (no silent Node fallback)`, async () => {
      const port = testPort();
      app = await createApp({ logger: { level: 'fatal' }, server: { engine: 'moro', ssl: ssl() } });
      registerRoutes(app);
      await listen(app, port);

      // A TLS misconfiguration makes the engine's serve() throw, and the
      // framework then boots Node https - which still answers HTTPS, so the
      // request below alone cannot tell the two apart. Pin the server kind.
      const kind = app.getServerKind();
      expect(kind.fallbackReason).toBeUndefined();
      expect(kind.server).toBe('engine');

      const res = await httpsRequest(port, '/who');
      expect(res.status).toBe(200);
      const body = res.json();
      expect(body.secure).toBe(true);
      expect(body.protocol).toBe('https');
    });
  }

  it('round-trips a POST body over TLS', async () => {
    const port = testPort();
    app = await createApp({
      logger: { level: 'fatal' },
      server: { engine: 'moro', ssl: inlineSSL() },
    });
    registerRoutes(app);
    await listen(app, port);

    const res = await httpsRequest(port, '/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1, b: 'two' }),
    });
    expect(res.status).toBe(200);
    expect(res.json().received).toEqual({ a: 1, b: 'two' });
  });

  it('rejects a plain HTTP request to the TLS port', async () => {
    const port = testPort();
    app = await createApp({
      logger: { level: 'fatal' },
      server: { engine: 'moro', ssl: inlineSSL() },
    });
    registerRoutes(app);
    await listen(app, port);

    const closedWithoutResponse = await new Promise<boolean>(resolve => {
      const req = http.get({ host: '127.0.0.1', port, path: '/who' }, res => {
        res.resume();
        resolve(false); // got an HTTP response - TLS port answered plaintext (bad)
      });
      req.on('error', () => resolve(true)); // connection reset / parse error (expected)
      req.setTimeout(3000, () => {
        req.destroy();
        resolve(true);
      });
    });
    expect(closedWithoutResponse).toBe(true);
  });
});

// The Node https server is ABI-independent (no addon), so this always runs.
describe('Unified SSL config on the Node https server', () => {
  let app: any;
  afterEach(async () => {
    resetConfig();
    if (app) {
      await closeApp(app);
      app = null;
    }
  });

  it('serves HTTPS via engine: node with the same config shape', async () => {
    const port = testPort();
    app = await createApp({
      logger: { level: 'fatal' },
      server: { engine: 'node', ssl: inlineSSL() },
    });
    registerRoutes(app);
    await listen(app, port);

    const res = await httpsRequest(port, '/who');
    expect(res.status).toBe(200);
    expect(res.json().secure).toBe(true);
  });

  it('boots with file-path ssl on the Node server too', async () => {
    const port = testPort();
    app = await createApp({
      logger: { level: 'fatal' },
      server: { engine: 'node', ssl: fileSSL() },
    });
    registerRoutes(app);
    await listen(app, port);
    const res = await httpsRequest(port, '/who');
    expect(res.status).toBe(200);
  });
});

// The same server.ssl gives the same TLS listener on every server: the Node
// https server, the HTTP/2 server and the native engine. Each case boots the
// servers one after another and holds every one of them to the same answers.
const TLS_BACKENDS: Array<{
  id: string;
  server: Record<string, unknown>;
  alpn: 'http/1.1' | 'h2';
}> = [
  { id: 'node', server: { engine: 'node' }, alpn: 'http/1.1' },
  { id: 'http2', server: { engine: 'node', http2: true }, alpn: 'h2' },
  ...(engineLoadable
    ? [{ id: 'engine', server: { engine: 'moro' }, alpn: 'http/1.1' as const }]
    : []),
];
// Engines that advertise tlsPolicy take `ciphers` and `ecdhCurve`. An older
// engine has no option for them: its listener runs without them, and the
// start-up warning names them with the other keys it does not apply.
const engineTlsPolicy = loadNativeEngine()?.capabilities?.tlsPolicy === true;
// `maxVersion` and `crl` came to the engine together (tlsCrl), and
// `ticketKeys` with the release that brought TLS reload (tlsReload). On an
// engine older than that the key is not applied, so what it does is asserted
// on the Node.js servers only.
const engineTlsCrl = loadNativeEngine()?.capabilities?.tlsCrl === true;
const engineTicketKeys = loadNativeEngine()?.capabilities?.tlsReload === true;
const backendsWith = (onEngine: boolean) => TLS_BACKENDS.filter(b => b.id !== 'engine' || onEngine);

describe('server.ssl policy on every server', () => {
  let app: any;
  afterEach(async () => {
    resetConfig();
    if (app) {
      await closeApp(app);
      app = null;
    }
  });

  async function boot(backend: (typeof TLS_BACKENDS)[number], ssl: Record<string, unknown>) {
    resetConfig();
    const port = testPort();
    app = await createApp({
      logger: { level: 'fatal' },
      autoDiscover: false,
      server: { ...backend.server, ssl: { ...inlineSSL(), ...ssl } },
    });
    app.get('/', () => ({ ok: true }));
    await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
    expect(app.getServerKind().server).toBe(backend.id);
    return port;
  }

  async function shutdown() {
    await closeApp(app);
    app = null;
  }

  it('requires a client certificate that verifies when requestCert and rejectUnauthorized are set', async () => {
    // Two trusted issuers: the test CA, and a self-signed certificate that is
    // its own issuer. A client holding the second is trusted only when the
    // whole `ca` list reaches the listener.
    const mtls = {
      ca: [fixture('ca.pem'), fixture('selfsigned.pem')],
      requestCert: true,
      rejectUnauthorized: true,
    };
    const trusted = { key: fixture('selfsigned.key'), cert: fixture('selfsigned.pem') };
    const untrusted = { key: fixture('ed448.key'), cert: fixture('ed448.pem') };

    const seen: Record<string, unknown> = {};
    for (const backend of TLS_BACKENDS) {
      const port = await boot(backend, mtls);
      seen[backend.id] = {
        withoutCertificate: (await tlsProbe(port, { alpn: backend.alpn })).ok,
        withTrustedCertificate: (await tlsProbe(port, { alpn: backend.alpn, ...trusted })).ok,
        withUntrustedCertificate: (await tlsProbe(port, { alpn: backend.alpn, ...untrusted })).ok,
      };
      await shutdown();
    }

    for (const backend of TLS_BACKENDS) {
      expect({ backend: backend.id, ...(seen[backend.id] as object) }).toEqual({
        backend: backend.id,
        withoutCertificate: false,
        withTrustedCertificate: true,
        withUntrustedCertificate: false,
      });
    }
  });

  it('refuses TLS 1.2 when minVersion is TLSv1.3', async () => {
    const seen: Record<string, unknown> = {};
    for (const backend of TLS_BACKENDS) {
      const port = await boot(backend, { minVersion: 'TLSv1.3' });
      const tls12 = await tlsProbe(port, { alpn: backend.alpn, maxVersion: 'TLSv1.2' });
      const tls13 = await tlsProbe(port, { alpn: backend.alpn });
      seen[backend.id] = { tls12: tls12.ok, tls13: tls13.ok, protocol: tls13.protocol };
      await shutdown();
    }

    for (const backend of TLS_BACKENDS) {
      expect({ backend: backend.id, ...(seen[backend.id] as object) }).toEqual({
        backend: backend.id,
        tls12: false,
        tls13: true,
        protocol: 'TLSv1.3',
      });
    }
  });

  it('negotiates only the configured ciphers', async () => {
    // One TLS 1.2 cipher and one TLS 1.3 suite, neither the default choice
    const ciphers = 'ECDHE-ECDSA-AES256-GCM-SHA384:TLS_CHACHA20_POLY1305_SHA256';

    const backends = TLS_BACKENDS.filter(b => b.id !== 'engine' || engineTlsPolicy);
    const seen: Record<string, unknown> = {};
    for (const backend of backends) {
      const port = await boot(backend, { ciphers });
      const tls12 = await tlsProbe(port, { alpn: backend.alpn, maxVersion: 'TLSv1.2' });
      const tls13 = await tlsProbe(port, { alpn: backend.alpn, minVersion: 'TLSv1.3' });
      // A client that offers only a cipher outside the list has nothing in common
      const other = await tlsProbe(port, {
        alpn: backend.alpn,
        maxVersion: 'TLSv1.2',
        ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256',
      });
      seen[backend.id] = { tls12: tls12.cipher, tls13: tls13.cipher, outsideTheList: other.ok };
      await shutdown();
    }

    for (const backend of backends) {
      expect({ backend: backend.id, ...(seen[backend.id] as object) }).toEqual({
        backend: backend.id,
        tls12: 'ECDHE-ECDSA-AES256-GCM-SHA384',
        tls13: 'TLS_CHACHA20_POLY1305_SHA256',
        outsideTheList: false,
      });
    }
  });

  it('accepts no TLS 1.3 when maxVersion is TLSv1.2', async () => {
    for (const backend of backendsWith(engineTlsCrl)) {
      const port = await boot(backend, { maxVersion: 'TLSv1.2' });
      const tls13 = await tlsProbe(port, { alpn: backend.alpn, minVersion: 'TLSv1.3' });
      const tls12 = await tlsProbe(port, { alpn: backend.alpn });
      expect({
        backend: backend.id,
        tls13: tls13.ok,
        tls12: tls12.ok,
        protocol: tls12.protocol,
      }).toEqual({ backend: backend.id, tls13: false, tls12: true, protocol: 'TLSv1.2' });
      await shutdown();
    }
  });

  it('refuses a client certificate that the crl lists', async () => {
    // Two leaves of one client CA; its revocation list names the second
    const mtls = { ca: fixture('client-ca.pem'), requestCert: true, rejectUnauthorized: true };
    const valid = { key: fixture('client.key'), cert: fixture('client.pem') };
    const revoked = { key: fixture('client-revoked.key'), cert: fixture('client-revoked.pem') };

    const backends = backendsWith(engineTlsCrl);
    const seen: Record<string, unknown> = {};
    for (const backend of backends) {
      let port = await boot(backend, mtls);
      const without = {
        valid: (await tlsProbe(port, { alpn: backend.alpn, ...valid })).ok,
        revoked: (await tlsProbe(port, { alpn: backend.alpn, ...revoked })).ok,
      };
      await shutdown();

      // Given as a list, the form that reaches the engine as one bundle
      port = await boot(backend, { ...mtls, crl: [fixture('client-ca.crl.pem')] });
      const withList = {
        valid: (await tlsProbe(port, { alpn: backend.alpn, ...valid })).ok,
        revoked: (await tlsProbe(port, { alpn: backend.alpn, ...revoked })).ok,
      };
      await shutdown();
      seen[backend.id] = { without, withList };
    }

    for (const backend of backends) {
      expect({ backend: backend.id, ...(seen[backend.id] as object) }).toEqual({
        backend: backend.id,
        without: { valid: true, revoked: true },
        withList: { valid: true, revoked: false },
      });
    }
  });

  it('puts a new crl in force when the certificate is reloaded with it', async () => {
    const mtls = { ca: fixture('client-ca.pem'), requestCert: true, rejectUnauthorized: true };
    const revoked = { key: fixture('client-revoked.key'), cert: fixture('client-revoked.pem') };

    for (const backend of backendsWith(engineTlsCrl)) {
      const port = await boot(backend, mtls);
      const before = (await tlsProbe(port, { alpn: backend.alpn, ...revoked })).ok;
      await app.reloadTLS({ ...inlineSSL(), crl: fixture('client-ca.crl.pem') });
      const after = (await tlsProbe(port, { alpn: backend.alpn, ...revoked })).ok;
      // The client CA and the demand for a certificate carried over
      const none = (await tlsProbe(port, { alpn: backend.alpn })).ok;
      expect({ backend: backend.id, before, after, none }).toEqual({
        backend: backend.id,
        before: true,
        after: false,
        none: false,
      });
      await shutdown();
    }
  });
});

// server.ssl.ticketKeys: listeners given the same keys resume each other's
// TLS sessions, which is what lets a client that reconnects to another
// cluster worker or another replica skip the full handshake.
describe('server.ssl.ticketKeys', () => {
  const tls = require('tls');
  const KEYS = Buffer.alloc(48, 7);
  const apps: any[] = [];

  afterEach(async () => {
    resetConfig();
    while (apps.length > 0) await closeApp(apps.pop());
  });

  async function boot(backend: (typeof TLS_BACKENDS)[number], ssl: Record<string, unknown>) {
    resetConfig();
    const port = testPort();
    const app: any = await createApp({
      logger: { level: 'fatal' },
      autoDiscover: false,
      server: { ...backend.server, ssl: { ...inlineSSL(), ...ssl } },
    });
    apps.push(app);
    app.get('/', () => ({ ok: true }));
    await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
    expect(app.getServerKind().server).toBe(backend.id);
    return port;
  }

  // One connection: what it was given to resume with, and whether the server
  // resumed the session it was offered. A request is sent because a TLS 1.3
  // server may hand out its ticket only with its first answer.
  function connect(
    port: number,
    alpn: 'http/1.1' | 'h2',
    version: string,
    session?: Buffer
  ): Promise<{ session?: Buffer; reused: boolean }> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: '127.0.0.1',
        port,
        servername: 'localhost',
        ca: fixture('ca.pem'),
        ALPNProtocols: [alpn],
        minVersion: version,
        maxVersion: version,
        ...(session ? { session } : {}),
      });
      let reused = false;
      let ticket: Buffer | undefined;
      let answered = false;
      const done = () => {
        if (!answered || (!session && !ticket)) return;
        clearTimeout(timer);
        socket.destroy();
        resolve({ session: ticket, reused });
      };
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('no answer, or no session ticket, within 5 s'));
      }, 5000);
      socket.once('secureConnect', () => {
        reused = socket.isSessionReused();
        socket.write(
          alpn === 'h2'
            ? 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'
            : 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'
        );
      });
      socket.on('session', (s: Buffer) => {
        ticket = s;
        done();
      });
      socket.once('data', () => {
        answered = true;
        done();
      });
      socket.once('error', (err: Error) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  for (const version of ['TLSv1.3', 'TLSv1.2']) {
    it(`a session made with one listener is resumed by another that has the same keys (${version})`, async () => {
      const backends = backendsWith(engineTicketKeys);
      const seen: Record<string, unknown> = {};
      for (const backend of backends) {
        const first = await boot(backend, { ticketKeys: KEYS });
        // The same keys, in the text form an environment variable carries
        const sameKeys = await boot(backend, { ticketKeys: KEYS.toString('base64') });
        const ownKeys = await boot(backend, {});

        const { session } = await connect(first, backend.alpn, version);
        seen[backend.id] = {
          sameListener: (await connect(first, backend.alpn, version, session)).reused,
          sameKeys: (await connect(sameKeys, backend.alpn, version, session)).reused,
          ownKeys: (await connect(ownKeys, backend.alpn, version, session)).reused,
        };
        while (apps.length > 0) await closeApp(apps.pop());
      }

      for (const backend of backends) {
        expect({ backend: backend.id, ...(seen[backend.id] as object) }).toEqual({
          backend: backend.id,
          sameListener: true,
          sameKeys: true,
          ownKeys: false,
        });
      }
    });
  }

  it('keeps resuming sessions after the certificate is reloaded', async () => {
    for (const backend of backendsWith(engineTicketKeys)) {
      const port = await boot(backend, { ticketKeys: KEYS });
      const { session } = await connect(port, backend.alpn, 'TLSv1.3');
      await apps[0].reloadTLS(inlineSSL());
      expect({
        backend: backend.id,
        reused: (await connect(port, backend.alpn, 'TLSv1.3', session)).reused,
      }).toEqual({ backend: backend.id, reused: true });
      while (apps.length > 0) await closeApp(apps.pop());
    }
  });

  it('takes 48 bytes, or their base64 or hex text, and nothing else', () => {
    for (const ticketKeys of [
      KEYS,
      new Uint8Array(KEYS),
      KEYS.toString('base64'),
      KEYS.toString('hex'),
    ]) {
      resetConfig();
      const config = loadConfigWithOptions({
        server: { ssl: { ...fileSSL(), ticketKeys } },
      } as any);
      expect(Buffer.isBuffer(config.server.ssl.ticketKeys)).toBe(true);
      expect(config.server.ssl.ticketKeys.equals(KEYS)).toBe(true);

      const normalized = normalizeSSLConfig(config.server.ssl, undefined, globalLogger);
      expect(sslForNode(normalized).ticketKeys.equals(KEYS)).toBe(true);
      expect((sslForEngine(normalized).ticketKeys as Buffer).equals(KEYS)).toBe(true);
    }

    const secret = 'c2VjcmV0LXRoYXQtaXMtbm90LWZvcnR5LWVpZ2h0LWJ5dGVz';
    for (const ticketKeys of [Buffer.alloc(32, 1), secret, 'not keys', 48, {}]) {
      resetConfig();
      let message = '';
      try {
        loadConfigWithOptions({ server: { ssl: { ...fileSSL(), ticketKeys } } } as any);
      } catch (error) {
        message = String((error as Error).message);
      }
      expect(message).toMatch(/server\.ssl\.ticketKeys must be exactly 48 bytes/);
      // The keys are a secret: a rejected value is not echoed
      expect(message).not.toContain(secret);
    }

    // An ssl config handed over directly is held to the same rule
    expect(() => normalizeSSLConfig(null, { ...inlineSSL(), ticketKeys: 'short' } as any)).toThrow(
      /options\.https\.ticketKeys must be exactly 48 bytes/
    );
  });
});

// Every server.ssl key reaches the TLS layer of the Node.js servers. The
// native engine has no option for `sigalgs` and always uses the server's
// cipher order; what it does not apply, and any key the framework does not
// read at all, is named in a start-up warning, so a policy that is configured
// but absent is never silent.
describe('server.ssl options and what applies them', () => {
  const POLICY = {
    maxVersion: 'TLSv1.3',
    ciphers: 'ECDHE-ECDSA-AES256-GCM-SHA384',
    honorCipherOrder: true,
    ecdhCurve: 'P-384',
    sigalgs: 'ecdsa_secp256r1_sha256',
    crl: '-----BEGIN X509 CRL-----',
  };
  const NOT_READ = { dhparam: 'x', sessionTimeout: 300, cipherz: 'typo' };

  // warn() is an instance property (a noop below the active level), so raise
  // the level and observe the shared private log(level, message) sink.
  const captureWarnings = () => {
    globalLogger.setLevel('warn');
    const spy = jest.spyOn(MoroLogger.prototype as any, 'log').mockImplementation(() => {});
    return () => spy.mock.calls.filter(c => c[0] === 'warn').map(c => String(c[1]));
  };

  let app: any;
  afterEach(async () => {
    jest.restoreAllMocks();
    globalLogger.setLevel('error');
    resetConfig();
    if (app) {
      await closeApp(app);
      app = null;
    }
  });

  it('keeps the handshake-policy keys in the configuration and hands them to Node as written', () => {
    const warnings = captureWarnings();

    const config = loadConfigWithOptions({
      server: { ssl: { ...fileSSL(), minVersion: 'TLSv1.2', ...POLICY } },
    } as any);

    expect(config.server.ssl).toMatchObject(POLICY);
    expect(warnings().filter(m => m.includes('NOT applied'))).toEqual([]);

    const normalized = normalizeSSLConfig(config.server.ssl, undefined, globalLogger);
    expect(sslForNode(normalized)).toMatchObject({ minVersion: 'TLSv1.2', ...POLICY });
    // The engine takes the version bound, the cipher list, the curves and
    // the revocation list
    const forEngine = sslForEngine(normalized);
    expect(forEngine).toMatchObject({
      maxVersion: POLICY.maxVersion,
      ciphers: POLICY.ciphers,
      ecdhCurve: POLICY.ecdhCurve,
      crl: POLICY.crl,
    });
    expect(forEngine).not.toHaveProperty('sigalgs');
    expect(forEngine).not.toHaveProperty('honorCipherOrder');
  });

  it('hands the engine several revocation lists as one PEM bundle', () => {
    const lists = ['-----BEGIN X509 CRL-----\nA\n-----END X509 CRL-----', Buffer.from('LIST-B')];
    const normalized = normalizeSSLConfig({ ...inlineSSL(), crl: lists } as any);
    const crl = sslForEngine(normalized).crl as Buffer;

    expect(Buffer.isBuffer(crl)).toBe(true);
    expect(crl.toString()).toBe(`${lists[0]}\nLIST-B\n`);
    // Node takes the list as it is
    expect(sslForNode(normalized).crl).toBe(lists);
  });

  it('knows what an engine build does not apply', () => {
    const everything = normalizeSSLConfig({ ...inlineSSL(), ...POLICY } as any);
    const current = { tlsPolicy: true, tlsCrl: true };

    expect(engineUnappliedSSLKeys(everything, current)).toEqual(['sigalgs']);
    // The server's cipher order is the engine's own: only `false` is unmet
    expect(
      engineUnappliedSSLKeys(
        { ...everything, sigalgs: undefined, honorCipherOrder: false },
        current
      )
    ).toEqual(['honorCipherOrder']);
    // An engine before 1.2.0 reads neither maxVersion nor crl
    expect(engineUnappliedSSLKeys(everything, { tlsPolicy: true, tlsCrl: false })).toEqual([
      'maxVersion',
      'crl',
      'sigalgs',
    ]);
    expect(engineUnappliedSSLKeys(everything, {})).toEqual([
      'maxVersion',
      'crl',
      'sigalgs',
      'ciphers',
      'ecdhCurve',
    ]);
  });

  it('rejects a maxVersion below minVersion', () => {
    expect(() =>
      loadConfigWithOptions({
        server: { ssl: { ...fileSSL(), minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' } },
      } as any)
    ).toThrow(/server\.ssl\.maxVersion/);
  });

  it('names every server.ssl key that is set but not read', () => {
    const warnings = captureWarnings();

    const config = loadConfigWithOptions({
      server: { ssl: { ...fileSSL(), minVersion: 'TLSv1.3', ...NOT_READ } },
    } as any);

    const hit = warnings().filter(m => m.includes('NOT applied'));
    expect(hit).toHaveLength(1);
    expect(hit[0]).toContain('server.ssl');
    for (const key of Object.keys(NOT_READ)) {
      expect(hit[0]).toContain(`'${key}'`);
    }
    expect(hit[0]).not.toContain("'minVersion'");
    expect(hit[0]).not.toContain("'keyFile'");

    // The options are reported, not passed through
    for (const key of Object.keys(NOT_READ)) {
      expect(config.server.ssl).not.toHaveProperty(key);
    }
    expect(config.server.ssl.minVersion).toBe('TLSv1.3');
  });

  it('says nothing for a config made of supported keys', () => {
    const warnings = captureWarnings();

    loadConfigWithOptions({
      server: {
        ssl: {
          ...fileSSL(),
          caFile: fixturePath('localhost.pem'),
          passphrase: 'x',
          minVersion: 'TLSv1.2',
          requestCert: true,
          rejectUnauthorized: false,
          library: 'auto',
          watch: { debounceMs: 500 },
        },
      },
    } as any);
    normalizeSSLConfig(underscoreFileSSL(), undefined, globalLogger);
    normalizeSSLConfig(null, { ...inlineSSL(), ciphers: undefined } as any, globalLogger);

    expect(warnings().filter(m => m.includes('NOT applied'))).toEqual([]);
  });

  it('names them for an ssl config handed over directly (options.https)', () => {
    const warn = jest.fn();

    const ssl = normalizeSSLConfig(
      null,
      { ...inlineSSL(), dhparam: NOT_READ.dhparam, cipherz: NOT_READ.cipherz } as any,
      { warn } as any
    );

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain('options.https');
    expect(message).toContain("'dhparam'");
    expect(message).toContain("'cipherz'");
    expect(message).toContain('NOT applied');
    expect(ssl).not.toHaveProperty('dhparam');
    expect(ssl).not.toHaveProperty('cipherz');
  });

  (engineLoadable ? it : it.skip)(
    'names the keys the native engine does not apply, and no others',
    async () => {
      const warnings = captureWarnings();

      const port = testPort();
      app = await createApp({
        logger: { level: 'warn' },
        autoDiscover: false,
        server: {
          engine: 'moro',
          ssl: {
            ...inlineSSL(),
            maxVersion: 'TLSv1.3',
            honorCipherOrder: true,
            sigalgs: 'ecdsa_secp256r1_sha256',
            ciphers: 'ECDHE-ECDSA-AES256-GCM-SHA384',
            ecdhCurve: 'P-384',
            ca: fixture('client-ca.pem'),
            crl: fixture('client-ca.crl.pem'),
            ticketKeys: Buffer.alloc(48, 1),
          },
        },
      });
      await listen(app, port);
      expect(app.getServerKind().server).toBe('engine');

      const hit = warnings().filter(m => m.includes('NOT applied by the native engine'));
      expect(hit).toHaveLength(1);
      expect(hit[0]).toContain('server.ssl.sigalgs');
      for (const applied of ['honorCipherOrder', 'ticketKeys']) {
        expect(hit[0]).not.toContain(applied);
      }
      // An engine from before tlsCrl has no option for these two either
      for (const key of ['server.ssl.maxVersion', 'server.ssl.crl']) {
        if (engineTlsCrl) expect(hit[0]).not.toContain(key);
        else expect(hit[0]).toContain(key);
      }
      if (engineTlsPolicy) {
        expect(hit[0]).not.toContain('ciphers');
        expect(hit[0]).not.toContain('ecdhCurve');
      } else {
        expect(hit[0]).toContain('server.ssl.ciphers');
        expect(hit[0]).toContain('server.ssl.ecdhCurve');
      }
    }
  );
});
