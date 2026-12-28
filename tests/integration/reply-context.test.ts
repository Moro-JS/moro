// @ts-nocheck
// Integration - what the framework calls once something was waited for has the
// async context of its own request, and nobody else's: the response hooks, also
// when the reply comes out of the callback of a connection that all requests
// share; a query that is sent when it is waited for; an error handler. (What a
// middleware does to the context is in middleware-context.test.ts.)
import { describe, it, expect, afterEach } from '@jest/globals';
import { AsyncLocalStorage, AsyncResource } from 'async_hooks';
import { execFile } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as http2 from 'http2';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { promisify } from 'util';
import { createApp, createAppLambda, defineModule } from '../../src/index.js';
import { resetConfig } from '../../src/core/config/index.js';
import { closeApp, createTestPort, waitFor } from '../setup.js';
import { engineLoadable } from './engine-test-utils.js';

const pause = (ms = 1) => new Promise(resolve => setTimeout(resolve, ms));
const quiet = { logger: { level: 'fatal' } };
let app: any;
/** The one it listens on */
let port = 0;
const open: Array<() => void> = [];
afterEach(async () => {
  for (const end of open.splice(0)) end();
  if (app) await closeApp(app);
  app = undefined;
  resetConfig();
});

const SERVERS: Array<[string, object | undefined]> = [
  ...((engineLoadable
    ? [
        ['the native engine', { engine: 'moro' }],
        ['the native engine, HTTP/2', { engine: 'moro', http2: true }],
      ]
    : []) as Array<[string, object]>),
  ["Node's server", { engine: 'node' }],
  ["Node's server, HTTP/2", { engine: 'node', http2: true }],
  ['AWS Lambda', undefined],
];
type Ask = (path: string, user?: string) => Promise<any>;

/** The app `build` makes, and how to ask it: resolves with the body, parsed. */
async function start(server: any, build: (app: any) => unknown): Promise<Ask> {
  const headersOf = (user?: string) => (user ? { 'x-user': user } : {});
  if (server === undefined) {
    app = await createAppLambda(quiet as any);
    await build(app);
    const handler = app.getHandler();
    return async (path, user) =>
      JSON.parse((await handler({ httpMethod: 'GET', path, headers: headersOf(user) }, {})).body);
  }
  app = await createApp({ ...quiet, server } as any);
  await build(app);
  port = createTestPort();
  await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
  if (server.http2) {
    const session = http2.connect(`http://127.0.0.1:${port}`);
    open.push(() => session.destroy());
    return async (path, user) => {
      const stream = session.request({ ':path': path, ...headersOf(user) });
      let text = '';
      stream.on('data', d => (text += d)).end();
      await once(stream, 'end');
      return JSON.parse(text);
    };
  }
  // (one connection that is kept, as a proxy has it)
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  open.push(() => agent.destroy());
  return (path, user) =>
    new Promise((resolve, reject) => {
      const options = { port, host: '127.0.0.1', path, agent, headers: headersOf(user) };
      const req = http.get(options, res => {
        let text = '';
        res.on('data', d => (text += d)).on('end', () => resolve(JSON.parse(text)));
      });
      req.on('error', reject);
    });
}

