// @ts-nocheck
// Integration - a next() that is called while its middleware runs says in which
// async context the rest of the request runs: AsyncLocalStorage's
// run(value, next) is there for the next middleware, the handler and the error
// handler, as in Express, wherever the middleware is registered and whichever
// server is serving. A next() that comes later has no say: it may come in the
// context of another request.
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
// and whether the rest gets it
type Way = [boolean, (s: AsyncLocalStorage<any>, value: string) => any];
const WAYS: Record<string, Way> = {
  'run(value, next)': [true, (s, value) => (_q, _r, next) => s.run(value, next)],
  'run(value, () => next())': [
    true,
    (s, value) => (_q, _r, next) => {
      s.run(value, () => next());
    },
  ],
  'run(value, next) in an async function': [
    true,
    (s, value) => async (_q, _r, next) => {
      s.run(value, next);
      await pause();
    },
  ],
  'enterWith(value), next()': [
    true,
    (s, value) => (_q, _r, next) => {
      s.enterWith(value);
      next();
    },
  ],
  'next(), enterWith(value)': [
    true,
    (s, value) => (_q, _r, next) => {
      next();
      s.enterWith(value);
    },
  ],
  'enterWith(value), and next() behind an await': [
    true,
    (s, value) => async (_q, _r, next) => {
      s.enterWith(value);
      await pause();
      next();
    },
  ],
  // Later: no say
  'run(value, next) behind an await': [
    false,
    (s, value) => async (_q, _r, next) => {
      await pause();
      s.run(value, next);
    },
  ],
  'enterWith(value) behind an await': [
    false,
    (s, value) => async (_q, _r, next) => {
      await pause();
      s.enterWith(value);
      next();
    },
  ],
  nothing: [false, () => (_q, _r, next) => next()],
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
  'app.use(fn), and a module': [
    '/api/v1.0.0/ctx/x',
    (app, [first, ...middleware], handler) => {
      app.use(first);
      return app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          middleware,
          routes: [{ method: 'GET', path: '/x', handler }],
        })
      );
    },
  ],
  'app.use(fn), a module, and its route': [
    '/api/v1.0.0/ctx/x',
    (app, [first, second, ...middleware], handler) => {
      app.use(first);
      return app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          middleware: [second],
          routes: [{ method: 'GET', path: '/x', middleware, handler }],
        })
      );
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
        WAYS[req.headers[`x-${name}`]][1](s, `${name}-${req.headers['x-id']}`)(req, res, next);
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
        const want = [WAYS[a][0] ? `one-${mine}` : null, WAYS[b][0] ? `two-${mine}` : null];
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
            ? pause().then(() => user.run('somebody else', () => Promise.reject(new Error('no'))))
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
    it.each([
      ['a callback', (query: any) => (_q: any, _r: any, next: any) => void query(() => next())],
      [
        'a callback a promise is waiting for',
        (query: any) => (_q: any, _r: any, next: any) =>
          new Promise<void>(resolve => query(() => (next(), resolve()))),
      ],
      [
        'a callback an async function is waiting for',
        (query: any) => async (_q: any, _r: any, next: any) => {
          await new Promise<void>(resolve => query(() => (next(), resolve())));
        },
      ],
    ])('is not in the context of another request that %s comes in', async (_name, ask4) => {
      for (const enter of ['run', 'enterWith']) {
        const user = new AsyncLocalStorage<string>();
        const { app, listen } = await start();
        let connection: AsyncResource | undefined;
        const query = (done: () => void) => {
          const { runInAsyncScope } = (connection ??= new AsyncResource('CONNECTION'));
          setTimeout(() => runInAsyncScope.call(connection, done), 1);
        };
        app.use((req: any, _res: any, next: any) => {
          if (enter === 'run') return user.run(req.headers['x-user'], next);
          user.enterWith(req.headers['x-user']);
          next();
        });
        app.use(ask4(query));
        app.get('/x', () => ({ user: user.getStore() ?? 'nobody' }));
        app
          .get('/route')
          .before(ask4(query))
          .handler(() => ({ user: user.getStore() ?? 'nobody' }));
        const ask = await listen();
        for (const path of ['/x', '/route']) {
          expect(await ask(path, { 'x-user': 'ann' })).toEqual({ user: 'ann' });
          expect(await ask(path, { 'x-user': 'bob' })).toEqual({ user: 'bob' });
          expect(await ask(path)).toEqual({ user: 'nobody' });
        }
      }
    });

    it('gets what is found out later through what is stored at first', async () => {
      const context = new AsyncLocalStorage<any>();
      const { app, listen } = await start();
      app.use((_req: any, _res: any, next: any) => context.run({}, next));
      app.use(async (req: any, _res: any, next: any) => {
        await pause();
        context.getStore().user = req.headers['x-user'];
        next();
      });
      app.get('/x', () => ({ user: context.getStore().user ?? 'nobody' }));
      const ask = await listen();
      const users = ['ann', undefined, 'bob', undefined];
      const seen = await Promise.all(users.map(u => ask('/x', u ? { 'x-user': u } : {})));
      expect(seen.map(s => s.user)).toEqual(users.map(u => u ?? 'nobody'));
    });

    // Whatever else is stored: what the phases of a route enter themselves
    it.each(['run', 'enterWith', 'nothing'])(
      "keeps what a route's validator stores, behind a middleware with %s",
      async way => {
        const user = new AsyncLocalStorage<string>();
        const id = new AsyncLocalStorage<string>();
        const { app, listen } = await start();
        app.use((req: any, _res: any, next: any) => {
          req.auth = { isAuthenticated: true, user: { id: 1 } };
          if (way === 'run') return id.run('1', next);
          if (way === 'enterWith') id.enterWith('1');
          next();
        });
        app.route({
          method: 'GET',
          path: '/x',
          auth: { validator: (req: any) => (user.enterWith(req.headers['x-user']), true) },
          handler: () => ({ user: user.getStore() ?? 'nobody', id: id.getStore() ?? null }),
        });
        app.route({
          method: 'GET',
          path: '/fails',
          auth: { validator: (req: any) => (user.enterWith(req.headers['x-user']), true) },
          handler: () => {
            id.enterWith('2');
            throw new Error('no');
          },
        });
        app.setErrorHandler((_e: any, _q: any, res: any) =>
          res.status(400).json({ user: user.getStore() ?? 'nobody', id: id.getStore() ?? null })
        );
        const ask = await listen();
        const mine = way === 'nothing' ? null : '1';
        expect(await ask('/x', { 'x-user': 'ann' })).toEqual({ user: 'ann', id: mine });
        expect(await ask('/fails', { 'x-user': 'ann' })).toEqual({ user: 'ann', id: '2' });
      }
    );

    // ... and what those of a module do, each of which the route waits for
    it.each(['now', 'later'])(
      "keeps what a module's phases store, behind a middleware that calls next() %s",
      async when => {
        const user = new AsyncLocalStorage<string>();
        const id = new AsyncLocalStorage<string>();
        const step = new AsyncLocalStorage<string>();
        const both = () => [id.getStore(), user.getStore(), step.getStore()];
        const { app, listen } = await start();
        const seen: any[] = [];
        app.hooks.after('response', () => void seen.push(both()));
        app.use(async (_req: any, _res: any, next: any) => {
          id.enterWith('1');
          if (when === 'later') await pause();
          next();
        });
        const validator = async (req: any) => {
          user.enterWith(req.headers['x-user']);
          await pause();
          return true;
        };
        const handler = async (req: any) => {
          const now = both();
          step.enterWith('the handler');
          await pause();
          if (req.query.fails) throw new Error(now.join());
          return { seen: now };
        };
        await app.loadModule(
          defineModule({
            name: 'ctx',
            version: '1.0.0',
            routes: ['/checked', '/limited'].map(path => ({
              method: 'GET',
              path,
              ...(path === '/limited' && { rateLimit: { requests: 100, window: 60_000 } }),
              auth: { validator },
              handler,
            })),
          } as any)
        );
        app.setErrorHandler((err: any, _q: any, res: any) =>
          res.status(400).json({ seen: err.message.split(','), here: both() })
        );
        const ask = await listen();
        const as = { 'x-user': 'ann' };
        const all = ['1', 'ann', 'the handler'];
        for (const path of ['/api/v1.0.0/ctx/checked', '/api/v1.0.0/ctx/limited']) {
          expect(await ask(path, as)).toEqual({ seen: ['1', 'ann', null] });
          expect(await ask(`${path}?fails=1`, as)).toEqual({ seen: ['1', 'ann', ''], here: all });
          for (let i = 0; i < 100 && seen.length < 2; i++) await pause();
          expect(seen.splice(0)).toEqual([all, all]);
        }
      }
    );

    it('sends a query that waits to be waited for where it was made', async () => {
      const tenant = new AsyncLocalStorage<string>();
      const id = new AsyncLocalStorage<string>();
      const sent: any[] = [];
      const send = (resolve: any) => {
        sent.push([id.getStore(), tenant.getStore()]);
        setTimeout(resolve, 1);
      };
      // Of a class of its own (knex), or one that extends Promise (postgres.js)
      class Lazy extends Promise<void> {
        static get [Symbol.species]() {
          return Promise;
        }
        then(ok: any, no?: any): any {
          return new Promise(send).then(ok, no);
        }
      }
      let made = 0;
      const query = () => (made++ % 2 ? new Lazy(() => {}) : { then: send });
      const { app, listen } = await start();
      app.use((_req: any, _res: any, next: any) => id.run('1', next));
      const asks = (_req: any, _res: any, _next: any) => {
        tenant.enterWith('acme');
        return query();
      };
      app.use(asks);
      app.use(asks);
      const handler = () => ({ tenant: tenant.getStore() ?? null });
      app.get('/x').before(asks, asks).handler(handler);
      await app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          middleware: [asks, asks],
          routes: [{ method: 'GET', path: '/x', handler }],
        })
      );
      const ask = await listen();
      expect(await ask('/x')).toEqual({ tenant: 'acme' });
      expect(await ask('/api/v1.0.0/ctx/x')).toEqual({ tenant: 'acme' });
      expect(sent).toEqual(Array.from({ length: 8 }, () => ['1', 'acme']));
    });

    it.each(['enterWith', 'run'])('is there when a module fails: %s', async way => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start();
      app.setErrorHandler((err: any, _req: any, res: any) =>
        res.status(409).json({ error: err.message, for: user.getStore() ?? 'nobody' })
      );
      await app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          middleware: [
            (req: any, _res: any, next: any) => {
              if (way === 'run') return user.run(req.headers['x-user'], next);
              user.enterWith(req.headers['x-user']);
              next();
            },
            (req: any, _res: any, next: any) =>
              next(req.path.endsWith('/refused') ? new Error('refused') : undefined),
          ],
          routes: ['/refused', '/fails'].map(path => ({
            method: 'GET',
            path,
            handler: async () => {
              await pause();
              throw new Error('failed');
            },
          })),
        })
      );
      const ask = await listen();
      const at = (path: string) => ask(`/api/v1.0.0/ctx${path}`, { 'x-user': 'ann' });
      expect(await at('/refused')).toEqual({ error: 'refused', for: 'ann' });
      expect(await at('/fails')).toEqual({ error: 'failed', for: 'ann' });
    });

    it('is there in the response hook of a module, whoever answers', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start();
      const seen: any[] = [];
      app.hooks.after('response', ({ request }: any) => {
        seen.push([request.path.split('/').pop(), user.getStore()]);
      });
      const answers: any = { object: () => ({ ok: 1 }), null: () => null, number: () => 7 };
      await app.loadModule(
        defineModule({
          name: 'ctx',
          version: '1.0.0',
          middleware: [(_req: any, _res: any, next: any) => user.run('ann', next)],
          routes: Object.keys(answers).map(name => ({
            method: 'GET',
            path: `/${name}`,
            handler: answers[name],
          })),
        })
      );
      const ask = await listen();
      for (const name of Object.keys(answers)) await ask(`/api/v1.0.0/ctx/${name}`);
      for (let i = 0; i < 100 && seen.length < 3; i++) await pause();
      expect(seen).toEqual(Object.keys(answers).map(name => [name, 'ann']));
    });

    // ... with what was stored last, however the route went on in between
    it('is there in the response hook, as it was when the reply was given', async () => {
      const [user, id] = [new AsyncLocalStorage<string>(), new AsyncLocalStorage<string>()];
      const { app, listen } = await start();
      const seen: any[] = [];
      app.hooks.after('response', () => void seen.push([id.getStore(), user.getStore()]));
      const waits = (_req: any, _res: any, next: any) => {
        user.enterWith('ann');
        setTimeout(next, 1);
      };
      app
        .get('/x')
        .before((_req: any, _res: any, next: any) => id.run('1', next), waits)
        .handler(() => ({ ok: true }));
      app
        .get('/fails')
        .before((_req: any, _res: any, next: any) => id.run('2', next), waits)
        .handler(async () => {
          await pause();
          throw new Error('no');
        });
      app.setErrorHandler((_err: any, _req: any, res: any) => {
        user.enterWith('the error handler');
        res.status(400).json({ no: true });
      });
      const ask = await listen();
      for (const path of ['/x', '/fails']) {
        await ask(path);
        for (let i = 0; i < 100 && seen.length === 0; i++) await pause();
        const mine = path === '/x' ? ['1', 'ann'] : ['2', 'the error handler'];
        expect({ path, seen: seen.splice(0) }).toEqual({ path, seen: [mine] });
      }
    });

    // What was there before does not come back, and nothing else is lost
    it('has what a middleware stores behind next(), in place of an earlier value', async () => {
      const [user, id] = [new AsyncLocalStorage<string>(), new AsyncLocalStorage<string>()];
      const { app, listen } = await start();
      const first = (_req: any, _res: any, next: any) =>
        user.run('nobody', () => {
          id.enterWith('0');
          next();
        });
      const later = (_req: any, _res: any, next: any) => {
        id.run('1', next);
        user.enterWith('ann');
      };
      const handler = () => ({ user: user.getStore(), id: id.getStore() });
      app.use(first);
      app.get('/route').before(later).handler(handler);
      const middleware = [later];
      const routes = [{ method: 'GET', path: '/x', handler }];
      await app.loadModule(defineModule({ name: 'ctx', version: '1.0.0', middleware, routes }));
      app.use('/all', later);
      app.get('/all/x', handler);
      const ask = await listen();
      for (const path of ['/route', '/api/v1.0.0/ctx/x', '/all/x']) {
        expect({ path, ...(await ask(path)) }).toEqual({ path, user: 'ann', id: '1' });
      }
    });

    it('stops at a guard that says no, whatever was done to the request', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start();
      app.use((_req: any, _res: any, next: any) => user.run('ann', next));
      for (const lock of ['freeze', 'seal', 'preventExtensions']) {
        app
          .get(`/${lock}`)
          .before(
            (req: any, _res: any, next: any) => {
              // (Node's own HTTP/1.1 server cannot serve a request like that)
              if (!(req instanceof http.IncomingMessage)) Object[lock](req);
              next();
            },
            (_req: any, _res: any, next: any) =>
              user.run('bob', () => next(new Error('not an admin')))
          )
          .handler(() => ({ secret: 42 }));
      }
      app.setErrorHandler((err: any, _q: any, res: any) =>
        res.status(403).json({ no: err.message })
      );
      const ask = await listen();
      for (const lock of ['freeze', 'seal', 'preventExtensions']) {
        expect(await ask(`/${lock}`)).toEqual({ no: 'not an admin' });
      }
    });

    it('has its context under routing.strictMiddleware', async () => {
      const user = new AsyncLocalStorage<string>();
      const { app, listen } = await start({ routing: { strictMiddleware: true } });
      const handler = () => ({ user: user.getStore() ?? 'nobody' });
      for (const [i, [, way]] of Object.values(WAYS).entries()) {
        app.get(`/${i}`).before(way(user, 'ann')).handler(handler);
      }
      // A callback that calls next() later: the request's own context again
      app
        .get('/callback')
        .before(WAYS['run(value, next)'][1](user, 'ann'), (_q: any, _r: any, next: any) => {
          setTimeout(() => user.run('somebody else', next), 1);
        })
        .handler(handler);
      const ask = await listen();
      const names = Object.keys(WAYS);
      const seen: Record<string, string> = {};
      for (const [i, name] of names.entries()) seen[name] = (await ask(`/${i}`)).user;
      expect(seen).toEqual(Object.fromEntries(names.map(n => [n, WAYS[n][0] ? 'ann' : 'nobody'])));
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
  app.get('/x', handler, { middleware: [WAYS['run(value, next)'][1](user, 'ann')] });
  const ask = await listen();
  expect(await ask('/x')).toEqual({ user: 'ann' });
  expect(await ask('/x/')).toEqual({ user: 'ann' });
});

