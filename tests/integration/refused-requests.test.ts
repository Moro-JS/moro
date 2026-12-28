// @ts-nocheck
// Integration - a request that a guard refuses never reaches its handler,
// however the guard says no and whether or not the client is still there to hear
// it. Up to 1.9.9 it did in two cases, when the guard was asynchronous: the
// client had gone in the meantime, and the reply was one that takes a moment to
// go out (a file, a stream, a large body that is compressed). And in a third one,
// when a guard given to app.use() failed without an error (Promise.reject()). In
// the last two the client got what the handler returned.
import { describe, it, expect, afterEach, beforeAll, afterAll } from '@jest/globals';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http2 from 'http2';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Readable, Transform } from 'stream';
import {
  createApp,
  createAppLambda,
  createRouter,
  defineModule,
  middleware,
  requireAuth,
} from '../../src/index.js';
import { resetConfig } from '../../src/core/config/index.js';
import { closeApp, createTestPort, waitFor } from '../setup.js';
import { engineLoadable } from './engine-test-utils.js';

const pause = (ms = 1) => new Promise(resolve => setTimeout(resolve, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moro-refused-'));
const page = path.join(dir, 'login.html');
beforeAll(() => {
  fs.writeFileSync(page, '<h1>log in</h1>');
  fs.writeFileSync(path.join(dir, 'large.html'), 'log in '.repeat(50000));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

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

// ---- The servers, and how to ask them ----
// `leave`: the client goes away once the guard has begun
type Ask = (path: string, leave?: Promise<void>) => Promise<{ status: number; body: string }>;
const SERVERS: Record<string, object> = {
  ...(engineLoadable && {
    'the native engine': { engine: 'moro' },
    'the native engine, HTTP/2': { engine: 'moro', http2: true },
  }),
  "Node's server": { engine: 'node' },
  "Node's server, HTTP/2": { engine: 'node', http2: true },
};
async function start(server: object, options: object, build: (app: any) => unknown): Promise<Ask> {
  app = await createApp({ logger: { level: 'fatal' }, ...options, server } as any);
  await build(app);
  port = createTestPort();
  await new Promise<void>(resolve => app.listen(port, '127.0.0.1', () => resolve()));
  if ((server as any).http2) {
    return (url, leave) =>
      new Promise((resolve, reject) => {
        const session = http2.connect(`http://127.0.0.1:${port}`);
        open.push(() => session.destroy());
        const gone = { status: 0, body: '' };
        session.on('error', () => resolve(gone));
        const stream = session.request({ ':path': url, 'accept-encoding': 'gzip' });
        let body = '';
        let status = 0;
        stream.on('response', headers => (status = Number(headers[':status'])));
        stream.on('data', d => (body += d)).on('error', leave ? () => {} : reject);
        stream.on('close', () => resolve({ status, body })).end();
        void leave?.then(() => (session.destroy(), resolve(gone)));
      });
  }
  return (url, leave) =>
    new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1');
      let text = '';
      const done = () =>
        resolve({ status: Number(text.split(' ')[1] ?? 0), body: text.split('\r\n\r\n')[1] ?? '' });
      socket.on('data', d => (text += d)).on('error', () => {});
      socket.on('close', done);
      socket.write(
        `GET ${url} HTTP/1.1\r\nHost: a\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n`
      );
      void leave?.then(() => socket.destroy());
    });
}

// ---- The ways to say no ----
const large = { rows: Array.from({ length: 9000 }, (_, i) => ({ i, text: `row ${i}` })) };
const WAYS: Record<string, (res: any) => unknown> = {
  'json()': res => void res.status(401).json({ error: 'no' }),
  'send()': res => void res.status(401).send('no'),
  'end(text)': res => void res.status(401).end('no'),
  'end()': res => void res.status(401).end(),
  'redirect()': res => void res.redirect('/login'),
  'unauthorized()': res => void res.unauthorized(),
  'writeHead() and end()': res => {
    res.writeHead(401);
    res.end('no');
  },
  'write(), and end() later': res => {
    res.statusCode = 401;
    res.write('n');
    setTimeout(() => res.end('o'), 1);
  },
  'a large json()': res => void res.status(401).json(large),
  'a large send()': res => void res.status(401).send(`<p>${'no '.repeat(90000)}</p>`),
  'sendFile()': res => void res.status(401).sendFile(page),
  'sendFile() of a large file': res => void res.status(401).sendFile(path.join(dir, 'large.html')),
  'sendFile() of none': res => void res.status(401).sendFile(path.join(dir, 'none.html')),
  'download()': res => void res.status(401).download(page),
  'sendRange()': res => void res.status(401).sendRange(page),
  'render()': res => void res.status(401).render('login'),
  'a stream': res => {
    res.statusCode = 401;
    fs.createReadStream(page).pipe(res);
  },
  // (one that can be written to, and has nothing yet)
  'a stream that is filled later': res => {
    res.statusCode = 401;
    const later = new PassThrough();
    later.pipe(res);
    setTimeout(() => later.end('no'), 2);
  },
  'the output of a program': res => {
    res.statusCode = 401;
    spawn(process.execPath, ['-v']).stdout.pipe(res);
  },
};

// ---- The ways to fail, which is a no as well ----
const FAILURES: Record<string, () => unknown> = {
  'throws an error': () => {
    throw new Error('no');
  },
  'throws undefined': () => {
    throw undefined;
  },
  'throws null': () => {
    throw null;
  },
  'returns Promise.reject()': () => Promise.reject(),
  'rejects with an error, later': async () => {
    await pause();
    throw new Error('no');
  },
  'rejects with undefined, later': async () => {
    await pause();
    throw undefined;
  },
};

// ---- The places a guard can be in ----
type Put = (app: any, guard: any, handler: any) => unknown;
const PLACES: Record<string, [url: string, put: Put]> = {
  'app.use(fn)': ['/x', (a, guard, handler) => (a.use(guard), a.get('/x', handler))],
  'app.use(prefix, fn)': [
    '/p/x',
    (a, guard, handler) => (a.use('/p', guard), a.get('/p/x', handler)),
  ],
  'router.use(fn)': [
    '/r/x',
    (a, guard, handler) => {
      const router = createRouter();
      router.use(guard);
      router.get('/x', handler);
      a.use('/r', router);
    },
  ],
  'before()': ['/x', (a, guard, handler) => a.get('/x').before(guard).handler(handler)],
  'a list of a route': [
    '/x',
    (a, guard, handler) => a.route({ method: 'GET', path: '/x', middleware: [guard], handler }),
  ],
  'a request hook': [
    '/x',
    (a, guard, handler) => {
      a.hooks.before('request', ({ request, response }: any) => guard(request, response, () => {}));
      a.get('/x', handler);
    },
  ],
  'a module': [
    '/api/v1.0.0/m/x',
    (a, guard, handler) =>
      a.loadModule(
        defineModule({
          name: 'm',
          version: '1.0.0',
          middleware: [guard],
          routes: [{ method: 'GET', path: '/x', handler }],
        })
      ),
  ],
};

for (const [name, server] of Object.entries(SERVERS)) {
  describe(`a request that is refused, on ${name}`, () => {
    const compressing = { performance: { compression: { enabled: true } } };

    it.each(Object.keys(PLACES))('does not reach its handler: %s', async place => {
      const [url, put] = PLACES[place];
      let ran = 0;
      let begun: () => void = () => {};
      let refused: () => void = () => {};
      const ask = await start(server, compressing, async a => {
        // (they bring res.render() and res.sendRange())
        await a.use(middleware.template({ views: dir }));
        await a.use(middleware.range());
        await put(
          a,
          async (req: any, res: any, next: any) => {
            const { way } = req.query;
            begun();
            await pause(3);
            if (way === 'none') return next();
            try {
              WAYS[decodeURIComponent(way)](res);
            } finally {
              refused();
            }
          },
          () => {
            ran++;
            return { secret: 42 };
          }
        );
      });
      for (const way of Object.keys(WAYS)) {
        // (what brings these is a middleware, and comes behind the hooks)
        if (place === 'a request hook' && /^(sendRange|render)/.test(way)) continue;
        for (const leaves of [false, true]) {
          const target = `${url}?way=${encodeURIComponent(way)}`;
          const said = new Promise<void>(resolve => (refused = resolve));
          const leave = leaves ? new Promise<void>(resolve => (begun = resolve)) : undefined;
          const answer = await ask(target, leave);
          await said;
          await pause(5);
          expect({ way, leaves, ran, secret: answer.body.includes('secret') }).toEqual({
            way,
            leaves,
            ran: 0,
            secret: false,
          });
          if (!leaves)
            expect(answer.status).toBe(way === 'redirect()' ? 302 : /none/.test(way) ? 404 : 401);
        }
      }
      // One that is let through runs, also for a client that did not wait
      const answer = await ask(`${url}?way=none`);
      expect([answer.status, answer.body.includes('42'), ran]).toEqual([200, true, 1]);
      const leave = new Promise<void>(resolve => (begun = resolve));
      await ask(`${url}?way=none`, leave);
      await waitFor(() => ran === 2, { description: 'the handler to run for a client that left' });
    });

    it.each(Object.keys(PLACES))('does not reach its handler when it fails: %s', async place => {
      const [url, put] = PLACES[place];
      let ran = 0;
      const guard = (req: any, _res: any, next: any) =>
        req.query.way === 'none' ? next() : FAILURES[decodeURIComponent(req.query.way)]();
      const ask = await start(server, {}, a => put(a, guard, () => (ran++, { secret: 42 })));
      for (const way of Object.keys(FAILURES)) {
        const { status, body } = await ask(`${url}?way=${encodeURIComponent(way)}`);
        expect({ way, status, ran, secret: body.includes('secret') }).toEqual({
          way,
          status: 500,
          ran: 0,
          secret: false,
        });
      }
      expect([(await ask(`${url}?way=none`)).status, ran]).toEqual([200, 1]);
    });

    // What the framework itself refuses, for a client that has gone meanwhile
    it.each(['a validator', 'a validator of a module', 'roles', 'requireAuth()', 'validation'])(
      'does not reach its handler when the client has gone: %s',
      async guard => {
        let ran = 0;
        let begun: () => void = () => {};
        const slow = async () => {
          begun();
          await pause(3);
        };
        const handler = () => {
          ran++;
          return { secret: 42 };
        };
        const url = guard.endsWith('module') ? '/api/v1.0.0/m/x' : '/x';
        const ask = await start(server, {}, async a => {
          const refuses = { validator: async () => (await slow(), false) };
          if (guard === 'a validator') {
            a.route({ method: 'GET', path: '/x', auth: refuses, handler });
          } else if (guard === 'a validator of a module') {
            const routes = [{ method: 'GET', path: '/x', auth: refuses, handler }];
            await a.loadModule(defineModule({ name: 'm', version: '1.0.0', routes } as any));
          } else {
            a.use(async (req: any, _res: any, next: any) => {
              req.auth = { isAuthenticated: guard === 'roles', user: { roles: ['reader'] } };
              await slow();
              next();
            });
            if (guard === 'roles')
              a.get('/x')
                .auth({ roles: ['admin'] })
                .handler(handler);
            else if (guard === 'validation') {
              const query = {
                parse: () => {
                  throw Object.assign(new Error('no'), {
                    issues: [{ path: ['a'], message: 'no' }],
                  });
                },
              };
              a.get('/x').query(query).handler(handler);
            } else a.get('/x').before(requireAuth()).handler(handler);
          }
        });
        for (let i = 0; i < 5; i++) {
          await ask(url, new Promise<void>(resolve => (begun = resolve)));
          await pause(15);
        }
        expect(ran).toBe(0);
        const { status, body } = await ask(url);
        expect([status >= 400, body.includes('secret'), ran]).toEqual([true, false, 0]);
      }
    );

    it.each(['res.destroy()', 'req.destroy()'])(
      'does not reach its handler when the guard cuts it off: %s',
      async how => {
        let ran = 0;
        const ask = await start(server, {}, a => {
          a.use(async (req: any, res: any, _next: any) => {
            await pause();
            // (the engine's requests have no destroy())
            if (how === 'req.destroy()' && req.destroy) req.destroy();
            else res.destroy();
          });
          a.get('/x', () => (ran++, { secret: 42 }));
        });
        const { body } = await ask('/x').catch(() => ({ body: '' }));
        await pause(5);
        expect([ran, body]).toEqual([0, '']);
      }
    );

    // (which takes the stream away from the response again)
    it('does not reach its handler when the client leaves ahead of the first byte', async () => {
      let ran = 0;
      let begun: () => void = () => {};
      let done: () => void = () => {};
      const ask = await start(server, {}, a => {
        const guard = async (_req: any, res: any, _next: any) => {
          await pause();
          const page = new PassThrough();
          res.statusCode = 401;
          page.pipe(res);
          begun();
          await pause(10); // (an entry in a log)
          page.end('no');
          done();
        };
        a.use('/use', guard);
        a.get('/use', () => (ran++, { secret: 42 }));
        a.get('/route')
          .before(guard)
          .handler(() => (ran++, { secret: 42 }));
      });
      for (const url of ['/use', '/route']) {
        const over = new Promise<void>(resolve => (done = resolve));
        await ask(url, new Promise<void>(resolve => (begun = resolve)));
        await over;
        await pause(5);
        expect({ url, ran }).toEqual({ url, ran: 0 });
      }
    });

    // A stream that has failed is no reply: whoever has connected it says what is next
    it('goes on when the stream that was to be the reply has failed', async () => {
      const none = () => fs.createReadStream(path.join(dir, 'none.html'));
      const fallback = () => ({ fallback: true });
      const ask = await start(server, {}, a => {
        a.use('/error', (_req: any, res: any, next: any) => {
          none().on('error', next).pipe(res);
        });
        a.use('/next', (_req: any, res: any, next: any) => {
          none()
            .on('error', () => next())
            .pipe(res);
        });
        // (one that changes what the handler is going to send)
        a.use('/changed', (req: any, res: any, next: any) => {
          req.out = new PassThrough();
          req.out.pipe(res);
          next();
        });
        a.use((err: any, _req: any, res: any, _next: any) =>
          res.status(404).json({ no: err.code })
        );
        a.use('/rejects', async (_req: any, res: any, _next: any) => {
          new PassThrough().pipe(res);
          await pause();
          throw Object.assign(new Error('the lookup failed'), { code: 'ELOOKUP' });
        });
        a.use((err: any, _req: any, res: any, _next: any) =>
          res.status(404).json({ no: err.code })
        );
        a.get('/next', fallback);
        a.get('/changed', (req: any) => void req.out.end('from the handler'));
        a.get('/route')
          .before((_req: any, res: any, next: any) => {
            none()
              .on('error', () => next())
              .pipe(res);
          })
          .handler(fallback);
        a.get('/handler', async (_req: any, res: any) => {
          try {
            await new Promise((resolve, reject) => {
              none().on('error', reject).on('end', resolve).pipe(res);
            });
          } catch {
            return fallback();
          }
        });
      });
      expect(await ask('/error')).toEqual({ status: 404, body: '{"no":"ENOENT"}' });
      expect(await ask('/rejects')).toEqual({ status: 404, body: '{"no":"ELOOKUP"}' });
      for (const url of ['/next', '/route', '/handler']) {
        expect({ url, ...(await ask(url)) }).toEqual({
          url,
          status: 200,
          body: '{"fallback":true}',
        });
      }
      const changed = await ask('/changed');
      expect([changed.status, changed.body.includes('from the handler')]).toEqual([200, true]);
    });

    it('is not answered with an empty body when more comes behind a large reply', async () => {
      const ask = await start(server, compressing, a => {
        a.get('/end', (_req: any, res: any) => {
          res.json(large);
          res.end();
        });
        a.get('/value', (_req: any, res: any) => {
          res.json(large);
          return { other: 1 };
        });
        a.get('/fails', (_req: any, res: any) => {
          res.json(large);
          throw new Error('no');
        });
      });
      for (const url of ['/end', '/value']) {
        const { status, body } = await ask(url);
        expect({ url, status, large: body.length > 10_000 }).toEqual({
          url,
          status: 200,
          large: true,
        });
      }
      // (Node's own servers cut the connection)
      if ((server as any).engine === 'moro') {
        const { status, body } = await ask('/fails');
        expect([status, body.includes('error')]).toEqual([500, true]);
      }
    });

    it('is answered by what the guard sends, and by nothing else', async () => {
      const ask = await start(server, compressing, a => {
        a.use(async (_req: any, res: any, _next: any) => {
          await pause();
          res.status(401).sendFile(page);
        });
        a.get('/x', () => ({ secret: 42 }));
      });
      for (const url of ['/x', '/nowhere']) {
        expect(await ask(url)).toEqual({ status: 401, body: '<h1>log in</h1>' });
      }
    });

    it('is answered by the file an error handler sends', async () => {
      const ask = await start(server, {}, a => {
        a.setErrorHandler(async (_err: any, _req: any, res: any) => {
          await pause();
          res.status(503).sendFile(page);
        });
        a.get('/x', () => {
          throw new Error('no');
        });
      });
      expect(await ask('/x')).toEqual({ status: 503, body: '<h1>log in</h1>' });
    });
  });
}

it.each(Object.keys(SERVERS))(
  'a handler may return what it has piped into the response, on %s',
  async name => {
    const ask = await start(SERVERS[name], {}, a => {
      a.get('/file', (_req: any, res: any) => fs.createReadStream(page).pipe(res));
      a.get('/program', (_req: any, res: any) => spawn(process.execPath, ['-v']).stdout.pipe(res));
    });
    const file = await ask('/file');
    expect([file.status, file.body.includes('log in')]).toEqual([200, true]);
    const program = await ask('/program');
    expect([program.status, program.body.includes(process.version)]).toEqual([200, true]);
  }
);

// Up to 1.9.9 this ended the process on Node's own server: 'write after end'
const HANDLED = [true, false].flatMap(handled => Object.keys(SERVERS).map(n => [n, handled]));
it.each(HANDLED)(
  'what a stream brings behind the answer to an error goes nowhere, on %s (error handler: %s)',
  async (name: any, handled) => {
    let atOnce = false;
    const connectAndFail = async (_req: any, res: any, _next?: any) => {
      await pause();
      const stream = new Readable({ read() {} });
      const bring = () => (stream.push('too late'), stream.push(null));
      if (atOnce) bring();
      else setTimeout(bring, 5);
      stream.pipe(res);
      throw new Error('the audit log is down');
    };
    const ask = await start(SERVERS[name], {}, async a => {
      if (handled) {
        a.setErrorHandler((err: any, _req: any, res: any) =>
          res.status(503).json({ no: err.message })
        );
      }
      const module = (name: string, middleware: any[], handler: any) => {
        const routes = [{ method: 'GET', path: '/x', handler }];
        return a.loadModule(defineModule({ name, version: '1.0.0', middleware, routes } as any));
      };
      await module('handler', [], connectAndFail);
      await module('middleware', [connectAndFail], () => 1);
      a.use('/use', connectAndFail);
      a.get('/handler', connectAndFail);
      a.get('/route')
        .before(connectAndFail)
        .handler(() => 1);
      a.hooks.before('request', ({ request, response }: any) =>
        request.path === '/hook' ? connectAndFail(request, response) : undefined
      );
    });
    const modules = ['handler', 'middleware'].map(module => `/api/v1.0.0/${module}/x`);
    for (const url of ['/use', '/handler', '/route', '/hook', ...modules, ...modules]) {
      const { status, body } = await ask(url);
      await pause(15);
      const said = body.includes(
        handled ? '"no":"the audit log is down"' : 'Internal server error'
      );
      expect({ url, status, said }).toEqual({ url, status: handled ? 503 : 500, said: true });
      if (url === modules[1]) atOnce = true; // (the modules once more)
    }
  }
);

// Something that is put in front of the response, for the handler to write into
it.each(Object.keys(SERVERS))('a request hook may wrap the response, on %s', async name => {
  const ask = await start(SERVERS[name], {}, a => {
    a.hooks.before('request', ({ request, response }: any) => {
      const upper = new Transform({
        transform: (chunk, _encoding, done) => done(null, String(chunk).toUpperCase()),
      });
      const method = request.path.slice(1);
      const before = response[method];
      response[method] = (data: any) => {
        response[method] = before;
        upper.end(typeof data === 'string' ? data : JSON.stringify(data));
        return response;
      };
      upper.pipe(response);
    });
    for (const method of ['end', 'send', 'json']) {
      a.get(`/${method}`, (_req: any, res: any) => void res[method]('hello'));
    }
  });
  for (const method of ['end', 'send', 'json']) {
    const { status, body } = await ask(`/${method}`);
    expect({ method, status, sent: body.includes('HELLO') }).toEqual({
      method,
      status: 200,
      sent: true,
    });
  }
});

// ... or that is left for it on the request, by one that does not call next()
it.each(Object.keys(SERVERS))('a handler may fill what is connected for it, on %s', async name => {
  const connect = (req: any, res: any) => {
    req.out = new PassThrough();
    req.out.pipe(res);
  };
  const ask = await start(SERVERS[name], {}, a => {
    const handler = (req: any) => void req.out.end('from the handler');
    a.hooks.before('request', ({ request, response }: any) => {
      if (request.path === '/hook') connect(request, response);
    });
    a.use('/use', async (req: any, res: any, _next: any) => connect(req, res));
    for (const url of ['/hook', '/use']) a.get(url, handler);
    a.get('/route')
      .before((req: any, res: any) => connect(req, res))
      .handler(handler);
    a.get('/locals')
      .before((_req: any, res: any) => {
        res.locals.out = new PassThrough();
        res.locals.out.pipe(res);
      })
      .handler((_req: any, res: any) => void res.locals.out.end('from the handler'));
  });
  for (const url of ['/hook', '/use', '/route', '/locals']) {
    const { status, body } = await ask(url);
    expect({ url, status, sent: body.includes('from the handler') }).toEqual({
      url,
      status: 200,
      sent: true,
    });
  }
});

// Node takes the socket away from a request whose body somebody stops reading
it('a request is answered whose body the application reads only in part', async () => {
  const body = 'x'.repeat(200_000);
  await start({ engine: 'node' }, {}, a => {
    a.delete('/x', async (req: any) => {
      for await (const chunk of req) return { first: chunk.length > 0 };
    });
  });
  const reply: string = await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    open.push(() => socket.destroy());
    let text = '';
    socket.on('error', reject).on('close', () => resolve(text));
    socket.on('data', d => (text += d).includes('first') && resolve(text));
    socket.write(`DELETE /x HTTP/1.1\r\nHost: a\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  expect(reply).toMatch(/^HTTP\/1.1 200/);
});

it('a serverless request that is refused does not reach its handler', async () => {
  let ran = 0;
  const lambda: any = await createAppLambda({ logger: { level: 'fatal' } } as any);
  await lambda.use(middleware.template({ views: dir }));
  lambda.use(async (_req: any, res: any, _next: any) => {
    await pause();
    res.status(401).render('login');
  });
  lambda.get('/x', () => (ran++, { secret: 42 }));
  const handler = lambda.getHandler();
  const reply = await handler({ httpMethod: 'GET', path: '/x', headers: {} }, {});
  expect([ran, String(reply.body).includes('secret')]).toEqual([0, false]);
});

// A serverless platform stops the process once the invocation is over
it('a serverless request waits for what the guard of a module does behind its reply', async () => {
  const log: string[] = [];
  const lambda: any = await createAppLambda({ logger: { level: 'fatal' } } as any);
  lambda.hooks.before('error', () => void log.push('error hook'));
  const no = (res: any) => void res.status(403).json({ error: 'no' });
  const guards: Record<string, any> = {
    waits: async (_req: any, res: any, _next: any) => {
      no(res);
      await pause(5);
      log.push('audited');
    },
    fails: async (_req: any, res: any, _next: any) => {
      no(res);
      await pause();
      throw new Error('the audit failed');
    },
    // (which left the invocation without an end up to 1.9.9)
    calls: (_req: any, res: any, _next: any) => void setTimeout(() => no(res), 1),
  };
  for (const [name, guard] of Object.entries(guards)) {
    const routes = [
      { method: 'GET', path: '/x', handler: () => (log.push('handler'), { secret: 42 }) },
    ];
    await lambda.loadModule(
      defineModule({ name, version: '1.0.0', middleware: [guard], routes } as any)
    );
  }
  const handler = lambda.getHandler();
  const seen: any = {};
  for (const name of Object.keys(guards)) {
    const url = `/api/v1.0.0/${name}/x`;
    const reply = await handler({ httpMethod: 'GET', path: url, headers: {} }, {});
    seen[name] = [reply.statusCode, ...log.splice(0)];
  }
  expect(seen).toEqual({ waits: [403, 'audited'], fails: [403, 'error hook'], calls: [403] });
});