describe.each(SERVERS)('on %s', (_name, server) => {
  // Many database drivers have one connection for all, and call back in the context
  // of the request that opened it.
  it.each(['run', 'enterWith'])(
    'a response hook does not see who opened the connection the reply came from, with %s',
    async way => {
      const user = new AsyncLocalStorage<string>();
      let connection: AsyncResource | undefined;
      const query = (done: () => void) => {
        connection ??= new AsyncResource('CONNECTION');
        setTimeout(() => connection.runInAsyncScope(done), 1);
      };
      const seen: Array<[string, string | undefined]> = [];
      const ask = await start(server, a => {
        a.use((req: any, _res: any, next: () => void) => {
          if (way === 'run') return user.run(req.headers['x-user'], next);
          user.enterWith(req.headers['x-user']);
          next();
        });
        a.hooks.after('response', ({ request }: any) => {
          seen.push([request.headers['x-user'], user.getStore()]);
        });
        a.get(
          '/x',
          (_req: any, res: any) =>
            new Promise<void>(resolve => query(() => (res.json({ ok: true }), resolve())))
        );
      });
      const names = ['ann', 'bob', 'cem'];
      for (const name of names) expect(await ask('/x', name)).toEqual({ ok: true });
      await waitFor(() => seen.length === 3, { description: 'the response hooks' });
      expect(seen.map(([asked]) => asked)).toEqual(names);
      // Their own, or (with enterWith(), on a server) none
      for (const [asked, saw] of seen) {
        expect([asked, undefined]).toContain(saw);
        if (way === 'run') expect(saw).toBe(asked);
      }
    }
  );

  // ... or as the application started, when there was nobody
  it('a response hook has its user when the reply comes from where nothing is stored', async () => {
    const user = new AsyncLocalStorage<string>();
    const connection = new AsyncResource('CONNECTION');
    const seen: any[] = [];
    const ask = await start(server, a => {
      a.use((req: any, _res: any, next: () => void) => user.run(req.headers['x-user'], next));
      a.hooks.after('response', () => void seen.push(user.getStore()));
      a.get(
        '/x',
        (_req: any, res: any) =>
          new Promise<void>(resolve => {
            const reply = () => (res.json({ ok: true }), resolve());
            setTimeout(() => connection.runInAsyncScope(reply), 1);
          })
      );
    });
    for (const name of ['ann', 'bob']) expect(await ask('/x', name)).toEqual({ ok: true });
    await waitFor(() => seen.length === 2, { description: 'the response hooks' });
    expect(seen).toEqual(['ann', 'bob']);
  });

  it('a response hook that is added during the first request is run for it', async () => {
    let added = false;
    let ran = 0;
    const ask = await start(server, a => {
      a.hooks.before('request', async () => {
        if (added) return;
        added = true;
        await pause();
        a.hooks.after('response', () => void ran++);
      });
      a.get('/x', () => ({ ok: true }));
    });
    for (let i = 0; i < 3; i++) expect(await ask('/x')).toEqual({ ok: true });
    await waitFor(() => ran === 3, { description: 'the response hooks' });
  });

  if (server) {
    // The end of a large file comes out of the connection
    it('a response hook has its user behind a file', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moro-reply-'));
      open.push(() => fs.rmSync(dir, { recursive: true, force: true }));
      const file = path.join(dir, 'x.json');
      fs.writeFileSync(file, `{"ok":true}${' '.repeat(3_000_000)}`);
      const user = new AsyncLocalStorage<string>();
      const seen: any[] = [];
      const ask = await start(server, a => {
        a.use((req: any, _res: any, next: () => void) => {
          if (req.path.startsWith('/run')) return user.run(req.headers['x-user'], next);
          user.enterWith(req.headers['x-user']);
          next();
        });
        a.hooks.after('response', () => void seen.push(user.getStore()));
        for (const way of ['run', 'enterWith']) {
          a.get(`/${way}/sendFile`, (_req: any, res: any) => res.sendFile(file));
          a.get(`/${way}/download`, (_req: any, res: any) => res.download(file));
        }
      });
      const paths = [
        '/run/sendFile',
        '/run/download',
        '/enterWith/sendFile',
        '/enterWith/download',
      ];
      for (const [i, at] of paths.entries()) {
        expect(await ask(at, i < 2 ? 'ann' : 'bob')).toEqual({ ok: true });
      }
      await waitFor(() => seen.length === 4, { description: 'the response hooks' });
      expect(seen).toEqual(['ann', 'ann', 'bob', 'bob']);
    });

    it('a response hook has its user behind a stream that was connected ahead of them', async () => {
      const user = new AsyncLocalStorage<string>();
      const connection = new AsyncResource('CONNECTION');
      const seen: any[] = [];
      const ask = await start(server, a => {
        a.use((_req: any, res: any, next: () => void) => {
          const through = new PassThrough();
          const { end } = res;
          res.end = (data: any) => {
            res.end = end;
            through.end(data);
            return res;
          };
          through.pipe(res);
          next();
        });
        a.use((req: any, _res: any, next: () => void) => user.run(req.headers['x-user'], next));
        a.hooks.after('response', () => void seen.push(user.getStore()));
        a.get(
          '/x',
          (_req: any, res: any) =>
            new Promise<void>(resolve => {
              const reply = () => (res.end('{"ok":true}'), resolve());
              setTimeout(() => connection.runInAsyncScope(reply), 1);
            })
        );
      });
      for (const name of ['ann', 'bob']) expect(await ask('/x', name)).toEqual({ ok: true });
      await waitFor(() => seen.length === 2, { description: 'the response hooks' });
      expect(seen).toEqual(['ann', 'bob']);
    });

    // (in a process of its own: here, storages have been used before)
    it('a response hook has the user of the very first requests', async () => {
      const { engine, http2: h2 } = server as any;
      const fixture = path.join(__dirname, '../fixtures/context/first-use.ts');
      const args = [engine, h2 ? 'h2' : 'http1', 'reply', `${createTestPort()}`];
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [require.resolve('tsx/cli'), fixture, ...args],
        { timeout: 25000 }
      );
      const seen = JSON.parse(/RESULT (.*)/.exec(stdout)?.[1] ?? 'null');
      expect(seen).toEqual(['ann', 'nobody', 'bob']);
    });
  }

  // An ORM's query, which asks for the tenant when it is sent: that is when somebody
  // waits for it.
  it.each(['a validator', 'a validator that waits', 'the handler'])(
    "a module's query is sent as the tenant entered in %s",
    async where => {
      const tenant = new AsyncLocalStorage<string>();
      const query = () => ({
        then: (ok: any, no: any) => {
          const of = tenant.getStore() ?? 'nobody';
          return pause()
            .then(() => ({ rowsOf: of }))
            .then(ok, no);
        },
      });
      const enter = (req: any) => tenant.enterWith(req.headers['x-user']);
      const validator = {
        'a validator': (req: any) => (enter(req), true),
        'a validator that waits': async (req: any) => (enter(req), await pause(), true),
        'the handler': () => true,
      }[where];
      const handler = (req: any) => (where === 'the handler' && enter(req), query());
      const route = { method: 'GET', auth: { validator }, handler };
      const limited = { rateLimit: { requests: 100, window: 60_000 }, cache: { ttl: 1 } };
      const ask = await start(server, a =>
        a.loadModule(
          defineModule({
            name: 'm',
            version: '1.0.0',
            routes: [
              { path: '/plain', ...route },
              { path: '/limited', ...route, ...limited },
            ],
          } as any)
        )
      );
      for (const [path, name] of [
        ['plain', 'ann'],
        ['limited', 'bob'],
        ['plain', 'cem'],
      ]) {
        expect(await ask(`/api/v1.0.0/m/${path}`, name)).toEqual({ rowsOf: name });
      }
    }
  );
});

