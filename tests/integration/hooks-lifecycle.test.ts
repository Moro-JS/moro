/* eslint-disable no-undef */
import * as http2 from 'http2';
import {
  createApp,
  createAppEdge,
  createAppLambda,
  middleware,
  HOOK_EVENTS,
} from '../../src/index.js';
import { Moro } from '../../src/moro.js';
import { resetConfig } from '../../src/core/config/index.js';
import { UnifiedRouter } from '../../src/core/routing/unified-router.js';
import { closeApp, createTestPort, delay, waitFor } from '../setup.js';
import { engineLoadable } from './engine-test-utils.js';

describe('Hook lifecycle - integration', () => {
  let app: Moro;
  let port: number;

  beforeEach(async () => {
    port = createTestPort();
    app = await createApp({ logging: { level: 'error' } });
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('exposes the live hook manager as app.hooks', () => {
    expect(typeof app.hooks.before).toBe('function');
    expect(typeof app.hooks.after).toBe('function');
    expect(typeof app.hooks.hasHooks).toBe('function');
  });

  it("fires before('request') and after('response') around a request", async () => {
    const order: string[] = [];

    app.hooks.before('request', (ctx: any) => {
      order.push(`before:hasReq=${!!ctx.request}`);
    });
    app.hooks.after('response', (ctx: any) => {
      order.push(`after:status=${ctx.response?.statusCode}`);
    });

    app.get('/hooked', () => ({ ok: true }));
    await new Promise<void>(resolve => {
      app.listen(port, () => resolve());
    });

    const res = await fetch(`http://localhost:${port}/hooked`);
    expect(res.status).toBe(200);

    // Response hooks run after the response is flushed, off the critical path
    await waitFor(() => order.length === 2, { description: 'both lifecycle hooks to fire' });
    expect(order[0]).toBe('before:hasReq=true');
    expect(order[1]).toBe('after:status=200');
  });

  it("fires 'error' hooks when a handler throws, without altering the 500", async () => {
    const seen: string[] = [];
    app.hooks.after('error', (ctx: any) => {
      seen.push(`${ctx.error?.message}:${!!ctx.request}`);
    });

    app.get('/boom', () => {
      throw new Error('kaboom');
    });
    await new Promise<void>(resolve => {
      app.listen(port, () => resolve());
    });

    const res = await fetch(`http://localhost:${port}/boom`);
    expect(res.status).toBe(500);

    // Error hooks are fire-and-forget observers
    await waitFor(() => seen.length === 1, { description: 'error hook to fire' });
    expect(seen[0]).toBe('kaboom:true');
  });

  it('HOOK_EVENTS names the events that actually execute', () => {
    expect(HOOK_EVENTS).toEqual({
      REQUEST: 'request',
      RESPONSE: 'response',
      ERROR: 'error',
    });

    // The constants are valid registration keys
    const fn = () => {};
    app.hooks.before(HOOK_EVENTS.REQUEST, fn);
    expect(app.hooks.hasHooks('request')).toBe(true);
    app.hooks.removeHook(HOOK_EVENTS.REQUEST, fn);
  });

  it('runs lifecycle hooks on the serverless handler path (edge runtime)', async () => {
    const edgeApp = await createAppEdge({ logging: { level: 'fatal' } });
    const events: string[] = [];

    edgeApp.hooks.before('request', () => {
      events.push('request');
    });
    edgeApp.hooks.after('response', () => {
      events.push('response');
    });

    edgeApp.get('/edge', () => ({ ok: true }));

    const fetchHandler = edgeApp.getHandler() as (request: Request) => Promise<Response>;
    const response = await fetchHandler(new Request('http://localhost/edge'));

    expect(response.status).toBe(200);
    // On serverless, response hooks are awaited BEFORE the handler returns —
    // post-return work would be frozen by the platform
    expect(events).toEqual(['request', 'response']);

    await edgeApp.close();
  });

  it('persists session changes made in handlers (hook-form session middleware)', async () => {
    // middleware.session is the hook form: attach on before('request'),
    // save on after('response'). The save half never fired before the
    // response-hook execution fix, so views stayed at 1 forever.
    await app.use(middleware.session({ secret: 'test-secret', store: 'memory' }));

    app.get('/count', (req: any) => {
      req.session.views = (req.session.views || 0) + 1;
      return { views: req.session.views };
    });

    await new Promise<void>(resolve => {
      app.listen(port, () => resolve());
    });

    const first = await fetch(`http://localhost:${port}/count`);
    const setCookie = first.headers.get('set-cookie');
    const firstData = (await first.json()) as any;
    expect(firstData.views).toBe(1);
    expect(setCookie).toBeTruthy();

    // Give the post-response save hook a moment to write to the store
    await delay(150);

    const second = await fetch(`http://localhost:${port}/count`, {
      headers: { cookie: (setCookie as string).split(';')[0]! },
    });
    const secondData = (await second.json()) as any;
    expect(secondData.views).toBe(2);
  });
});

// A before('request') hook gates the request on every HTTP backend, whether it
// is an async function or an ordinary function that returns a promise.
// UnifiedRouter and the configuration are process-wide, so each test boots one
// app, exercises it and closes it before the next one starts.
type BackendId = 'node' | 'moro';
const BACKENDS: BackendId[] = engineLoadable ? ['node', 'moro'] : ['node'];

describe.each(BACKENDS)('Request hooks that gate a request on the %s backend', backend => {
  let app: any;

  async function boot(register: (app: any) => void): Promise<string> {
    resetConfig();
    UnifiedRouter.reset();
    app = await createApp({
      logger: { level: 'fatal' },
      autoDiscover: false,
      routing: false,
      server: { engine: backend },
    } as any);
    register(app);
    const port = createTestPort();
    await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
    return `http://127.0.0.1:${port}`;
  }

  afterEach(async () => {
    if (app) await closeApp(app);
    app = undefined;
  });

  it('awaits a hook that returns a promise without being async', async () => {
    const order: string[] = [];
    const base = await boot(app => {
      // Deliberately NOT an async function: an arrow that returns a promise.
      app.hooks.before('request', (ctx: any) =>
        new Promise<void>(resolve => setTimeout(resolve, 15)).then(() => {
          order.push('hook');
          if (ctx.request.headers['x-api-key'] !== 'good') {
            ctx.response.status(401).json({ error: 'denied' });
          }
        })
      );
      app.delete('/account').handler(() => {
        order.push('handler');
        return { deleted: true };
      });
    });

    const denied = await fetch(`${base}/account`, {
      method: 'DELETE',
      headers: { 'x-api-key': 'bad' },
    });
    expect(denied.status).toBe(401);
    expect(order).toEqual(['hook']);

    order.length = 0;
    const allowed = await fetch(`${base}/account`, {
      method: 'DELETE',
      headers: { 'x-api-key': 'good' },
    });
    expect(allowed.status).toBe(200);
    expect(order).toEqual(['hook', 'handler']);
  });

  it('turns a rejected hook promise into an error response, not a crash', async () => {
    let handlerRan = false;
    const base = await boot(app => {
      app.hooks.before('request', (ctx: any) =>
        Promise.resolve().then(() => {
          if (ctx.request.headers['x-api-key'] !== 'good') throw new Error('invalid token');
        })
      );
      app.get('/data').handler(() => {
        handlerRan = true;
        return { ok: true };
      });
    });

    const bad = await fetch(`${base}/data`, { headers: { 'x-api-key': 'bad' } });
    expect(bad.status).toBeGreaterThanOrEqual(500);
    expect(handlerRan).toBe(false);

    // The process is still serving.
    const good = await fetch(`${base}/data`, { headers: { 'x-api-key': 'good' } });
    expect(good.status).toBe(200);
  });

  it('does not swallow a deliberate hook error whose message mentions headersSent', async () => {
    let handlerRan = false;
    const base = await boot(app => {
      app.hooks.before('request', (ctx: any) => {
        const key = String(ctx.request.headers['x-api-key'] ?? '');
        if (key !== 'good') throw new Error(`Unknown API key: ${key}`);
      });
      app.get('/data').handler(() => {
        handlerRan = true;
        return { ok: true };
      });
    });

    const res = await fetch(`${base}/data`, { headers: { 'x-api-key': 'headersSent getter' } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(handlerRan).toBe(false);
  });
});

// A response hook ends what a request hook has begun (a timer, a transaction): it
// runs once for every reply, whoever gives it, and behind all request hooks.
const SERVERS: Array<[string, object | undefined]> = [
  ["Node's server", { engine: 'node' }],
  ["Node's server, HTTP/2", { engine: 'node', http2: true }],
  ...((engineLoadable
    ? [
        ['the native engine', { engine: 'moro' }],
        ['the native engine, HTTP/2', { engine: 'moro', http2: true }],
      ]
    : []) as Array<[string, object]>),
  ['AWS Lambda', undefined],
];
describe.each(SERVERS)('Response hooks on %s', (_name, server) => {
  let app: any;
  let session: http2.ClientHttp2Session | undefined;
  afterEach(async () => {
    session?.destroy();
    session = undefined;
    if (app) await closeApp(app);
    resetConfig();
  });

  async function boot(): Promise<(path: string) => Promise<number>> {
    if (server === undefined) {
      const handler = app.getHandler();
      return async path => (await handler({ httpMethod: 'GET', path, headers: {} }, {})).statusCode;
    }
    const port = createTestPort();
    await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${port}`;
    if (!(server as any).http2) return async path => (await fetch(base + path)).status;
    session = http2.connect(base);
    return path =>
      new Promise((resolve, reject) => {
        let status = 0;
        const stream = session!.request({ ':path': path });
        stream.on('response', headers => (status = Number(headers[':status'])));
        stream.on('error', reject).on('data', () => {});
        stream.on('end', () => resolve(status)).end();
      });
  }

  it('run once for every reply, behind the request hooks', async () => {
    const options = { logger: { level: 'fatal' } };
    app = await (server === undefined
      ? createAppLambda(options as any)
      : createApp({ ...options, server } as any));
    let log: string[] = [];
    app.hooks.before('request', () => void log.push('began'));
    app.hooks.before('request', async ({ request, response }: any) => {
      const refuse = () => response.status(401).json({ error: 'no' });
      if (request.path === '/refused') refuse();
      if (request.path === '/refused-later') await delay(5).then(refuse);
      if (request.path === '/fails') throw new Error('no');
      if (request.path === '/fails-later')
        await delay(5).then(() => Promise.reject(new Error('no')));
    });
    // (one that takes longer than the reply)
    app.hooks.before('request', async () => {
      await delay(10);
      log.push('looked');
    });
    app.hooks.after('response', ({ response }: any) => {
      log.push(`ended: ${response.statusCode}`);
    });
    app.setErrorHandler((_error: any, _req: any, res: any) =>
      res.status(403).json({ error: 'no' })
    );
    app.get('/answered', () => ({ ok: true }));
    app.get('/throws', () => {
      throw new Error('no');
    });

    const ask = await boot();
    // (A failed request hook is answered by the serverless runtime itself, after
    // the response hooks: they are waited for there.)
    const [answer, told] = server === undefined ? [500, 200] : [403, 403];
    const cases: Array<[string, number, string[]]> = [
      ['/answered', 200, ['began', 'looked', 'ended: 200']],
      ['/throws', 403, ['began', 'looked', 'ended: 403']],
      ['/nowhere', 404, ['began', 'looked', 'ended: 404']],
      ['/refused', 401, ['began', 'looked', 'ended: 401']],
      ['/refused-later', 401, ['began', 'looked', 'ended: 401']],
      ['/fails', answer, ['began', `ended: ${told}`]],
      ['/fails-later', answer, ['began', `ended: ${told}`]],
    ];
    for (const [path, status, want] of cases) {
      log = [];
      const got = await ask(path);
      await waitFor(() => log.length >= want.length, { description: `${path} to be ended` });
      await delay(15);
      expect([path, got, log]).toEqual([path, status, want]);
    }
  });
});
