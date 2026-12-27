// @ts-nocheck
// Integration - what comes after a middleware runs in the async context its
// next() was called in: AsyncLocalStorage's run(value, next) is there for the
// next middleware, the handler and the error handler, as in Express, wherever
// the middleware is registered and whichever server is serving. Up to 1.9.8 it
// ended with the middleware, and so did an enterWith() behind an await.
import { describe, it, expect, afterEach } from '@jest/globals';
import { AsyncLocalStorage, AsyncResource } from 'async_hooks';
import * as http from 'http';
import * as http2 from 'http2';
import {
  createApp,
  createAppLambda,
  createRouter,
  defineModule,
  middleware,
} from '../../src/index.js';
import { resetConfig } from '../../src/core/config/index.js';
import { closeApp, createTestPort } from '../setup.js';
import { engineLoadable } from './engine-test-utils.js';

const open: any[] = [];
afterEach(async () => {
  for (const end of open.splice(0)) await end();
  resetConfig();
});

const pause = (ms = 1) => new Promise(resolve => setTimeout(resolve, ms));

// ---- The servers: each gives an app and a way to ask it for a path ----
type Ask = (path: string, headers?: Record<string, string>) => Promise<any>;
type Start = (options?: object) => Promise<{ app: any; listen: () => Promise<Ask> }>;

const listening =
  (server: object, h2 = false): Start =>
  async (options = {}) => {
    const app: any = await createApp({
      logger: { level: 'fatal' },
      ...options,
      server: { ...(options as any).server, ...server },
    } as any);
    open.push(() => closeApp(app));
    const listen = async (): Promise<Ask> => {
      const port = createTestPort();
      await new Promise<void>(resolve => app.listen(port, () => resolve()));
      if (!h2) {
        const agent = new http.Agent({ keepAlive: true });
        open.unshift(async () => agent.destroy());
        return (path, headers = {}) =>
          new Promise((resolve, reject) => {
            const req = http.get({ port, host: '127.0.0.1', path, headers, agent }, res => {
              let text = '';
              res.on('data', d => (text += d)).on('end', () => resolve(JSON.parse(text)));
            });
            req.on('error', reject);
          });
      }
      const session = http2.connect(`http://127.0.0.1:${port}`);
      open.unshift(async () => session.destroy());
      return (path, headers = {}) =>
        new Promise((resolve, reject) => {
          let text = '';
          const stream = session.request({ ':path': path, ...headers });
          stream.on('error', reject).on('data', d => (text += d));
          stream.on('end', () => resolve(JSON.parse(text))).end();
        });
    };
    return { app, listen };
  };

const SERVERS: Record<string, Start> = {
  ...(engineLoadable && {
    'the native engine': listening({ engine: 'moro' }),
    'the native engine, HTTP/2': listening({ engine: 'moro', http2: true }, true),
  }),
  "Node's server": listening({ engine: 'node' }),
  "Node's server, HTTP/2": listening({ engine: 'node', http2: true }, true),
  'AWS Lambda': async (options = {}) => {
    const app: any = await createAppLambda({ logger: { level: 'fatal' }, ...options } as any);
    const listen = async (): Promise<Ask> => {
      const handler = app.getHandler();
      return async (path, headers = {}) =>
        JSON.parse((await handler({ httpMethod: 'GET', path, headers }, {})).body);
    };
    return { app, listen };
  },
};

// ---- The ways a middleware can give the rest of its request a value ----
const WAYS: Record<string, (s: AsyncLocalStorage<any>, value: string) => any> = {
  'run(value, next)': (s, value) => (_q, _r, next) => s.run(value, next),
  'run(value, () => next())': (s, value) => (_q, _r, next) => {
    s.run(value, () => next());
  },
  'run(value, next) behind an await': (s, value) => async (_q, _r, next) => {
    await pause();
    s.run(value, next);
  },
  'an await inside run()': (s, value) => (_q, _r, next) =>
    s.run(value, async () => {
      await pause();
      next();
    }),
  'run(value, next) in a then()': (s, value) => (_q, _r, next) =>
    pause().then(() => s.run(value, next)),
  'enterWith(value), next()': (s, value) => (_q, _r, next) => {
    s.enterWith(value);
    next();
  },
  'enterWith(value) behind an await': (s, value) => async (_q, _r, next) => {
    await pause();
    s.enterWith(value);
    next();
  },
  nothing: () => (_q, _r, next) => next(),
};

