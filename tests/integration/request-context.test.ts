// @ts-nocheck
// Integration - a request never sees the async context of another one. What a
// middleware puts in an AsyncLocalStorage with enterWith(), the user of the
// request most often, is there for the rest of that request, whatever it waits
// for, and for no other: not for one that comes later on a connection of its
// own, not for the next one on the same connection, not for one that came in the
// same read. Up to 1.9.8 it was, on Node 20 and 22 on both servers.
import { describe, it, expect, afterEach } from '@jest/globals';
import { AsyncLocalStorage } from 'async_hooks';
import { execFile } from 'child_process';
import * as http2 from 'http2';
import * as net from 'net';
import { once } from 'events';
import * as path from 'path';
import { promisify } from 'util';
import { createApp } from '../../src/index.js';
import { resetConfig } from '../../src/core/config/index.js';
import { closeApp, createTestPort } from '../setup.js';
import { describeEngine } from './engine-test-utils.js';

const open: any[] = [];
afterEach(async () => {
  for (const app of open.splice(0)) await closeApp(app);
  resetConfig();
});

const PLACES = ['in a middleware', 'in the handler', 'in a hook'];

async function start(server: object, place = PLACES[0]): Promise<number> {
  const user = new AsyncLocalStorage<string>();
  const app: any = await createApp({ logger: { level: 'fatal' }, server } as any);
  open.push(app);
  const enter = (req: any) => {
    if (req.headers['x-user']) user.enterWith(req.headers['x-user']);
  };
  const [middleware, handler, hook] = PLACES.map(name => name === place);
  if (hook) app.hooks.before('request', ({ request }: any) => enter(request));
  if (middleware) {
    app.use((req: any, _res: any, next: () => void) => {
      enter(req);
      next();
    });
  }
  app.get('/now', (req: any) => {
    if (handler) enter(req);
    return { user: user.getStore() ?? 'nobody' };
  });
  app.get('/later', async (req: any) => {
    if (handler) enter(req);
    await new Promise(resolve => setTimeout(resolve, 5));
    return { user: user.getStore() ?? 'nobody' };
  });
  const port = createTestPort();
  await new Promise<void>(resolve => app.listen(port, () => resolve()));
  return port;
}
const usersIn = (text: string) => [...text.matchAll(/"user":"([^"]*)"/g)].map(m => m[1]);
const wire = (path: string, user?: string, last = false) =>
  `GET ${path} HTTP/1.1\r\nHost: a\r\n${user ? `X-User: ${user}\r\n` : ''}${last ? 'Connection: close\r\n' : ''}\r\n`;

/** Everything the server answers to `text` on a connection of its own. */
async function exchange(port: number, text: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  let got = '';
  socket.on('data', d => (got += d));
  socket.write(text);
  await once(socket, 'close');
  return got;
}
/** All at once on one connection; `make` says what a request is, `read` what came back. */
async function overHttp2(
  port: number,
  make = (path: string): [object, Buffer?] => [{ ':path': path }],
  read = (got: Buffer) => usersIn(got.toString())[0]
): Promise<string[]> {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  await once(session, 'connect');
  try {
    return await Promise.all(
      MIXED.map(async ([path, user]) => {
        const [headers, body] = make(path);
        const stream = session.request({ ...headers, ...(user ? { 'x-user': user } : {}) });
        const got: Buffer[] = [];
        stream.on('data', d => got.push(d)).end(body);
        await once(stream, 'end');
        return read(Buffer.concat(got));
      })
    );
  } finally {
    session.destroy();
  }
}
const MIXED: Array<[string, string?]> = [
  ['/now', 'alice'],
  ['/now'],
  ['/later', 'bob'],
  ['/later'],
  ['/now'],
  ['/now', 'carol'],
  ['/later'],
];
const EXPECTED = MIXED.map(([, user]) => user ?? 'nobody');

/** One after the other on one connection that is kept open, as a proxy does. */
async function oneByOne(port: number, h2: boolean): Promise<string[]> {
  if (h2) {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    const seen: string[] = [];
    for (const [path, user] of MIXED) {
      const stream = session.request({ ':path': path, ...(user ? { 'x-user': user } : {}) });
      let got = '';
      stream.on('data', d => (got += d)).end();
      await once(stream, 'end');
      seen.push(...usersIn(got));
    }
    session.destroy();
    return seen;
  }
  const socket = net.connect(port, '127.0.0.1');
  const seen: string[] = [];
  for (const [path, user] of MIXED) {
    let got = '';
    const answered = new Promise<void>(resolve => {
      socket.removeAllListeners('data').on('data', d => {
        got += d;
        if (usersIn(got).length > 0) resolve();
      });
    });
    socket.write(wire(path, user));
    await answered;
    seen.push(...usersIn(got));
  }
  socket.destroy();
  return seen;
}

