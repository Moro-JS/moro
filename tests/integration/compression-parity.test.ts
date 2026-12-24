// @ts-nocheck
// Integration - response compression works uniformly on the native engine
// (parity with the Node path, which already compressed). Verifies gzip/brotli
// negotiation, that decompressed bodies are byte-identical, that small and
// non-compressible responses are skipped, and that Vary is set.
import { describe, it, expect, afterEach } from '@jest/globals';
import { createApp } from '../../src/index.js';
import { resetConfig } from '../../src/core/config/index.js';
import { closeApp, createTestPort } from '../setup.js';
import { describeEngine } from './engine-test-utils.js';
import * as zlib from 'zlib';
import * as http from 'http';
import * as crypto from 'crypto';

const testPort = () => createTestPort();
const listen = (app: any, port: number) =>
  new Promise<void>(resolve => app.listen(port, () => resolve()));

// Raw request (global fetch transparently decompresses, hiding content-encoding).
function rawGet(
  port: number,
  path: string,
  acceptEncoding: string
): Promise<{ status: number; headers: any; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path, headers: { 'accept-encoding': acceptEncoding } },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) })
        );
      }
    );
    req.on('error', reject);
  });
}

const decode = (buf: Buffer, enc?: string): Buffer =>
  enc === 'br'
    ? zlib.brotliDecompressSync(buf)
    : enc === 'gzip'
      ? zlib.gunzipSync(buf)
      : enc === 'deflate'
        ? zlib.inflateSync(buf)
        : buf;

