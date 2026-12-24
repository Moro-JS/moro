// @ts-nocheck
// Unit Tests - replies compressed by the engine itself (@morojs/engine 1.4.1,
// capabilities.compression).
//
// Where the settings ask for a fast encoder (gzip up to level 3, brotli up to
// quality 3, nothing else set) the reply goes out in one native call with the
// body as it is, and the engine encodes it. Every scenario is run against an
// engine without the capability as well: which of the two made the bytes must
// not show in the status, the headers or what the body decodes to.
import { describe, it, expect } from '@jest/globals';
import * as zlib from 'zlib';
import { MoroEngineServer } from '../../../src/core/http/moro-engine-server.js';
import { createFakeEngine, foldFlat } from '../../utils/fake-engine.js';
import { getEngineCapabilities } from '../../../src/core/utilities/package-utils.js';
import { createCompressionMiddleware } from '../../../src/core/middleware/built-in/compression/middleware.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const Q = zlib.constants.BROTLI_PARAM_QUALITY;

const OLD = { responseTemplates: true };
const NEW = { responseTemplates: true, compression: true };

const rows = (n: number) => ({
  items: Array.from({ length: n }, (_, i) => ({ id: i, name: `Item ${i}`, tags: ['a', 'b'] })),
});
const big = rows(80);
const bigJson = JSON.stringify(big);

const FAST = { enabled: true, level: 1, threshold: 1024, encodings: ['br', 'gzip'] };

function serverOn(engine, compression = FAST) {
  const server = new MoroEngineServer({
    engineModule: engine,
    capabilities: getEngineCapabilities(engine),
  });
  server.configurePerformance({ compression });
  return server;
}