/**
 * Each on a connection of its own, all of them in the same moment: a server that
 * is busy serves them in one go. Four times over the same connections, which
 * then belong to somebody else.
 */
async function allAtOnce(port: number): Promise<{ seen: string[]; expected: string[] }> {
  const sockets = Array.from({ length: 28 }, () => net.connect(port, '127.0.0.1'));
  await Promise.all(sockets.map(socket => once(socket, 'connect')));
  const seen: string[] = [];
  const expected: string[] = [];
  for (let round = 0; round < 4; round++) {
    const asked = sockets.map((_, i) => MIXED[(i + round) % MIXED.length]!);
    const answers = sockets.map(
      socket =>
        new Promise<string>(resolve => {
          let got = '';
          socket.removeAllListeners('data').on('data', d => {
            got += d;
            if (usersIn(got).length > 0) resolve(usersIn(got).join());
          });
        })
    );
    sockets.forEach((socket, i) => {
      const [path, user] = asked[i]!;
      socket.write(wire(path, user && `${user}${i}`));
      expected.push(user ? `${user}${i}` : 'nobody');
    });
    seen.push(...(await Promise.all(answers)));
  }
  sockets.forEach(socket => socket.destroy());
  return { seen, expected };
}

for (const engine of ['moro', 'node']) {
  (engine === 'moro' ? describeEngine : describe)(`request context (${engine})`, () => {
    it('ends with the request: the next one, on another connection, has none of it', async () => {
      const port = await start({ engine });
      const seen: string[] = [];
      for (const [path, user] of MIXED) {
        seen.push(...usersIn(await exchange(port, wire(path, user, true))));
      }
      expect(seen).toEqual(EXPECTED);
    });

    it.each(PLACES)("is one client's own, however many ask at the same moment, %s", async place => {
      const { seen, expected } = await allAtOnce(await start({ engine }, place));
      expect(seen).toEqual(expected);
    });

    // (On Node's own server too, which before Node 24 has one context for a
    // connection: with enterWith() in a middleware, a handler or a hook.)
    it.each(PLACES)('ends with the request: the next one on the connection, %s', async place => {
      expect(await oneByOne(await start({ engine }, place), false)).toEqual(EXPECTED);
      expect(await oneByOne(await start({ engine, http2: true }, place), true)).toEqual(EXPECTED);
    });

    it('is its own among requests that come together on one HTTP/2 connection', async () => {
      const port = await start({ engine, http2: true });
      for (let i = 0; i < 20; i++) expect(await overHttp2(port)).toEqual(EXPECTED);
    });

    // (The second is answered first, and its reply waits for the first one's.)
    it.each(['run', 'enterWith'])('is its own in the response hook, with %s', async way => {
      const user = new AsyncLocalStorage<string>();
      const app: any = await createApp({ logger: { level: 'fatal' }, server: { engine } } as any);
      open.push(app);
      const seen: string[] = [];
      app.hooks.after('response', ({ request }: any) => {
        seen.push(`${request.headers['x-user']}: ${user.getStore()}`);
      });
      app.use((req: any, _res: any, next: () => void) => {
        if (way === 'run') return user.run(req.headers['x-user'], next);
        user.enterWith(req.headers['x-user']);
        next();
      });
      app.get('/slow', async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return { user: 'x' };
      });
      app.get('/now', () => ({ user: 'x' }));
      const port = createTestPort();
      await new Promise<void>(resolve => app.listen(port, () => resolve()));
      await exchange(port, wire('/slow', 'ann') + wire('/now', 'bob', true));
      for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise(r => setTimeout(r, 5));
      expect(seen.sort()).toEqual(['ann: ann', 'bob: bob']);
    });

    // (A session, a rate limit, a CSRF check: a request hook that says no)
    it('is its own in the response hook of a request a hook has answered', async () => {
      const user = new AsyncLocalStorage<string>();
      const app: any = await createApp({ logger: { level: 'fatal' }, server: { engine } } as any);
      open.push(app);
      const seen: string[] = [];
      app.hooks.before('request', ({ request, response }: any) => {
        if (request.path === '/refused') response.status(401).json({ user: 'x' });
      });
      app.hooks.after('response', ({ request }: any) => {
        seen.push(`${request.path}: ${user.getStore()}`);
      });
      app.use((req: any, _res: any, next: () => void) => user.run(req.headers['x-user'], next));
      app.get('/slow', async () => {
        await new Promise(resolve => setTimeout(resolve, 10));
        return { user: 'x' };
      });
      const port = createTestPort();
      await new Promise<void>(resolve => app.listen(port, () => resolve()));
      await exchange(port, wire('/slow', 'ann') + wire('/refused', undefined, true));
      for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise(r => setTimeout(r, 5));
      expect(seen.sort()).toEqual(['/refused: undefined', '/slow: ann']);
    });

    // Before Node 24 a promise brings its context along only once a storage has
    // been used: those that wait at that moment would share one.
    it.each([
      ['http1', 'app'],
      ['h2', 'app'],
      ['http1', 'hook'],
      ['h2', 'hook'],
      ['http1', 'body'],
      ['h2', 'body'],
      ['http1', 'route'],
      ...(engine === 'node' ? ['http1', 'h2'].map(v => [v, 'slash']) : []),
      ['http1', 'validator'],
      ['http1', 'module'],
      ['http1', 'module-error'],
    ])('is its own for those that wait when a storage is first used (%s, %s)', async (v, wait) => {
      const fixture = path.join(__dirname, '../fixtures/context/first-use.ts');
      const args = [require.resolve('tsx/cli'), fixture, engine, v, wait, `${createTestPort()}`];
      const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 25000 });
      const all = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? 'null');
      const own = (name: string) => [name, [name, name]];
      expect(all).toEqual([own('ann'), own('nobody'), own('nobody'), own('bob'), own('nobody')]);
    });

    it('is its own among pipelined requests', async () => {
      const port = await start({ engine });
      const text = MIXED.map(([path, user], i) => wire(path, user, i === MIXED.length - 1));
      for (let i = 0; i < 20; i++) {
        expect(usersIn(await exchange(port, text.join('')))).toEqual(EXPECTED);
      }
    });
  });
}

