// gRPC served by MoroJS itself (`adapter: 'engine'`). That it answers a client
// as the grpc-js adapter does is what grpc.test.ts runs against all of them;
// here is what a call goes through besides: a deadline, a client that leaves,
// one that is slow, messages that are compressed or too long, a server that
// closes, a port shared with HTTP, TLS, a cluster. The client is
// @grpc/grpc-js, and node:http2 where what is on the wire matters.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as http2 from 'node:http2';
import * as net from 'node:net';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { createApp } from '../../src/index.js';
import type { Moro } from '../../src/moro.js';
import {
  isPackageAvailable,
  loadNativeEngine,
  resolveUserPackage,
} from '../../src/core/utilities/package-utils.js';
import { logger as globalLogger, MoroLogger } from '../../src/core/logger/index.js';
import { fixture } from '../utils/tls-client.js';

const PROTO = path.join(__dirname, '..', 'fixtures', 'grpc', 'lab.proto');
const installed = isPackageAvailable('@grpc/grpc-js') && isPackageAvailable('@grpc/proto-loader');
const engineHasGrpc = loadNativeEngine()?.capabilities?.grpc === true;

type Handlers = Record<string, any>;
type Answer = { error: any; response?: any; metadata?: any; status?: any };

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(what: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await wait(5);
  }
}

// On the engine and, for whoever has none, on Node's HTTP/2 server
const servers = [
  { on: 'the engine', server: {}, there: engineHasGrpc },
  { on: 'the Node.js HTTP/2 server', server: { engine: 'node', http2: true }, there: true },
].filter(({ there }) => there);