it('a direct route that fails has what its handler stored', async () => {
  const step = new AsyncLocalStorage<string>();
  const { app, listen } = await SERVERS["Node's server"]();
  const fails = () => {
    step.enterWith('payment');
    throw new Error('no');
  };
  const waits = async (_req: any, _res: any, next: any) => {
    await pause();
    next();
  };
  app.get('/x', fails, { middleware: [waits] });
  app.setErrorHandler((_err: any, _req: any, res: any) =>
    res.status(400).json({ at: step.getStore() ?? 'unknown' })
  );
  const ask = await listen();
  expect(await ask('/x')).toEqual({ at: 'payment' });
  expect(await ask('/x/')).toEqual({ at: 'payment' });
});

// (On the servers they run in the context the response is sent in)
it.each([false, true])('hooks on a serverless runtime see it (docs: %s)', async docs => {
  const user = new AsyncLocalStorage<string>();
  const id = new AsyncLocalStorage<string>();
  const { app, listen } = await SERVERS['AWS Lambda']();
  // (What enableDocs() puts ahead of the router; it needs swagger-ui-dist.)
  if (docs) app.documentation.getDocsMiddleware = () => async () => {};
  const seen: any[] = [];
  const look = (name: string) => () => void seen.push([name, id.getStore(), user.getStore()]);
  app.use((_req: any, res: any, next: any) => {
    res.on('finish', look('finish'));
    next();
  });
  app.hooks.before('request', look('request'));
  app.hooks.after('response', look('response'));
  app.hooks.before('error', look('error'));
  app.use((_req: any, _res: any, next: any) => id.run('1', next));
  app.use((_req: any, _res: any, next: any) => {
    user.enterWith('ann');
    next();
  });
  app.use((req: any, _res: any, next: any) =>
    next(req.path === '/no' ? new Error('no') : undefined)
  );
  const bob = (_req: any, _res: any, next: any) => {
    user.enterWith('bob');
    next();
  };
  app
    .get('/x')
    .before(bob)
    .handler(() => ({ ok: true }));
  const ask = await listen();
  await ask('/x');
  await ask('/no');
  expect(seen).toEqual([
    ['request', undefined, undefined],
    ['response', '1', 'bob'],
    ['finish', '1', 'bob'],
    ['request', undefined, undefined],
    ['error', '1', 'ann'],
    ['response', '1', 'ann'],
    ['finish', '1', 'ann'],
  ]);
});