// Before Node 24 the first login of a process stayed for all requests without one
it.each(['hook', 'middleware', 'handler'])(
  'a login does not stay with a serverless process: in a %s',
  async where => {
    const fixture = path.join(__dirname, '../fixtures/context/first-use.ts');
    const args = [require.resolve('tsx/cli'), fixture, 'lambda', '-', where, '0'];
    const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 25000 });
    const seen = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? 'null');
    expect(seen).toEqual(['ann', 'nobody', 'bob', 'nobody', 'nobody']);
  }
);

describeEngine('request context (gRPC)', () => {
  it('is its own among calls that come together', async () => {
    const PROTO = path.join(__dirname, '../fixtures/grpc/lab.proto');
    const user = new AsyncLocalStorage<string>();
    const app: any = await createApp({ logger: { level: 'fatal' } } as any);
    open.push(app);
    app.grpcInit({ adapter: 'engine' });
    await app.grpcService(PROTO, 'Lab', {
      One: (call: any, callback: any) => {
        const name = call.metadata.get('x-user')[0];
        if (name) user.enterWith(String(name));
        const answer = () => callback(null, { text: user.getStore() ?? 'nobody' });
        if (call.request.what === 'later') setTimeout(answer, 5);
        else answer();
      },
    });
    const port = createTestPort();
    await new Promise<void>(resolve => app.listen(port, () => resolve()));
    // (By hand: the client of @grpc/grpc-js sends its calls one after the other.)
    const make = (what: string): [object, Buffer] => {
      const text = Buffer.from(what.slice(1));
      const head = {
        ':method': 'POST',
        ':path': '/acme.lab.v1.Lab/One',
        'content-type': 'application/grpc',
        te: 'trailers',
      };
      return [head, Buffer.from([0, 0, 0, 0, text.length + 2, 0x0a, text.length, ...text])];
    };
    const read = (got: Buffer) => got.subarray(7).toString();
    for (let i = 0; i < 20; i++) expect(await overHttp2(port, make, read)).toEqual(EXPECTED);
  });
});
