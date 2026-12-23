// @ts-nocheck
// Integration - server.http3: the app's HTTPS server with HTTP/3 beside it.
// Node has no HTTP/3 client, and what a request over HTTP/3 is to a handler
// is the engine's business and tested there (test/http3.test.mjs): it arrives
// through the same callbacks as one over HTTP/1.1. What is tested here is the
// framework's part - that the setting reaches the engine, that clients are
// told, that a QUIC server is there on the UDP port and goes with the app.
import { describe, it, expect, afterEach } from '@jest/globals';
import * as dgram from 'dgram';
import { createApp } from '../../src/index.js';
import { resetConfig } from '../../src/core/config/index.js';
import { loadNativeEngine } from '../../src/core/utilities/package-utils.js';
import { closeApp, createTestPort } from '../setup.js';
import { httpsRequest, fixturePath } from '../utils/tls-client.js';

const served = loadNativeEngine()?.capabilities?.http3 === true;
const ssl = () => ({
  keyFile: fixturePath('localhost.key'),
  certFile: fixturePath('localhost.pem'),
});
const listen = (app: any, port: number) =>
  new Promise<void>(resolve => app.listen(port, () => resolve()));

/**
 * The QUIC versions the server on a UDP port speaks (RFC 9000 6), or null when
 * nothing answers: it is sent a first packet of a version nobody has.
 */
function quicVersions(port: number): Promise<number[] | null> {
  const packet = Buffer.alloc(1200);
  packet[0] = 0xc0;
  packet.writeUInt32BE(0x1a2a3a4a, 1);
  packet[5] = 8; // the destination's connection id, and the source's
  packet.write('12345678', 6);
  packet[14] = 8;
  packet.write('abcdefgh', 15);
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const done = (value: number[] | null) => {
      clearTimeout(timer);
      socket.close();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 500);
    socket.on('error', () => done(null));
    socket.on('message', m => {
      if ((m[0] & 0x80) === 0 || m.readUInt32BE(1) !== 0) return done(null);
      const versions: number[] = [];
      for (let at = 23; at + 4 <= m.length; at += 4) versions.push(m.readUInt32BE(at));
      done(versions);
    });
    socket.send(packet, port, '127.0.0.1');
  });
}

(served ? describe : describe.skip)('HTTP/3 beside the HTTPS server', () => {
  let app: any;
  afterEach(async () => {
    resetConfig();
    if (app) await closeApp(app);
    app = null;
  });
  const start = async (server: any) => {
    const port = createTestPort();
    app = await createApp({ logger: { level: 'fatal' }, server: { ssl: ssl(), ...server } } as any);
    app.get('/hello', () => ({ hello: 'world' }));
    await listen(app, port);
    return port;
  };

  it('serves QUIC on the UDP port and tells HTTPS clients so', async () => {
    const port = await start({ http3: true });
    expect(app.engine.protocols).toEqual(['h3', 'http/1.1']);
    const res = await httpsRequest(port, '/hello');
    expect(res.json()).toEqual({ hello: 'world' });
    expect(res.headers['alt-svc']).toBe(`h3=":${port}"; ma=86400`);
    expect(await quicVersions(port)).toContain(1);

    // A certificate change is for both.
    await app.reloadTLS();
    expect(await quicVersions(port)).toContain(1);

    await closeApp(app);
    app = null;
    expect(await quicVersions(port)).toBeNull();
  });

  it('altSvc is what clients are told: another port, or nothing', async () => {
    let port = await start({ http3: { altSvc: 'h3=":443"; ma=60' } });
    expect((await httpsRequest(port, '/hello')).headers['alt-svc']).toBe('h3=":443"; ma=60');
    await closeApp(app);
    resetConfig();
    port = await start({ http3: { altSvc: false } });
    expect((await httpsRequest(port, '/hello')).headers['alt-svc']).toBeUndefined();
    expect(await quicVersions(port)).toContain(1);
  });

  it('without the setting nothing listens on UDP and nothing is said', async () => {
    const port = await start({});
    expect((await httpsRequest(port, '/hello')).headers['alt-svc']).toBeUndefined();
    expect(await quicVersions(port)).toBeNull();
  });
});