(installed ? describe : describe.skip)('gRPC served by MoroJS', () => {
  const grpc = installed ? require(resolveUserPackage('@grpc/grpc-js')) : null;
  const loader = installed ? require(resolveUserPackage('@grpc/proto-loader')) : null;
  const definition = installed
    ? loader.loadSync(PROTO, { keepCase: true, longs: String, enums: String, defaults: true })
    : null;
  const Lab = installed ? grpc.loadPackageDefinition(definition).acme.lab.v1.Lab : null;
  const { requestSerialize, responseDeserialize } = installed
    ? Lab.service.One
    : ({} as Record<string, any>);

  const open: Array<() => unknown> = [];
  afterEach(async () => {
    for (const close of open.splice(0).reverse()) await close();
  });

  const freePort = () =>
    new Promise<number>(resolve => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(port));
      });
    });

  async function serve(
    server: object,
    handlers: Handlers,
    options: { grpc?: object; before?: (app: Moro) => void } = {}
  ): Promise<{ app: Moro; port: number; close: () => Promise<void> }> {
    const app = await createApp({ logger: { level: 'fatal' }, server } as any);
    app.grpcInit({ adapter: 'engine', ...options.grpc });
    await app.grpcService(PROTO, 'Lab', handlers);
    options.before?.(app);
    const port = await freePort();
    await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await app.close();
    };
    open.push(close);
    return { app, port, close };
  }

  function connect(port: number, options: object = {}, credentials?: any): any {
    const client = new Lab(
      `127.0.0.1:${port}`,
      credentials ?? grpc.credentials.createInsecure(),
      options
    );
    open.push(() => client.close());
    return client;
  }

  const one = (client: any, ask: object, options: object = {}): Promise<Answer> =>
    new Promise(resolve => {
      const answer: Answer = { error: null };
      const call = client.One(ask, new grpc.Metadata(), options, (error: any, response: any) => {
        answer.error = error;
        answer.response = response;
      });
      call.on('metadata', (metadata: any) => (answer.metadata = metadata));
      call.on('status', (status: any) => {
        answer.status = status;
        setImmediate(() => resolve(answer));
      });
    });

  const drain = (stream: any): Promise<{ items: any[]; error?: any }> =>
    new Promise(resolve => {
      const items: any[] = [];
      stream.on('data', (item: any) => items.push(item));
      stream.on('error', (error: any) => resolve({ items, error }));
      stream.on('end', () => setImmediate(() => resolve({ items })));
    });

  // One call over node:http2: the frames of the answer as they are
  const framed = (body: Buffer, compressed = 0) => {
    const prefix = Buffer.alloc(5);
    prefix[0] = compressed;
    prefix.writeUInt32BE(body.length, 1);
    return Buffer.concat([prefix, body]);
  };
  async function raw(
    port: number,
    body: Buffer,
    headers: Record<string, string> = {},
    method = 'One'
  ): Promise<{ head: any; body: Buffer; trailers: any }> {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    open.push(() => session.destroy());
    return new Promise((resolve, reject) => {
      const stream = session.request({
        ':method': 'POST',
        ':path': `/acme.lab.v1.Lab/${method}`,
        'content-type': 'application/grpc',
        te: 'trailers',
        ...headers,
      });
      const parts: Buffer[] = [];
      let head: any;
      let trailers: any;
      stream.on('response', h => (head = h));
      stream.on('trailers', t => (trailers = t));
      stream.on('data', d => parts.push(d));
      stream.on('error', reject);
      stream.on('end', () => {
        session.close();
        resolve({ head, body: Buffer.concat(parts), trailers });
      });
      stream.end(body);
    });
  }

  describe.each(servers)('on $on', ({ server, on }) => {
    const native = on === 'the engine';

    it('ends a call whose deadline has passed, and tells the handler', async () => {
      const seen: any = {};
      const { app, port } = await serve(server, {
        One: async (call: any, callback: any) => {
          seen.deadline = call.getDeadline() - Date.now();
          call.on('cancelled', () => (seen.cancelled = call.cancelled));
          await wait(300);
          callback(null, { text: 'too late' });
          seen.answered = true;
        },
        Down: async (call: any) => {
          call.write({ number: 1 });
          call.on('cancelled', () => (seen.stream = call.cancelled));
          call.on('close', () => (seen.closed = true));
        },
      });
      const client = connect(port);
      const start = Date.now();
      const { error } = await one(client, {}, { deadline: Date.now() + 100 });
      expect(error.code).toBe(grpc.status.DEADLINE_EXCEEDED);
      expect(Date.now() - start).toBeLessThan(280);
      expect(seen.deadline).toBeGreaterThan(20);
      expect(seen.deadline).toBeLessThanOrEqual(101);
      await until(() => seen.answered);
      expect(seen.cancelled).toBe(true);

      const { items, error: late } = await drain(client.Down({}, { deadline: Date.now() + 100 }));
      expect([items.length, late.code]).toEqual([1, grpc.status.DEADLINE_EXCEEDED]);
      await until(() => seen.closed);
      expect(seen.stream).toBe(true);
      expect(app.getGrpcStats()).toMatchObject({ activeCalls: 0, failedCalls: 2 });

      // From the server's side alone: a client that does not watch the clock
      const own = await raw(port, framed(Buffer.alloc(0)), { 'grpc-timeout': '50m' });
      expect((own.trailers ?? own.head)['grpc-status']).toBe('4');
      const bad = await raw(port, framed(Buffer.alloc(0)), { 'grpc-timeout': 'soon' });
      expect([bad.head['grpc-status'], bad.head['grpc-message']]).toEqual([
        '13',
        'Invalid grpc-timeout value "soon"',
      ]);
    });

    it('hears of a client that leaves, and stops', async () => {
      const seen: any = { written: 0 };
      const { app, port } = await serve(server, {
        Down: async (call: any) => {
          call.on('cancelled', () => (seen.cancelled = true));
          while (!call.cancelled) {
            if (!call.write({ number: seen.written++ })) {
              await new Promise(resolve => {
                call.once('drain', resolve);
                call.once('close', resolve);
              });
            } else {
              await wait(1);
            }
          }
          seen.stopped = true;
        },
        Both: async (call: any) => {
          try {
            for await (const ask of call) call.write({ number: ask.number });
          } catch (error) {
            seen.loop = (error as any).code ?? String(error);
          }
          seen.left = true;
        },
      });
      const client = connect(port);
      const stream = client.Down({});
      stream.on('error', () => {});
      await new Promise(resolve => stream.once('data', resolve));
      stream.cancel();
      await until(() => seen.stopped);
      expect(seen.cancelled).toBe(true);

      // The connection is gone, in the middle of the request. (What cancel() of
      // a client on Node sends is the end of the request, and then a reset.)
      const session = http2.connect(`http://127.0.0.1:${port}`);
      session.on('error', () => {});
      const both = session.request({
        ':method': 'POST',
        ':path': '/acme.lab.v1.Lab/Both',
        'content-type': 'application/grpc',
        te: 'trailers',
      });
      both.on('error', () => {});
      both.write(framed(requestSerialize({ number: 1 })));
      await new Promise(resolve => both.once('data', resolve));
      session.destroy();
      await until(() => seen.left);
      expect(seen.loop).toBe('ERR_STREAM_PREMATURE_CLOSE');
      expect(app.getGrpcStats()?.activeCalls).toBe(0);
    });

    it('answers a bidirectional call after its loop over the messages', async () => {
      // (`for await` destroys a Node stream when it is done with it. On
      // grpc-js a handler written like this never ends its call.)
      const { port } = await serve(server, {
        Both: async (call: any) => {
          let sum = 0;
          for await (const ask of call) sum += ask.number;
          call.write({ number: sum });
          for (const text of ['one', 'more']) call.write({ text });
          const metadata = new grpc.Metadata();
          metadata.set('x-sum', String(sum));
          call.end(metadata);
        },
        Up: async (call: any, callback: any) => {
          let sum = 0;
          for await (const ask of call) {
            sum += ask.number;
            if (sum > 5) break;
          }
          callback(null, { number: sum });
        },
      });
      const client = connect(port);
      const stream = client.Both();
      const status = new Promise<any>(resolve => stream.on('status', resolve));
      const answers = drain(stream);
      for (const number of [1, 2, 3]) stream.write({ number });
      stream.end();
      const { items } = await answers;
      expect(items.map(({ number, text }) => number || text)).toEqual([6, 'one', 'more']);
      expect((await status).metadata.get('x-sum')).toEqual(['6']);

      const early = await new Promise<Answer>(resolve => {
        const up = client.Up((error: any, response: any) => resolve({ error, response }));
        up.on('error', () => {});
        for (let i = 0; i < 100; i++) up.write({ number: 3 });
      });
      expect(early.error).toBeNull();
      expect(early.response.number).toBe(6);
    });

    it('sends what a handler gives with its answer: a head, trailers, text of any kind', async () => {
      const { port } = await serve(server, {
        One: (call: any, callback: any) => {
          const first = new grpc.Metadata();
          first.set('x-first', '1');
          first.add('x-first', '2');
          first.set('raw-bin', Buffer.from([0, 255, 10]));
          call.sendMetadata(first);
          call.sendMetadata(new grpc.Metadata()); // once is what counts
          const last = new grpc.Metadata();
          last.set('x-last', call.request.what);
          if (call.request.what === 'fail') {
            callback({ code: 9, details: ' 50% ü\n"quoted" ☺😈 ' }, null, last);
          } else {
            callback(null, { text: 'ok' }, last);
          }
          callback(null, { text: 'twice' });
        },
      });
      const client = connect(port);
      const ok = await one(client, { what: 'fine' });
      expect(ok.response.text).toBe('ok');
      expect(ok.metadata.get('x-first')).toEqual(['1, 2']);
      expect(ok.metadata.get('raw-bin')).toEqual([Buffer.from([0, 255, 10])]);
      expect(ok.status.metadata.get('x-last')).toEqual(['fine']);
      const failed = await one(client, { what: 'fail' });
      expect(failed.error.code).toBe(9);
      expect(failed.error.details).toBe(' 50% ü\n"quoted" ☺😈 ');
      expect(failed.error.metadata.get('x-last')).toEqual(['fail']);
    });

    it('says what is wrong with a message, and to whom', async () => {
      const log = jest.spyOn(MoroLogger.prototype as any, 'log').mockImplementation(() => {});
      try {
        const { port } = await serve(
          server,
          {
            One: (call: any, callback: any) => {
              if (call.request.what === 'odd') {
                callback(null, {
                  get text() {
                    throw new Error('no such text');
                  },
                });
              } else if (call.request.what === 'long') callback(null, { data: Buffer.alloc(3000) });
              else callback(null, { number: call.request.data.length });
            },
          },
          { grpc: { maxReceiveMessageLength: 2000, maxSendMessageLength: 2500 } }
        );
        globalLogger.setLevel('error');
        const client = connect(port);
        const long = await one(client, { data: Buffer.alloc(2100) });
        expect(long.error.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
        expect(long.error.details).toBe('Received message larger than max (2103 vs 2000)');
        expect((await one(client, { data: Buffer.alloc(1900) })).response.number).toBe(1900);
        const answer = await one(client, { what: 'long' });
        expect(answer.error.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
        expect(answer.error.details).toBe('Sent message larger than max (3003 vs. 2500)');
        const odd = await one(client, { what: 'odd' });
        expect([odd.error.code, odd.error.details]).toEqual([13, 'Error serializing response']);
        // Field 9 of a wire type there is not
        const broken = await raw(port, framed(Buffer.from([(9 << 3) | 7])));
        expect((broken.trailers ?? broken.head)['grpc-status']).toBe('13');
        expect((broken.trailers ?? broken.head)['grpc-message']).toBe(
          'Error deserializing request'
        );
        const none = await raw(port, Buffer.alloc(0));
        expect((none.trailers ?? none.head)['grpc-status']).toBe('12');
        const two = await raw(
          port,
          Buffer.concat([framed(Buffer.alloc(0)), framed(Buffer.alloc(0))])
        );
        expect((two.trailers ?? two.head)['grpc-status']).toBe('12');
        // The reasons are in the log, where the client's address is not needed to read them
        const logged = log.mock.calls.map(call => String(call[1]));
        expect(
          logged.some(text =>
            /^Error serializing response of \/acme\.lab\.v1\.Lab\/One: /.test(text)
          )
        ).toBe(true);
        expect(logged.some(text => /^Error deserializing request of /.test(text))).toBe(true);
      } finally {
        log.mockRestore();
      }
    });

    it('takes compressed messages, and sends them where it is asked to', async () => {
      const { port } = await serve(
        server,
        {
          One: (call: any, callback: any) => callback(null, { data: call.request.data }),
          Both: async (call: any) => {
            for await (const ask of call) call.write({ number: ask.number, data: ask.data });
            call.end();
          },
        },
        { grpc: { compression: true } }
      );
      const data = Buffer.alloc(50_000, 'compressible ');
      const plain = requestSerialize({ data });
      for (const [encoding, pack] of [
        ['gzip', zlib.gzipSync],
        ['deflate', zlib.deflateSync],
      ] as const) {
        const { head, body, trailers } = await raw(port, framed(pack(plain), 1), {
          'grpc-encoding': encoding,
          'grpc-accept-encoding': 'identity,gzip',
        });
        expect(trailers['grpc-status']).toBe('0');
        expect(head['grpc-encoding']).toBe('gzip');
        expect(body[0]).toBe(1);
        expect(body.length).toBeLessThan(2000);
        expect(responseDeserialize(zlib.gunzipSync(body.subarray(5))).data).toEqual(data);
      }
      // Not for a client that does not say it can, nor for what is short already
      const unasked = await raw(port, framed(plain));
      expect([unasked.head['grpc-encoding'], unasked.body[0]]).toEqual([undefined, 0]);
      const short = await raw(port, framed(requestSerialize({ what: 'x' })), {
        'grpc-accept-encoding': 'gzip',
      });
      expect(short.body[0]).toBe(0);

      // Long and short, packed and not, on one call: they stay in order
      const client = connect(port, { 'grpc.default_compression_algorithm': 2 });
      const stream = client.Both();
      const answers = drain(stream);
      for (let number = 0; number < 30; number++) {
        stream.write({ number, data: Buffer.alloc((number % 5) * 9000, number) });
      }
      stream.end();
      const { items } = await answers;
      expect(items.map(({ number }) => number)).toEqual(Array.from({ length: 30 }, (_, i) => i));
      expect(items[29].data).toEqual(Buffer.alloc(36_000, 29));

      const odd = await raw(port, framed(plain, 1), { 'grpc-encoding': 'snappy' });
      const said = odd.trailers ?? odd.head;
      expect([said['grpc-status'], said['grpc-accept-encoding']]).toEqual([
        '12',
        'identity,deflate,gzip',
      ]);
      const unnamed = await raw(port, framed(plain, 1));
      expect((unnamed.trailers ?? unnamed.head)['grpc-status']).toBe('13');
      const broken = await raw(port, framed(Buffer.from('not gzip'), 1), {
        'grpc-encoding': 'gzip',
      });
      expect((broken.trailers ?? broken.head)['grpc-status']).toBe('13');
    });

    it('is not blown up by a small message that unpacks to a large one', async () => {
      const { port } = await serve(server, {
        One: (_call: any, callback: any) => callback(null, { text: 'read' }),
      });
      for (const size of [5_000_000, 200_000_000]) {
        const bomb = zlib.gzipSync(Buffer.alloc(size));
        expect(bomb.length).toBeLessThan(200_000);
        const { head, trailers } = await raw(port, framed(bomb, 1), { 'grpc-encoding': 'gzip' });
        const said = trailers ?? head;
        expect(said['grpc-status']).toBe('8');
        expect(said['grpc-message']).toMatch(/decompresses to a size larger than 4194304/);
      }
    });

    it('writes no faster than the client reads', async () => {
      const seen = { waited: 0 };
      const { port } = await serve(server, {
        Down: async (call: any) => {
          for (let number = 0; number < call.request.number; number++) {
            if (!call.write({ number, data: Buffer.alloc(100_000) })) {
              seen.waited++;
              await new Promise(resolve => call.once('drain', resolve));
            }
          }
          call.end();
        },
      });
      const stream = connect(port).Down({ number: 100 });
      const items: number[] = [];
      for await (const item of stream) {
        items.push(item.number);
        if (item.number < 3) await wait(20);
      }
      expect(items).toEqual(Array.from({ length: 100 }, (_, i) => i));
      expect(seen.waited).toBeGreaterThan(3);
    });

    it('lets calls under way finish when the app closes, and serves again when it listens again', async () => {
      const { app, port } = await serve(server, {
        One: async (call: any, callback: any) => {
          await wait(call.request.number);
          callback(null, { text: 'finished' });
        },
      });
      const client = connect(port);
      const slow = one(client, { number: 300 });
      await until(() => app.getGrpcStats()?.activeCalls === 1);
      const closing = app.close();
      expect((await slow).response?.text).toBe('finished');
      await closing;
      expect((await one(client, { number: 0 }, { deadline: Date.now() + 300 })).error.code).toBe(
        grpc.status[native ? 'UNAVAILABLE' : 'UNAVAILABLE']
      );
    });

    it('keeps a call that is silent for longer than an idle connection may be', async () => {
      const { port } = await serve(
        { ...server, timeouts: { idle: 1000, request: 1000 } },
        {
          Both: async (call: any) => {
            call.write({ number: 1 });
            for await (const ask of call) {
              await wait(3000);
              call.write({ number: ask.number });
            }
            call.end();
          },
        }
      );
      const stream = connect(port).Both();
      const answers = drain(stream);
      await wait(3000);
      stream.write({ number: 2 });
      stream.end();
      const { items, error } = await answers;
      expect(error).toBeUndefined();
      expect(items.map(({ number }) => number)).toEqual([1, 2]);
    });

    it('survives whatever a client resets, and whenever', async () => {
      const { port } = await serve(server, {
        One: async (_call: any, callback: any) => {
          await wait(20);
          callback(null, { text: 'late' });
        },
        Both: (call: any) => {
          call.on('data', () => {});
          setTimeout(() => call.write({ text: 'late' }), 20);
          setTimeout(() => call.end(), 30);
        },
      });
      for (const code of [0, 8]) {
        for (const method of ['One', 'Both']) {
          const session = http2.connect(`http://127.0.0.1:${port}`);
          session.on('error', () => {});
          const stream = session.request({
            ':method': 'POST',
            ':path': `/acme.lab.v1.Lab/${method}`,
            'content-type': 'application/grpc',
          });
          stream.on('error', () => {});
          stream.write(framed(Buffer.alloc(0)));
          if (method === 'One') stream.end();
          setTimeout(() => stream.close(code), 10);
          await wait(60);
          session.destroy();
        }
      }
      expect((await one(connect(port), {})).response.text).toBe('late');
    });

    it('passes a call on to a grpc-js client, and its error back', async () => {
      const behind = await serve(server, {
        One: (call: any, callback: any) => {
          const metadata = new grpc.Metadata();
          metadata.set('x-why', 'because');
          if (call.request.what === 'fail') callback({ code: 5, details: 'not there', metadata });
          else callback(null, { text: String(call.metadata.get('authorization')[0]) });
        },
      });
      const next = connect(behind.port);
      const { port } = await serve(server, {
        One: (call: any, callback: any) =>
          next.One(call.request, call.metadata, { deadline: Date.now() + 3000 }, (e: any, r: any) =>
            callback(e, r)
          ),
      });
      const metadata = new grpc.Metadata();
      metadata.set('authorization', 'Bearer t');
      const client = connect(port);
      const answer = await new Promise<any>(resolve =>
        client.One({}, metadata, (error: any, response: any) => resolve(error ?? response))
      );
      expect(answer.text).toBe('Bearer t');
      const { error } = await one(client, { what: 'fail' });
      expect([error.code, error.details, error.metadata.get('x-why')]).toEqual([
        5,
        'not there',
        ['because'],
      ]);
    });

    it('fails a call that is failed by an event, or by a listener that throws', async () => {
      const bad = Object.assign(new Error('bad input'), { code: 3 });
      const { app, port } = await serve(server, {
        One: (call: any) => void setTimeout(() => call.emit('error', bad), 5),
        Up: (call: any, callback: any) => {
          call.on('data', ({ what }: any) => {
            if (what === 'emit') call.emit('error', bad);
            if (what === 'destroy') call.destroy(bad);
            if (what === 'throw') throw bad;
            if (what === 'own') {
              call.destroy(new Error('not this'));
              queueMicrotask(() => callback({ code: 9, details: 'its own' }));
            }
          });
        },
      });
      const client = connect(port);
      expect((await one(client, {})).error.code).toBe(3);
      for (const [what, code] of [
        ['emit', 3],
        ['destroy', 3],
        ['throw', 3],
        ['own', 9],
      ] as const) {
        const error = await new Promise<any>(resolve => {
          const up = client.Up((e: any) => resolve(e));
          up.on('error', () => {});
          up.write({ what });
        });
        expect([what, error?.code]).toEqual([what, code]);
      }
      expect(app.getGrpcStats()?.activeCalls).toBe(0);
    });

    it('tells a call that was completed from one that was lost', async () => {
      const seen: string[] = [];
      const { port } = await serve(server, {
        One: (call: any, callback: any) => {
          callback(null, {});
          seen.push(`flag ${call.cancelled}`);
          call.on('cancelled', () => seen.push('told'));
        },
        Down: (call: any) => {
          let done = false;
          call.on('finish', () => (done = true));
          call.on('cancelled', () => seen.push(done ? 'completed' : 'lost'));
          call.end();
        },
        Up: (call: any, callback: any) => {
          call.on('close', () => seen.push('closed'));
          call.resume();
          call.on('end', async () => {
            await wait(20);
            seen.push('answers');
            callback(null, {});
          });
        },
      });
      const client = connect(port);
      await one(client, {});
      await drain(client.Down({}));
      await new Promise<void>(resolve => client.Up(() => resolve()).end());
      await until(() => seen.length === 5);
      expect(seen).toEqual(['flag false', 'told', 'completed', 'answers', 'closed']);
    });

    it('answers a method it does not have before the client has ended', async () => {
      const { port } = await serve(server, {});
      const client = connect(port);
      for (const path of [
        '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo',
        '/acme.lab.v1.Lab/Both',
      ]) {
        const stream = client.makeBidiStreamRequest(
          path,
          (b: any) => b,
          (b: any) => b
        );
        const answered = drain(stream);
        stream.write(Buffer.from('list'));
        const { error } = await answered;
        expect(error.code).toBe(grpc.status.UNIMPLEMENTED);
      }
    });

    it('takes no calls while gRPC is stopped, and tells the ones a shutdown cuts off', async () => {
      const { app, port, close } = await serve(
        { ...server, shutdown: { timeout: 300 } },
        {
          One: (_call: any, callback: any) => callback(null, { text: 'served' }),
          Down: (call: any) => call.write({ number: 1 }),
        }
      );
      const client = connect(port);
      await app.stopGrpc();
      expect((await one(client, {})).error.code).toBe(grpc.status.UNAVAILABLE);
      await app.startGrpc();
      expect((await one(client, {})).response.text).toBe('served');
      await expect(app.grpcService(PROTO, 'Lab', { One: () => {} })).rejects.toThrow(
        'already provided'
      );
      const endless = drain(client.Down({}));
      await until(() => app.getGrpcStats()?.activeCalls === 1);
      await close();
      const { items, error } = await endless;
      expect([items.length, error?.code]).toEqual([1, grpc.status.UNAVAILABLE]);
    });

    it('is on the port of the HTTP routes, which are what they were', async () => {
      const seen: string[] = [];
      const { app, port } = await serve(
        native ? server : { ...server },
        { One: (_call: any, callback: any) => callback(null, { text: 'a call' }) },
        {
          before: app => {
            app.use((req: any, _res: any, next: any) => {
              seen.push(`${req.method} ${req.path}`);
              next();
            });
            app.get('/hello', () => ({ hello: 'http' }));
            app.post('/acme.lab.v1.Lab/One', (req: any) => ({ got: req.body }));
          },
        }
      );
      expect(app.engine.protocols).toContain('h2');
      expect((await one(connect(port), {})).response.text).toBe('a call');
      expect(seen).toEqual([]); // the middleware of HTTP is not a call's
      const session = http2.connect(`http://127.0.0.1:${port}`);
      open.push(() => session.destroy());
      const ask = (headers: object, body?: string) =>
        new Promise<string>((resolve, reject) => {
          const stream = session.request(headers as any);
          let text = '';
          stream.on('data', d => (text += d));
          stream.on('end', () => resolve(text));
          stream.on('error', reject);
          stream.end(body);
        });
      expect(await ask({ ':path': '/hello' })).toBe('{"hello":"http"}');
      expect(
        await ask(
          {
            ':method': 'POST',
            ':path': '/acme.lab.v1.Lab/One',
            'content-type': 'application/json',
          },
          '{"a":1}'
        )
      ).toBe('{"got":{"a":1}}');
      if (native) {
        const h1 = await fetch(`http://127.0.0.1:${port}/hello`);
        expect(await h1.json()).toEqual({ hello: 'http' });
        expect(seen).toEqual(['GET /hello', 'POST /acme.lab.v1.Lab/One', 'GET /hello']);
      }
      const unknown = await raw(port, framed(Buffer.alloc(0)), {}, 'Nowhere');
      expect([unknown.head['grpc-status'], unknown.head['grpc-message']]).toEqual([
        '12',
        'The server does not implement the method /acme.lab.v1.Lab/Nowhere',
      ]);
    });

    it('has the TLS of the app', async () => {
      const seen: any = {};
      const { port } = await serve(
        { ...server, ssl: { key: fixture('localhost.key'), cert: fixture('localhost.pem') } },
        {
          One: (call: any, callback: any) => {
            seen.auth = call.getAuthContext();
            callback(null, { text: 'secret' });
          },
        }
      );
      const trusted = grpc.credentials.createSsl(Buffer.from(fixture('ca.pem')));
      const client = connect(port, { 'grpc.ssl_target_name_override': 'localhost' }, trusted);
      expect((await one(client, {})).response?.text).toBe('secret');
      expect(seen.auth).toEqual({}); // (no certificate was asked for)
    });
  });

  describe('on a port of its own', () => {
    it('speaks gRPC only, with the certificate and the client certificates it is given', async () => {
      const port = await freePort();
      const app = await createApp({ logger: { level: 'fatal' } } as any);
      open.push(() => app.close());
      app.grpcInit({
        adapter: 'engine',
        port,
        host: '127.0.0.1',
        credentials: {
          rootCerts: Buffer.from(fixture('client-ca.pem')),
          privateKey: Buffer.from(fixture('localhost.key')),
          certChain: Buffer.from(fixture('localhost.pem')),
          requireClientCert: true,
        },
      });
      await app.grpcService(PROTO, 'Lab', {
        One: (_call: any, callback: any) => callback(null, { text: 'mutual' }),
      });
      await app.startGrpc();
      const options = { 'grpc.ssl_target_name_override': 'localhost' };
      const ca = Buffer.from(fixture('ca.pem'));
      const without = connect(port, options, grpc.credentials.createSsl(ca));
      expect((await one(without, {}, { deadline: Date.now() + 2000 })).error).toBeTruthy();
      const own = grpc.credentials.createSsl(
        ca,
        Buffer.from(fixture('client.key')),
        Buffer.from(fixture('client.pem'))
      );
      const answer = await one(connect(port, options, own), {});
      expect(answer.error).toBeNull();
      expect(answer.response.text).toBe('mutual');
      await app.stopGrpc();
      expect((await one(without, {}, { deadline: Date.now() + 300 })).error).toBeTruthy();
    });
  });

  it('says what is missing where it cannot be had', async () => {
    const app = await createApp({ logger: { level: 'fatal' }, server: { engine: 'node' } } as any);
    open.push(() => app.close());
    app.grpcInit({ adapter: 'engine' });
    await app.grpcService(PROTO, 'Lab', {});
    const failed = new Promise<Error>(resolve => app.on('error', resolve));
    app.listen(await freePort(), '127.0.0.1');
    expect((await failed).message).toMatch(/needs HTTP\/2.*server: \{ http2: true \}/s);
  });

  it.each([
    ['credentials', { credentials: { privateKey: Buffer.alloc(1), certChain: Buffer.alloc(1) } }],
    ['host', { host: '127.0.0.1' }],
    ['interceptors', { channelOptions: { interceptors: [() => {}] } }],
  ])('refuses to start with %s it would have to ignore', async (name, options) => {
    const app = await createApp({ logger: { level: 'fatal' } } as any);
    open.push(() => app.close());
    app.grpcInit({ adapter: 'engine', ...options });
    const failed = new Promise<Error>(resolve => app.on('error', resolve));
    const registered = app.grpcService(PROTO, 'Lab', {}).then(
      async () => {
        app.listen(await freePort(), '127.0.0.1');
        return failed;
      },
      (error: Error) => error
    );
    expect((await registered).message).toContain(name);
  });

  // Every worker of a cluster serves it (the built framework, in processes of
  // its own: npm run build)
  const built = existsSync(
    path.join(process.env.MORO_TEST_DIST || path.join(__dirname, '..', '..', 'dist'), 'index.js')
  );
  const clusters = [
    { how: "worker threads, on the app's port", env: {}, there: engineHasGrpc },
    { how: 'worker threads, on a port of its own', env: { own: true }, there: engineHasGrpc },
    { how: 'worker processes on Node.js', env: { SERVER: 'node' }, there: true },
  ].filter(({ there }) => there && built && process.platform !== 'win32');
  (clusters.length ? it.each(clusters) : it.skip.each([{ how: 'not here', env: {} }]))(
    'every worker of a cluster serves it: $how',
    async ({ env }) => {
      const port = 20000 + Math.floor(Math.random() * 12000);
      const own = (env as any).own ? port + 1 : 0;
      const child: ChildProcess = spawn(
        process.execPath,
        [path.join(__dirname, '..', 'fixtures', 'cluster', 'grpc.mjs')],
        {
          env: {
            ...process.env,
            NODE_ENV: 'test',
            PORT: String(port),
            ...(own ? { GRPC_PORT: String(own) } : {}),
            ...((env as any).SERVER ? { SERVER: 'node' } : {}),
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      let text = '';
      child.stdout!.on('data', d => (text += d));
      child.stderr!.on('data', d => (text += d));
      open.push(() => child.kill('SIGKILL'));
      // (Threads share the port through the kernel, and only Linux's spreads
      // connections over the sockets of one)
      const threads = !(env as any).SERVER;
      const expected = threads && process.platform !== 'linux' ? 1 : 2;
      const workers = new Set<string>();
      const end = Date.now() + 12_000;
      while (workers.size < expected && Date.now() < end) {
        const client = connect(own || port, { 'grpc.use_local_subchannel_pool': 1 });
        const { response } = await one(client, { number: 7 }, { deadline: Date.now() + 500 });
        client.close();
        if (response) {
          expect(response.number).toBe(7);
          workers.add(response.text);
        } else {
          await wait(50);
        }
      }
      if (workers.size < expected) {
        throw new Error(`answered by ${[...workers]}; output:\n${text}`);
      }
      // Not by the primary, which serves nothing
      const primary = threads ? /:0$/ : new RegExp(`^${child.pid}:`);
      expect([...workers].filter(worker => primary.test(worker))).toEqual([]);
      child.stdin!.write('close\n');
      const code = await new Promise(resolve => child.once('exit', resolve));
      expect(code).toBe(0);
      expect(text).toContain('CLOSED');
    }
  );
});