async function run(
  handler,
  { capabilities = NEW, omitFunctions, compression = FAST } = {},
  simulate = {}
) {
  const engine = createFakeEngine({ capabilities, omitFunctions });
  const server = serverOn(engine, compression);
  let seen;
  server.setRouterHandler((req, res) => {
    seen = res;
    handler(req, res);
    return true;
  });
  const reqId = engine.simulate({ headers: { 'accept-encoding': 'gzip, br' }, ...simulate });
  // By the clock, not by turns of the loop: a large body is encoded on another
  // thread, which has to get a processor first.
  const end = Date.now() + 10_000;
  while (engine.requests.get(reqId).ops.length === 0 && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  await tick();
  const ops = engine.requests.get(reqId).ops;
  expect(ops).toHaveLength(1);
  const op = ops[0];
  const headers = foldFlat(op.headersFlat);
  const encoding = headers['content-encoding']?.[0];
  const bytes = Buffer.from(op.body ?? '');
  const text =
    encoding === 'br'
      ? zlib.brotliDecompressSync(bytes).toString()
      : encoding === 'gzip'
        ? zlib.gunzipSync(bytes).toString()
        : bytes.toString();
  return { engine, res: seen, op, headers, encoding, text };
}

describe('replies compressed by the engine', () => {
  it('json() goes out through a prepared reply, in the encoding the server prefers', async () => {
    const r = await run((_req, res) => res.json(big));
    expect(r.op).toMatchObject({ status: 200, viaTemplate: true, engineEncoded: true });
    expect(r.headers).toEqual({
      'content-type': ['application/json'],
      'content-encoding': ['br'],
      vary: ['Accept-Encoding'],
    });
    expect(r.text).toBe(bigJson);
    expect(r.engine.encodeCalls).toEqual([2]);
  });

  it('gzip for a client that takes no brotli, and nothing for one that takes neither', async () => {
    const gzip = await run(
      (_req, res) => res.json(big),
      {},
      { headers: { 'accept-encoding': 'gzip' } }
    );
    expect(gzip.encoding).toBe('gzip');
    expect(gzip.op.engineEncoded).toBe(true);
    expect(gzip.text).toBe(bigJson);
    for (const headers of [
      {},
      { 'accept-encoding': 'identity' },
      { 'accept-encoding': 'br;q=0, gzip;q=0' },
    ]) {
      const none = await run((_req, res) => res.json(big), {}, { headers });
      expect(none.encoding).toBeUndefined();
      expect(none.engine.encodeCalls).toEqual([]);
      expect(none.text).toBe(bigJson);
    }
  });

  it('what was sent can be read from the response afterwards', async () => {
    const { res } = await run((_req, r) => r.json(big));
    expect(res.headersSent).toBe(true);
    expect(res.getHeader('Content-Encoding')).toBe('br');
    expect(res.getHeader('vary')).toBe('Accept-Encoding');
    expect(res.getHeader('content-type')).toBe('application/json');
    expect(res.getHeader('etag')).toBeUndefined();
    expect({ ...res.responseHeaders }).toEqual({
      'content-type': 'application/json',
      'content-encoding': 'br',
      vary: 'Accept-Encoding',
    });
    // An uncompressed reply names neither.
    const plain = await run((_req, r) => r.json({ ok: 1 }));
    expect(plain.res.getHeader('content-encoding')).toBeUndefined();
    expect(plain.res.getHeader('vary')).toBeUndefined();
  });

  const text = 'The quick brown fox jumps over the lazy dog. '.repeat(60);
  const SCENARIOS = [
    ['json', (_q, r) => r.json(big)],
    ['json with a status', (_q, r) => r.status(201).json(big)],
    ['json under the threshold', (_q, r) => r.json({ ok: true })],
    ['json under the threshold that would shrink', (_q, r) => r.json({ t: 'a'.repeat(1000) })],
    ['json at the threshold', (_q, r) => r.json('a'.repeat(1022))],
    ['json over it in bytes, not in characters', (_q, r) => r.json('ü'.repeat(600))],
    ['json with text past Latin-1', (_q, r) => r.json({ t: 'Grüße, 世界 🌍 '.repeat(150) })],
    ['json with status 204', (_q, r) => r.status(204).json(big)],
    ['json of the framework envelope', (_q, r) => r.json({ success: true, data: big.items })],
    ['json(undefined)', (_q, r) => r.json(undefined)],
    [
      'json with a header of the app',
      (_q, r) => {
        r.setHeader('X-Trace', 'abc');
        r.json(big);
      },
    ],
    [
      'json with a Vary of the app',
      (_q, r) => {
        r.setHeader('Vary', 'Origin');
        r.json(big);
      },
    ],
    [
      'json with a cookie',
      (_q, r) => {
        r.cookie('a', 'b');
        r.json(big);
      },
    ],
    [
      'json already encoded by the app',
      (_q, r) => {
        r.setHeader('Content-Encoding', 'zstd');
        r.json(big);
      },
    ],
    ['send of text', (_q, r) => r.send(text)],
    ['send of a JSON string', (_q, r) => r.send(bigJson)],
    ['send of a Buffer', (_q, r) => r.send(Buffer.from(text))],
    [
      'send of a Buffer that is text',
      (_q, r) => {
        r.setHeader('Content-Type', 'text/html; charset=utf-8');
        r.send(Buffer.from(text));
      },
    ],
    [
      'send of HTML',
      (_q, r) => {
        r.setHeader('Content-Type', 'text/html; charset=utf-8');
        r.send(`<p>${text}</p>`);
      },
    ],
  ];
  for (const accept of ['gzip, br', 'gzip']) {
    it.each(SCENARIOS)(
      `the same reply with and without it (accept-encoding: ${accept}): %s`,
      async (_name, handler) => {
        const simulate = { headers: { 'accept-encoding': accept } };
        const before = await run(handler, { capabilities: OLD }, simulate);
        const after = await run(handler, {}, simulate);
        expect(before.engine.encodeCalls).toEqual([]);
        expect(after.op.status).toBe(before.op.status);
        expect(after.headers).toEqual(before.headers);
        expect(after.text).toBe(before.text);
        // Whatever was compressed before is compressed by the engine now.
        const byUs = before.encoding === 'br' || before.encoding === 'gzip';
        expect(after.op.engineEncoded === true).toBe(byUs);
      }
    );
  }

  it('a body that does not become smaller goes out as it would have before', async () => {
    // The engine is asked, says no, and the headers are what they were.
    const noise = Array.from({ length: 1600 }, (_, i) =>
      String.fromCharCode(0x21 + ((i * 7919 + ((i * i) % 97) * 31) % 90))
    ).join('');
    const engineSaysNo = { respondCompressed: () => false, respondPreparedCompressed: () => false };
    for (const setUp of [
      () => {},
      res => res.setHeader('Vary', 'Origin'),
      res => res.setHeader('X-A', '1'),
    ]) {
      const handler = (_req, res) => {
        setUp(res);
        res.send(noise);
      };
      const engine = Object.assign(createFakeEngine({ capabilities: NEW }), engineSaysNo);
      const server = serverOn(engine);
      server.setRouterHandler((req, res) => {
        handler(req, res);
        return true;
      });
      const reqId = engine.simulate({ headers: { 'accept-encoding': 'br' } });
      await tick();
      const [op] = engine.requests.get(reqId).ops;
      const before = await run(
        handler,
        { capabilities: OLD },
        { headers: { 'accept-encoding': 'br' } }
      );
      expect(foldFlat(op.headersFlat)).toEqual(before.headers);
      expect(Buffer.from(op.body).equals(Buffer.from(before.op.body))).toBe(true);
    }
  });

  describe('is left out', () => {
    const json = (_req, res) => res.json(big);
    const LEFT_TO_NODE = [
      ['at the default level', { enabled: true, level: 6, threshold: 1024 }],
      ['with native: false', { ...FAST, native: false }],
      [
        'with a window of the app',
        { ...FAST, encodings: ['gzip'], gzip: { level: 1, windowBits: 12 } },
      ],
      ['with a strategy of the app', { ...FAST, encodings: ['gzip'], gzip: { strategy: 1 } }],
      [
        'with a brotli mode of the app',
        {
          ...FAST,
          encodings: ['br'],
          brotli: { params: { [zlib.constants.BROTLI_PARAM_MODE]: 1 } },
        },
      ],
      [
        'with a higher brotli quality',
        { ...FAST, encodings: ['br'], brotli: { params: { [Q]: 5 } } },
      ],
      ['with a higher gzip level', { ...FAST, encodings: ['gzip'], gzip: { level: 9 } }],
      ['for deflate', { ...FAST, encodings: ['deflate'] }],
      ['when every body goes to the pool', { ...FAST, maxInlineBytes: 0 }],
      ['for a body over the inline size the app set', { ...FAST, maxInlineBytes: 1500 }],
    ];
    it.each(LEFT_TO_NODE)('%s', async (_name, compression) => {
      const r = await run(
        json,
        { compression },
        { headers: { 'accept-encoding': 'deflate, gzip, br' } }
      );
      expect(r.engine.encodeCalls).toEqual([]);
      expect(r.encoding).toBeDefined();
      if (r.encoding !== 'deflate') expect(r.text).toBe(bigJson);
    });

    it('for a body over 64 KB', async () => {
      const large = rows(2000);
      const r = await run((_req, res) => res.json(large));
      expect(JSON.stringify(large).length).toBeGreaterThan(65536);
      expect(r.engine.encodeCalls).toEqual([]);
      expect(r.encoding).toBe('br');
      expect(JSON.parse(r.text)).toEqual(large);
    });

    it('on an engine that says it can but has not the calls', async () => {
      for (const missing of ['respondCompressed', 'respondPreparedCompressed']) {
        const r = await run(json, { omitFunctions: [missing] });
        expect(r.engine.encodeCalls).toEqual([]);
        expect(r.encoding).toBe('br');
        expect(r.text).toBe(bigJson);
      }
    });
  });

  it('works on an engine without prepared replies', async () => {
    const r = await run((_req, res) => res.json(big), { capabilities: { compression: true } });
    expect(r.op.engineEncoded).toBe(true);
    expect(r.op.viaTemplate).toBeUndefined();
    expect(r.headers).toEqual({
      'content-type': ['application/json'],
      'content-encoding': ['br'],
      vary: ['Accept-Encoding'],
    });
    expect(r.text).toBe(bigJson);
  });

  it('takes a body up to 64 KB, past what Node compresses on the thread', async () => {
    const some = rows(700);
    const length = JSON.stringify(some).length;
    expect(length).toBeGreaterThan(16384);
    expect(length).toBeLessThan(65536);
    const r = await run((_req, res) => res.json(some));
    expect(r.op.engineEncoded).toBe(true);
    expect(JSON.parse(r.text)).toEqual(some);
  });

  it('one prepared reply for each status and encoding', async () => {
    const engine = createFakeEngine({ capabilities: NEW });
    const server = serverOn(engine);
    server.setRouterHandler((req, res) => {
      res.status(req.path === '/new' ? 201 : 200).json(big);
      return true;
    });
    for (let i = 0; i < 3; i++) {
      for (const path of ['/', '/new']) {
        for (const accept of ['br', 'gzip']) {
          engine.simulate({ path, headers: { 'accept-encoding': accept } });
        }
      }
    }
    await tick();
    const prepared = engine.prepareCalls.filter(c => c.headersFlat?.includes('content-encoding'));
    expect(prepared.map(c => `${c.status} ${c.headersFlat[3]}`).sort()).toEqual([
      '200 br',
      '200 gzip',
      '201 br',
      '201 gzip',
    ]);
  });

  it('serves the middleware as it does the server-wide setting', async () => {
    const mw = createCompressionMiddleware({ level: 1, encodings: ['gzip'] });
    const off = { compression: { enabled: false } };
    const r = await run((req, res) => mw(req, res, () => res.json(big)), off);
    expect(r.op.engineEncoded).toBe(true);
    expect(r.encoding).toBe('gzip');
    const kept = createCompressionMiddleware({ level: 1, encodings: ['gzip'], native: false });
    const n = await run((req, res) => kept(req, res, () => res.json(big)), off);
    expect(n.engine.encodeCalls).toEqual([]);
    expect(n.encoding).toBe('gzip');
    expect(n.text).toBe(bigJson);
  });
});
