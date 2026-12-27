# Moro

<div align="center">

![Moro Logo](https://morojs.com/MoroText.png)

**Modern TypeScript framework with intelligent routing, ESM, and extreme performance**

[![npm version](https://badge.fury.io/js/@morojs%2Fmoro.svg)](https://badge.fury.io/js/@morojs%2Fmoro)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)

[**Website**](https://morojs.com) • [**Documentation**](https://morojs.com/docs) • [**Quick Start**](https://morojs.com/docs/quick-start) • [**Discord**](https://morojs.com/discord)

</div>

---

## Why MoroJS?

Build high-performance APIs with intelligent routing: declare what a route needs and MoroJS runs it in the optimal, security-first order every time — rate limiting sheds floods before auth, auth gates the cache. The order of a route's own checks stops being something you can get wrong; global `app.use()` middleware still runs in the order you register it, after hook-based middleware (see [Defaults and what they mean](./docs/SECURITY_DEFAULTS.md)). Deploy anywhere: Node.js, Vercel Edge, AWS Lambda, or Cloudflare Workers - same code, zero configuration.

**Key Features:**

- **Native C++ Engine** - 2.4M req/s through the full framework on HttpArena's 64-core machine, 37M pipelined
- **Intelligent Routing** - Declare auth, validation, rate limits and caching in any order; they always execute in the optimal, security-first one
- **Enterprise Auth** - Built-in Better Auth with OAuth & RBAC
- **Universal Validation** - Works with Zod, Joi, Yup, or Class Validator
- **Message Queues** - Production-ready queues (Bull, RabbitMQ, SQS, Kafka)
- **gRPC Support** - Served natively on the same port as HTTP and WebSocket, by every worker
- **Multi-Runtime** - Deploy to Node.js, Edge, Lambda, or Workers
- **Powerful CLI** - Scaffold projects, generate modules, generate deployment configs with one command
- **Zero third-party dependencies** - lightweight core (just Moro's own native engine) with optional integrations

## Performance

Measured by people who aren't us. On [HttpArena](https://http-arena.com/frameworks/morojs/)'s 64-core machine MoroJS serves **2.4M requests per second** and **37M pipelined** through the full framework: 3.3× Fastify and 4.6× Express on the same test. On [The Benchmarker](https://web-frameworks-benchmark.vercel.app/result?f=morojs,morojs-engine&orderBy=level64) it serves **274k req/s** at 64 connections: 3.8× Fastify and 5.2× Express. To run the comparisons yourself, see the **[MoroJS Benchmark repo](https://github.com/Moro-JS/benchmark)**.

## Quick Start

### Use the CLI

Scaffold a complete project and start it:

```bash
npx @morojs/cli init my-api
cd my-api
npm run dev
```

`init` asks what you want (database, template, auth, WebSockets, docs) and targets the Node.js runtime unless you pass `--runtime`; pass `--fast` to skip the prompts, or name the choices up front:

```bash
npx @morojs/cli init my-api --runtime=node --database=postgresql --features=auth,websocket,docs
```

Learn more at [morojs.com/cli](https://morojs.com/cli)

### Or Install Manually

```bash
npm install @morojs/moro
npm install zod # peer dependency used by the `z` validation helper below
```

```typescript
import { createApp, param, z } from '@morojs/moro';

// createApp() is async — await it inside an async context
(async () => {
  const app = await createApp();

  // Intelligent routing - order doesn't matter!
  // (rate limit -> auth -> validation -> cache -> handler)
  app
    .post('/users')
    .body(
      z.object({
        name: z.string().min(2),
        email: z.string().email(),
      })
    )
    .rateLimit({ requests: 10, window: 60000 })
    .handler((req, res) => {
      // req.body is fully typed and validated
      return { success: true, data: req.body };
    });

  // A literal body is the whole handler, and so is param('id'), which echoes
  // that path parameter as the body. Moro's native engine answers both
  // without entering JS at all while the app has no global middleware and
  // no request hooks (request logging, on outside production, is one);
  // with either, they run first and the route answers behind them
  app.get('/health').handler('ok');
  app.get('/user/:id').handler(param('id'));

  app.listen(3000);
})();
```

### HTTP Engine

Moro ships its own native HTTP engine (`@morojs/engine`) and uses it by default,
falling back to the Node.js http server wherever a prebuilt binary isn't
available. Pick the backend with `server.engine`:

```typescript
// createApp() is async — top-level await (ESM) or wrap in an async function
const app = await createApp({
  server: {
    engine: 'moro', // default - Moro's native engine (Node.js fallback if it can't load)
    // engine: 'node' - the Node.js http server (no native engine)
  },
});

// Check which engine actually booted (logged at startup too)
app.engine; // { server, enginePackage?, engineVersion?, protocols?, fallbackReason? }
```

#### TLS / HTTPS (unified config)

One `server.ssl` config flows to whichever runtime serves — the Moro engine terminates TLS in-process, as do the Node https server and the HTTP/2 server. Both shapes are accepted:

```typescript
// Inline PEM (node-style) — works on engine, node, http2
createApp({ server: { engine: 'moro', ssl: { key, cert, ca } } });

// File paths — works on every runtime
createApp({ server: { engine: 'moro', ssl: { keyFile: './key.pem', certFile: './cert.pem' } } });
```

#### HTTP/2

`http2: true` serves ALPN h2 + http/1.1. When the engine build supports h2 it
is served natively; when it does not, Moro uses its dedicated HTTP/2 server,
unless `engine: 'moro'` is set explicitly, which keeps the engine on HTTP/1.1
and logs a warning. Browsers speak HTTP/2 only over TLS; without `server.ssl`
the server takes cleartext HTTP/2 from clients that use prior knowledge.

```typescript
createApp({ server: { engine: 'moro', http2: true, ssl: { key, cert } } });
```

#### HTTP/3

`http3: true` serves HTTP/3 (over QUIC) beside HTTP/1.1 and HTTP/2, on the UDP
port with the number of the HTTPS port. Handlers see no difference. HTTPS
responses carry `Alt-Svc`, which is how browsers find it. It needs `server.ssl`
and the native engine (`@morojs/engine` 1.4.0+); anywhere else the app is served
without it and says so once at start-up. Open the port for UDP as well.

```typescript
createApp({ server: { http2: true, http3: true, ssl: { key, cert } } });
```

See [HTTP/3](./docs/HTTP_ENGINE_GUIDE.md#http3) for what it takes in production.

#### Configurable limits (no arbitrary caps)

Every limit is a documented default you can override; values flow through to
the engine. Nothing is silently capped.

```typescript
createApp({
  server: {
    bodySizeLimit: '10mb', // maxUploadSize: '100mb' for multipart
    maxConnections: 0, // 0 = unlimited
    timeouts: { request: 300000, idle: 75000 }, // ms; 0 disables
    limits: {
      maxHeaderSize: '64kb',
      maxHeaders: 100,
      wsMaxMessageSize: '16mb',
      wsBackpressureLimit: '1mb',
      multipart: { maxParts: 1000, maxFiles: 20, maxFileSize: '25mb' },
    },
  },
});
```

See [HTTP Engine Guide](./docs/HTTP_ENGINE_GUIDE.md),
[HTTP/2 Guide](./docs/HTTP2_GUIDE.md), and the
[Configuration Reference](./docs/CONFIGURATION_REFERENCE.md) for the full
defaults table.

## Deploy Everywhere

Same code, multiple platforms:

```typescript
// Node.js - createApp()
app.listen(3000);

// Vercel Edge - createAppEdge()
export default app.getHandler();

// AWS Lambda - createAppLambda()
export const handler = app.getHandler();

// Cloudflare Workers - createAppWorker()
export default { fetch: app.getHandler() };
```

## Documentation

📚 **Complete guides at [morojs.com/docs](https://morojs.com/docs)**

- [Getting Started](https://morojs.com/docs)
- [CLI Tools](https://morojs.com/cli)
- [Authentication](https://morojs.com/docs/features/authentication)
- [Validation](https://morojs.com/docs/validation)
- [WebSockets](https://morojs.com/docs/features/websockets)
- [HTTP Engine Guide](./docs/HTTP_ENGINE_GUIDE.md)
- [API Reference](https://morojs.com/technical)

## Examples

Check out [working examples](https://github.com/Moro-JS/examples) for:

- REST APIs with validation
- Real-time WebSocket apps
- Better Auth integration
- Multi-runtime deployment
- Database integration
- And more...

## Why Choose MoroJS?

**vs Express** - A route's rate limit, auth, validation and cache always run in the same security-first order, however you declare them

**vs Fastify** - 3.3× the throughput on HttpArena and 3.8× on The Benchmarker (Moro's native engine), plus multi-runtime deployment without adapters

**vs NestJS** - Functional architecture without decorators, with a fraction of the per-request overhead

## Contributing

Contributions welcome! See [CONTRIBUTING.md](./docs/CONTRIBUTING.md)

## License

MIT © [Moro Framework Team](https://morojs.com)

---

<div align="center">

**Ready to build high-performance APIs?**

[Get Started](https://morojs.com/docs/quick-start) • [GitHub](https://github.com/Moro-JS/moro) • [npm](https://www.npmjs.com/package/@morojs/moro) • [Discord](https://morojs.com/discord)

</div>