// What the framework answers by itself, in the same read as a login behind a wait
it.each(SERVERS.filter(([, server]) => server && !(server as any).http2))(
  'a response hook of a reply of the framework does not see another user, on %s',
  async (_name, server) => {
    const user = new AsyncLocalStorage<string>();
    const seen: string[] = [];
    await start(server, a => {
      a.hooks.after('response', ({ request }: any) => {
        if (request.path !== '/login') seen.push(`${request.path} ${user.getStore()}`);
      });
      // (one that only logs)
      a.setErrorHandler(async () => {});
      a.get('/login', async () => {
        await null;
        user.enterWith('ann');
        for (let i = 0; i < 4; i++) await null;
        return {};
      });
      a.get('/fails', async () => {
        await null;
        throw new Error('no');
      });
    });
    const paths = ['/missing', '/fails'];
    for (const path of paths) {
      const socket = net.connect(port, '127.0.0.1');
      open.push(() => socket.destroy());
      socket.on('data', () => {});
      const wire = (p: string) => `GET ${p} HTTP/1.1\r\nHost: a\r\n\r\n`;
      socket.write(wire('/login') + wire(path));
      await waitFor(() => seen.some(s => s.startsWith(path)), { description: path });
    }
    expect(seen).toEqual(paths.map(path => `${path} undefined`));
  }
);

