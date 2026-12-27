# Performance Guide

Complete guide to MoroJS performance optimization, benchmarks, and monitoring.

## Table of Contents

- [Performance Overview](#performance-overview)
- [Benchmarks](#benchmarks)
- [Routing Performance](#routing-performance)
- [Optimization Strategies](#optimization-strategies)
- [Caching](#caching)
- [Rate Limiting](#rate-limiting)
- [Circuit Breakers](#circuit-breakers)
- [Database Performance](#database-performance)
- [Runtime Optimizations](#runtime-optimizations)
- [Monitoring](#monitoring)
- [Troubleshooting](#troubleshooting)

---

## Performance Overview

MoroJS is designed for high performance across all supported runtimes. The framework achieves superior performance through:

- **Intelligent middleware ordering** - Eliminates unnecessary processing
- **Runtime-specific optimizations** - Adapters optimized for each environment
- **Efficient validation** - Compiled Zod schemas with minimal per-request overhead
- **Memory-efficient design** - Lower memory footprint
- **Built-in performance features** - Caching, rate limiting, circuit breakers

### Key Performance Features

1. **Zero Framework Overhead** - Direct handler execution without layers
2. **Optimized Request/Response Cycle** - Minimal object creation
3. **Phase-Based Middleware** - Optimal execution order
4. **Efficient Validation** - Zod's compiled validation approach
5. **Runtime Adaptations** - Environment-specific optimizations

---

## Benchmarks

### Framework Comparison

Framework comparison benchmarks (MoroJS engine and node paths vs Fastify,
Express, Koa, Elysia, and raw baselines — both realistic and pipelined
profiles, full methodology, saved results files) live in the
**[MoroJS Benchmark repo](https://github.com/Moro-JS/benchmark)**. Headline:
the default native engine serves ~102k req/s single-threaded on the reference
machine, ~56% ahead of the Node-http path, at ~0.9 ms average latency.

### Validation Performance

MoroJS supports Zod, Joi, Yup, and Class Validator through a common interface,
so you can pick the library whose ergonomics and performance suit your project.
Zod is the default and uses a compiled validation approach that keeps
per-request overhead low.

We don't publish fixed ops/sec figures here because validation throughput is
highly schema- and workload-dependent. Benchmark against your own schemas, and
see the [MoroJS Benchmark repo](https://github.com/Moro-JS/benchmark) for the
methodology used in the framework comparisons.

### gRPC

With [`adapter: 'engine'`](./GRPC_GUIDE.md#served-by-morojs-itself) the native
engine puts a call's messages together, reads its deadline and frames its answer,
and a unary call enters JavaScript once. Measured on one thread: a call with a few
bytes each way (HttpArena's `GetSum`), 16 connections with 100 calls open on each,
Linux in a virtual machine on an M2 Ultra:

|                      | Calls per second | CPU per call |
| -------------------- | ---------------- | ------------ |
| `adapter: 'grpc-js'` | 46,000           | 22 µs        |
| `adapter: 'engine'`  | 1,150,000        | 0.9 µs       |

That is the cost of a call around your handler; what it is worth to you depends on
what the handler does. In a cluster there is a second difference: with `'engine'`
every worker answers calls, with `'grpc-js'` the primary answers them all, on one
core however many there are. For production we recommend `'engine'`; the
guide says when to stay on `'grpc-js'`.

### Runtime-Specific Performance

Only the Node.js runtime has a single meaningful throughput number, because it
runs Moro's native engine in-process (~102k req/s single-threaded on the
reference machine; see the framework comparison above).

Serverless and edge runtimes (Vercel Edge, AWS Lambda, Cloudflare Workers) use
the fetch-handler path, where throughput, cold-start time, and memory are
governed by the platform's own scaling and billing model rather than a single
per-instance figure. Measure these on the platform and configuration you deploy
to; don't rely on a fixed number.

---

## Routing Performance

### Radix Tree Router

MoroJS uses a hybrid radix tree implementation for route matching.

#### Algorithm Characteristics

- **Static routes:** O(1) complexity via hash-based Map lookup
- **Dynamic routes:** O(log n) complexity via tree traversal
- **Memory:** Lazy node initialization (nodes created only when needed)

#### Implementation Details

The router uses:

1. **FNV-1a Hashing** - Fast hash function for static path segments
2. **Map-based Storage** - JavaScript Map for O(1) hash lookups
3. **Tree Structure** - Radix tree nodes for dynamic segments
4. **Lazy Initialization** - Child nodes are null until first route added

#### Hash-Based Optimization

MoroJS uses FNV-1a hashing for static path segments:

```typescript
// Traditional linear search (slow)
for (const route of routes) {
  if (route.path === requestPath) {
    return route.handler;
  }
}

// MoroJS hash-based lookup (fast)
const hash = fastHash(pathSegment);
const node = staticChildren.get(hash); // O(1) Map lookup
```

This provides near-instant lookups for static routes regardless of route count.

#### Route Patterns

**Static Routes** (fastest)

```typescript
app.get('/api/users', handler);
app.get('/api/posts', handler);
app.get('/api/comments', handler);
// O(1) hash lookup
```

**Dynamic Routes** (fast)

```typescript
app.get('/api/users/:id', handler);
app.get('/api/posts/:id/comments/:commentId', handler);
// O(log n) tree traversal
```

**Mixed Routes** (optimized)

```typescript
app.get('/api/users', handler); // Static (O(1))
app.get('/api/users/:id', handler); // Dynamic (O(log n))
app.get('/api/users/:id/posts', handler); // Mixed (optimized)
// Radix tree handles all patterns efficiently
```

#### Route Definition Patterns

**Static Routes**

```typescript
app.get('/api/admin/users', handler);
app.get('/api/admin/settings', handler);
// Uses hash-based Map lookup (O(1))
```

**Dynamic Routes**

```typescript
app.get('/api/users/:id', getUser);
app.get('/api/users/:id/posts', getUserPosts);
app.get('/api/users/:id/comments', getUserComments);
// Uses tree traversal (O(log n))
// Routes with common prefixes share tree nodes
```

**Optional parameters and wildcards**

A route path is made of fixed segments and named parameters (`:id`, one whole
segment each). Its last segments can be optional parameters (`/posts/:id?`)
and its last segment a wildcard (`/files/*`); see "How request paths are
matched" in the API reference. An optional parameter costs nothing per
request: the route is entered in the tree once for each path it stands for. A
wildcard is looked for only after every other route has turned the path down,
so an application's other routes are matched exactly as they are without it.
Regex parameters (`:id(\d+)`) are not supported; validate the parameter with
`.params(schema)`.

#### Scaling Behavior

The radix tree scales logarithmically:

- **Static routes:** O(1) regardless of total route count (hash lookup)
- **Dynamic routes:** O(log n) where n is the number of routes at that tree level
- **Memory:** O(n) where n is the number of unique route segments

Tree depth is determined by the longest route path, not total route count.

#### Internal Optimizations

MoroJS radix tree includes several performance optimizations:

1. **Lazy Node Initialization** - Nodes created only when needed
2. **Hash-Based Static Children** - O(1) lookups for static segments
3. **Optimized Parameter Extraction** - Zero-copy parameter parsing
4. **Path Segment Caching** - Reuse parsed path segments

```typescript
// Lazy initialization example
export interface RadixNode {
  segment: string;
  segmentHash: number;
  staticChildren: Map<number, RadixNode> | null; // null until needed
  paramChild: RadixNode | null;
  handler: any;
}
```

### Route Caching

For highly-trafficked routes, consider caching at the application level:

```typescript
// Cache route results
app
  .get('/api/popular-data')
  .cache({
    ttl: 300, // 5 minutes
    key: 'popular-data',
  })
  .handler(async (req, res) => {
    // Expensive operation
    return await getPopularData();
  });
```

See [Worker Threads Guide](./WORKERS_GUIDE.md) for CPU-intensive operations.

---

## Optimization Strategies

### 1. Route-Level Optimizations

#### Minimize Middleware Chain

```typescript
// ❌ Inefficient - unnecessary middleware
app
  .post('/simple-endpoint')
  .auth({ optional: true }) // Unnecessary if no auth needed
  .cache({ ttl: 0 }) // Unnecessary if no caching
  .rateLimit({ requests: 1000000, window: 60000 }) // Too high to be meaningful
  .handler(simpleHandler);

// ✅ Optimized - minimal middleware
app.post('/simple-endpoint').handler(simpleHandler);
```

#### Use Appropriate Validation

```typescript
// ❌ Over-validation
app
  .get('/health')
  .query(
    z.object({
      timestamp: z.string().datetime(),
      signature: z.string().min(64),
      nonce: z.string().uuid(),
    })
  )
  .handler(() => ({ status: 'ok' }));

// ✅ Minimal validation for simple endpoints
app.get('/health', () => ({ status: 'ok' }));
```

### 2. Schema Optimization

#### Efficient Zod Schemas

```typescript
// ❌ Inefficient schema
const UserSchema = z.object({
  name: z.string().refine(name => validateComplexName(name)),
  email: z.string().refine(email => isUniqueEmail(email)), // Async operation
  age: z.number().refine(age => validateAgeWithDatabase(age)),
});

// ✅ Optimized schema
const UserSchema = z.object({
  name: z
    .string()
    .min(2)
    .max(50)
    .regex(/^[a-zA-Z\s]+$/),
  email: z.string().email(),
  age: z.number().int().min(18).max(120),
});
// Move complex validations to handler if needed
```

#### Schema Reuse and Preprocessing

```typescript
// ✅ Reuse schemas
const BaseUserSchema = z.object({
  name: z.string().min(2).max(50),
  email: z.string().email(),
});

const CreateUserSchema = BaseUserSchema.extend({
  password: z.string().min(8),
});

const UpdateUserSchema = BaseUserSchema.partial();

// ✅ Preprocess transformations
const UserInputSchema = z.object({
  name: z.string().transform(s => s.trim().toLowerCase()),
  email: z
    .string()
    .email()
    .transform(s => s.toLowerCase()),
  tags: z.string().transform(s => s.split(',').map(t => t.trim())),
});
```

### 3. Handler Optimizations

#### Async Patterns

```typescript
// ❌ Sequential operations
app.get('/user-dashboard/:id').handler(async (req, res) => {
  const user = await getUser(req.params.id);
  const posts = await getUserPosts(req.params.id);
  const followers = await getUserFollowers(req.params.id);

  return { user, posts, followers };
});

// ✅ Parallel operations
app.get('/user-dashboard/:id').handler(async (req, res) => {
  const [user, posts, followers] = await Promise.all([
    getUser(req.params.id),
    getUserPosts(req.params.id),
    getUserFollowers(req.params.id),
  ]);

  return { user, posts, followers };
});
```

#### Response Optimization

```typescript
// ❌ Large response objects
app.get('/users').handler(async (req, res) => {
  const users = await db.query('SELECT * FROM users');
  return { users }; // Returns all columns
});

// ✅ Selective fields
app.get('/users').handler(async (req, res) => {
  const users = await db.query('SELECT id, name, email FROM users');
  return { users };
});
```

Compress replies that are built per request at a fast level: `brotli` at quality 3 and `gzip` at
level 3. On the native engine that takes a sixth to an eighth of the CPU of the default level, for
replies up to eight percent larger. See [Compression](./MIDDLEWARE_GUIDE.md#compression).

---

## Caching

### Memory Caching

Best for frequently accessed, small data:

```typescript
// Basic memory caching: route-level .cache() keeps responses in process memory
// (at most modules.cache.maxSize entries, 1,000 by default; least recently used leave first)
app
  .get('/popular-posts')
  .cache({
    ttl: 300, // 5 minutes
  })
  .handler(getPopularPosts);

// Memory caching with a custom key
app
  .get('/user-preferences/:id')
  .cache({
    ttl: 600,
    key: req => `prefs:${req.params.id}`,
  })
  .handler(getUserPreferences);
```

### Redis Caching

Best for shared data across instances:

```typescript
// Redis caching is done by the cache middleware (requires the `redis` package).
// It caches GET responses; each strategy pattern is a regular expression
// tested against the request path.
import { middleware } from '@morojs/moro';

app.use(
  middleware.cache({
    adapter: 'redis',
    adapterOptions: {
      host: 'localhost',
      port: 6379,
    },
    strategies: {
      '^/global-stats$': {
        key: () => 'global:stats',
        ttl: 900, // 15 minutes
      },
    },
  })
);

app.get('/global-stats', getGlobalStats);
```

---

## Rate Limiting

### Basic Rate Limiting

```typescript
// Global rate limiting
app.use(
  middleware.rateLimit({
    requests: 1000,
    window: 60000, // 1 minute
    skipSuccessfulRequests: false,
  })
);

// Route-specific rate limiting
app
  .post('/api/send-email')
  .rateLimit({
    requests: 5,
    window: 60000,
    skipSuccessfulRequests: true,
  })
  .handler(sendEmail);
```

### Advanced Rate Limiting

```typescript
// Expensive endpoints get their own budget — limits are per route,
// so /api/upload can't be starved by traffic elsewhere
app
  .post('/api/upload')
  .auth({})
  .rateLimit({
    requests: 10,
    window: 3600000, // 1 hour
    skipFailedRequests: true, // only successful uploads count
  })
  .handler(handleUpload);

// Brute-force protection: successful sign-ins go uncounted,
// so only failures burn the budget
app
  .post('/auth/login')
  .rateLimit({
    requests: 5,
    window: 900000, // 15 minutes
    skipSuccessfulRequests: true,
  })
  .handler(authenticateUser);
```

Counting is a fixed window per client IP and route, held in memory in the
process that served the request. There is no sliding-window or token-bucket
strategy, no per-user key, and no shared store — under clustering each worker
counts separately, so either size limits for the worker count or rate limit at
the proxy in front of them.

---

## Circuit Breakers

Circuit breakers protect against cascading failures:

### Automatic Circuit Breaker

Background jobs are wrapped in a circuit breaker automatically. Module route
handlers and module WebSocket handlers are wrapped when
`performance.circuitBreaker.enabled` is set (it is off by default), and then
only server-side failures count towards opening one. For any other route, wrap
the call yourself as shown below. See the
[Circuit Breaker Guide](./CIRCUIT_BREAKER.md) for the details.

### Manual Circuit Breaker Configuration

```typescript
import { CircuitBreaker } from '@morojs/moro';

// Custom circuit breaker settings
const unreliableService = new CircuitBreaker({
  failureThreshold: 5, // Open after 5 failures
  resetTimeout: 60000, // Try again after 1 minute
});

app.get('/unreliable-service').handler(async (req, res) => {
  const result = await unreliableService.execute(() => callUnreliableService());
  return { result };
});
```

### Circuit Breaker Events

```typescript
// Monitor circuit breaker events (emitted by the breaker itself)
unreliableService.on('open', () => {
  console.log(`Circuit breaker opened after ${unreliableService.getFailures()} failures`);
  // Alert monitoring system
});

unreliableService.on('closed', () => {
  console.log('Circuit breaker closed');
  // Service recovered
});
```

---

## Database Performance

### Connection Pooling

```typescript
// Optimized database configuration
import { MySQLAdapter } from '@morojs/moro';

const db = new MySQLAdapter({
  host: 'localhost',
  user: 'app',
  password: 'password',
  database: 'myapp',

  // Performance settings
  connectionLimit: 20, // pool size (default 10)
});
```

### PostgreSQL Driver

An API in production that reads a lot from PostgreSQL spends much of its CPU time in the driver.
`PostgreSQLAdapter` can run on the `postgres` package (`npm install postgres`) instead of `pg`, with
the same methods and results. With `pipeline: true` it also sends queries down busy connections
instead of waiting for a free one:

```typescript
import { PostgreSQLAdapter } from '@morojs/moro';

const db = new PostgreSQLAdapter({
  host: 'localhost',
  user: 'app',
  password: 'password',
  database: 'myapp',
  driver: 'postgres',
  pipeline: true,
});
```

A read of 24 rows takes 15 µs of CPU time like this against 43 µs on `pg`, and one of a single row 7
against 18, with 32 queries going at once. For an application that makes one query after the other
there is little to gain. The options, and what is different, are in
[Choosing the PostgreSQL driver](./API.md#choosing-the-postgresql-driver).

### Query Optimization

```typescript
// ❌ N+1 query problem
app.get('/posts-with-authors').handler(async (req, res) => {
  const posts = await db.query('SELECT * FROM posts');
  for (const post of posts) {
    post.author = await db.query('SELECT * FROM users WHERE id = ?', [post.authorId]);
  }
  return { posts };
});

// ✅ Optimized with joins
app.get('/posts-with-authors').handler(async (req, res) => {
  const posts = await db.query(`
      SELECT p.*, u.name as authorName, u.email as authorEmail
      FROM posts p
      JOIN users u ON p.authorId = u.id
    `);
  return { posts };
});
```

### Database Caching

```typescript
// Query result caching
app
  .get('/expensive-report')
  .cache({
    ttl: 1800, // 30 minutes
    key: req => `report:${req.query.date}`,
  })
  .handler(async (req, res) => {
    const report = await db.query(
      `
      SELECT
        COUNT(*) as total_orders,
        SUM(amount) as total_revenue,
        AVG(amount) as avg_order_value
      FROM orders
      WHERE DATE(created_at) = ?
    `,
      [req.query.date]
    );

    return { report };
  });
```

### Transaction Optimization

```typescript
// Optimized transactions
app
  .post('/complex-operation')
  .body(ComplexOperationSchema)
  .handler(async (req, res) => {
    // db is the adapter registered with app.database(db). The transaction
    // commits when the callback resolves and rolls back when it throws.
    const results = await db.transaction(async tx => {
      const first = await tx.insert('table1', req.body.data1);
      const second = await tx.insert('table2', req.body.data2);
      const third = await tx.update('table3', req.body.updates, { id: req.body.id });
      return [first, second, third];
    });

    return { success: true, results };
  });
```

---

## Runtime Optimizations

### Node.js Optimizations

```typescript
// Multi-core: built-in clustering. No cluster.fork() in your code.
const app = await createApp({
  performance: {
    clustering: {
      enabled: true,
      workers: 'auto', // or a number
    },
  },
});

app.listen(3000);
```

How the workers run is chosen for you. With the native engine on macOS/Linux
(`@morojs/engine` ≥ 1.1.6) the workers are **worker threads in one process**,
each binding the port with `SO_REUSEPORT`: shared binary and code pages
(lower RSS per worker), one pid to supervise, a crashed worker is restarted
with backoff. On Windows, with `engine: 'node'`, or with an older
engine, the same config runs **worker processes** via `node:cluster` exactly
as before. Either way the primary runs the job scheduler and the gRPC server
once (with [`adapter: 'engine'`](./GRPC_GUIDE.md#served-by-morojs-itself) every
worker answers gRPC calls instead), and every worker loads auto-discovered modules and file-based routes,
initialises GraphQL, and answers HTTP/WebSocket traffic.

Two things to know about the thread transport: your entry script's module
scope runs once per worker inside the same process (the same is true of a
forked worker process), and `process.chdir()` is unavailable inside a worker
thread. A native crash inside one thread ends the whole process, where
processes would isolate it; the engine is fuzzed nightly and ASan/UBSan-clean.

A worker thread loads your entry file with Node's own loader. Whether a
TypeScript entry run through `tsx` (or `ts-node`) gets the loader's hooks
inside worker threads depends on the Node line: on Node 24.11 it does not,
so the threads fail to boot and Moro falls back to worker processes for that
run, logging `Worker threads unavailable (...); falling back to worker
processes`; on Node 24.21 the hooks reach the threads and the same entry
runs on threads. Both are handled without configuration. Your compiled entry
(`node dist/app.js`) runs on threads on every supported Node.

#### What clustering shares, and what it does not

**Connections are balanced by the kernel, and macOS does not balance them.**
Every worker thread binds the port with `SO_REUSEPORT`, and the operating
system decides which of those listeners gets a connection. Linux spreads them
(200 connections over four workers: 50 / 58 / 44 / 48). macOS gives every
connection to one listener (40 of 40 to the same worker thread), so on macOS
clustering adds memory, not throughput. Measure a clustered app on Linux.

**What is kept in memory is kept per worker.** Each worker has its own
in-memory session store, its own WebSocket connections and rooms, and its own
rate-limit counters, and a request is answered by whichever worker its
connection landed on. Measured on Linux with four workers: a session written
through one worker was found on 11 of 40 later reads, a room broadcast reached
4 of 11 connected clients, and a limit of 5 requests a minute admitted 20.
With more than one worker, keep sessions in the Redis store (`store: 'redis'`,
see [Session Management](./MIDDLEWARE_GUIDE.md#session-management)), size a
rate limit per worker or enforce it at the proxy, and do not count on a
WebSocket broadcast reaching the clients of another worker.

**Restarts.** A worker that dies (an uncaught exception, a non-zero exit code,
a signal) is started again after 200 ms. The delay doubles each time the same
worker has to be started again, up to 5 seconds, and goes back to 200 ms once
a worker has stayed up for a minute. Worker threads and worker processes
follow the same schedule, and the primary keeps trying for as long as it
runs. A worker that exits with code 0 is not restarted. A port that cannot be
bound (`EADDRINUSE`, `EACCES`) is reported once through the app's `'error'`
event when the workers are threads, as it is without clustering; worker
processes fail one by one and are started again on the schedule above until
the port is free.

**Shutdown.** On `SIGTERM` or `SIGINT` the primary runs `app.close()`: its
`onClose` hooks, then every worker is asked to close, then the job scheduler
and the other services of the primary stop, and the process exits with
code 0. Each worker runs its own `app.close()`, so `onClose` hooks run once
in every worker as well, and requests in flight get 2 seconds to finish. The
primary waits up to 3 seconds for the workers and ends the ones still
running. Both durations follow `server.shutdown.timeout`, and
`server.shutdown.delay` keeps the workers serving for a while after the
signal, which is what a rolling deploy behind a load balancer needs (see
[`server.shutdown`](./CONFIGURATION_REFERENCE.md#server-section)). A second signal exits at once. `app.close()` called from your own
code in the primary stops the workers the same way, without exiting. A
`process.on('SIGTERM', ...)` handler in your entry script runs in the primary
only when the workers are threads, because a worker thread receives no
signals; with worker processes it runs in every worker too.

**Several clustered apps share the workers.** A process that creates more
than one clustered app (a public API and an admin app, a plain and a TLS
listener, HTTP/1.1 and HTTP/2 ports) runs one set of workers for all of them:
the first app to listen starts the workers and each later one adds its
listener to them. A worker runs the entry script, so it holds every app of the
process anyway; before 1.9.2 each app also started a set of its own, and the
workers and their memory multiplied by the number of apps. Measured on Linux:
two apps of two workers each load the entry in two worker threads where they
loaded it in four (190 MB to 136 MB resident), and four listeners of twelve
workers each idle at 416 MB in one process where four processes held 1.67 GB.
Each app is served by the number of workers it asks for (the worker with
index n serves the apps configured for more than n workers), the set is as
large as the largest count, and `app.close()` on one app closes its port in
every worker while the others keep serving. There is nothing to configure.

**`memoryPerWorkerGB` is a divisor, not a limit.** It has one use:
`workers: 'auto'` is `min(CPUs, floor(memory / memoryPerWorkerGB))`. No memory
is reserved for a worker and none is capped.

`app.listen(0)` (any free port) is refused when clustering is enabled, because
every worker would be given a different port.

### Memory: where a Moro process's RSS goes

Measured on macOS arm64, Node 24.11, idle then under `wrk -c 100` load:

| Process                          | idle  | under load |
| -------------------------------- | ----- | ---------- |
| bare `node` (V8 + runtime floor) | 40 MB | –          |
| raw `@morojs/engine` server      | 47 MB | 53 MB      |
| MoroJS + engine                  | 72 MB | 81 MB      |
| raw Bun.serve, for scale         | 26 MB | 36 MB      |

The framework's ~25 MB above the raw engine is its own compiled module graph
(262 modules, loaded once by the package's static ESM exports), not live
objects (the JS heap is ~10 MB) and not Node built-ins: `node:cluster`,
`child_process`, `dgram`, `zlib` and `worker_threads` are loaded on first use
(`src/core/utilities/builtin.ts`), so a non-clustered app never pays for them.
A Node process cannot get under Node's own floor, so a Bun-sized footprint is
not on the table for any Node-hosted framework; on Linux the same server
measured 77 MB against Bun's 551 MB under load (see the Benchmark repo).
Two settings change it. `performance.clustering` with worker threads shares one
process among all workers (504 MB for 24 workers on the reference box, against
1,146 MB as processes). And `NODE_OPTIONS=--max-semi-space-size=N` sets the room
each worker has for short-lived objects, in MB. Moro gives a worker 8, or 4 where
the process has less than 256 MB of memory for each worker; V8 alone would take
it from the size of the machine (64 on one with 64 GB) and let every worker grow
into it. A busy worker holds 5 to 20 MB more with 8 than with 4, and an app whose
replies make a lot of garbage, such as pages rendered from a database, needs a
tenth less CPU time. With 16 the same app gained another two percent.

**Start-up memory is given back.** An isolate that has just loaded the
framework and the application holds about as much free heap as live heap, and
V8 returns none of it while the server is quiet, so every worker used to keep
it for as long as it ran. On the native engine (`@morojs/engine` 1.2.3 or
later), a quarter of a second after an isolate's first server is listening, Moro asks the
engine for one memory-reducing collection of that isolate's heap. Measured on
Linux with six clustered workers serving four listeners: 227 MB resident when
idle before, 150 MB after, about 13 MB a worker (its heap went from 21.7 MB
to 12.6 MB). Load takes some of it up again as the young
generation grows: about 4 MB a worker while holding 100,000 connections at
25,000 requests a second. The collection is synchronous (9 to 17 ms for the
framework and a forty-route application) and runs once per isolate; only a heap of 64 MB or less is trimmed, since a larger one would
pay a longer pause for a saving that is small beside it.
`MORO_STARTUP_TRIM=0` turns it off.

**A connection between requests costs its socket.** Since `@morojs/engine`
1.2.3 a keep-alive connection that is waiting for its next request holds no
parser and no request or response buffers: 480 bytes of engine memory where
it held about 1.8 KB, 136 MB less for every 100,000 connections held.
Nothing is configured for either.

### Vercel Edge Optimizations

```typescript
// Regions and edge caching are Vercel platform settings (vercel.json), not createAppEdge() options
const app = await createAppEdge();

// Route-level cache config is { ttl, key?, tags? }.
// The response differs per location, so the location headers are part of the key.
app
  .get('/api/geo-data')
  .cache({
    ttl: 3600,
    tags: ['geo'],
    key: req => `geo:${req.headers['cf-ipcountry']}:${req.headers['cf-region']}`,
  })
  .handler((req, res) => {
    return {
      country: req.headers['cf-ipcountry'],
      region: req.headers['cf-region'],
    };
  });
```

### AWS Lambda Optimizations

```typescript
// Lambda-optimized configuration
// (memory and timeout are set on the Lambda function itself, not in the app)
const app = await createAppLambda({
  // Reuse connections between invocations
  server: {
    timeouts: { keepAlive: 5000 },
  },
});

// Warm-up handler to prevent cold starts
app.get('/_warmup', (req, res) => {
  return { status: 'warm' };
});
```

### Cloudflare Workers Optimizations

```typescript
// KV namespaces and other bindings are declared in wrangler.toml and reach
// the handler on req.env
const app = await createAppWorker();

// Use KV storage for caching
app.get('/api/config').handler(async (req, res) => {
  const cached = await req.env.API_CACHE.get('config');
  if (cached) {
    return JSON.parse(cached);
  }

  const config = await fetchConfig();
  await req.env.API_CACHE.put('config', JSON.stringify(config), {
    expirationTtl: 3600,
  });

  return config;
});
```

---

## Monitoring

### Built-in Metrics

```typescript
import { createApp, middleware } from '@morojs/moro';

const app = await createApp();

// Request count and duration histograms (by method and status), served in the
// Prometheus text format
app.use(
  middleware.prometheus({
    endpoint: '/metrics',
    includeProcessMetrics: true, // process, heap and uptime gauges (default)
    includeEngineMetrics: true, // the native engine's figures (default)
    // Restrict who may scrape it
    authorize: req => req.headers.authorization === `Bearer ${process.env.METRICS_TOKEN}`,
  })
);
```

On the native engine the output also carries the engine's own figures, which
no request counter can show: a connection the engine closes to stay within
`server.limits.memoryBudget` never reaches a handler.

| Series                                                   | Type    | What it is                                                           |
| -------------------------------------------------------- | ------- | -------------------------------------------------------------------- |
| `moro_engine_connections`                                | gauge   | Connections open now                                                 |
| `moro_engine_connections_resting`                        | gauge   | Of those, between requests and holding no buffers                    |
| `moro_engine_buffer_bytes`                               | gauge   | Bytes held in buffers: requests arriving, responses not yet taken    |
| `moro_engine_buffer_limit_bytes`                         | gauge   | This thread's part of the memory budget (`+Inf` with the budget off) |
| `moro_engine_connections_closed_total{reason="shed"}`    | counter | Closed while a request was arriving (503, close code 1013, GOAWAY)   |
| `moro_engine_connections_closed_total{reason="evicted"}` | counter | Closed, while the thread was short, for data that had stopped moving |
| `moro_engine_connections_closed_total{reason="refused"}` | counter | Linux: closed as they were accepted, with a reset and no response    |
| `moro_engine_loop_turns_cut_total`                       | counter | Linux: loop turns that ran out of time with sockets still to serve   |
| `moro_engine_loop_sockets_waiting`                       | gauge   | Linux: sockets waiting for a later loop turn                         |

They are the figures of the thread that answers the scrape, like every other
series here: in a clustered app each scrape reaches one worker. An alert on
`rate(moro_engine_connections_closed_total[5m]) > 0` says the server is
shedding load; `app.getEngineStats()` returns the same figures in code. The
Node.js and HTTP/2 servers have no such figures and add no `moro_engine_*`
series.

### Performance Logging

```typescript
// Performance-focused logging
app.use(async (req, res, next) => {
  const start = process.hrtime.bigint();

  await next();

  const end = process.hrtime.bigint();
  const duration = Number(end - start) / 1000000; // Convert to ms

  if (duration > 1000) {
    // Log slow requests
    console.warn(`Slow request: ${req.method} ${req.path} took ${duration}ms`);
  }
});
```

### Health Checks

```typescript
// Comprehensive health check
app.get('/health', async (req, res) => {
  const health: Record<string, any> = {
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    version: process.env.npm_package_version,
  };

  // Check database connectivity
  try {
    await db.query('SELECT 1'); // the adapter you registered with app.database(db)
    health.database = 'connected';
  } catch (error) {
    health.database = 'disconnected';
    health.status = 'unhealthy';
  }

  // Check external dependencies
  try {
    await fetch('https://api.external.com/health');
    health.external = 'available';
  } catch (error) {
    health.external = 'unavailable';
    // Don't mark as unhealthy for external service issues
  }

  const statusCode = health.status === 'healthy' ? 200 : 503;
  return res.status(statusCode).json(health);
});
```

---

## Troubleshooting

### Common Performance Issues

#### 1. Memory Leaks

```typescript
// ❌ Memory leak - event listeners not cleaned up
app.post('/subscribe').handler((req, res) => {
  const listener = data => {
    // Process data
  };
  eventEmitter.on('data', listener);
  // Listener never removed!

  return { subscribed: true };
});

// ✅ Proper cleanup
app.post('/subscribe').handler((req, res) => {
  const listener = data => {
    // Process data
  };

  eventEmitter.on('data', listener);

  // Clean up on client disconnect
  req.on('close', () => {
    eventEmitter.removeListener('data', listener);
  });

  return { subscribed: true };
});
```

#### 2. Blocking Operations

```typescript
// ❌ Blocking the event loop
app.get('/cpu-intensive').handler((req, res) => {
  // Synchronous CPU-intensive operation
  let result = 0;
  for (let i = 0; i < 10000000; i++) {
    result += Math.random();
  }
  return { result };
});

// ✅ Non-blocking approach
app.get('/cpu-intensive').handler(async (req, res) => {
  // Offload to worker thread or use setImmediate
  const result = await new Promise(resolve => {
    setImmediate(() => {
      let result = 0;
      for (let i = 0; i < 10000000; i++) {
        result += Math.random();
      }
      resolve(result);
    });
  });

  return { result };
});
```

### Performance Debugging

```typescript
// Performance debugging middleware
app.use(async (req, res, next) => {
  if (req.query.debug === 'performance') {
    const timers = {};

    req.timer = {
      start: name => {
        timers[name] = process.hrtime.bigint();
      },
      end: name => {
        if (timers[name]) {
          const duration = Number(process.hrtime.bigint() - timers[name]) / 1000000;
          console.log(`${name}: ${duration}ms`);
          return duration;
        }
      },
    };
  }

  await next();
});
```

### Monitoring Tools Integration

```typescript
// Built-in integrations are middleware
import { createApp, middleware } from '@morojs/moro';

const app = await createApp();

// Prometheus: scrape endpoint
app.use(middleware.prometheus({ endpoint: '/metrics' }));

// CloudWatch: one Embedded Metric Format line per request
app.use(middleware.cloudWatch({ namespace: 'MoroAPI' }));

// OpenTelemetry: spans and metrics through @opentelemetry/api, exported by
// whichever SDK your process has registered. Credential-carrying query
// parameters (token, code, signature, ...) are recorded as REDACTED in
// url.query; see redactedQueryParams in the Middleware Guide
app.use(middleware.openTelemetry({ ignorePaths: ['/health'] }));
```

---

This performance guide provides comprehensive strategies for optimizing MoroJS applications. For specific performance issues or questions, check the [examples repository](https://github.com/Moro-JS/examples) or join our community discussions.