// ---- The places a middleware can be registered in ----
type Put = (app: any, list: any[], handler: any) => unknown;
const PLACES: Record<string, [path: string, put: Put]> = {
  'app.use(fn)': [
    '/x',
    (app, list, handler) => {
      for (const fn of list) app.use(fn);
      app.get('/x', handler);
    },
  ],
  'app.use(prefix, fn)': [
    '/p/x',
    (app, list, handler) => {
      for (const fn of list) app.use('/p', fn);
      app.get('/p/x', handler);
    },
  ],
  'router.use(fn)': [
    '/r/x',
    (app, list, handler) => {
      const router = createRouter();
      for (const fn of list) router.use(fn);
      router.get('/x', handler);
      app.use('/r', router);
    },
  ],
  'a list of a route': [
    '/x',
    (app, list, handler) => app.route({ method: 'GET', path: '/x', middleware: list, handler }),
  ],
  'before()': [
    '/x',
    (app, list, handler) =>
      app
        .get('/x')
        .before(...list)
        .handler(handler),
  ],
  'transform()': [
    '/x',
    (app, list, handler) =>
      app
        .get('/x')
        .transform(...list)
        .handler(handler),
  ],
  'after()': [
    '/x',
    (app, list, handler) =>
      app
        .get('/x')
        .after(...list)
        .handler(handler),
  ],
  'one of each kind': [
    '/x',
    (app, [first, second, ...rest], handler) => {
      app.use(first);
      app
        .get('/x')
        .before(second)
        .after(...rest)
        .handler(handler);
    },
  ],
  'a module': [
    '/api/v1.0.0/ctx/x',
    (app, middleware, handler) =>
      app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          middleware,
          routes: [{ method: 'GET', path: '/x', handler }],
        })
      ),
  ],
  'a route of a module': [
    '/api/v1.0.0/ctx/x',
    (app, middleware, handler) =>
      app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          routes: [{ method: 'GET', path: '/x', middleware, handler }],
        })
      ),
  ],
};