describeEngine('Native engine response compression parity', () => {
  let app: any;
  afterEach(async () => {
    resetConfig();
    if (app) {
      await closeApp(app);
      app = null;
    }
  });

  async function bootWithCompression(port: number) {
    app = await createApp({
      logger: { level: 'fatal' },
      server: { engine: 'moro' },
      performance: { compression: { enabled: true, threshold: 100, level: 6 } },
    });
    app.get('/big', () => ({ success: true, data: 'x'.repeat(5000) }));
    app.get('/small', () => ({ success: true, data: 'tiny' }));
    app.get('/binary', (req: any, res: any) => {
      res.setHeader('content-type', 'application/octet-stream');
      res.send(Buffer.alloc(5000, 7));
    });
    await listen(app, port);
  }

  it('gzip: large body is compressed and decodes byte-identically', async () => {
    const port = testPort();
    await bootWithCompression(port);
    const res = await rawGet(port, '/big', 'gzip');
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(String(res.headers['vary'])).toMatch(/accept-encoding/i);
    const decoded = JSON.parse(decode(res.body, 'gzip').toString());
    expect(decoded.data.length).toBe(5000);
  });

  it('brotli is negotiated when offered', async () => {
    const port = testPort();
    await bootWithCompression(port);
    const res = await rawGet(port, '/big', 'br');
    expect(res.headers['content-encoding']).toBe('br');
    expect(JSON.parse(decode(res.body, 'br').toString()).success).toBe(true);
  });

  it('a below-threshold body is NOT compressed', async () => {
    const port = testPort();
    await bootWithCompression(port);
    const res = await rawGet(port, '/small', 'gzip, br');
    expect(res.headers['content-encoding']).toBeUndefined();
  });

  it('a non-compressible content type is NOT compressed', async () => {
    const port = testPort();
    await bootWithCompression(port);
    const res = await rawGet(port, '/binary', 'gzip, br');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.length).toBe(5000);
  });

  it('identity / no acceptable encoding leaves the body raw', async () => {
    const port = testPort();
    await bootWithCompression(port);
    const res = await rawGet(port, '/big', 'identity');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(res.body.toString()).success).toBe(true);
  });

  it('compression disabled (default) sends raw', async () => {
    const port = testPort();
    app = await createApp({ logger: { level: 'fatal' }, server: { engine: 'moro' } });
    app.get('/big', () => ({ success: true, data: 'x'.repeat(5000) }));
    await listen(app, port);
    const res = await rawGet(port, '/big', 'gzip, br');
    expect(res.headers['content-encoding']).toBeUndefined();
  });

  // At the fast levels an engine of 1.4.1 or later compresses replies itself;
  // an earlier one leaves them to Node. A client cannot tell.
  describe('at a fast level', () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: i,
      name: `Müller ${i}`,
      tags: ['a'],
    }));
    const html = `<ul>${rows.map(r => `<li class="row">${r.name}</li>`).join('')}</ul>`;

    async function boot(port: number, compression: any = {}) {
      app = await createApp({
        logger: { level: 'fatal' },
        server: { engine: 'moro' },
        performance: { compression: { enabled: true, threshold: 1024, level: 1, ...compression } },
      });
      app.get('/json', () => ({ rows }));
      app.get('/created', (_req: any, res: any) => res.status(201).json({ rows }));
      app.get('/html', (_req: any, res: any) => {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.setHeader('vary', 'Cookie');
        res.send(html);
      });
      app.get('/noise', (_req: any, res: any) => {
        res.setHeader('content-type', 'text/plain');
        res.send(crypto.randomBytes(3000).toString('latin1'));
      });
      await listen(app, port);
    }

    const head = (port: number, path: string, accept: string) =>
      new Promise<any>((resolve, reject) => {
        http
          .request(
            {
              method: 'HEAD',
              port,
              host: '127.0.0.1',
              path,
              headers: { 'accept-encoding': accept },
            },
            res => {
              let bytes = 0;
              res.on('data', c => (bytes += c.length));
              res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes }));
            }
          )
          .on('error', reject)
          .end();
      });

    it.each([
      ['br, gzip', 'br'],
      ['gzip', 'gzip'],
    ])('accept-encoding %s: replies decode to what was sent', async (accept, encoding) => {
      const port = testPort();
      await boot(port, { encodings: ['br', 'gzip'] });
      for (const native of [true, false]) {
        if (!native) {
          await closeApp(app);
          resetConfig();
          await boot(port, { encodings: ['br', 'gzip'], native: false });
        }
        // Several on the way: the compressor's buffers are the thread's.
        const [json, created, page, ...more] = await Promise.all([
          rawGet(port, '/json', accept),
          rawGet(port, '/created', accept),
          rawGet(port, '/html', accept),
          ...Array.from({ length: 20 }, (_, i) =>
            rawGet(port, i % 2 ? '/json' : '/html', i % 3 ? accept : 'identity')
          ),
        ]);
        expect(json.status).toBe(200);
        expect(created.status).toBe(201);
        for (const res of [json, created, page]) {
          expect(res.headers['content-encoding']).toBe(encoding);
          expect(res.headers['content-length']).toBe(String(res.body.length));
        }
        expect(json.headers['content-type']).toMatch(/^application\/json/);
        expect(json.headers['vary']).toBe('Accept-Encoding');
        expect(page.headers['vary']).toBe('Cookie, Accept-Encoding');
        expect(JSON.parse(decode(json.body, encoding).toString()).rows).toEqual(rows);
        expect(JSON.parse(decode(created.body, encoding).toString()).rows).toEqual(rows);
        expect(decode(page.body, encoding).toString()).toBe(html);
        for (const res of more) {
          const text = decode(res.body, res.headers['content-encoding']).toString();
          if (text.startsWith('<')) expect(text).toBe(html);
          else expect(JSON.parse(text).rows).toEqual(rows);
        }
      }
    });

    it('HEAD has the headers of the compressed reply and no body', async () => {
      const port = testPort();
      await boot(port, { encodings: ['br', 'gzip'] });
      app.head('/json', (_req: any, res: any) => res.json({ rows }));
      const get = await rawGet(port, '/json', 'br');
      const res = await head(port, '/json', 'br');
      expect(res.status).toBe(200);
      expect(res.bytes).toBe(0);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['content-length']).toBe(String(get.body.length));
    });

    it('text that does not become smaller arrives as it was', async () => {
      const port = testPort();
      await boot(port);
      for (const accept of ['br', 'gzip']) {
        const res = await rawGet(port, '/noise', accept);
        expect(res.status).toBe(200);
        const text = decode(res.body, res.headers['content-encoding']).toString();
        expect(text.length).toBe(3000);
      }
    });
  });
});