it("what a listener of a body enters is not there for the connection's next request", async () => {
  const user = new AsyncLocalStorage<string>();
  await start({ engine: 'node' }, a => {
    a.delete(
      '/in',
      (req: any) =>
        new Promise(resolve => {
          req.on('data', () => user.enterWith('ann'));
          req.on('end', () => resolve({ ok: true }));
        })
    );
    a.get('/who', () => ({ user: user.getStore() ?? 'nobody' }));
  });
  const socket = net.connect(port, '127.0.0.1');
  open.push(() => socket.destroy());
  let text = '';
  socket.on('data', d => (text += d));
  socket.write('DELETE /in HTTP/1.1\r\nHost: a\r\nContent-Length: 6\r\n\r\nabc');
  await pause(10);
  socket.write('def');
  await waitFor(() => text.includes('ok'), { description: 'the first reply' });
  socket.write('GET /who HTTP/1.1\r\nHost: a\r\n\r\n');
  await waitFor(() => text.includes('user'), { description: 'the second reply' });
  expect(text).toContain('{"user":"nobody"}');
});

it('a response hook waits for a reply, also when the client has gone during a request hook', async () => {
  const log: string[] = [];
  let began: () => void = () => {};
  const begun = new Promise<void>(resolve => (began = resolve));
  await start({ engine: 'node', http2: true }, a => {
    a.hooks.before('request', async () => {
      began();
      await pause(20);
    });
    a.hooks.after('response', () => void log.push('response hook'));
    a.get('/x', async () => {
      await pause(10);
      log.push('handler');
      return { ok: true };
    });
  });
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  const stream = session.request({ ':path': '/x' });
  stream.on('error', () => {}).end();
  await begun;
  session.destroy();
  await waitFor(() => log.includes('handler'), { description: 'the handler' });
  await pause(20);
  expect(log[0]).toBe('handler');
});

// A runtime adapter of the application's own makes the responses, as it likes
it.each([false, true])('a response that takes no properties (sealed: %s)', async sealed => {
  const user = new AsyncLocalStorage<string>();
  const seen: any[] = [];
  const adapter = {
    type: 'aws-lambda',
    createServer: (handler: any) => async (event: any) => {
      const req = {
        ...{ method: 'GET', url: event.path, path: event.path, headers: event.headers, query: {} },
        ...{ params: {}, cookies: {}, files: {}, ip: '', requestId: 'r' },
      };
      const res: any = {
        ...{ statusCode: 200, headersSent: false, body: undefined },
        status: (code: number) => ((res.statusCode = code), res),
        json: (data: any) => ((res.body = data), (res.headersSent = true)),
        setHeader: () => res,
        getHeader: () => undefined,
        removeHeader: () => {},
        on: () => res,
      };
      if (sealed) Object.preventExtensions(res);
      await handler(req, res);
      return { status: res.statusCode, body: res.body };
    },
  };
  app = await createApp({ ...quiet, runtime: { type: 'aws-lambda', adapter } } as any);
  app.hooks.after('response', ({ response }: any) => {
    seen.push([response.statusCode, user.getStore()]);
  });
  app.use((_req: any, _res: any, next: () => void) => user.run('ann', next));
  app.setErrorHandler((_err: any, _req: any, res: any) => res.status(418).json({}));
  app.get('/x', () => ({ user: user.getStore() ?? 'nobody' }));
  app.get('/fails', async () => {
    throw new Error('no');
  });
  const handler = app.getHandler();
  const ask = (path: string) => handler({ path, headers: {} });
  // (Nothing can be kept for a sealed one: it is answered all the same.)
  const who = sealed ? undefined : 'ann';
  expect(await ask('/x')).toEqual({ status: 200, body: { user: who ?? 'nobody' } });
  expect((await ask('/fails')).status).toBe(418);
  expect(seen).toEqual([
    [200, who],
    [418, who],
  ]);
});