for (const [server, start] of Object.entries(SERVERS)) {
  describe(`what comes after next(), on ${server}`, () => {
    it.each(Object.keys(PLACES))('has its context: %s', async place => {
      const one = new AsyncLocalStorage<string>();
      const two = new AsyncLocalStorage<string>();
      const both = () => [one.getStore(), two.getStore()].map(v => v ?? null);
      // Two middleware that set a storage each, the way the request says, and one
      // that looks
      const set = (s: AsyncLocalStorage<string>, name: string) => (req: any, res: any, next: any) =>
        WAYS[req.headers[`x-${name}`]](s, `${name}-${req.headers['x-id']}`)(req, res, next);
      const look = (req: any, _res: any, next: any) => {
        req.seen = { next: both() };
        next();
      };
      const handler = async (req: any) => {
        const seen: any = { now: both() };
        await pause();
        return { ...seen, later: both() };
      };

      const { app, listen } = await start();
      const [path, put] = PLACES[place];
      await put(app, [set(one, 'one'), set(two, 'two'), look], handler);
      const ask = await listen();

      // Every pair of ways, one after the other and then all at once
      const names = Object.keys(WAYS);
      const cases = names.flatMap(a => names.map(b => [a, b]));
      let id = 0;
      const check = async ([a, b]: string[]) => {
        const mine = `${++id}`;
        const want = [
          a === 'nothing' ? null : `one-${mine}`,
          b === 'nothing' ? null : `two-${mine}`,
        ];
        const got = await ask(path, { 'x-one': a, 'x-two': b, 'x-id': mine });
        expect({ a, b, ...got }).toEqual({ a, b, now: want, later: want });
      };
      for (let i = 0; i < cases.length; i += 5) await check(cases[i]);
      await Promise.all(cases.map(check));
    });

    it('has its context behind the middleware the framework brings', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start({
        security: { helmet: { enabled: true }, cors: { enabled: true } },
        performance: { compression: { enabled: true } },
        server: { requestLogging: { enabled: true } },
      });
      app.use((req: any, _res: any, next: any) => user.run(req.headers['x-user'], next));
      for (const name of ['helmet', 'compression', 'bodySize']) app.use(middleware[name]());
      app.get('/x', () => ({ user: user.getStore() ?? 'nobody' }));
      const ask = await listen();
      const users = ['ann', 'bob', undefined, 'cat', undefined];
      const seen = await Promise.all(
        users.map(async name => (await ask('/x', name ? { 'x-user': name } : {})).user)
      );
      expect(seen).toEqual(users.map(name => name ?? 'nobody'));
    });

    it('has its context when it is an error', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start();
      app.use((req: any, _res: any, next: any) => user.run(req.headers['x-user'], next));
      app.use((req: any, _res: any, next: any) =>
        req.path === '/passed-on'
          ? user.run('somebody else', () => next(new Error('no')))
          : req.path === '/thrown'
            ? pause().then(() => Promise.reject(new Error('no')))
            : next()
      );
      // (an error middleware looks, and passes the error on)
      const looked: string[] = [];
      app.use((err: any, _req: any, _res: any, next: any) => {
        looked.push(user.getStore() ?? 'nobody');
        next(err);
      });
      app.get('/handler', async () => {
        await pause();
        throw new Error('no');
      });
      app.setErrorHandler((_err: any, _req: any, res: any) =>
        res.status(400).json({ user: user.getStore() ?? 'nobody' })
      );
      const ask = await listen();
      const as = { 'x-user': 'ann' };
      expect(await ask('/passed-on', as)).toEqual({ user: 'somebody else' });
      expect(await ask('/thrown', as)).toEqual({ user: 'ann' });
      expect(looked).toEqual(['somebody else', 'ann']);
      expect(await ask('/handler', as)).toEqual({ user: 'ann' });
    });

    it('comes in the order it did: what a middleware does behind next() is first', async () => {
      const { app, listen } = await start();
      const order: string[] = [];
      const storage = new AsyncLocalStorage<number>();
      for (const n of [1, 2]) {
        app.use((_req: any, _res: any, next: any) => {
          order.push(`${n} in`);
          storage.run(n, next);
          order.push(`${n} out`);
        });
      }
      app.get('/x', () => {
        order.push('handler');
        return { ok: storage.getStore() };
      });
      const ask = await listen();
      expect(await ask('/x')).toEqual({ ok: 2 });
      expect(order).toEqual(['1 in', '1 out', '2 in', '2 out', 'handler']);
    });

    // A driver runs its callbacks in the context of whoever opened the
    // connection. In Express the rest of the request then has that one's user.
    it('is not in the context of another request that a callback comes in', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start();
      let connection: AsyncResource | undefined;
      const query = (done: () => void) => {
        connection ??= new AsyncResource('CONNECTION');
        const { runInAsyncScope } = connection;
        setTimeout(() => runInAsyncScope.call(connection, done), 1);
      };
      app.use((req: any, _res: any, next: any) => user.run(req.headers['x-user'], next));
      app.use((_req: any, _res: any, next: any) => {
        query(() => next());
      });
      app.get('/x', () => ({ user: user.getStore() ?? 'nobody' }));
      const ask = await listen();
      expect(await ask('/x', { 'x-user': 'ann' })).toEqual({ user: 'ann' });
      expect(await ask('/x', { 'x-user': 'bob' })).toEqual({ user: 'bob' });
      expect(await ask('/x')).toEqual({ user: 'nobody' });
    });

    it('has its context under routing.strictMiddleware', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start({ routing: { strictMiddleware: true } });
      const handler = () => ({ user: user.getStore() ?? 'nobody' });
      for (const [i, way] of Object.values(WAYS).entries()) {
        app.get(`/${i}`).before(way(user, 'ann')).handler(handler);
      }
      // A callback that calls next() later: the request's own context again
      app
        .get('/callback')
        .before(WAYS['run(value, next)'](user, 'ann'), (_q: any, _r: any, next: any) => {
          setTimeout(() => user.run('somebody else', next), 1);
        })
        .handler(handler);
      const ask = await listen();
      const names = Object.keys(WAYS);
      const seen: Record<string, string> = {};
      for (const [i, name] of names.entries()) seen[name] = (await ask(`/${i}`)).user;
      expect(seen).toEqual(
        Object.fromEntries(names.map(n => [n, n === 'nothing' ? 'nobody' : 'ann']))
      );
      expect(await ask('/callback')).toEqual({ user: 'ann' });
    });
  });
}

// The table behind the router, which a trailing slash reaches on Node's server
it('a direct route has the context of its middleware', async () => {
  const user = new AsyncLocalStorage<string>();
  const { app, listen } = await SERVERS["Node's server"]();
  const handler = async () => {
    await pause();
    return { user: user.getStore() ?? 'nobody' };
  };
  app.get('/x', handler, { middleware: [WAYS['run(value, next)'](user, 'ann')] });
  const ask = await listen();
  expect(await ask('/x')).toEqual({ user: 'ann' });
  expect(await ask('/x/')).toEqual({ user: 'ann' });
});
