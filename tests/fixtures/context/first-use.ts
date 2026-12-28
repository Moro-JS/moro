// @ts-nocheck
// Requests that are waiting when the process uses an AsyncLocalStorage for the
// first time: who does each see? They wait for something of the framework's (a
// request hook, their body, a middleware or the validator of their route, or of
// a module's; 'slash': a middleware that then fails, of a route asked for with a
// slash at its end, which Node's servers look up in a table of their own), or
// inside the application's own code ('app', and the logins of 'slash').
// Prints one JSON list of [asked as, seen as] pairs.
// 'reply': what the response hooks see of the first requests, one after the other.
// (A process of its own: under jest, storages have been used before.)
import { AsyncLocalStorage } from 'node:async_hooks';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import { createApp, createAppLambda, defineModule } from '../../../src/index.js';
import { countRequest } from '../../../src/core/http/utils/async-context.js';

const [engine, version, wait, port] = process.argv.slice(2);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const user = new AsyncLocalStorage<string>();

// AWS Lambda: one invocation after the other, in one loop
if (engine === 'lambda') {
  const app: any = await createAppLambda({ logger: { level: 'fatal' } } as any);
  const enter = ({ headers }: any) => headers['x-user'] && user.enterWith(headers['x-user']);
  if (wait === 'hook') app.hooks.before('request', ({ request }: any) => enter(request));
  if (wait === 'middleware') app.use((req: any, _res: any, next: any) => (enter(req), next()));
  app.get('/x', async (req: any) => {
    if (wait === 'handler') enter(req);
    if (wait === 'await') await pause(1).then(() => enter(req));
    return { user: user.getStore() ?? 'nobody' };
  });
  const handler = app.getHandler();
  const seen: string[] = [];
  for (const name of ['ann', undefined, 'bob', undefined, undefined]) {
    await pause(1);
    const headers = name ? { 'x-user': name } : {};
    seen.push(
      JSON.parse((await handler({ httpMethod: 'GET', path: '/x', headers }, {})).body).user
    );
  }
  console.log(`RESULT ${JSON.stringify(seen)}`);
  process.exit(0);
}

const app: any = await createApp({
  logger: { level: 'fatal' },
  server: { engine, http2: version === 'h2' },
} as any);
if (wait === 'hook') {
  app.hooks.before('request', ({ request }: any) => pause(Number(request.headers['x-ms'])));
}
// The storage is used right behind the wait, not when a request comes in
const enter = (req: any) => {
  if (req.headers['x-user']) user.enterWith(req.headers['x-user']);
};
const behind = wait === 'hook' || wait === 'body';
if (behind) app.use((req: any, _res: any, next: any) => (enter(req), next()));
const validator = (req: any) => pause(Number(req.headers['x-ms'])).then(() => true);
const handler = async (req: any) => {
  if (wait === 'app' || wait === 'slash') await pause(Number(req.headers['x-ms']));
  if (!behind) enter(req);
  const now = user.getStore() ?? 'nobody';
  await pause(1);
  if (wait === 'module-error') throw new Error(now);
  return { seen: [now, user.getStore() ?? 'nobody'] };
};
let path = '/x';
if (wait === 'route') {
  app
    .get('/x')
    .before((req: any) => pause(Number(req.headers['x-ms'])))
    .handler(handler);
} else if (wait === 'slash') {
  const fails = (req: any) =>
    pause(Number(req.headers['x-ms'])).then(() => Promise.reject(new Error('nobody')));
  app.get('/login', handler);
  app.get('/x', handler, { middleware: [fails] });
} else if (wait === 'validator') {
  app.route({ method: 'GET', path: '/x', auth: { validator }, handler });
} else if (wait.startsWith('module')) {
  // Everything a module's route can wait for
  path = '/api/v1.0.0/ctx/x';
  await app.loadModule(
    defineModule({
      name: 'ctx',
      version: '1.0.0',
      routes: [
        {
          method: 'GET',
          path: '/x',
          rateLimit: { requests: 100, window: 60_000 },
          auth: { validator },
          validation: { query: { parse: (query: any) => ({ ...query, as: user.getStore() }) } },
          cache: { ttl: 60 },
          handler,
        },
      ],
    } as any)
  );
} else {
  app.get('/x', handler);
  app.post('/x', handler);
}
app.setErrorHandler((error: any, _req: any, res: any) =>
  res.status(400).json({ seen: [error.message, user.getStore() ?? 'nobody'] })
);
const replied: string[] = [];
if (wait === 'reply') {
  app.hooks.after('response', () => void replied.push(user.getStore() ?? 'nobody'));
}
await new Promise<void>(resolve => app.listen(Number(port), () => resolve()));
// What the framework waits for is no matter of whether contexts are tracked
if (wait !== 'app' && wait !== 'reply') {
  for (let i = 0; i < 100_000; i++) countRequest();
}

const post = wait === 'body';
const ask = (name: string | undefined, ms: number): Promise<[string, string[]]> =>
  new Promise((resolve, reject) => {
    const headers: any = { 'x-ms': ms, ...(name && { 'x-user': name }) };
    if (post) Object.assign(headers, { 'content-type': 'application/json', 'content-length': 2 });
    let text = '';
    const add = (d: any) => (text += d);
    const done = () => resolve([name ?? 'nobody', JSON.parse(text).seen]);
    const method = post ? 'POST' : 'GET';
    const at = wait !== 'slash' ? path : name ? '/login' : '/x/';
    if (version === 'h2') {
      const session = http2.connect(`http://127.0.0.1:${port}`);
      const stream = session.request({ ':path': `${at}?${ms}`, ':method': method, ...headers });
      stream.on('error', reject).on('data', add);
      stream.on('end', () => (session.destroy(), done()));
      if (post) setTimeout(() => stream.end('{}'), ms);
      else stream.end();
      return;
    }
    const options = { port, host: '127.0.0.1', path: `${at}?${ms}`, method, headers };
    const req = http.request(options, res => res.on('data', add).on('end', done));
    req.on('error', reject);
    req.flushHeaders();
    if (post) setTimeout(() => req.end('{}'), ms);
    else req.end();
  });
if (wait === 'reply') {
  for (const name of ['ann', undefined, 'bob']) await ask(name, 1);
  await pause(20);
  console.log(`RESULT ${JSON.stringify(replied)}`);
  process.exit(0);
}
const all = await Promise.all([
  ask('ann', 20),
  ask(undefined, 28),
  ask(undefined, 36),
  ask('bob', 44),
  ask(undefined, 52),
]);
console.log(`RESULT ${JSON.stringify(all)}`);
process.exit(0);
