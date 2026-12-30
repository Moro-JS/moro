## [1.9.11] - 2026-12-30

### Changed

- **`@morojs/engine` 1.4.5: a busy server on Linux needs less CPU**, with Node.js 24 or later for every request over HTTP/1.1 and every WebSocket message, and with any version for every new connection. In our tests that is up to 5% more requests or messages a second. Handlers, middleware and `AsyncLocalStorage` behave as before, and nothing has to be configured.
- **Opening and closing a WebSocket takes less work** on the native engine, and leaves less for the garbage collector. With clients that connect, send ten messages and leave, a server handles 8% more messages a second than with 1.9.10, the new engine included.

### Fixed

- **Sockets that a custom id generator gave the same id**: a broadcast or a message to a room reached only the one that had connected last. It reaches all of them.
- **Handlers that wait with an addon such as `deasync`**, which runs the event loop inside the handler: requests that came in meanwhile could be mixed up with the one that was waiting, or end the process. If your app does this, please update. Without such an addon nothing of this can happen.

### Upgrading

- Nothing has to be changed.

## [1.9.10] - 2026-12-28

### Changed

- **Faster than 1.9.9 on the native engine.** With Node.js 24, a small request takes about 9% fewer CPU instructions, one that passes five middlewares 17% fewer, and one to a route of a module over 40% fewer, which is about a third less CPU time.
- **`AsyncLocalStorage.run(value, next)` needs a `next()` that is called before the middleware returns.** 1.9.9 also took the context of a `next()` behind an `await` or in a callback, which is what made the second problem above possible.
- **The first reply counts.** If a handler starts `res.sendFile()` or pipes a stream into the response without waiting for it, and then returns a value, the file or the stream is sent. Until now it was the value.
- **On Node.js 20 and 22, requests take somewhat more CPU right after the start** (3 to 15% in our tests), for ten minutes or 100,000 requests at most. During that time MoroJS has Node.js keep waiting requests apart, which Node.js 24 and later always do.
- **`@morojs/engine` is required at 1.4.4 or a later 1.4.x** (it was 1.4.3). See its [release notes](https://github.com/Moro-JS/engine/releases/tag/v1.4.4).

### Fixed

- **Response hooks also run when a request hook has answered or failed.** `app.hooks.after('response', ...)` was skipped then, after a `401` or a `429` for example. This was so on the native engine, and often on Node's own servers. Whatever such a hook records or cleans up was missing for these requests.
- **Values stored in an `AsyncLocalStorage` got lost in some places with 1.9.9**: what a middleware gave to `enterWith()` after calling `next()`, what a route's `auth.validator` stored, what hooks read on AWS Lambda, Vercel Edge and Cloudflare Workers, and what a query saw that a middleware returned without awaiting it.
- **The error handler and the response hooks see what a request has stored, everywhere.** Until now that was missing for some modules, and on Node's HTTP/2 server it depended on timing.
- **A guard's `next(err)` is respected again when an app has frozen or sealed the request object.** 1.9.9 passed such a request on to the handler.
- **On AWS Lambda, a module's guard that answered from a callback left the invocation without an end**, until the platform stopped it.
- **On Node's own server, the process ended with "write after end"** when a stream was piped into the response, the handler or a middleware then failed, and the stream brought its data after the error had been answered.
- **A handler can return what `stream.pipe(res)` gives**, as in `app.get('/log', (req, res) => stream.pipe(res))`. That was answered with a 500.
- **`res.json()` followed by `res.end()` sent an empty reply** when the body was large enough to be compressed in the background.
- fix: improve AsyncLocalStorage handling in middleware for better request context management

### Security

- **A request that a guard had refused could still reach its handler.** We found this in every version we tested, from 1.5.17 to 1.9.9, on the native engine and on Node's own servers, in these cases:
  - An `async` guard refused with a reply that takes a moment to go out: `res.sendFile()`, `res.download()`, a stream piped into the response, or a large body that is compressed. The client then got the handler's data.
  - The client had closed the connection before an `async` guard refused. The handler ran for nobody, but whatever it changes was changed. On Node's own server, the same happened when the guard itself cut the connection with `res.destroy()`.
  - A guard given to `app.use()` failed without an error, as in `return Promise.reject()`.
- **With 1.9.9, a request could get another person's login in one rare case**: in apps that keep the user in an `AsyncLocalStorage` and have a middleware that returns a promise around a callback, where that callback calls `next()` itself. The rest of the request then ran in the context of whichever request had opened the database connection. 1.9.8 and earlier did not do this. The leak that 1.9.9 fixed stays fixed.
- **On AWS Lambda with Node.js 20 and 22, the first login of a process stayed for every later request without one**, in apps that store the user with `AsyncLocalStorage.enterWith()`. All versions up to 1.9.9 did this. Node.js 24 was not affected.
- **On Node.js 20 and 22, requests that were waiting for something right after the app had started could share a login**, at the moment an `AsyncLocalStorage` was used for the first time. They no longer do, whether they wait for their body, a hook, a middleware, the checks of a module or your own code. Only an app that may use its storage for the first time after ten minutes or 100,000 requests still needs one line at startup: see the [middleware guide](https://github.com/Moro-JS/moro/blob/main/docs/MIDDLEWARE_GUIDE.md#data-for-one-request-with-asynclocalstorage).
- **A response hook could see another request's user** when the reply was given in the callback of a database connection that all requests share. It sees its own request's now, or none.

### Docs

- On the native engine a request is gone once it is answered: a response hook finds `headers`, `ip` and `query` only if something has read them before. That was always so, and the [middleware guide](https://github.com/Moro-JS/moro/blob/main/docs/MIDDLEWARE_GUIDE.md) says it now.

### Upgrading

- Please update soon if your app has guards of its own: the first problem above is in every earlier version we tested.
- **If you have used `run(user, next)` behind an `await`**, as the guide of 1.9.9 showed it, change that middleware: the handler no longer gets the value. The [guide](https://github.com/Moro-JS/moro/blob/main/docs/MIDDLEWARE_GUIDE.md#data-for-one-request-with-asynclocalstorage) has the new example.
- A middleware that pipes a stream into the response for the handler to write to has to call `next()`. Most do.
- Everything else needs no change.

## [1.9.9] - 2026-12-27

### Changed

- **`@morojs/engine` is required at 1.4.3 or a later 1.4.x** (it was 1.4.2 or later). It has the engine's half of the security fix: see its [release notes](https://github.com/Moro-JS/engine/releases/tag/v1.4.3).
- docs: update gRPC and performance guides with recommendations for using 'engine'

### Fixed

- **`AsyncLocalStorage.run(value, next)` in a middleware now reaches the handler**, as in Express. Before, the value was gone once the middleware had returned, and so was one given to `enterWith()` after an `await`. The next middleware, the handler and the error handler all have it now, for `app.use()`, routers, routes and modules, on every server. The one exception is a `next()` that a plain callback calls later: see [Data for One Request](https://github.com/Moro-JS/moro/blob/main/docs/MIDDLEWARE_GUIDE.md#data-for-one-request-with-asynclocalstorage).

### Security

- **A request could get another person's login**, in apps that store the user with `AsyncLocalStorage.enterWith()`. On Node.js 20 and 22, a request without a login got the user of an earlier request. On the native engine (the default) that was the last one on the same worker, over any connection. On Node's own server it was the last one on the same connection, which people share when a proxy keeps it open. On Node.js 24 and later, it only happened on the native engine, between requests that arrive together on one connection, such as several people's requests that a proxy sends over one HTTP/2 connection. Every request now has a context of its own, on both servers. Apps that use `AsyncLocalStorage.run()` were not affected, and neither were MoroJS's own auth and sessions.

### Upgrading

- Nothing to change in your app. If it, or a package it uses, calls `enterWith()`, update soon.

## [1.9.8] - 2026-12-27

### Added

- **MoroJS serves gRPC itself with `app.grpcInit({ adapter: 'engine' })`**, on the port of `app.listen()`, beside your HTTP routes and WebSockets and with the same TLS. Give it a `port` and it listens there instead. Handlers, gRPC middleware, `.proto` files and clients stay as they are. In our benchmark a small unary call takes 0.9 µs of CPU time instead of 22. In a clustered app every worker answers calls, where until now the primary answered them all. The server needs only the `@grpc/proto-loader` package. `'grpc-js'` stays the default.
- **More control over gRPC connections with this adapter.** `compression: true` sends replies from 1 KB up gzipped to clients that accept it. `maxConcurrentCalls`, `keepaliveTimeMs` and `keepaliveTimeoutMs` do what their names say, and a maximum connection age in `channelOptions` spreads long-lived clients over the workers.
- **`app.grpcService()` takes options for `@grpc/proto-loader` as its fifth argument**, such as `includeDirs` for a `.proto` file that imports others.

### Changed

- **`@morojs/engine` is required at 1.4.2 or a later 1.4.x** (it was 1.4.1 or later). Over HTTP/2, a header the client has already received is sent as a single byte from then on: the headers of a small JSON reply take 4 bytes instead of 72, and with a dozen security headers 17 instead of 727. In our benchmark the same client gets about 10% more small replies a second. See the [engine notes](https://github.com/Moro-JS/engine/releases/tag/v1.4.2).

### Fixed

- **Some HTTP/2 clients could not read any reply** from the native engine: those that ask for a header table smaller than 4,096 bytes (engine 1.1.19 to 1.4.1).
- **Several large uploads at once on one HTTP/2 or HTTP/3 connection** could be refused when they came to more than 40 MB together. All of them complete now.
- **An HTTP/3 request was cut off when its handler took longer than the idle timeout.**
- **`req` and `res` on the native engine lacked `prependListener()`, `listeners()`, `eventNames()` and `setMaxListeners()`**, and their listeners were called without `this`. Both now work as in Node.js.

### Docs

- Serving gRPC on the app's port, in a cluster and behind nginx (`docs/GRPC_GUIDE.md`), and what a call costs (`docs/PERFORMANCE.md`).

### Upgrading

- Nothing to change. Apps that use gRPC stay on `@grpc/grpc-js` until they set `adapter: 'engine'`.
- When you switch to the app's port, note that `app.use()` middleware does not run for gRPC calls. Keep authentication in gRPC middleware.

## [1.9.7] - 2026-12-24

### Added

- **The native engine compresses replies itself when they ask for a fast level.** With `@morojs/engine` 1.4.1 or later, a reply that asks for gzip at level 1 to 3 or brotli at quality 1 to 3 is encoded by the engine's own compressor, on every path: `res.json()`, `res.send()` and returned values, with `performance.compression` or `middleware.compression()`. A 6.7 KB JSON reply takes 13 µs in brotli where Node's encoder takes 42, and is no larger. Bodies up to 64 KB qualify (or your `maxInlineBytes`), with no other encoder options set. The default level 6 is unchanged, and so are its replies. `native: false` keeps every reply on Node's encoders.
- **`PostgreSQLAdapter` can run on the `postgres` package (version 4)** with `driver: 'postgres'`, or by itself when `pg` is not installed. Methods, result types, error fields, transactions and pool limits are the same on both. A 24-row read takes 25 µs of CPU time instead of 43, and 15 with `pipeline: true`, which sends queries down busy connections instead of waiting for a free one. `prepare` controls prepared statements; behind a connection pooler such as PgBouncer they are left out by themselves.

### Changed

- **WebSocket messages cost less on the native engine**, most of all when they come in faster than they are read. With `@morojs/engine` 1.4.1, echoing sixteen messages at a time takes 32% less CPU for each and serves 44% more of them a second; one at a time is as before. Handlers are called as they always were: once for each message, in order.
- **Workers of a clustered app get twice the room for short-lived objects**: an 8 MB semi-space where they had 4, if the process has at least 256 MB of memory for each worker. Replies that make a lot of garbage, such as rendered pages and long lists, spent a good part of their CPU time in the garbage collector. In our benchmark an HTML page with 200 rows from a database takes 9% less CPU, and small replies cost what they did. A busy worker holds 5 to 20 MB more. If you set `--max-semi-space-size` yourself, yours counts, as before.
- **`@morojs/engine` is required at 1.4.1 or later** (it was 1.4.0). Besides the above, on Node.js 20 and 22 it no longer sends invalid UTF-8 for text that was cut in the middle of an emoji, over TLS short WebSocket replies can no longer be lost in one rare case, and the macOS binaries are fully optimised again. See the [engine notes](https://github.com/Moro-JS/engine/releases/tag/v1.4.1).

### Fixed

- **A connection to PostgreSQL that was lost between two statements of a transaction ended the process** (on `pg`). The transaction now fails with the error.
- **A `ROLLBACK` that failed hid the error that caused it.** `transaction()` now rejects with the first error, and the broken connection does not go back to the pool.
- **`delete()` of the Drizzle adapter returned 0 on `postgres` and `mysql2`.** It returns the number of deleted rows.

### Docs

- Which compression level to run in production, with measurements (`docs/MIDDLEWARE_GUIDE.md`), and every option (`docs/CONFIGURATION_REFERENCE.md`).
- What the memory of a clustered app goes to, and the setting for it (`docs/PERFORMANCE.md`).
- Choosing the PostgreSQL driver (`docs/API.md`), and when it pays (`docs/PERFORMANCE.md`).

### Upgrading

- Nothing to change. Apps that have `pg` stay on it.
- For compressed replies at the new speed, set `brotli: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 3 } }` and `gzip: { level: 3 }` where you compress replies that are built per request.

## [1.9.6] - 2026-12-23

### Added

- **HTTP/3: `server.http3: true`**, or `http3` at the top level of `createApp()`, or `MORO_HTTP3=true`. It is served beside HTTP/1.1 and HTTP/2, on the UDP port with the same number as the HTTPS port. Routes, middleware and modules work as they do for any other request. Browsers find it through the `Alt-Svc` header on HTTPS responses. It is off by default and needs `server.ssl` with TLS 1.3 allowed, and the native engine with its bundled TLS library. If one of these is missing, the app runs without HTTP/3 and logs one warning that says why.
- **`server.http3` also takes an object** for stream, window and header limits, congestion control, address validation, UDP buffer size and the `Alt-Svc` value. The defaults suit most servers.
- **`app.engine.protocols` includes `'h3'`** when HTTP/3 is on.

### Changed

- **`@morojs/engine` is required at 1.4.0 or later** (it was 1.2.6).
  - A busy server on Linux spends less CPU on each request: when sixteen or more connections have a request waiting at once, they are served in batches and their responses are sent together. In the engine's own benchmarks at full load, most workloads served 1% to 5% more requests a second than on engine 1.3.1, and small GETs behind a busy nginx 12% to 13% more. `MORO_ENGINE_TURN_BATCH=0` turns batching off.
  - With several worker threads on Linux or macOS, a busy thread hands plain HTTP/1.1 connections to idle ones. This helps most behind a proxy that keeps a small pool of connections. One connection's requests may now be served by different threads, so do not rely on per-thread state following a connection. `MORO_ENGINE_HANDOFF=0` turns this off.
  - Responses with text outside Latin-1, such as emoji, are encoded faster, and an overloaded server on Linux answers new connections, such as health checks, sooner.
  - An unfinished HTTP/2 request counts against `server.limits.memoryBudget` with everything it holds, its headers included.
  - See the engine notes for [1.2.7](https://github.com/Moro-JS/engine/releases/tag/v1.2.7), [1.3.1](https://github.com/Moro-JS/engine/releases/tag/v1.3.1) and [1.4.0](https://github.com/Moro-JS/engine/releases/tag/v1.4.0).
- **`req.query` is faster to build and read** on the native engine and in the serverless and edge runtime adapters. Parsing `a=1&b=2` and looping over both values went from 240 ns to 150 ns on Node.js 26. Keys, values and their order are the same.
- **`res.send()` picks the content type of a string faster** on the native engine: about 6 ns where it was about 15 ns on Node.js 24. Every string gets the same `Content-Type` as before.
- **With HTTP/3 on, shutdown waits for clients to receive the responses already given**, for up to three seconds and never past `server.shutdown.timeout`. Without HTTP/3, shutdown is unchanged.

### MoroJS 1.9.6

- HTTP/3 with one setting, and less CPU for query strings and `res.send()` on the native engine.

### Docs

- Setting up HTTP/3 and running it in production (`docs/HTTP_ENGINE_GUIDE.md`), and every `server.http3` option (`docs/CONFIGURATION_REFERENCE.md`).

### Upgrading

- Nothing to change for almost every app. If your own `package.json` pins `@morojs/engine`, move it to 1.4.0 or later.
- To use HTTP/3, set `http3: true` and open the port for UDP as well as TCP in your firewall, security group and container port mapping. Browsers need a certificate they trust; a self-signed one does not work for HTTP/3, even on `localhost`.
- If nginx, a CDN or a load balancer ends TLS in front of your app, leave `http3` off. HTTP/3 is served there.
- WebSockets do not run over HTTP/3. Browsers keep opening them over HTTP/1.1 on the same port.
- `Object.getPrototypeOf(req.query)` is no longer `null` when the request has a query string; it is an empty object that has no prototype itself. Code that checks for a `null` prototype may need `{ ...req.query }`. `console.log(req.query)` now prints a `ParsedQuery` label; `JSON.stringify()` output is the same.

## [1.9.5] - 2026-12-10

### Added

- **`filePathToImportURL(path)`** is exported from the package root. It turns an absolute path into the file URL `import()` needs on Windows and leaves relative paths, package names and URLs as they are. Use it on what `resolveUserPackage()` returns: `await import(filePathToImportURL(resolveUserPackage('ws')))`.

### Changed

- **The loader for Node's own modules loads nothing else.** Every name goes through the `node:` scheme, which is never looked up on disk, so no directory can supply the module and a name that is not a built-in throws `ERR_UNKNOWN_BUILTIN_MODULE`. The HTTP and HTTP/2 servers now share this one loader. The modules loaded and the memory they cost are the same as in 1.9.4.

### Fixed

- **`@morojs/moro` could not be imported on Windows**, in every release from 1.8.10 to 1.9.4. The loader the framework uses for Node's own modules was created from `file:///`, a URL Windows rejects because it carries no drive letter, so the import threw `ERR_INVALID_ARG_VALUE` before any of your code ran. On Windows the loader is now created from the path of the running Node binary. macOS and Linux keep the base they have always had.
- **Optional packages failed to load on Windows.** `ws`, `socket.io`, `jsonwebtoken`, `redis`, `drizzle-orm` and the database drivers, `graphql` and `graphql-jit`, `@grpc/grpc-js`, `better-auth`, `nodemailer`, `resend`, `@sendgrid/mail`, the AWS SDK clients for SES, SQS and CloudFront, `bullmq`, `ioredis`, `kafkajs`, `amqplib`, `handlebars`, `ejs`, `isolated-vm` and `@opentelemetry/api` were handed to `import()` as a bare absolute path. Windows takes a file URL there and answers anything else with `ERR_UNSUPPORTED_ESM_URL_SCHEME`. Each is now imported by file URL. On macOS and Linux the same module instance loads as before.
- fix: clarify BoringSSL update process in configuration reference

### MoroJS 1.9.5

- The framework can be imported on Windows again, and optional packages load there.

### Docs

- The examples for `resolveUserPackage()` pass the path through `filePathToImportURL()` before `import()` (`docs/FEATURE_EMAIL.md` and the function's own documentation).
- How the bundled BoringSSL is updated (`docs/CONFIGURATION_REFERENCE.md`).

### Upgrading

- Nothing to change on macOS or Linux.
- If you patched `createRequire('file:///')` in `node_modules/@morojs/moro` to start on Windows, remove the patch.
- Your own code that calls `await import(resolveUserPackage(name))` fails on Windows for the same reason. Wrap the path in `filePathToImportURL()`.

## [1.9.4] - 2026-11-29

### Added

- **`server.shutdown: { delay, timeout }`**, in milliseconds, defaults `0` and `2000`. On SIGINT or SIGTERM the app goes on accepting and serving for `delay`, which is the time a load balancer or a Kubernetes Service needs to take the instance out of rotation. Then the listener closes and requests in flight get `timeout` to finish; the process exits as soon as they have. The same two settings govern a single process and every worker of `performance.clustering`, threads and processes alike: the primary waits one second longer than `timeout` before it ends the workers still running. With the defaults the timings are those of earlier releases, 2 seconds for requests and 3 for workers. `timeout` also bounds an `app.close()` your own code calls.
- **`app.onShutdown(fn)` and `app.isShuttingDown`.** The hooks run when the signal arrives, with its name, while the app is still serving, and `app.isShuttingDown` is `true` from then on. A readiness route that answers 503 while it is true tells the balancer to stop sending. In a clustered app every worker is told as soon as the primary has the signal.
- **`server.ssl.ticketKeys`**: 48 random bytes, as a `Buffer` or as base64 or hex text, shared by the listeners that should resume each other's TLS sessions. Without it every worker and replica makes its own keys, and a client that reconnects resumes only when it reaches the same one. Applied on every server; `app.reloadTLS()` takes new keys. A value that is not 48 bytes stops start-up with an error that names the key and not the value.
- **`app.getEngineStats()`**: the native engine's figures for the calling thread. Connections open and resting, bytes held in buffers against the thread's part of `server.limits.memoryBudget`, the connections the budget closed (while a request was arriving, for data that had stopped moving, as they were accepted) and, on Linux, loop turns that ran out of time. `null` on the Node.js and HTTP/2 servers.
- **`moro_engine_*` series in `middleware.prometheus()`** on the native engine: `moro_engine_connections`, `moro_engine_connections_resting`, `moro_engine_buffer_bytes`, `moro_engine_buffer_limit_bytes`, `moro_engine_connections_closed_total{reason="shed"|"evicted"|"refused"}`, `moro_engine_loop_turns_cut_total` and `moro_engine_loop_sockets_waiting`. `includeEngineMetrics: false` leaves them out.
- **A warning while the engine is closing connections to stay within its memory budget**, at most one a minute: how many, of which kind, and what the thread holds against its part of the budget. Such a connection reaches no handler, no middleware and no access log, so until now nothing said it had happened.

### Changed

- **`@morojs/engine` is required at 1.2.6 or later**, one patch on from the 1.2.5 described next. On Linux, a thread that is crowded or behind on its reading closes a connection as it is accepted, with a reset and no response, when the connection arrives with more than 16 KiB already sent and such arrivals already hold a quarter of the thread's part for kernel buffers. A connection that brings 16 KiB or less is never refused this way, so ordinary requests and health checks get in through a flood. See the [engine 1.2.6 notes](https://github.com/Moro-JS/engine/releases/tag/v1.2.6).
- **The native engine applies `server.ssl.crl` and `server.ssl.maxVersion`.** Both used to be left out there, with a start-up warning. With `crl` set, a client whose certificate a list names is refused during the handshake, as on the Node.js servers, and `app.reloadTLS()` puts a new list in force without a restart. `sigalgs` and `honorCipherOrder: false` are the two keys the engine still does not apply, and the warning names only those.
- **An app that registers no jobs starts no leader election.** No lock file is created and nothing is written every heartbeat. `app.getSchedulerHealth()` reports `healthy` with the message `No jobs registered`, and `app.getJobStats().isLeader` is `false` there. A job registered later starts the election then.
- **`@morojs/engine` is required at 1.2.5 or later** (it was 1.2.4). On Linux the engine now also bounds what the kernel queues for a server's connections to read: twice `server.limits.memoryBudget`, a quarter of the process's memory when it is not set. While a thread's connections fit in that with the kernel's own receive buffer each (8,192 connections in a 4 GiB container, 131,072 with 64 GiB), nothing changes. Past that, each connection's kernel receive buffer is set to its part, 64 KiB down to 16 KiB, and raised again when connections have gone. See the [engine 1.2.5 notes](https://github.com/Moro-JS/engine/releases/tag/v1.2.5).
- **A connection that is owed more than 16 KiB of response and takes none of it for half a second is closed while its thread holds twice its part of the buffer budget**, the one owed most first. A client that reads, at any speed, is not closed.
- **On a crowded server, a body larger than the connection's receive buffer from a client on the same host arrives a buffer at a time**, about five a second. This starts past four connections per MiB of the process's memory and does not affect clients on a network or requests that fit the buffer. Raise `server.limits.memoryBudget`, or have a same-host reverse proxy keep a pool of upstream connections, if this applies to you.
- docs: update configuration and security defaults for memory budget handling in @morojs/engine 1.2.5

### Fixed

- **A cron job's `timezone` was ignored.** The option was accepted and the expression was read on the clock of the process, so `'0 9 * * 5'` with `timezone: 'America/Denver'` ran at 09:00 UTC in a UTC container. It runs at 09:00 in Denver now, whatever the zone of the host, and the zone given as `cronSchedule(expression, zone)` is honoured too (the job's `timezone` option wins when both are given). Clock changes are followed as they happen: a wall time that a change skips does not run that day, and one that occurs twice runs twice. A job with no `timezone` runs on the clock of the process, as before. A name that is not a time zone is warned about when the job is registered, and the job runs on the clock of the process.
- **An expired job leader lock was taken over by every instance that found it** (file strategy). Processes that started together after a leader had been killed all became leader, and each ran every scheduled job. Exactly one of them takes the lock over now.
- **A leader that had lost its lock ran the next scheduled job anyway**, beside the new leader. Before each scheduled run the leader reads the lock again; if the lock no longer names it, it steps down and the job does not run there.
- **`gracefulShutdown: false` did not stop signal handlers being installed in a worker process your own code forks with `node:cluster`.** It does now, as in a single process. The workers of `performance.clustering` keep their handlers: their primary's SIGTERM is how they are closed.
- **`listen()`'s callback never ran in a worker process your own code forks with `node:cluster`** when `performance.clustering` was on.

### MoroJS 1.9.4

- Cron jobs run in the time zone they name, a shutdown can serve on for a while and wait longer for its requests, one instance takes over a dead job leader's lock, and the native engine applies three more TLS settings and reports what its memory budget closes.
- The native engine moves to 1.2.5, which keeps a server alive under connection floods on hosts with memory to spare.

### Docs

- Time zones for cron jobs, what leader election does when a leader goes, and "a cron job runs at the wrong hour" (`docs/JOBS_GUIDE.md`).
- `server.shutdown`, the shutdown sequence step by step, and a Kubernetes example (`docs/CONFIGURATION_REFERENCE.md`, `docs/API.md`, `docs/PERFORMANCE.md`).
- Which `server.ssl` key each server applies, revoked client certificates, session tickets across workers and replicas (`docs/CONFIGURATION_REFERENCE.md`, `docs/HTTP_ENGINE_GUIDE.md`, `docs/SECURITY_DEFAULTS.md`).
- Seeing what the memory budget does: the warning, `app.getEngineStats()` field by field, and the `moro_engine_*` series (`docs/CONFIGURATION_REFERENCE.md`, `docs/PERFORMANCE.md`).
- What `server.limits.memoryBudget` governs with engine 1.2.5 (`docs/CONFIGURATION_REFERENCE.md`, `docs/SECURITY_DEFAULTS.md`).

### Upgrading

- A cron job that sets `timezone` moves to that zone's wall clock, `'UTC'` on a host that is not on UTC included. If such a job ran at the hour you wanted only because the option was ignored, remove the option or change the expression.
- On the native engine, `server.ssl.crl` and `server.ssl.maxVersion` are now in force. Once any revocation list is given, a client certificate is accepted only when the list of every CA in its chain is among them, so give the lists of intermediate CAs too.
- Code that reads `app.getJobStats().isLeader` in an app with no jobs gets `false`.
- `npm install @morojs/moro@1.9.4`. Nothing is removed or renamed, and no setting needs to change.

## [1.9.3] - 2026-11-27

### Added

- **`server.limits.memoryBudget`**: how many bytes the process may hold in buffers for its clients across all connections (request bodies still arriving, WebSocket messages being reassembled, response data not yet taken). Takes a size such as `'2gb'`, a number of bytes, or `false` for no budget. `@morojs/engine` 1.2.4 or later keeps the budget; left unset, the engine uses an eighth of the memory the process may use (the container's cgroup limit, or the machine's memory). The Node.js server and the HTTP/2 server ignore it.
- **`server.limits.form.maxFields`** (default 1000) and the `MORO_FORM_MAX_FIELDS` environment variable: how many fields one `application/x-www-form-urlencoded` body may have, on every server. Fields are the segments between `&` separators, counted before the body is decoded, so an empty segment counts.

### Changed

- **A urlencoded body with more than 1000 fields is answered `413` and its handler does not run.** It used to be parsed: a body of 100,000 one-byte fields is under a megabyte and took about 16 ms of CPU to decode. Raise `server.limits.form.maxFields` if a form of yours really has more fields. Express's `urlencoded()` refuses the same bodies by default (`parameterLimit` 1000).
- **`@morojs/engine` is required at 1.2.4 or later** (it was 1.2.1). An install picks up the engine's bounded request-state pool, its corrected TLS connection close, the buffer budget, and on Linux a time slice per loop turn so a flood of requests no longer keeps new clients waiting. See the [engine 1.2.4 notes](https://github.com/Moro-JS/engine/releases/tag/v1.2.4).

### MoroJS 1.9.3

- Two new limits against request floods, and the native engine moves to 1.2.4.

### Docs

- Which server hands a body `413` (size, multipart, form fields) to `setErrorHandler()` and which runs `error` hooks: the native engine gives it to the handler and runs no hooks; the Node.js and HTTP/2 servers run the hooks and answer the fixed `413` (`docs/API.md`, `docs/HTTP2_GUIDE.md`).
- What the engine does when the buffer budget runs short: the refusal per protocol (503, WebSocket 1013, HTTP/2 `GOAWAY`), the connections closed at the sweep, the floor and the automatic default (`docs/CONFIGURATION_REFERENCE.md`, `docs/SECURITY_DEFAULTS.md`).

### Upgrading

- `npm install @morojs/moro@1.9.3`. Nothing is removed or renamed. The one behaviour to check is the form field cap: if you accept urlencoded forms with more than 1000 fields, set `server.limits.form.maxFields` before you deploy.

## [1.9.2] - 2026-11-25

### Added

- Clustered apps in one process share one set of workers. The first app with `performance.clustering` to listen starts the workers and each later one adds its listener to them, so two clustered apps of four workers run four workers, not eight. Nothing is configured. Each app is served by the number of workers it asks for, and the set is as large as the largest count. `app.close()` on one app closes its port in every worker and leaves the others serving; the app can listen again; the workers stop when the last clustered app is closed. If one of the apps can only cluster as worker processes (`engine: 'node'`), all of them do. Measured on Linux: two apps of two workers each load the entry in two worker threads where they loaded it in four (190 MB to 136 MB resident), and four listeners of twelve workers each idle at 416 MB in one process where four processes held 1.67 GB.
- Start-up memory is given back. On `@morojs/engine` 1.2.3 or later, a quarter of a second after an isolate's first server is listening, Moro asks the engine for one memory-reducing collection of that isolate's heap. Measured with six clustered workers: 227 MB resident when idle before, 150 MB after, about 13 MB a worker. The collection is synchronous (9 to 17 ms for the framework and a forty-route application), runs once per isolate, and only on a heap of 64 MB or less. `MORO_STARTUP_TRIM=0` turns it off.

### Fixed

- Two clustered apps in one process each started their own workers, and every one of those workers served both apps: twice the workers and their memory, and on worker processes a worker that died was started again once per app.
- On SIGINT or SIGTERM a process with several clustered apps exited as soon as the first app had closed, cutting the others' shutdown short. Every app is closed before the process exits.
- A worker process with several clustered apps exited when the first of them had closed.

## [1.9.1] - 2026-11-23

### Added

- A `HEAD` request with no `head()` route of its own is answered from the GET route, on every server: the handler and its middleware run, and the response carries the GET's status and headers, `Content-Length` included, and no body. `req.method` is `'HEAD'`. It used to be a 404. Register `app.head(path, ...)` to answer it differently.
- `server.limits.allowNonAsciiTarget` (default `false`): with `@morojs/engine` 1.2.2 a request whose path or query holds raw bytes of 0x80 and above (UTF-8 sent without percent-encoding) is answered 400; `true` takes such requests as before and hands the bytes over undecoded. Browsers, `fetch` and HTTP libraries percent-encode, and a route registered as `/café` matches `/caf%C3%A9` as before.

### Changed

- `OPTIONS *` that no middleware answers is a 204 with `Allow: GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS`. It used to be a 404.
- On the native engine, a request with a method no route can be registered for (`TRACE`, `PROPFIND`, a made-up one) that no middleware answers is a 501 with `{"success":false,"error":"Not implemented"}`. It used to be a 404. The Node server's parser refuses a method it does not know before the app sees it, as before.
- On the Node server, `res.send()` for a `HEAD` request sends the `Content-Length` of the body it leaves out.

## [1.9.0] - 2026-11-20

### Added

- `server.trustProxy` (Express semantics). With it set, `req.ip`, `req.protocol`, `socket.ip` on every WebSocket adapter, the rate limiter, CSRF, `session({ proxy })` and Better Auth's limiter use the client's address and protocol from the forwarded headers of the proxies you trust. Unset keeps today's behaviour exactly; `false` ignores forwarded headers.
- Optional parameters and wildcards in route paths, on every server and runtime: `/users/:id?` answers `/users` and `/users/7`; `/files/*` and `/files/*name` answer everything under `/files/`, with the rest in `req.params['*']` or the name. Static routes win over parameters, then optionals, then the deepest wildcard, whatever the registration order. An empty segment inside a wildcard is a 404, and dot segments are not resolved. Optionals go at the end and a wildcard goes last; anything else throws at registration, naming the route. Generated OpenAPI lists each path an optional route answers.
- `server.timeouts.request` (default 300000 ms; 0 disables): a request whose headers and body have not arrived within it is answered 408, on the native engine and the Node server. Slow handlers, streamed responses, SSE and WebSockets are not cut.
- `server.timeouts.idle`: idle keep-alive connections close after 75 seconds by default on the native engine and the Node HTTP/2 server (with GOAWAY). Behind a load balancer that keeps backend connections open longer (Google Cloud: 600 s), set it above the balancer's value, for example `620000`.
- `server.limits.responseBackpressureLimit` (no default): a client that pipelines requests and reads nothing stops getting handlers run once that much response is queued. Set it above the largest response you write in one piece.
- Auth helpers that now do what they name: `twoFactor()`, `organization()`, `anonymous()`, `bearerToken()` in `plugins`, plus `accountLinking()` and `rateLimit()`, on both `auth()` and `createAuthMiddleware()`. Each loads the matching Better Auth plugin or option on first use. A plugin you pass yourself with the same id wins. Missing database tables produce one start-up error that says how to migrate. Their defaults differ from Better Auth's: `accountLinking()` turns automatic linking off, `rateLimit()` turns the limiter on outside production, and `organization()` limits a user to 10 organizations.
- `createAuthMiddleware()` serves the Better Auth routes under `basePath` (an app route at the same path still wins; `mountRoutes: false` turns it off). `auth({ providers })` serves real sign-in routes when `better-auth` is installed. A request with a valid Bearer token is authenticated from its claims, so `req.auth.isAuthenticated` is true for it.
- Route option `auth: { validator, required }`: runs in the auth phase and answers 403, or 401 when nobody is signed in and `required` is true.
- `routing.strictMiddleware` / `MORO_ROUTING_STRICT_MIDDLEWARE` (default off): route middleware advances only when `next()` is called. An async middleware that finishes without `next()` and without answering gets a 500, and a forgotten `next()` is warned about after 30 seconds.
- `websocket.compression: true` now negotiates permessage-deflate on all three adapters (engine, Socket.IO, `ws`) with clients that offer it, for messages of 1,024 bytes or more. The adapter's message limit also bounds the inflated size. Measured on a 2 KB JSON echo: 60 to 75% fewer bytes, about 3 times the server CPU per message on the engine and 5 times on Socket.IO and `ws`, and 43 KB (engine) to 226 KB (Socket.IO) of memory per compressed connection. Unset or `false` is unchanged.
- `websocket.options.enforceHandshakeChecks`: a configured `cors.origin` or `verifyClient` is checked before the 101 (403 for origin, 401 for `verifyClient`). It is on by default when either is configured; set it to `false` for log-only.
- `setClientAddressResolver()` on WebSocket adapters and the exported `ClientAddressResolver` type.
- Cache options: `ttl`, `strategy`, `maxEntries` and `varyBy: [headers]` on `middleware.cache()`; a function `key` and `shared` on route `.cache()`; `maxEntries` on the static cache and `MemoryCacheAdapter`.
- File helpers: `sendFile()` / `download()` take `maxAge` (seconds), `immutable`, `cacheControl`, `root` and `dotfiles`. `upload()` takes `cleanup` and `verifyContent`, and an uploaded file has `file.save()`.
- CSRF options `allowQueryToken` and `legacyTokens`. Cookie and session secrets can be arrays, which rotates them: the first one signs and every one verifies.
- Logging: `logging.redact` and `logging.escapeControlChars`, settable in a config file. `redactedQueryParams` on `middleware.openTelemetry()` and `errorTracker()`.
- Workers: `maxQueueSize` (default 1,000), `priority` on tasks, `resourceLimits`, `maxOutputLength` on `workerTasks.decompress` (default 256 MiB), and `busyWorkers` / `idleWorkers` in the stats.
- Queues: a `retention` option. By default the last 1,000 completed and 5,000 failed jobs are kept.
- RabbitMQ (`amqps`, `vhost`, `tls`), Kafka (`ssl`, `sasl`, `clientId`) and SQS (`endpoint`, `credentials`) connection options are declared and passed through to the client.
- gRPC: `requireClientCert`. Middleware in a handler array receive `next` as a third argument. Unary client methods return a promise when no callback is passed. The types now accept `call.user`, `callback({ code, message })` and an inline one-parameter handler.
- GraphQL: `jitCacheMaxSize`. `maxDepth` and `maxComplexity` are enforced before execution when set.
- `authorize` on `prometheus()`.
- `app.address()`: the bound address after `listen()`, for use with `listen(0)`.
- `app.engine.engineBinary`, and the `MORO_CONFIG_FILE` environment variable to pin the config file. Absolute paths in `modules.autoDiscovery.paths` now work; they used to find nothing.
- Dependency injection: `{ lifetime: 'transient' }` on `register()`.
- Serverless runtimes (Lambda, Vercel Edge, Cloudflare Workers): the response has `setHeader`, `getHeader`, `removeHeader`, `hasHeader`, `set`, `get`, `append`, `end` and the standard helpers (`success`, `error`, `notFound`, `badRequest`, `created`, `paginated` and the rest), with the same status codes and bodies as on the Node server. Each of these used to throw `is not a function`.
- Root exports: `GrpcStatusCode` and `HealthCheckStatus` as values; `safeVerifyJWT`, `extractJWTFromHeader` and `createAuthErrorResponse`; the types `GrpcStatusObject`, `GrpcMethodHandler` and `JWTVerificationResult`. The response type also gains the optional `purgeCDN`, `prefetchCDN` and `getCDNStats`.
- `docs/SECURITY_DEFAULTS.md`: what each protection does by default and how to change it.
- `npm run docs:check` compiles every code sample in `docs/*.md` and the README against the real types.

### Changed

- Requires `@morojs/engine` 1.2.1 or later (was `^1.1.0`). For what the engine changes on the wire, see its 1.2.0 and 1.2.1 release notes. The changes most likely to show: reason phrases follow the IANA table (a 202 is `Accepted`); an invalid `Host` header is a 400; HTTP/1.0 clients get a streamed response without chunked framing, ending when the connection closes; a pipelining client that reads nothing is paused, and is disconnected once it sends more than `maxPendingBytes`.
- Cookie `maxAge` is in milliseconds on every server, as documented, and `Max-Age` is sent in seconds. Code that passed milliseconds now gets the lifetime it meant (it was 1,000 times longer). Code that passed seconds on purpose gets cookies 1,000 times shorter (`maxAge: 3600` is sent as `Max-Age=3`), so multiply by 1000. A positive value under 1000 logs a one-time warning.
- Security sections in a config file now act. When enabled, `security.rateLimit.global`, `security.csrf`, `security.csp` and `modules.session` install their middleware: requests over the limit get 429, unsafe requests without a CSRF token get 403, a CSP header is sent and a session cookie is issued. The order is rate limit, CSP, session, CSRF, then helmet, CORS and compression. An app that also registers the same built-in with `app.use()` keeps its own, with one warning. Behind a proxy, set `server.trustProxy`, or every client counts as the proxy's address.
- Route options that were ignored now apply: `validation`, `rateLimit`, `auth` and `cache` in the direct form, and `rateLimit` and `cache` on module routes. An unknown option warns once.
- `app.use('/prefix', fn)` runs at and under the prefix, on a segment boundary; the prefix is not stripped from `req.url`. `app.use()` throws on a shape it cannot register (a two-parameter function, a plain object, a hook-based built-in at a prefix) instead of dropping it.
- Engine-answered routes (a literal body or `param()`) go through global middleware and hooks when the app has any. Guards now answer where the route used to, and such a route then costs what a handler route costs. With no middleware and no hooks they stay in the engine as before. A `param()` reply carries `Content-Type: text/plain; charset=utf-8`. A route registered after `listen()` reaches the engine like one registered before it.
- Serverless `getHandler()` runs `app.use()` middleware and config-driven helmet, CORS and request logging; compression is left to the platform. Middleware that needs `res.write()` now fails there instead of being skipped.
- Serverless cookies use the Node server's serializer and parser. Every `res.cookie()` string changes (`sid=abc` becomes `sid=abc; Path=/`, options are emitted, values are URL-encoded), and `req.cookies` values are URL-decoded. An app that encoded or decoded values itself now does it twice. A cookie a browser already holds from the old code has no `Path`, so `clearCookie()` removes it only if the path is passed.
- A cookie set without `secure` is `Secure` when the request arrived over TLS: a TLS listener, `X-Forwarded-Proto: https` from a proxy trusted through `server.trustProxy`, or an https request on Lambda, Edge or Workers. Pass `secure: false` to keep it off. A cookie without `path` carries `Path=/` on every server, including HTTP/2 and `middleware.cookie()`. `signed: true` without `middleware.cookie({ secret })` throws. An invalid cookie name, `domain`, `path` or `sameSite` throws at the call.
- `middleware.cache()` bypasses any request carrying `Cookie` or `Authorization`, and never stores once a user is set; give the strategy its own `key` to opt in. It also does not store error statuses or `Set-Cookie`, and honours a handler's `private` / `no-store`. Entries are kept per host name, and `X-Cache-Key` shows the host. Entries a Redis or file store holds under the old key are no longer found and expire by their TTL. Cache ETags are SHA-256 based, so they change once. A bare `cache()` logs one start-up line saying what it stores and shares.
- Route `.cache()` keeps entries per host and per signed-in user unless `shared: true` or a `key` is given. A hit is served only after the route's guards. Without a `ttl` an entry expires after `modules.cache.defaultTtl`. `modules.cache.maxSize` sizes the route cache, so its default cap drops from 5,000 to 1,000 entries.
- Rate limits count per route pattern, so a client walking a parameterised route is limited sooner. Module circuit breakers are off unless `performance.circuitBreaker.enabled` is set; when on, they count only server-side failures and answer 503 with `Retry-After` while open.
- A 429 from the rate limiter and a 403 from the CSRF check carry the app's CORS headers, so a page on an allowed origin can read them; add `Retry-After` to CORS `exposedHeaders` to let a page read that one. A preflight that CORS answers is neither counted nor asked for a token. Once a hook has answered a request, the built-in hooks behind it do nothing.
- CORS: with a list of origins, the response names only the matching origin. When the origin is chosen per request and the response names a specific one, it carries `Vary: Origin`. An unlisted origin gets no `Access-Control-Allow-Origin`, and a configured CORS origin enables CORS. An origin function that returns nothing no longer produces `Access-Control-Allow-Origin: undefined`.
- CSRF tokens are signed and bound to the session. Tokens issued by earlier versions are accepted in this release, with one warning (`legacyTokens: false` refuses them). A token in the query string needs `allowQueryToken: true`. A rejection is a direct 403 with `code: 'CSRF_TOKEN_MISMATCH'`, and `req.csrfToken()` returns the same token for the life of the cookie.
- Sessions: `req.session.id` and `.data` are read-only, and the store, options and secret are unreachable. A partial `cookie` option keeps `HttpOnly`, `SameSite=Lax` and `Path=/`. `regenerate()` sets the new cookie and `destroy()` clears it.
- Headers: `X-XSS-Protection: 0`. The default CSP gains `base-uri 'self'`, `form-action 'self'` and `frame-ancestors 'none'`, so a page framed by another site or posting a form cross-origin needs its own directives. Detail keys under `security.helmet` are honoured. Helmet no longer answers 500 for `contentSecurityPolicy: { directives }`.
- Files and bodies: `sendFile()` and `download()` send no `Cache-Control` unless asked. `sendRange()` refuses dotfiles by default and sends the file's type with `nosniff`. A parser `limit` answers 413. `upload({ dest })` writes a file only when the handler reads `file.path` or calls `file.save()`, and removes the files of a request answered 4xx or 5xx. `middleware.sse()` no longer opens a stream by itself: handlers call `res.sse()` or `res.sendEvent()`.
- Validation: a route with a query or params schema that has a required field answers 400 for a request with no query string. The handler used to run with the schema skipped.
- Paths: a path with an empty segment (`//x`, `/a//b`) gets 404, and a target without a leading slash gets 400. On the native engine, a path without parameters matches only its exact text (`/files/*` used to answer `/files`, and `/v1.0/ping` answered `/v1x0/ping`). On every server, a dot in the fixed text of a parameter route matches only a dot. A route whose path contains `* + ? ( ) [ ] { } | ^ $ \` outside the new syntax logs one warning at registration and answers what it answered before. An absolute-form target (`GET http://host/path`) is routed by its path, and `req.hostname` is that target's host.
- `next(err)` from route-level or module middleware stops the request with an error; the handler used to run anyway. A trailing slash no longer skips a route's middleware on the Node and HTTP/2 servers. On HTTP/2, a four-parameter function is error middleware. On the Node server and the engine, `next(null)`, `next(false)` and `next('route')` advance. A hook that returns a promise is awaited.
- A handler that fails after starting a response has the response ended instead of left open. The default 500 drops stale representation headers. Non-ASCII download names use `filename*`, and redirect targets are percent-encoded (control bytes included). An `app.setErrorHandler()` also receives module-route errors and body parse failures.
- One router per app: two apps in one process no longer share routes, error handler, rate-limit counters, route cache or configuration. Code that registered routes on one app and served them from another must register them on the app that listens.
- `createApp()` shorthand no longer resets its section: `cors: true` keeps a config file's origin list, and an object shorthand keeps `enabled`. `createApp({ routing })` now takes effect (`routing: false` stops loading `./src/routes`). With `NODE_ENV=production`, a `moro.config.*` that exists but cannot be loaded stops start-up. `createApp({ workers })` applies even when the pool is first used before the app finishes initialising.
- Module load order is alphabetical by path and identical on every Node version, OS and file system. Discovery is case-sensitive, skips names starting with a dot, and does not enter linked directories through `*` or `**`. If your modules depend on each other's set-up, declare `dependencies`. Route files under `routing.paths` load in name order.
- WebSockets (default adapter): namespaces are isolated. `socket.broadcast`, `socket.to(room)` and `namespace.emit()` / `to()` / `except()` / `getSockets()` reach only their own namespace, and room names are per namespace. An app that used the default namespace's `emit()` to mean everyone now reaches `/` only. Socket.IO messages over 1 MB are refused unless `maxPayloadLength` is set.
- `ws` adapter: `socket.broadcast` and `socket.to(room)` work. A handler that fails on a message with no callback id sends an `error` event to the client, and a server-side `error` handler runs only for socket errors (use `app.on('websocket:error')` for handler failures). `socket.emit('close', data)` sends an event; call `socket.disconnect()` to close.
- Authentication: a role or permission stored as a string no longer matches by substring (`superadmin` does not satisfy `admin`); comma- and space-separated lists still work. `getProviders()` returns public metadata only. Auth.js-style option keys with no equivalent log a start-up warning.
- Lambda: on REST API (payload 1.0) and load-balancer events, `req.url` includes the query string and auth routes receive it, so provider callbacks complete. On load-balancer events `req.query` arrives decoded. On REST v1 events `req.headers` holds each header under the client's casing and in lower case. HTTP API payload 2.0, Function URL and ALB multi-value events are routed; every cookie is its own `Set-Cookie`; binary bodies go out as bytes.
- Dependency injection: a service registered with the default lifetime is always a singleton (it was cached only among the first 50 names resolved). A transient registered through the builder is built on every resolve.
- Shutdown: `app.close()` resolves when the listener has closed on the Node and HTTP/2 servers. Thread clusters stop in milliseconds. With worker processes, SIGTERM runs `close()`, so hooks and running jobs finish; the first restart of a dead worker waits 200 ms, and a second `listen()` on a cluster is ignored.
- Jobs: lock and state files have app-scoped names, so job statistics start fresh. During a rolling upgrade on one host, the old and new instance can both lead until the old one stops. A new leader waits one interval before its first run. Leader election works with node-redis 4 to 6.
- Queues: retries on RabbitMQ rejoin the tail of the queue, and Kafka retries stop at the maximum. Both consume jobs enqueued by other processes. A job over the queue rate limit is delayed until it can run, instead of occasionally failing.
- gRPC: in production, a handler error without a status code reaches the client as the status's standard text; throw with a numeric `code` to choose it. Every element of a handler array runs (only the last one used to). `grpcAuth` without `verify` rejects. `grpcLogger` truncates and redacts message bodies and credential metadata.
- GraphQL: introspection is off in production by default, and only queries are allowed over GET.
- Generated API docs: `servers` is `/`, and an Authorize button appears for apps with `auth` routes. Routes declared after `enableDocs()` are documented. Unknown paths under the docs base path reach the application.
- Mail: in the built-in template engine `{{value}}` is HTML-escaped and `{{{value}}}` is raw. A template name outside the template directory is refused. Display names containing `"` or `\` are quoted.
- Logs: JSON logs mask sensitive metadata keys at any depth and carry a real `timestamp`. Pretty and compact logs print control characters as escapes. Session ids are logged as a short tag. The config debug dump masks secrets in every environment. Production error bodies are generic on serverless adapters, legacy direct routes and `app.websocket()` handlers.
- A client `x-request-id` with unusual characters, or longer than 128, is replaced by a generated one. On the native engine, a lower-case or non-standard method is upper-cased before middleware sees it.
- TLS: the HTTP/2 server applies the whole of `server.ssl`, including `requestCert`, `rejectUnauthorized` and `minVersion`. `ciphers`, `ecdhCurve` and a multi-entry `ca` reach the engine.
- Database adapters report the driver's real error instead of "package is required". Drizzle `query(sql, params)` binds its parameters. MySQL `ssl: true` verifies the server. A partial `database.redis`, `mysql` or `postgresql` object takes defaults for the missing keys. The Redis cache and session store wait at most 5 seconds for a connection and then answer as a miss. The Bull adapter passes `username` and `tls` to Redis.
- New start-up warnings for options that are accepted but not applied, among them: unknown config keys, `clustering.mode: 'proxy'`, lazy module loading, `watchForChanges`, `modules.autoDiscovery.recursive: false` (use `maxDepth: 0`), ignored `defineModule` keys, an auth guard factory passed uncalled (`.before(requireAuth)`), `SameSite=None` without `Secure`, gRPC `enableReflection` and `compression`, and zod below 4.6.6 or `aws-sdk` v2 loaded through the framework. In cluster mode each worker prints them once.
- The start-up line "Native engine unavailable, using Node.js http.Server" now reads "Using the Node.js http server instead of the native engine", with the reason. It also names a binary loaded through `MORO_ENGINE_BINARY`.
- Peer dependency floors raised: `nodemailer >=10.1.4`, `better-auth >=1.7.7`, `drizzle-orm >=0.45.2`, `mysql2 >=3.23.1`, `ws >=8.21.0`, `joi >=17.13.9`, `@grpc/grpc-js >=1.14.5`, `resend >=6.12.3`, the `@aws-sdk` clients `>=3.974.0`, and `zod ^3.22.3 || >=4.6.6`. Newly declared as optional peers: `jsonwebtoken >=9`, `redis >=4`, `isolated-vm >=4.3.7` and `aws-sdk >=2.1354.0`. `npm install` fails with ERESOLVE when your own range cannot reach a new floor.
- The package is about 2.7 MB smaller installed: source maps no longer embed the sources. Stack traces still map to `src/...ts:line`. With both `aws-sdk` v2 and `@aws-sdk/client-cloudfront` installed, the CloudFront adapter uses the v3 client.
- Documentation: every code sample in the docs and README compiles against the real types. Samples that showed API that does not exist were rewritten onto shipped API or removed.

### Deprecated

- `server.timeout`. It used to be ignored; it is now applied as `server.timeouts.request`, with a deprecation warning. Use `server.timeouts.request`.

### Removed

- The unsandboxed fallback of the `transformJSON` worker task. Without `isolated-vm` installed it now fails at once instead of running the transformer unsandboxed.

### Fixed

- gRPC services register and can be called against the real `@grpc/grpc-js` (they always failed with "Service not found"), and the wire format is protobuf. Client `credentials: 'insecure'` is plaintext. A thrown error keeps its gRPC status code.
- The `ws` WebSocket adapter starts under ESM; an app that selected it was running without WebSockets. `app.websocket()` right after `createApp()` with a Socket.IO adapter no longer throws "adapter not initialized". The error at `listen()` names `websocket: { enabled: true }` when WebSockets are off.
- HTTP/2: HEAD, 204 and 304 responses and client stream resets no longer take the process down. Compression works, POST requests appear in the request log, and every completed response emits `finish`. A three-parameter `app.use()` middleware that neither calls `next()` nor answers holds the request, as on the other servers.
- The worker pool runs one task per worker and queues the rest. A task that exceeds its timeout has its worker replaced. The pool is recreated for an app created after the last one closed, and a stray pool no longer keeps the process alive. Worker `signJWT` and `verifyJWT` work.
- Better Auth: a hand-mounted handler no longer answers 404 for every route, the session cookie is not encoded twice, and an empty JSON answer is no longer a 500.
- With `returnPath` set, mail to Cc and Bcc recipients is delivered; it used to appear in the headers and never be sent.
- `NO_COLOR` is honoured unless colours are configured. `LOG_FORMAT=json` applies to messages without metadata. `getHistory()` returns the real entries.
- A rejecting async event-bus listener is logged and no longer reaches `unhandledRejection`. `ServiceRegistry` health checks time out after 5 seconds.
- SSE: multi-line `data` is one event, and line breaks in `id` and `event` are removed. A response that already has `Content-Encoding` is not compressed again. `res.status(204).json(x)` with compression declares no `Content-Length`.
- Concurrent first resolutions of an async singleton, request-scoped or module-scoped service share one creation. Registering a name again replaces the instance. A dependency cycle throws.
- The MongoDB adapter encodes credentials that contain a delimiter, its `tls` object works and `update()` returns the document. `checkServerIdentity` works on PostgreSQL, Redis and MongoDB.
- After a Redis connection is lost, node-redis 4 and 5 no longer hang requests for the whole outage.
- Yup error `details[].code` is the yup rule name. `classValidator(Class)` without a validate function warns once.
- A config file's `websocket.options.enforceHandshakeChecks` and `verifyClient` reach the adapter. A RegExp WebSocket origin is accepted from a config file, as is a CORS `origin` function in a `.js`, `.ts`, `.mjs` or `.cjs` config file. `server.gracefulShutdown` and `handleUncaught` are settable. Numeric body sizes are accepted.
- A literal route beside an engine-answered `param()` route (`/user/me` beside `/user/:id`) reaches its own handler instead of the engine's echo.
- Types accept forms that already worked at runtime: `res.push()` / `res.setPriority()` on HTTP/2, `app.get(path, param('id'))`, nested partial config sections in `createApp()`, an async CORS origin function, a module's own `config.database`, and the CSP directives `baseUri`, `frameAncestors` and `manifestSrc`.

### Security

- `staticFiles` does not serve files inside dot-directories under the default policy (`.well-known` is allowed), and does not follow a symlinked index out of its root.
- `upload()` accepts only files produced by the multipart parser, so a hand-built file object in a JSON body is rejected. `bodySize()` counts chunked bodies. A JSON body whose content type merely mentions `multipart/form-data` no longer gets the upload limit. The multipart parser accepts only padding after the boundary.
- `safeVerifyJWT` and worker `verifyJWT` refuse a PEM public key or certificate given without `algorithms`, which closes HS/RS key confusion on jsonwebtoken 8.x.
- The Drizzle adapter throws on an empty `where` instead of matching every row.
- An empty segment inside a wildcard route is a 404, so `/files//private/x` cannot step around a guard mounted at `/files/private`.
- The `ws` adapter's namespace middleware no longer fails open. Without `trustProxy`, `socket.ip` read after close is the peer, not a client-supplied `X-Forwarded-For`. With `trustProxy` set, a client-supplied `X-Forwarded-For` no longer reaches Better Auth's rate limiter.
- With duplicate cookie names, a verified signed value wins.
- Generated API docs show HTML in route descriptions as text. The Swagger UI page policy drops `unsafe-eval` and inline scripts, and `customCss` cannot close its style element. The GraphQL playground loads pinned assets with integrity hashes.
- Pooled buffers are zeroed before reuse.
- gRPC warns when a plaintext server binds to a non-loopback address.
- The rate limiter's store is bounded, and it never evicts a counter that is refusing requests.
- Redis leader election uses a lock that expires, and elects exactly one leader on node-redis clients (both instances used to lead, and the lock was permanent).

## [1.8.25] - 2026-11-16

### Added

- `root` for `res.sendRange()`, on the middleware (`middleware.range({ root: './videos' })`) or per call (`res.sendRange(file, { root: './files' })`, which overrides the middleware's). With a root in effect the path is resolved against that directory, and anything that leads outside it is answered with a 404: `../`, an absolute path, a sibling directory that shares the prefix, a symlink pointing out. A symlink that stays inside is followed, and the root may itself be a symlink. Route params arrive percent-decoded (`..%2F` is `../` by the time the handler runs), so set it whenever a path is built from one. It is optional: without it `sendRange()` serves the path it is given, and `sendRange(path)` and `sendRange(path, stats)` work as before. An empty or non-string root is an error, not "no root".
- `res.sendRange()` is on the `HttpResponse` type, so the documented call compiles without a cast.

### Changed

- A file that is missing, is a directory or is not a regular file is answered with `404 { success: false, error: 'File not found' }`. It was a 500.
- A `Range` header that is malformed, names a unit other than `bytes`, or asks for more ranges than `maxRanges` is ignored and the whole file is sent with a 200, as `middleware.staticFiles()` does. Malformed headers were a 500, or were half-parsed and served (`bytes=1e2-2e2`, `bytes=0x10-0x20`, `bytes=0-9junk`); too many ranges was a 416.
- A multi-range response has a boundary generated per response, a `Content-Length`, and a `Content-Type` on each part (the response's own, or `application/octet-stream`). A set of ranges that adds up to the file or more is answered with the file, once.
- `If-Range` is honoured against an `ETag` or `Last-Modified` the handler has set on the response. When it does not match, or there is nothing to compare it to, the whole file is sent.
- The file is streamed with backpressure whether or not a range was asked for; a request with no `Range` header used to read the whole file into memory first. Its size is taken from the descriptor the bytes are read from, so stats passed by the caller can no longer produce a `Content-Length` that disagrees with the body.
- `acceptRanges` set to anything but `'bytes'` now means `Range` headers are not served, where it only changed the advertised header.
- A `HEAD` route that calls `sendRange()` gets the headers and no body.
- docs: update Quick Start section to emphasize CLI usage and streamline project initialization
- docs: update performance metrics in README and fix typo in package.json

### Fixed

- `bytes=-N` returns the last N bytes of the file. It returned the first N + 1. A suffix longer than the file returns the whole file as a 206 instead of a 416, and `bytes=-0` is a 416. (#36, reported by trackoor, UCSB PLSE)
- A `last-pos` at or past the end of the file is clamped to the last byte, per RFC 9110: `bytes=995-2000` and `bytes=0-1000` on a 1000-byte file are 206 responses, where both were a 416. (#36)

### Security

- A file that disappeared between the stat and the read, including one whose stats the caller had passed in, raised an unhandled stream error and stopped the process. It is a 404 now.
- Error responses from `sendRange()` no longer carry a `details` field. It held the filesystem error message, which includes the absolute path on disk. The error is logged instead.
- A non-numeric range such as `bytes=abc-def` no longer produces `Content-Range: bytes NaN-NaN/…` and a 500.
- A read error part-way through a multi-range response no longer leaves the request hanging.
- The `sendRange()` samples in `docs/API.md`, `docs/MIDDLEWARE_GUIDE.md` and the JSDoc built a path straight from a route param, which let `..%2F` read files outside the intended directory. They use `root` now. If you copied one, add `root` or validate the param.

## [1.8.24] - 2026-11-12

### Added

- `server.ssl.library`: `'boringssl'`, `'openssl'` or `'auto'` (the default). `@morojs/engine` 1.1.20 terminates TLS with a BoringSSL it carries inside its binary, and ships a second binary on the OpenSSL of the running Node.js. `'auto'` is BoringSSL unless Node's OpenSSL is specially configured (FIPS mode, `--openssl-config` and its relatives, `OPENSSL_CONF`), in which case it is OpenSSL, so such a setup keeps working with nothing to change. The choice is per process (the first app started decides) and can also be made without code through the environment variable `MORO_ENGINE_TLS`. Older engines, and the Node and uWebSockets.js servers, have one TLS library and ignore the setting; naming a library an older engine cannot provide is logged, not fatal.
- `app.engine.tls` on an app that terminates TLS on the native engine: `{ library, version, date?, reason, fallbackReason? }`, the library actually in use and why. For BoringSSL, `version` is the upstream snapshot the engine was built on and `date` its day, which is how old the bundled TLS code is.

### Changed

- An app still configured for uWebSockets.js keeps booting and keeps its native-engine performance. `server.engine: 'uws'`, `server.useUWebSockets: true` and `MORO_SERVER_ENGINE=uws` are still accepted and run the app on the Moro engine, as an app with no engine setting does, with one warning at startup saying so. `websocket.adapter: 'uws'` is still accepted and means the engine's own WebSocket support. With `http2` such an app is now served HTTP/2 by the engine, where the uWebSockets.js integration served HTTP/1.1 only. Remove the settings, and `uWebSockets.js` from your own `package.json`, at your convenience.
- `server.useUWebSockets` no longer has a default value in the resolved config (it was `false`); it is present only when an app sets it.
- `docs/UWEBSOCKETS_GUIDE.md` is replaced by `docs/HTTP_ENGINE_GUIDE.md`, which covers engine selection, what the engine serves, when to choose the Node.js server, and the steps for an app coming from uWebSockets.js. `docs/WEBSOCKET-ADAPTERS.md` now starts from the engine's own WebSockets.
- Nothing needs configuring for the engine's move to BoringSSL, and an app behind a TLS-terminating proxy is not affected by it at all. For an app that terminates TLS itself, the framework now hands the engine its TLS configuration before the engine's binary is loaded (which is when the library is chosen). With no library named, the engine checks that BoringSSL accepts that configuration and loads its OpenSSL binary when it does not: a certificate with a key type BoringSSL has no support for (Ed448, DSA, a brainpool curve) is served by the engine on OpenSSL, as it was before, where it would otherwise have failed over to the Node https server. `app.engine.tls` then reports `reason: 'fallback'` with the cause, and a warning is logged once.
- The engine's module is asked whether it can choose a TLS library with `in`, before any native function is read from it: reading one loads the binary, after which the choice can no longer be made.

### Removed

- The uWebSockets.js integration: the `UWebSocketsHttpServer` HTTP server, the `UWebSocketsAdapter` WebSocket adapter and its worker clustering, the `uWebSockets.js` optional peer dependency, and the `check:uws` / `update:uws` scripts. The native engine (`@morojs/engine`), the default since it shipped, replaced it: it is faster in our measurements, installs from npm with prebuilt binaries, and serves what that integration could not (HTTP/2, worker-thread clustering, certificate reload). The two class exports are gone from `@morojs/moro`; code that imported `UWebSocketsHttpServer` or `UWebSocketsAdapter` directly has to drop the import. Nothing else in the public API changes.
- `UnifiedRouter.getNativeFastPathRoutes()` and `handleRouteError()`, and the servers' `setNativeRouteProvider()` hook. They existed to register routes on uWebSockets.js's own router and had no other caller.

### Fixed

- fix: disable detectOpenHandles in Jest configuration for improved test performance

### Other

- format fix

## [1.8.23] - 2026-11-12

### Added

- `server.lendBodies` (default `false`): a request body the framework does not parse - anything that is not JSON, a form, text or multipart - arrives in `req.body` as a Buffer that is valid until the response has been sent and empty afterwards. Nothing is copied for it, and its memory is released with the request instead of at some later garbage collection. For services that relay, hash, store or echo a body while answering; a handler that keeps the body for later copies it first (`Buffer.from(req.body)`). Parsed bodies and their `req.rawBody` are not affected. Needs `@morojs/engine` 1.1.19; every other server ignores the setting. Measured on a 10 KB echo over TLS at one worker: 21.5 to 16.4 µs of CPU per request, and V8 mark-compacts from 79 to 5 in ten seconds.
- Parsed multipart bodies carry `parts`: every part in order, repeated names included, each with its `name`, `filename` (absent for a text field, `""` for a file input left unselected), `mimetype`, `data` and `size`. `fields` and `files` keep their last-wins shape. It is what tells two parts named `file` from one, which the last-wins maps cannot. Shared parser, so the Node, uWS and native-engine servers agree.

### Changed

- On the native engine, a response that is not finished when its handler returns - every asynchronous handler - is tracked by request id so a client abort or a drained socket can reach it. That registry was a `Map` from id to response, and it cost far more than it looked. A Map's table is append-only: with a steady few dozen entries and constant turnover it fills with deleted entries every hundred or so insertions and is replaced, and the table it replaces still holds the entries that were live at that moment. The map is long-lived, so its tables are in V8's old generation, and the young-generation collector treats everything an old-generation object points at as live - including a table nothing refers to any more. Each replaced table dragged the responses it last held, their requests and everything hanging off them, into the old generation, where only a full collection frees them: 28% of everything allocated for requests answered from a 10 ms timer survived a young collection (2% on the engine without the framework), and the heap was mark-compacted every few seconds on a registry that never held more than 33 entries. Responses now sit in an array whose slots are cleared and reused, with a map from id to slot number beside it, so nothing that dies points at a request. Measured on the delayed-reply load: survival 27.8% to 2.3%, promotion 7.4 MB to 0.01 MB over the run, no full collections; CPU per request 25.1 to 22.9 µs at 64 connections a worker and 7.2 to 6.8 µs with one worker saturated at 4096.
- An app with `http2` enabled and the default engine is served HTTP/2 by the native engine itself once `@morojs/engine` 1.1.19 or later is installed (`app.engine.server` is `'engine'`, `app.engine.protocols` is `['h2', 'http/1.1']`): `h2` by ALPN on a TLS listener, by prior knowledge on a cleartext one, with HTTP/1.1 on the same port. Until now the default engine yielded to the separate server built on Node's `http2`, which is still what serves HTTP/2 with an older engine, with `engine: 'node'`, and wherever the native engine cannot be used. Routes, middleware and handlers are the same on both. Measured on one core with h2load at 64 connections of 100 streams: a small text reply 46,400 to 819,725 requests a second cleartext and 39,712 to 765,250 over TLS, a JSON reply 38,034 to 167,315. Not available over HTTP/2 on the engine: WebSocket (RFC 8441) and server push; `res.push()` exists there and returns `null`, as it does on the Node server for a client that has turned push off - which every current browser has. To keep the Node HTTP/2 server, set `server.engine: 'node'`.
- On the native engine (`@morojs/engine` 1.1.19 and later), a JSON, form or text body is read as a string in the first place when it is ASCII, which such bodies overwhelmingly are: one heap string where there used to be an ArrayBuffer, a Buffer over it and the string decoded from that. Besides the two objects saved, an ArrayBuffer's bytes count as external memory until a collection frees them, and a server taking a few kilobytes of body per request ran a full mark-compact every few thousand requests because of it. `req.body` and `req.rawBody` are what they were, byte for byte: `rawBody` is made from the string the first time it is read. A body with any non-ASCII byte, a binary body and multipart are read as before. An empty body costs one native call and nothing else.
- The query string parser makes one pass over the string and allocates a string per key and per value, nothing else: no array of pairs, no pair strings cut out only to be cut again, and the two characters that need decoding are looked for once in the whole string instead of in every component. The result is identical for every input, which a test checks against the previous implementation over 83,000 combinations of awkward pieces and 3,000 random strings; a long run of pairs without `=` stays linear.
- The native-engine server hands a request whose body failed to parse (400) or exceeded a limit (413) to the app's `setErrorHandler` before answering with its own constant reply, as the Node server already did. A route that only accepts one media type can answer a body of another type with 415 whatever its bytes were; apps without an error handler see no change.
- The shared multipart parser rejects a truncated message: a body without its boundary, a part without a header block or Content-Disposition, or a message cut off before the closing delimiter now throws (the servers answer 400) instead of yielding whatever parts were complete. RFC 2046 §5.1.1 makes the closing delimiter part of the message; a client that stops sending mid-upload used to be served as if it had finished.
- A route with middleware runs synchronously for as long as it is synchronous. Any route-level middleware used to put the whole route on an async path: three async functions and four awaits per request, whatever the middleware and the handler did, and a reply that left a tick after the dispatch returned. Each phase and the handler now report either "done" or the promise they wait on; the first promise hands the rest of the route to an async continuation, and until then nothing is allocated for asynchrony. A route whose middleware and handler return plain values answers inside the dispatch call, which also means the native-engine server no longer registers the request as in flight and removes it again (a Map insert and delete per request, and request objects promoted into old space by it). Order, early answers from a middleware, the error handler and the 500 fallback are unchanged; rate limiting, validation and the route cache stay asynchronous. Measured on the HttpArena JSON route (compression middleware on the route, 1 to 50 items) at one worker: 15.1 to 12.5 µs of CPU per request over plaintext.
- `res.json()` on the native engine reads `Accept-Encoding` before doing anything else for compression. A client that sent none is answered exactly as a server without compression answers: same bytes, through the prepared reply, without measuring the body or building a header list. A body at or over the threshold is no longer scanned for its UTF-8 length until something will be compressed.
- With engine-side WebSocket upgrades (`@morojs/engine` 1.1.15 and later) the server no longer asks the engine for the `Upgrade` header of every request on a listener that has WebSockets enabled: a valid handshake never reaches JavaScript there, and an invalid one was already refused by the check the probe would repeat.

### Fixed

- A request body is parsed as JSON only when its media type is `application/json` (parameters such as charset allowed), on every server. The test used to be a substring match, so `application/jsonp` and `application/jsonpatch` bodies were parsed as JSON and a malformed one was answered 400 for the wrong reason.
- Route parameters are percent-decoded on the unified router (`/user/%30%30%34%32` gives `req.params.id === '0042'`), as the engine server's own route matching already did; a malformed escape keeps the raw text so the handler, not a `URIError`, decides the answer. A value without a percent sign is returned as is.

## [1.8.22] - 2026-11-07

### Changed

- WebSocket event handlers are called directly and settled on the spot. A handler used to be called through `Promise.resolve()` and a `.then` chain, with `websocket:event` and `websocket:response` emitted around it with a fresh object each: a promise, a microtask and two allocations per frame, for a handler that returned its reply synchronously. Now only a thenable result waits, and a synchronous handler's reply - the `callback` value, the `<event>:response` emit or the raw reply frame - leaves in the same turn as the frame that provoked it, so it is written in the same batch on the native engine. The two framework events are emitted only when something listens, so an idle listener list costs nothing per frame. Measured with the engine's one callback scope per read (`@morojs/engine` 1.1.18) on an echo handler at one worker: 0.91 to 0.64 µs of CPU per frame at sixteen frames a read, 5.36 to 4.81 at one.
- The engine adapter keeps the `'message'` and `'binary'` handler lists at hand, so a raw text or binary frame reaches its handlers without a map lookup per frame.

### Fixed

- A WebSocket handler that throws synchronously takes the error path: `websocket:error` is emitted and a non-raw peer receives the `{ success: false, error }` envelope through its callback or the `error` event; the socket stays open and later frames are answered. The throw used to happen before `Promise.resolve()` received anything, so the `.catch` never saw it: the adapter logged it and the peer got no answer and no event.
- A cluster worker process keeps the `UV_THREADPOOL_SIZE` the operator set and fills in 64 only when nothing was chosen, as the thread path already did. It used to be overwritten on every worker; the pool is per process, and sixty-four processes with sixty-four threads each is a choice the operator must be able to make the other way.

## [1.8.21] - 2026-11-05

### Fixed

- `staticFiles({ cache })` revalidates an entry once per window, not once per request that crosses it. Requests arriving while the disk check is in flight are served from the entry, as they would have been a moment earlier, and the one that started the check applies its verdict. A thousand keep-alive connections crossing the window together used to stat the file and both sidecar positions each, on the threadpool, every second; measured on the HttpArena static-tls mix at one worker that was a fifth of the CPU per request.

## [1.8.20] - 2026-11-03

### Changed

- The compression middleware on the native engine no longer wraps `res.json` and `res.send` per request: it hands its settings to the response, and the reply takes the server's own buffered-response compression, the path a `performance.compression` setting takes. One property write per request, the response keeps its shape, and a route-level `compression()` costs what a server-level setting does. A `filter` is consulted per response, so a middleware with one keeps the wrapping path, as the middleware does on the other servers. Measured on the HttpArena json-comp mix at one worker, the route goes from 7% behind the fastest uWebSockets.js entry to 8% ahead of it.
- Which kept encoder a settings object uses is settled once per level instead of being keyed by a serialised options object on every reply, and `Accept-Encoding` is parsed once per distinct header string per preference list (a bounded memo). `isCompressible` answers `application/json` and `text/html` before parsing the type.

### Fixed

- `performance.compression.gzip`, `.brotli` and `.reuseEncoders` reach the servers: the config validator dropped them, so a brotli quality pinned there compressed at the quality the shared level maps to (level 6 is quality 7), and the kept-encoder switch had no effect.

## [1.8.19] - 2026-10-30

### Changed

- Compression reuses the brotli encoder as it reuses gzip's: one per quality and window is kept and reset between bodies, proven once by two different bodies coming out byte-identical to the one-call API. On Node 26.11 and later a reset keeps the quality, so a brotli reply costs the compression alone (30 µs against 45 or more per body on a few kilobytes of JSON); on older Node the second body comes out different and brotli falls back to the one-call API by itself. The kept encoder runs with a 256 KiB window unless `BROTLI_PARAM_LGWIN` is pinned.

## [1.8.18] - 2026-10-30

### Added

- `middleware.openTelemetry()`: OpenTelemetry traces and metrics through the application's own SDK (closes #31). One SERVER span per request, named by method and matched route template (`GET /users/:id`; the bare method when nothing matched, so a 404 storm never becomes a thousand span names), with the HTTP semantic-convention attributes: `http.request.method` (`_OTHER` plus `http.request.method_original` for an unknown verb), `http.route`, `url.path`, `url.query`, `url.scheme`, `server.address`/`server.port` from `Host`, `client.address`, `user_agent.original`, `network.protocol.version`, `http.response.status_code`; a 5xx sets span status ERROR with `error.type` = the status, a client that disconnects before the response completes gets `error.type: aborted`. Incoming `traceparent`/`tracestate`/`baggage` are continued; when another instrumentation already opened a span for the request (instrumentation-http on the Node transport) the Moro span nests under it as INTERNAL instead. Metrics: the `http.server.request.duration` histogram in seconds with the conventions' bucket advice, labelled by method, status, route, scheme and `error.type`; `http.server.active_requests` behind `activeRequests: true`, opt-in as it is in the conventions. Options: `traces`, `metrics`, `activeRequests`, `propagation`, `ignorePaths` (strings or RegExps), `captureRequestHeaders`/`captureResponseHeaders` (`http.request.header.<name>` arrays), `attributes`, `spanName`, and `tracer`/`meter` to bypass the global providers. The span is the active context for everything downstream - route middleware, handlers before and after an `await`, instrumented clients - so `trace.getActiveSpan()` works inside a handler and database or fetch spans nest under the request. The servers run the middleware chain iteratively (`next()` only flags completion), so this is done by entering the SDK's AsyncLocalStorage store for the rest of the dispatch, and a Moro context left on an async resource by an earlier request is recognised and never used as a parent. Only `@opentelemetry/api` is required (new optional peer, `>=1.9.0`), resolved from the application's working directory and then from Moro's own install location; exporters, sampling and resource attributes stay with the SDK. MoroJS instruments its own lifecycle because the native engine and uWebSockets.js never touch Node's `http` module, where the generic instrumentation hooks in.
- `UnifiedRouter.matchRoute(method, path)`: the route template a request would dispatch to, or `undefined`, as a read-only probe of the static map and radix tree `handleRequest` uses. Nothing executes and `req.params` is not written. Module routes mounted through `mountRouter` live in the server's own table and are not seen by it, so they get a span named by method alone.
- `middleware.openTelemetry()`: OpenTelemetry traces and metrics through the application's own SDK (closes #31). One SERVER span per request, named by method and matched route template (`GET /users/:id`; the bare method when nothing matched, so a 404 storm never becomes a thousand span names), with the HTTP semantic-convention attributes: `http.request.method` (`_OTHER` plus `http.request.method_original` for an unknown verb), `http.route`, `url.path`, `url.query`, `url.scheme`, `server.address`/`server.port` from `Host`, `client.address`, `user_agent.original`, `network.protocol.version`, `http.response.status_code`; a 5xx sets span status ERROR with `error.type` = the status, a client that disconnects before the response completes gets `error.type: aborted`. Incoming `traceparent`/`tracestate`/`baggage` are continued; when another instrumentation already opened a span for the request (instrumentation-http on the Node transport) the Moro span nests under it as INTERNAL instead. Metrics: the `http.server.request.duration` histogram in seconds with the conventions' bucket advice, labelled by method, status, route, scheme and `error.type`; `http.server.active_requests` behind `activeRequests: true`, opt-in as it is in the conventions. Options: `traces`, `metrics`, `activeRequests`, `propagation`, `ignorePaths` (strings or RegExps), `captureRequestHeaders`/`captureResponseHeaders` (`http.request.header.<name>` arrays), `attributes`, `spanName`, and `tracer`/`meter` to bypass the global providers. The span is the active context for everything downstream - route middleware, handlers before and after an `await`, instrumented clients - so `trace.getActiveSpan()` works inside a handler and database or fetch spans nest under the request. The servers run the middleware chain iteratively (`next()` only flags completion), so this is done by entering the SDK's AsyncLocalStorage store for the rest of the dispatch, and a Moro context left on an async resource by an earlier request is recognised and never used as a parent. Only `@opentelemetry/api` is required (new optional peer, `>=1.9.0`), resolved from the application's working directory and then from Moro's own install location; exporters, sampling and resource attributes stay with the SDK. MoroJS instruments its own lifecycle because the native engine and uWebSockets.js never touch Node's `http` module, where the generic instrumentation hooks in.
- `UnifiedRouter.matchRoute(method, path)`: the route template a request would dispatch to, or `undefined`, as a read-only probe of the static map and radix tree `handleRequest` uses. Nothing executes and `req.params` is not written. Module routes mounted through `mountRouter` live in the server's own table and are not seen by it, so they get a span named by method alone.

### Changed

- Per-request cost of the new middleware, measured on the engine with oha at 64 connections against a HEAD worktree built on the same `node_modules`, three interleaved rounds: apps that do not use it are at parity (within 1%, same RSS, same 48 ms import); enabled without an SDK it is at parity with `middleware.prometheus()`; enabled with an SDK and a dropping exporter it costs about 21% of requests per second, which is the span and histogram work itself. Getting there meant three things worth knowing for other middleware: attributes that need a header or address read (`Host`, `User-Agent`, `req.ip`, `url.query`, captured headers) are collected only once the span is known to record, since on the engine `req.headers` and `req.ip` are native crossings that profiled at more CPU than the whole span machinery; propagation receives the request as a lazy carrier so the header object is built only when a real propagator asks for a key; and `url.scheme` comes from the transport, resolved once per instance, because `req.socket` on the engine and uWebSockets.js builds a shim object literal with an accessor on every access - V8 allocates that on a slow path, and reading it per request grew new space from 16 MB to 128 MB (RSS 88 to 227 MB, no leak) and cost about 5% throughput.
- Per-request cost of the new middleware, measured on the engine with oha at 64 connections against a HEAD worktree built on the same `node_modules`, three interleaved rounds: apps that do not use it are at parity (within 1%, same RSS, same 48 ms import); enabled without an SDK it is at parity with `middleware.prometheus()`; enabled with an SDK and a dropping exporter it costs about 21% of requests per second, which is the span and histogram work itself. Getting there meant three things worth knowing for other middleware: attributes that need a header or address read (`Host`, `User-Agent`, `req.ip`, `url.query`, captured headers) are collected only once the span is known to record, since on the engine `req.headers` and `req.ip` are native crossings that profiled at more CPU than the whole span machinery; propagation receives the request as a lazy carrier so the header object is built only when a real propagator asks for a key; and `url.scheme` comes from the transport, resolved once per instance, because `req.socket` on the engine and uWebSockets.js builds a shim object literal with an accessor on every access - V8 allocates that on a slow path, and reading it per request grew new space from 16 MB to 128 MB (RSS 88 to 227 MB, no leak) and cost about 5% throughput.

### Other

- New suites: the middleware (span naming and attributes, 4xx vs 5xx vs aborted, `traceparent` continuation and `propagation: false`, the span being current after the middleware returns and after an `await`, stale-context isolation between requests, nesting under an outer span, `ignorePaths`, header capture, `_OTHER`, custom names and static attributes, double registration, the duration histogram and opt-in active-requests counter, traces-only and metrics-only), the same end to end on the Node transport and the native engine (route template, `trace.getActiveSpan()` inside sync and async handlers, 404 and 500 classification, trace continuation, ignored paths), and `matchRoute`. `@opentelemetry/api` 1.9 with the SDK 2.x line as dev dependencies (the 3.x line needs Node 22.15).
- Docs: OpenTelemetry section in the monitoring guide (SDK and zero-code setup, what is recorded, options, in-handler use), the middleware listed in the API reference.
- New suites: the middleware (span naming and attributes, 4xx vs 5xx vs aborted, `traceparent` continuation and `propagation: false`, the span being current after the middleware returns and after an `await`, stale-context isolation between requests, nesting under an outer span, `ignorePaths`, header capture, `_OTHER`, custom names and static attributes, double registration, the duration histogram and opt-in active-requests counter, traces-only and metrics-only), the same end to end on the Node transport and the native engine (route template, `trace.getActiveSpan()` inside sync and async handlers, 404 and 500 classification, trace continuation, ignored paths), and `matchRoute`. `@opentelemetry/api` 1.9 with the SDK 2.x line as dev dependencies (the 3.x line needs Node 22.15).
- Docs: OpenTelemetry section in the monitoring guide (SDK and zero-code setup, what is recorded, options, in-handler use), the middleware listed in the API reference.

## [1.8.17] - 2026-10-30

### Added

- Engine-side WebSocket upgrades. With `@morojs/engine` 1.1.15 (`capabilities.wsAutoUpgrade`) the engine answers a valid handshake itself and fires the open callback: the request never enters JavaScript, so an upgrade allocates no request and response objects and makes no native calls for the headers, query and peer address. Those are read from the socket on first access of `socket.ip`, `socket.headers` or `socket.query` (still valid inside the disconnect handler). An invalid handshake is surfaced as a plain request, as before; older engines keep the previous path.

## [1.8.16] - 2026-10-29

### Added

- `staticFiles({ cache })`: keep static files in memory. `true` takes the defaults, an object tunes them (`maxFileBytes` 1 MiB, `maxBytes` 64 MiB, `revalidateMs` 1000, `watch` true). A file at or below `maxFileBytes` is read once together with its `.br` and `.gz` sidecars and served from memory with its `ETag` and `Last-Modified`; the sidecar is still negotiated per request from `Accept-Encoding`, conditional and `HEAD` requests are answered from the entry, and `Range` requests and larger files keep the uncached path. The disk is consulted again at most once per `revalidateMs`, with a stat of the file and of each sidecar position (mtime, size and inode, so a same-length replacement, a touched sidecar or one that appeared or vanished are all noticed and reloaded), and sooner when the root directory reports a change through a non-persistent `fs.watch` (best effort; a platform without change events falls back to the timer). `maxBytes` bounds the whole cache, oldest entries leaving first; `StaticCore.close()` releases the watcher and the cache. Without the cache every request resolved, stat'ed and read the file and its sidecars: five to eight threadpool round trips per response, which is what bounded a busy static route, and on the native engine's worker threads one pool is shared by every worker of the process. Measured with the HttpArena static profile on a 4-worker local run: 11.5K to 49.5K requests per second over plaintext, 9.7K to 33.9K over TLS.
- `gzip`, `brotli` and `reuseEncoders` on `middleware.compression()` and `performance.compression`. `gzip` takes zlib options (`level`, `windowBits`, `memLevel`, `strategy`) for gzip and deflate, `brotli` the brotli options object with its `params`; what is pinned there wins over the shared `level`, which keeps mapping onto both encoders for an app that does not care. The brotli window is still fitted to the body unless `BROTLI_PARAM_LGWIN` is given.

### Changed

- The gzip encoder is reused. Node's one-call API builds a fresh encoder for every body and tears it down after, and for a body of a few kilobytes the deflate state, a 32 KB window plus hash tables allocated and cleared, is a fair share of the work. One encoder per gzip setting is now kept and reset between bodies, driving the same native handle the one-call API uses. The handle is proven once with two round trips whose output must decode to the input and match the one-call size (so a reset that forgot its level could never serve), and any later throw retires it in favour of `gzipSync`; `reuseEncoders: false` turns the reuse off. Applies to every inline compression path - the native engine, Node, uWebSockets.js and HTTP/2 responses and the compression middleware - measured at about 18% less time per body at level 3.
- Engine server: the synchronous fast path now covers requests with a body and apps with global middleware. The engine buffers the body before `onRequest` fires, so parsing it is synchronous, and a global middleware chain whose members call `next()` synchronously costs no promise either; only request/response hooks, or a middleware that genuinely goes async, take the promise path, which then resumes the router once the chain settles. Error shaping is unchanged (413, 400, the app's error handler, 500). A POST baseline measured 12% more requests per second on a 4-worker local run.
- Engine server: parsing a request body reads `Content-Type` through one native call instead of materialising the whole header object.
- Engine WebSocket adapter: `wsSend`, `wsClose` and `upgradeToWebSocket` are hoisted off the engine loader's module Proxy, which ran its `get` trap on every frame sent. The handshake headers stay the engine's flat list and `socket.headers` (and `socket.query`) are built on first read, so an upgrade whose handlers never look pays for no object; one logger serves every connection and namespace instead of a child logger per upgrade; the random suffix of a connection id is drawn from a 4 KiB pool refilled in one `randomFillSync` rather than a `randomBytes(4)` per upgrade. Ids keep their shape. Pairs with `@morojs/engine` 1.1.14, which answers a pipelined batch of frames with one write.

### Fixed

- A compressed `res.json()` reply carried `Content-Type: application/json; charset=utf-8` while the same reply without the middleware carried `application/json`. JSON is UTF-8 by definition (RFC 8259 §8.1); the middleware now sends `application/json` too, which also saves the fifteen bytes on every compressed JSON response.

### Other

- New suites: the static cache (hits, same-length replacement past the revalidation window, `revalidateMs: 0`, cached sidecars and their negotiation, conditional and `HEAD` from the entry, `maxFileBytes` and `Range` bypass, `close()`), and the compression utility (reused encoder round trip and size, pinned gzip level and brotli quality, `reuseEncoders: false`, the async path, settings resolution).
- Docs: `cache` in the static files guide and API reference; `gzip`, `brotli` and `reuseEncoders` in the compression guide, with the encoder-reuse and content-type notes.

## [1.8.15] - 2026-10-10

### Fixed

- - HTTP/2 server: every request to `server.http2` (TLS h2 and cleartext h2c alike) died with a connection-level PROTOCOL_ERROR before the client could read the response. The server advertised `SETTINGS_ENABLE_PUSH=1`, which RFC 9113 §6.5.2 forbids a server to send, and nghttp2-based clients - curl, Node's own `http2.connect`, browsers - close the session on it. The setting is no longer sent; `settings.enablePush` is still accepted and is a no-op, since push availability is the client's setting and is read per stream. First end-to-end HTTP/2 tests (h2c prior knowledge and h2 over ALPN) guard it.
  - HTTP/2 responses had no `on`/`once`/`off`: the response is a plain object, and the built-in request logger (on by default), Prometheus, CloudWatch and performance-monitor middleware all call `res.on('finish', ...)`, so with default settings every HTTP/2 request was answered 500 ("res.on is not a function"). The response now forwards those to the underlying stream, whose `finish` and `close` are the events Node's `ServerResponse` fires.
  - HTTP/2 `res.send(string)` without a `Content-Type` ran `JSON.parse` on the whole body to decide the type and called a bare number or `true` JSON. It now uses the same first-character sniff as the engine and Node servers (`{` or `[` is JSON, anything else `text/plain`).

## [1.8.15] - 2026-10-10

### Fixed

- HTTP/2 server: every request to `server.http2` (TLS h2 and cleartext h2c alike) died with a connection-level PROTOCOL_ERROR before the client could read the response. The server advertised `SETTINGS_ENABLE_PUSH=1`, which RFC 9113 §6.5.2 forbids a server to send, and nghttp2-based clients - curl, Node's own `http2.connect`, browsers - close the session on it. The setting is no longer sent; `settings.enablePush` is still accepted and is a no-op, since push availability is the client's setting and is read per stream. First end-to-end HTTP/2 tests (h2c prior knowledge and h2 over ALPN) guard it.
- HTTP/2 responses had no `on`/`once`/`off`: the response is a plain object, and the built-in request logger (on by default), Prometheus, CloudWatch and performance-monitor middleware all call `res.on('finish', ...)`, so with default settings every HTTP/2 request was answered 500 ("res.on is not a function"). The response now forwards those to the underlying stream, whose `finish` and `close` are the events Node's `ServerResponse` fires.
- HTTP/2 `res.send(string)` without a `Content-Type` ran `JSON.parse` on the whole body to decide the type and called a bare number or `true` JSON. It now uses the same first-character sniff as the engine and Node servers (`{` or `[` is JSON, anything else `text/plain`).

## [1.8.14] - 2026-10-07

### Added

- `maxInlineBytes` on `performance.compression` and on `middleware.compression()` (default 16384): a body at or below it is compressed on the calling thread and sent with a `Content-Length`; a larger one is compressed on the threadpool and streamed chunked, as before. `0` sends every body through the pool. `compressBufferSync()` and `shouldInline()` join the shared compression utility; the native engine, Node, HTTP/2 and uWebSockets.js responses and the middleware all take the inline path for the same bodies.

### Changed

- Small compressed responses no longer pay a threadpool round trip. A compressed JSON reply of a few kilobytes used to cost two thread handoffs, a promise and a wake-up, and went out chunked because its length was not known when the headers were committed; measured on a 64-worker cluster this capped `/json` with compression at roughly four thousand replies per second per pool thread, whatever the core count. Up to `maxInlineBytes` it is now one `gzipSync`/`brotliCompressSync` call on the handler's thread and a single write with a `Content-Length`.
- Brotli is sized to the body. Every call used the default 2^22-byte window, so the encoder allocated and cleared several megabytes for a response of a few kilobytes; the window is now the smallest power of two that covers the input (never above the default), which compresses it identically and removes most of the per-call cost. Applies to the async path too.
- docs: update transport types in EngineCapabilities interface

## [1.8.13] - 2026-09-24

### Added

- `req.rawBody`: the request body exactly as received, before any parsing (JSON included), or `null` when there was none - what a webhook signature check needs. On every backend, bounded by the same body size limits; on the engine and Node it is the buffer the parser already had, on uWS one copy. `raw({ type })` and `text({ type })` join `json()` and `urlencoded()` as Express-idiom pass-throughs.
- Raw WebSocket framing: `app.websocket(path, handlers, { raw: true })` delivers every text frame to `message` as a string and every binary frame to `binary` as a Buffer, with no `{ event, data }` envelope; `socket.send(data, isBinary?)` (new on every built-in adapter) or a string/Buffer returned from the handler is the reply frame. What a plain WebSocket client speaks - browsers calling `WebSocket.send('hello')`, load testers, non-Moro peers. Engine, `ws` and uWS adapters; Socket.IO speaks its own protocol and ignores `raw`. `WebSocketNamespaceOptions` is exported.
- `app.reloadTLS(ssl?)`: rotate the certificate and key on the running listener without a restart. With no argument the `server.ssl` files are re-read; with one, the given material (either shape) replaces them. The new pair is validated first (file readable, PEM parses, key matches certificate), so a bad or half-written file rejects and the current certificate keeps serving; connections already established are untouched. Native engine (`@morojs/engine` 1.1.8+, `capabilities.tlsReload`), Node https and HTTP/2; not uWebSockets.js.
- `server.ssl.watch: true | { debounceMs }`: reload the certificate when its files change on disk. The directories are watched, so an ACME client's rename or a Kubernetes secret's symlink swap is caught; changes are debounced, unchanged bytes are ignored, and a failed reload is logged while the current certificate keeps serving. With clustering each worker watches and reloads its own listener.
- `staticFiles({ precompressed: true })`: when `app.js.br` or `app.js.gz` sits beside `app.js` and the client accepts that encoding, the sidecar is served with the original's `Content-Type`, the matching `Content-Encoding`, `Vary: Accept-Encoding` and its own ETag (brotli preferred). A sidecar older than its source is ignored, so a replaced asset never ships a stale compressed body; a sidecar must resolve inside `root` (a symlink pointing outside is skipped); Range requests get the identity file.
- `RedisCacheAdapter` accepts `url` (`REDIS_URL`) and `client` (an existing node-redis client), and gains `close()`, which quits a client the adapter created. `CacheAdapter.close?()` is an optional interface method; session `storeOptions.url` is typed.
- `param(name)`, a handler marker for the route builder and the two-argument forms: `.handler(param('id'))` on `/user/:id` answers with that path parameter as the body, as `res.end(req.params.id)` would. On a route with exactly that one parameter and nothing else configured, Moro's native engine (`@morojs/engine` >= 1.1.9, `capabilities.paramRoutes`) echoes the segment inside the engine without calling into JS; every other server runs the equivalent handler. Together with literal bodies, a route table like this benchmark's (an empty reply, a parameter echo, an empty reply) never enters JS on the engine.
- `MoroEngineServer.setParamRoute()` / `clearParamRoutes()` / `paramRoutesEnabled`, re-applied after `close()` + `listen()`, refused while compression is enabled.

### Changed

- Binary request bodies are no longer decoded to strings. `application/octet-stream`, `image/*`, `audio/*`, `video/*`, `font/*`, `application/pdf`, `application/zip`, protobuf, msgpack and every other non-text type reach the handler as a `Buffer` with the exact bytes (decoding them replaced every invalid sequence with U+FFFD and there was no way back). `text/*`, the JSON/XML/JavaScript/YAML families (including `+json`-style suffixes), anything declaring a `charset`, and a missing Content-Type still yield strings; JSON, urlencoded and multipart parse as before. Same rule on the Node, uWS and engine servers; documented under "Request bodies" in the API reference.
- `app.listen(port)` on the native engine binds `::` (dual-stack, every interface), exactly like Node's `server.listen(port)`, with an IPv4-any fallback on hosts without IPv6. Previously it bound `0.0.0.0` only, so a client resolving `localhost` to `::1` first was refused. An explicit host is honoured as before; the server handle's `address()` reports the family.
- `performance.clustering.workers: 'auto'` counts the CPUs and memory the process may actually use: a cgroup v2 or v1 CPU quota (`docker run --cpus`, a Kubernetes CPU limit), then `os.availableParallelism()` (which honours `--cpuset-cpus`), then `os.cpus()`; memory likewise from `memory.max` / `memory.limit_in_bytes` when below the host total. A 96-thread host pinned to 32 cores now starts 32 workers, not 96. The same probe drives uWS clustering and the worker-thread pool.
- Static files: the mime table covers `.webp`, `.avif`, `.mjs`/`.cjs`, `.wasm`, `.map`, `.webmanifest`, `.otf`, `.md`, `.csv`, `.yaml`, `.jsonld`, `.xhtml`, common audio/video and archive types (`.webp` was `application/octet-stream`). Compressible bodies at or below the streaming threshold go out through `res.send()`, so `performance.compression` and the compression middleware now apply to text assets as they do to handler responses; binary, ranged and streamed bodies are unchanged.
- `RedisCacheAdapter` targets node-redis 4+ (it was written against the v3 API: `createClient({ host, port })`, `setex`, no `connect()`, so on any current `redis` package every command failed with a closed client). The client is connected before the first command, every method awaits initialisation instead of racing the import, TTLs use `SET ... PX` so sub-second values work, `clear()` scans and deletes only this adapter's prefixed keys instead of `FLUSHDB`, and the `keyPrefix` (default `moro:cache:`) is actually applied - it was passed as an option node-redis never read. node-redis 3 is no longer supported.
- A second `createApp()` in the same process that passes its own options now logs at ERROR naming the ignored keys. Configuration stays one-per-process: the first `createApp()` locks it and later apps share it, which previously happened silently (an app asking for port 8081 with TLS booted on the first app's port, plain).
- When `server.ssl` is configured and the native engine fails to initialise, the fallback to Node https is logged at ERROR rather than WARN, so a deployment tuned for the engine cannot quietly run on a different server.
- docs: update performance metrics for Native C++ Engine in README
- refactor: enhance changelog generation and commit categorization logic
- An empty literal handler body (`.handler('')`, `app.get(path, '')`) now goes out as `res.end()` would - status and `Content-Length: 0`, no header block - instead of as `res.send('')` with `content-type: text/plain; charset=utf-8`. An empty body has nothing a content-type could describe; the change saves 38 bytes per response and makes the engine-answered reply byte-identical to the engine's own static reply with no headers. Non-empty literal bodies are unchanged (`send()` semantics, implied content-type).

### Fixed

- TLS configured with file paths (`server.ssl.keyFile`/`certFile`, or `key_file_name`/`cert_file_name`) never reached the native engine. The normalised config was handed to `serve()` with the framework's own field names, the engine threw `ssl requires both a key ... and a certificate`, and the app fell back to Node's https server while still answering HTTPS - only inline PEM ran on the engine. `sslForEngine()` (present, never called) is now applied. The TLS integration test asserts `getServerKind().server === 'engine'` for both shapes, which it did not before.
- The documented `connection: socket => ...` key of `app.websocket()` never ran: it was registered as a client-sendable event name. It now runs once per socket at open.
- `ws` adapter: `app.websocket('/name', ...)` namespaces were unreachable, because the adapter created its server with an exact `path: '/ws'` that the ws library matches literally; `/ws/name` was rejected. The adapter now owns the upgrade step and routes any path below its base path (`websocket.options.path`, default `/ws`) to the matching namespace, or the default one; origin allowlist and `maxPayload` still apply through `handleUpgrade`, and an upgrade outside the base path is answered 404 instead of left hanging when no other listener claims it. Its `disconnect:` hook now fires with the close code.
- Compression middleware: a `Content-Length` set for the uncompressed body is removed before a compressed body is committed (it would have truncated or hung the response).
- Docs: the per-route `.compression({ level })` route method shown in the middleware guide and on morojs.com never existed on `RouteBuilder`; the samples now use `.before(middleware.compression({ ... }))`, which is tested.

### Other

- Engine stress test: 200 simultaneous connects from the test's own event loop overflow macOS's 128-entry listen backlog, which answers with RST on any server (the Node backend failed identically); the test keeps 64 requests in flight across the 200.
- New suites: binary bodies and `rawBody` on Node and engine, raw WebSocket framing on engine and `ws`, TLS reload and `ssl.watch` on Node and engine, dual-stack listen, precompressed sidecars, container CPU/memory probes, the Redis adapter against a fake node-redis 4 client, and the configuration lock warning.
- Docs: request-body rules and `req.rawBody`, raw WebSocket frames, `app.reloadTLS()` / `ssl.watch`, `precompressed`, container-aware `workers: 'auto'`, Redis `url`; the morojs.com compression, static-files and websockets pages updated with the search index regenerated.

## [1.8.12] - 2026-09-15

### Changed

- `MoroEngineServer` honours the engine's `callbackScope` capability (engine 1.1.7+): when every callback into JS already runs inside a Node callback scope, the adapter no longer arms its own `setImmediate` microtask drain, since the engine drains the queue on return.

### Fixed

- Typings for literal handlers. 1.8.11 typed the literal body only on the builder's `.handler(body)`; the other forms it documented failed to compile in TypeScript (TS2345/TS2322) even though they ran. Now typed: `app.get/post/put/delete/patch/head/options(path, body)` and `app.all(path, body)` on `Moro` and `RouteGroup`, `route({ handler: body })` through `RouteSchema.handler: RouteHandler | StaticBody`, and `UnifiedRouter`'s direct registration. Types only, no runtime change; the router narrows the stored schema to a function-typed handler once at registration.
- The 1.8.11 changelog entry, which had recorded the release commit's subject line "### Added" as its only bullet, is restored from that commit's body.

### Other

- Docs: the literal-handlers section shows the schema form, `app.route({ method, path, handler: 'ok' })`.

## [1.8.11] - 2026-09-15

### Added

- `.handler()`, the two-argument `app.get(path, body)` form and `route({ handler })` accept a string or Buffer in place of a function: the route answers with that body, as `res.send()` would. On a route with nothing else configured (no auth, validation, rate limit, cache or middleware, literal path) Moro's native engine (`@morojs/engine` >= 1.1.6, `capabilities.staticRoutes`) answers it inside the engine without calling into JS; otherwise, and on every other server, an equivalent handler sends the same bytes.
- `MoroEngineServer.setStaticRoute()` / `clearStaticRoutes()` / `staticRoutesEnabled`, re-applied to the fresh native server after `close()` + `listen()`; refused while compression is enabled, since the engine sends the stored bytes as they are.

### Fixed

- Native engine: a response completed through a bare microtask after the dispatch window - an `await` on an already-settled promise, a `.then` chain, and the framework's own 404 for an unmatched route - was not flushed until the next Node-managed callback, seconds later on a quiet server (the engine invokes `onRequest` outside a Node callback scope, so V8 never drained the queue). `MoroEngineServer` now arms one no-op `setImmediate` whenever a response is still in flight after dispatch; Node drains microtasks when it fires, in the same loop iteration. Measured: 404 and microtask-completed handlers from 5-29 s to ~1 ms, and 404s under load from 0 to ~170k req/s on two cores.

## [1.8.10] - 2026-09-14

### Added

- Add unit tests for MoroEngineServer and thread clustering functionality

### Changed

- Update engine version references from 1.2.0 to 1.1.6 in documentation and code comments

### Other

- Remove unnecessary blank line in MoroEngineServer batched dispatch test

## [1.8.9] - 2026-08-21

### Other

- MoroHttpServer has dispatched middleware synchronously for a while: a middleware that calls next() before returning advances the chain in a plain loop, with no promise allocated. The engine adapter, the uWS adapter, and the per-route middleware path never got that treatment — each of them allocated a new Promise, a next closure, and an await suspension per middleware, per request, even when the middleware was entirely synchronous.

## [1.8.8] - 2026-08-06

### Other

- ## Middleware: options that were silently ignored now do what they say

## [1.8.7] - 2026-08-03

### Fixed

- fix: update cache TTL to seconds in middleware example

### Other

- Engine-path performance: synchronous dispatch, an allocation-free hot path, and a leaner memory baseline.

## [1.8.6] - 2026-07-30

### Other

- Two correctness fixes, a security-testing harness, and corrected middleware-ordering documentation.

## [1.8.5] - 2026-07-30

### Fixed

- **Hooks: the lifecycle is now complete.** Response hooks actually fire, request errors are observable, and serverless runtimes get full lifecycle parity.

## [1.8.4] - 2026-07-29

### Changed

- chore: update dependabot configuration for GitHub Actions and npm dependencies

### Other

- ## Middleware namespace unification, built-in observability, and real worker/pooling APIs

## [1.8.3] - 2026-07-14

### Added

- bug: add self-require utility for ESM module resolution and corresponding Jest stub

## [1.8.2] - 2026-07-14

### Added

- feat: enhance WebSocket support by adding query string handling and routing by URL path

## [1.8.1] - 2026-07-13

### Security

- **Better Auth: missing secret now fails loudly in production.** When the Better Auth adapter is used with no `secret`/`AUTH_SECRET` under `NODE_ENV=production`, startup now throws instead of silently running with an empty secret. `trustedOrigins` is derived from the configured `baseURL` (override via `trustedOrigins`) rather than defaulting to `*`. Apps that set a secret are unaffected.
- **WebSocket adapters: no silent wildcard CORS.** The socket.io and `ws` adapters default to same-origin _only when `cors` is unset_. `'*'`, a string, an array, a RegExp, or a function returning the allowed origin are all still supported.
- **Logger: sensitive-field redaction now applies to metadata.** `logger.x(msg, ctx, { password })` previously bypassed the redaction filter and logged the metadata unredacted; redaction now runs on every log call when filters are configured.
- **uWebSockets: response-splitting hardening.** CR/LF bytes are stripped from `redirect()` `Location` and all response header values.
- **HTTP/2: a malformed `Cookie` header no longer crashes the server.**

### Changed

- **Graceful shutdown is now on by default.** `SIGINT`/`SIGTERM` (Ctrl-C) drain in-flight work via `close()` before exit; a second signal force-exits so a stuck drain can't hang. Opt out with `server.gracefulShutdown: false`. Handlers are installed once per process, so nothing leaks across instances.
- **Node.js ≥ 20 is now required.** Node 18 (end-of-life) is no longer supported, matching the native engine.
- **Circuit breaker `monitoringPeriod` is now honored** — a sliding failure window instead of accumulate-forever. Only affects apps that set it; breakers may trip differently.

### Added

- **Dynamic WebSocket CORS origin.** `cors.origin` on the WS adapters accepts a RegExp or a function returning the allowed origin per request.
- **Opt-in uncaught-error draining.** `server.handleUncaught: true` logs an `unhandledRejection`/`uncaughtException`, drains via `close()`, and exits non-zero.

### Fixed

- **uWebSockets: multiple `Set-Cookie` headers are all emitted now** (the second was previously dropped).
- **Node backend: 5–10 MB request bodies parse correctly** (was an undocumented body-descriptor path).
- **Logger no longer calls `process.exit()` on signals** — it was short-circuiting cluster/graceful shutdown.
- **Queued email is now delivered** instead of being infinitely requeued.
- **SQS adapter now processes messages** instead of deleting them unprocessed (data-loss fix).

## [1.8.0] - 2026-07-10

### Added

- Add unit tests for multipart and query string parsers, enhance package utility tests, and implement TLS client helpers

### Changed

- chore: remove unnecessary blank lines from test files

## [1.7.30] - 2026-07-06

### Other

- refactor(http-server): optimize lazy loading of request properties and improve request handling performance

## [1.7.29] - 2026-07-02

### Added

- feat: improve compression response handling and ensure headers are set correctly

### Changed

- refactor: remove benchmark server files for cleaner codebase

### Other

- feat(logger): enhance child logger level propagation and output buffering

## [1.7.28] - 2026-06-03

### Added

- feat: add file-based auto routing configuration and validation
- feat: enhance logging configuration with new environment variables

### Fixed

- fix: clear npm_config_prefix before loading nvm in pre-commit hook to prevent compatibility issues

## [1.7.27] - 2026-04-22

### Security

- **Static file path traversal**: containment check now uses `root + path.sep`. Previous `startsWith(root)` allowed escape into sibling directories whose paths prefix-matched `root` (e.g. `root=/app/static` → `/app/static-backups`). No legitimate request path is affected. ([src/core/middleware/built-in/static/core.ts](src/core/middleware/built-in/static/core.ts))
- **Template path traversal**: `res.render(userInput)` now rejects template names that escape the configured `views` directory. ([src/core/middleware/built-in/template/core.ts](src/core/middleware/built-in/template/core.ts))
- **JWT algorithm pinning**: `safeVerifyJWT` now defaults `algorithms: ['HS256']` to prevent algorithm-confusion attacks. Callers using RS256/ES256 can override via the `options` argument. ([src/core/middleware/built-in/auth/jwt-helpers.ts](src/core/middleware/built-in/auth/jwt-helpers.ts))
- **Removed hardcoded session secret default** (`'moro-session-secret'`). The `secret` option is now unset by default. ([src/core/middleware/built-in/session/core.ts](src/core/middleware/built-in/session/core.ts))

### Breaking

- **Template engine: variables are now HTML-escaped by default** (Mustache/Handlebars convention). Use `{{{var}}}` for raw/unescaped output. The previous `{{=var}}` escape syntax has been removed.
  - Before: `{{name}}` → raw, `{{=name}}` → escaped
  - After: `{{name}}` → escaped, `{{{name}}}` → raw

## [1.7.26] - 2026-04-20

### Added

#### Request & response helpers

- `req.get(name)` / `req.header(name)` — header accessor
- `req.is(type)` — content-type matcher
- `req.accepts(types?)` / `req.acceptsLanguages(langs?)` — content/language negotiation (respects `q` quality values)
- `req.hostname`, `req.protocol`, `req.secure`, `req.xhr`
- `req.originalUrl`, `req.ips` (parsed `X-Forwarded-For`), `req.subdomains`
- `res.set` / `res.get` / `res.append` — unified header helpers
- `res.type(ct)` — content-type shorthand (`'json'`, `'html'`, `'text'`, …)
- `res.sendStatus(code)`, `res.location(url)`, `res.vary(field)`, `res.links({ rel: url })`
- `res.attachment(filename?)`, `res.download(path, filename?)`
- `res.format({ 'text/html': fn, 'application/json': fn, default: fn })` — content negotiation with a 406 fallback

#### Routing

- `app.head(path, ...)` and `app.options(path, ...)` route methods
- `app.all(path, handler)` — registers a handler across all 7 HTTP methods
- `createRouter()` and `MoroRouter` — standalone router mountable via `app.use(prefix, router)` or `router.mount(app, prefix)`
- `Router` exported as an alias for `createRouter` (callable without `new`)
- `json()` and `urlencoded()` body-parser middlewares in `src/core/middleware/built-in/body-parsers/`

#### Error propagation

- 4-arg error middleware support: `(err, req, res, next) => {}`
- `next(err)` inside a middleware routes forward to the next error middleware
- `app.setErrorHandler((err, req, res) => {})` — dedicated typed global error handler, integrates with all three request paths (UnifiedRouter fast/slow paths, direct-route wrapper, HTTP-server top-level catch)

#### Native lifecycle & state

- `req.context: Record<string, any>` — per-request typed state bag, fresh per request
- `res.locals: Record<string, any>` — per-response typed state bag
- `app.onClose(fn)` — register shutdown hooks; run in registration order inside `app.close()` before Moro tears down its own subsystems
- `app.decorate(name, value)`, `app.decorateRequest(name, value)`, `app.decorateReply(name, value)` (+ `decorateResponse` alias) — typed extension pattern applied to every request/response

### Tests

- 20 new integration cases in `tests/integration/compat/express-signatures.test.ts`
- Full suite: 766 passing, no regressions

### Migration notes

Existing MoroJS code is unaffected. Express users migrating to MoroJS now have a near-mechanical path — most diffs reduce to swapping the import source and the `express()` / `express.Router()` / `express.json()` tokens.

## [1.7.25] - 2026-04-17

### Added

- - Added `applyEarlyLogLevel` function to set the logging level based on `LOG_LEVEL` or `MORO_LOG_LEVEL` environment variables before loading the app configuration. - Integrated early logging setup in `createApp`, `createAppNode`, `createAppEdge`, `createAppLambda`, and `createAppWorker` functions to ensure consistent logging behavior across different app runtimes. - Introduced `mergeWebSocketConfig` function to merge WebSocket configurations from `moro.config.ts` and `createApp()` options, allowing for flexible configuration management. - Added unit tests for `mergeWebSocketConfig` to validate merging logic and ensure correct behavior in various scenarios.

### Other

- Remove unnecessary whitespace from the WebSocket config merge unit test file for cleaner code formatting.

## [1.7.24] - 2026-04-16

### Other

- # Route Groups, Auto-Loading & Developer Experience

## [1.7.23] - 2026-04-09

### Added

- feat: enhance security and performance across various components
- test: add unit tests for CompiledRoute integration in defineModule

### Changed

- refactor: optimize SQL query generation and enhance event bus audit logging

## [1.7.22] - 2026-03-30

### Fixed

- fix: allow CompiledRoute (defineRoute output) in defineModule routes
- fix: await createApp in all documentation examples for async support

## [1.7.21] - 2026-02-19

### Fixed

- fix: await createApp in validation scripts and package tests

### Other

- feat!: make createApp/createAppNode/Edge/Lambda/Worker async for ESM config file support

## [1.7.20] - 2026-02-11

### Fixed

- fix: resolve three cascading bugs in job scheduler for long-interval cron schedules

## [1.7.19] - 2026-01-26

### Fixed

- fix: correct parameter name handling in RadixTree for module routes

## [1.7.18] - 2026-01-25

### Added

- fix: Add CORS origin function support in config and fix MiddlewareInterface warning

## [1.7.17] - 2026-01-22

### Fixed

- fix: resolve module root route overriding app root route

## [1.7.16] - 2026-01-21

### Fixed

- fix: Convert Windows absolute paths to file URLs for ESM dynamic imports

## [1.7.15] - 2026-01-15

### Added

- feat: add validation error handler with enhanced error formatting

## [1.7.14] - 2026-01-03

### Fixed

- fix: production CORS hang and auto-discovery paths

## [1.7.13] - 2026-01-03

### Added

- feat: enhance CORS and middleware config exposure

## [1.7.12] - 2026-01-02

### Fixed

- fix: register module routes directly in http-server route table
- fix: bodySize middleware now skips multipart/form-data to allow large file uploads

### Other

- Patch headersSent warning on certain cors edge cases

## [1.7.11] - 2025-12-31

### Added

- feat: enhance server configuration for file uploads

## [1.7.10] - 2025-12-31

### Added

- feat: enhance multipart file upload handling and add tests for binary data integrity

## [1.7.9] - 2025-12-30

### Added

- fix: TypeScript compilation errors and add integration tests for module middleware
- feat: Add comprehensive CORS preflight handling and module middleware support

## [1.7.8] - 2025-12-28

### Fixed

- fix: prevent release script from creating releases without meaningful commits

## [1.7.7] - 2025-12-28

### Changed

- chore: update husky pre-commit, package versions, and uws version check script

## [1.7.6] - 2025-12-27

### Fixed

- fix: preserve headers and request properties in module request objects

## [1.7.5] - 2025-12-27

### Added

- feat: enhance DI container with advanced type-safe features

## [1.7.4] - 2025-12-26

### Added

- feat: enhance dependency injection with advanced type-safe container features

## [1.7.3] - 2025-11-21

### Added

- Bug Fixed: Chainable .handler() method was broken for routes with parameters. Root Cause: The radix tree implementation in /src/core/routing/radix-tree.ts had a critical bug in how it parsed paths: It wasn't skipping the leading / in paths like /users/:id The insert() method would try to parse from index 0, hitting the / immediately The searchNode() method would also fail to properly extract segments because it started at the wrong position Changes Made: Fixed radix-tree.ts - insert() method: Added logic to skip the leading slash before parsing segments Added logic to skip additional slashes during traversal Fixed segment extraction to stop at both / and : characters Fixed radix-tree.ts - searchNode() method: Added logic to skip slashes at each recursion level Fixed segment extraction to properly handle path boundaries Added comprehensive test coverage in tests/integration/simple.test.ts: Test name: "should support chainable handler syntax with route parameters" Tests GET, POST, PUT, DELETE with chainable handlers Tests single parameter routes (e.g., /products/:id) Tests multiple parameter routes (e.g., /categories/:category/items/:itemId)

## [1.7.2] - 2025-11-12

### Changed

- **BREAKING**: Migrated authentication system from Auth.js to Better Auth (v1.3.34)
  - Better Auth is the actively maintained successor to Auth.js
  - All existing Auth.js APIs remain compatible
  - No breaking changes to user code

### Added

- **Enhanced OAuth Provider Support**
  - Added Twitter, Microsoft, Apple, Facebook, LinkedIn to core providers
  - All providers now support Better Auth's enhanced features
  - Maintained backward compatibility with existing provider configs

- **Modern Passwordless Authentication**
  - `providers.magicLink()` - Email-based magic link authentication
  - `providers.otp()` - One-time password support (SMS/Email)
  - `providers.passkey()` - WebAuthn/Passkey support for biometric auth

- **Advanced Authentication Features**
  - `twoFactor()` - Two-factor authentication with TOTP, backup codes, and trusted devices
  - `organization()` - Multi-tenant and organization/team support
  - `anonymous()` - Guest user support with automatic account linking
  - `accountLinking()` - Link multiple OAuth providers to a single account
  - `rateLimit()` - Built-in rate limiting for auth endpoints
  - `bearerToken()` - API token authentication with refresh tokens

### Fixed

- Fixed "mw is not a function" error when MiddlewareInterface objects were incorrectly added to globalMiddleware
- Added defensive checks in all HTTP server implementations (Node.js, HTTP/2, uWebSockets) to prevent MiddlewareInterface objects from reaching middleware execution chains
- MiddlewareInterface objects are now properly handled only by MiddlewareManager

## [1.7.1] - 2025-11-12

### Added

- feat: add standardized response methods with performance optimization

## [1.7.0] - 2025-11-10

### Added

- feat: add gRPC, email, queue systems, HTTP/2, workers, new middleware and performance improvements
- feat: add gRPC, email, queue systems, HTTP/2, workers, new middleware and performance improvements
- feat: add gRPC, email, queue systems, HTTP/2, workers, new middleware and performance improvements
- feat: add gRPC, email, queue systems, HTTP/2, workers, new middleware and performance improvements
- feat: add gRPC, email, queue systems, HTTP/2, workers, new middleware and performance improvements

## [1.6.8] - 2025-11-02

### Maintenance

- Version bump to 1.6.8

## [1.6.7] - 2025-11-02

### Added

- feat: add GraphQL and Job Scheduling systems (experimental)

### Changed

- refactor: restructure GraphQL system with adapter pattern and lazy loading

### Fixed

- fix: revert GraphQL lazy loading, use peer dependency validation instead
- fix: GraphQL integration test timing and moro initializer

## [1.6.6] - 2025-10-31

### Other

- perf: optimize core modules with NOOP fast-paths and string interning

## [1.6.5] - 2025-10-28

### Performance

- **uWebSockets Performance Optimizations** - Significantly reduced framework overhead
  - Implemented pre-cached HTTP status strings for common codes (200, 404, 500, etc.)
  - Optimized header writing with fast-paths for 0, 1, and 2 headers (most common cases)
  - Eliminated Object.entries() allocation overhead in response methods
  - Added header key tracking to avoid repeated Object.keys() calls
  - Conditional content-type setting to reduce unnecessary operations
  - **Result**: Framework overhead reduced from ~30-45% to **~5%** compared to raw uWebSockets
  - **Performance**: MoroJS now delivers **195k+ req/sec** (94.71% of raw uWebSockets' 206k req/sec)
  - All optimizations maintain 100% API compatibility with standard HTTP server

## [1.6.4] - 2025-10-23

### Maintenance

- Version bump to 1.6.4

## [1.6.3] - 2025-10-22

### Changed

- **Built-in Middleware Organization** - Restructured all built-in middleware into consistent directory patterns
  - Moved all middleware from single files to directories with `core.ts`, `middleware.ts`, `hook.ts`, and `index.ts`
  - Organized auth-related utilities: `auth-helpers.ts`, `auth-providers.ts`, and `jwt-helpers.ts` moved into `auth/` directory
  - Applied consistent structure to simple middleware: `request-logger`, `performance-monitor`, and `error-tracker`
  - Improved code organization and maintainability across 11 complex middleware and 3 simple middleware
  - All public APIs remain unchanged - fully backward compatible

### Fixed

- **npm Package Size** - Removed unnecessary files from published package
  - Removed TypeScript source files (`src/**/*`) from npm package
  - Removed build configuration files (`tsconfig.json`, `jest.config.mjs`)
  - Package now only includes compiled JavaScript (`dist`), README, and LICENSE
  - Significantly reduced package size for faster installations

## [1.6.2] - 2025-10-22

### Fixed

- **Critical: Republish with correct build** - The 1.6.1 npm package was built from outdated code
  - Fixed ES module configuration loading (`createApp` options now work correctly)
  - Fixed unified router integration
  - Fixed object pooling system
  - All recent performance and stability improvements now included

## [1.6.1] - 2025-10-21

### Note

- ⚠️ This version was published with an incorrect build. Please use 1.6.2 instead.

### Added

- feat: enhanced routing system with unified router and object pooling

## [1.6.0] - 2025-10-09

### Major Features

#### uWebSockets.js Support

- **NEW: High-Performance uWebSockets.js Integration** - Optional ultra-fast HTTP server backend
  - 10x+ performance improvement over standard Node.js HTTP server
  - Full HTTP/HTTPS support with SSL/TLS configuration
  - Complete WebSocket support with uWebSockets.js adapter
  - Enable with `server.useUWebSockets: true` configuration
  - Seamless fallback to standard Node.js HTTP when not available
  - Production-ready with proper error handling and resource cleanup

#### ESM Migration

- **BREAKING: Full ESM Module System** - Migrated entire codebase to native ES modules
  - Updated `package.json` with `"type": "module"`
  - All imports/exports use ESM syntax
  - Better tree-shaking and bundle optimization
  - Native TypeScript ESM support
  - Improved compatibility with modern JavaScript ecosystem

### Added

- **uWebSockets.js HTTP Server** - New `MoroUWebSocketsServer` class for high-performance HTTP handling
- **uWebSockets.js WebSocket Adapter** - Native WebSocket support with uWebSockets.js
- **Package Utilities** - Helper functions for optional dependency detection and management
- **Comprehensive Documentation** - New `UWEBSOCKETS_GUIDE.md` with setup and usage examples
- **Validation Scripts** - Added `validate-dist.mjs` and `validate-package.mjs` for release quality assurance
- **Jest Configuration** - Converted to ESM-compatible `jest.config.mjs`
- **Benchmark Scripts** - Added performance benchmarks for uWebSockets.js comparison

### Enhanced

- **All Core Modules** - Updated all imports to use ESM syntax
- **WebSocket System** - Enhanced WebSocket adapter interface to support multiple implementations
- **Configuration System** - Added `useUWebSockets` configuration option
- **Type Definitions** - Updated TypeScript types for ESM compatibility
- **Build System** - Optimized for ESM output with proper module resolution

### Fixed

- **Script Import Issues** - Resolved ESM import errors in release and validation scripts
- **Package Exports** - Updated package.json exports for proper ESM resolution
- **TypeScript Configuration** - Fixed module resolution for ESM compatibility

### Technical Improvements

- **Zero Breaking Changes for Users** - ESM migration is transparent for existing applications
- **Performance Benchmarks** - Documented 10x+ performance improvements with uWebSockets.js
- **Production Ready** - All new features fully tested and production-hardened
- **Optional Dependencies** - uWebSockets.js is optional, framework works without it

### Migration Guide

**No migration required!** This release maintains full backward compatibility.

**Optional uWebSockets.js Setup:**

```typescript
import { createApp } from '@morojs/moro';

const app = createApp({
  server: {
    useUWebSockets: true, // Enable high-performance mode
    port: 3000,
  },
});
```

**ESM Benefits:**

- Faster startup times
- Better tree-shaking in bundlers
- Native browser compatibility
- Improved type inference

## [1.5.17] - 2025-09-29

### Critical Fix

- **Auto-Discovery + Auth Middleware Compatibility**: Fixed critical issue where auto-discovery could bypass user middleware (like auth)
  - Module routes now properly respect the middleware chain order
  - Auth middleware is guaranteed to run before module route handlers
  - Comprehensive race condition protection and edge case handling

### Major Enhancement

- **Enhanced `initModules()` API**: Added powerful public API for explicit module loading control
  - **Synchronous interface**: `app.initModules()` - no `await` required
  - **Works with disabled auto-discovery**: Forces module loading even when `autoDiscover: false`
  - **Custom configuration support**: `app.initModules({ paths: ['./my-modules'] })`
  - **Identical behavior**: Uses same discovery and loading mechanisms as enabled auto-discovery
  - **Perfect timing**: Ensures modules load before server starts, maintaining middleware order

### Fixed

- **JWT Error Handling**: Enhanced JWT error detection and handling to provide elegant user-friendly messages
  - Improved error detection to catch JWT errors by message content in addition to error name
  - Added support for detecting "jwt expired", "invalid token", and "jwt malformed" error messages
  - Consistent error handling across main request handler and middleware execution paths
  - Prevents stack traces from being exposed to users for JWT-related authentication errors

### Enhanced

- **Error Response Consistency**: Ensured all JWT error handling paths provide clean, user-friendly error responses
- **Security**: Better separation of technical error details from user-facing error messages
- **HTTP Server Architecture**: Removed JWT-specific error handling from HTTP server layer - now properly handled in auth middleware

### Architectural Improvements

- **Separation of Concerns**: HTTP server now focuses purely on HTTP protocol concerns, not application-specific authentication
- **Cleaner Error Handling**: JWT errors are handled elegantly at the middleware level where they belong
- **Robust Module Loading**: Two-phase module mounting ensures middleware order is preserved
- **Race Condition Protection**: Auto-discovery initialization is idempotent and handles concurrent calls safely
- **Unified Module Loading**: All module loading paths now use identical discovery and loading mechanisms

## [1.5.16] - 2025-09-28

### Added

- **Native Node.js Glob Support**: Replaced `minimatch` dependency with native `fs.glob` functionality for better performance and reduced dependencies
- **Enhanced Configuration System**: Comprehensive environment variable support for all module configurations including auto-discovery
- **Improved Config Merging**: Enhanced `MoroOptions` to `AppConfig` merging with proper `autoDiscover` option handling

### Enhanced

- **Auto-Discovery Configuration**: Added support for configuring auto-discovery through `modules.autoDiscovery` as the primary method
- **Environment Variables**: Added complete environment variable support for cache, rate limiting, validation, and auto-discovery configurations
- **Legacy Compatibility**: Enhanced support for legacy `modulesPath` option with proper mapping to `autoDiscovery.paths`

### Fixed

- **Pattern Matching**: Fixed glob pattern matching with proper regex conversion and fallback support for older Node.js versions
- **MaxDepth Handling**: Fixed `maxDepth` configuration handling in native glob implementation
- **Configuration Documentation**: Updated documentation to clearly show nested `modules.autoDiscovery` as the primary configuration method

### Technical

- Removed `minimatch` from dependencies (zero external dependencies for pattern matching)
- Added fallback pattern matching for Node.js versions without native `fs.glob`
- Enhanced configuration validation and merging logic
- Improved cross-platform compatibility for file path handling

## [1.5.15] - 2025-09-28

### Added

- **MAJOR: Enhanced Module Auto-Discovery System** - Comprehensive overhaul of module auto-discovery with advanced configuration options
  - **Advanced Configuration**: Rich configuration options including paths, patterns, loading strategies, dependency resolution
  - **Loading Strategies**: Support for eager, lazy, and conditional loading with environment-based rules
  - **Dependency Resolution**: Automatic topological sorting for proper module load order
  - **File Watching**: Hot reloading support for development environments (opt-in)
  - **Error Handling**: Graceful degradation with configurable `failOnError` option
  - **Comprehensive Testing**: 45+ test cases covering unit, integration, and performance scenarios
  - **Backward Compatibility**: Maintains support for legacy `autoDiscover` and `modulesPath` options
  - **Resource Management**: Proper cleanup of file watchers to prevent hanging processes

### Fixed

- **File Watcher Cleanup**: Fixed npm test hanging by properly cleaning up file system watchers
- **TypeScript Errors**: Resolved all TypeScript compilation issues in auto-discovery system
- **Test Directory Pollution**: Fixed tests creating temporary files in main project directory
- **Package Lock Sync**: Updated package-lock.json for minimatch dependency to fix CI/CD compatibility

## [1.5.14] - 2025-09-28

### Added

- fix: Add direct JWT error handling in middleware execution

### Fixed

- **ENHANCED: Direct JWT Error Handling in Middleware Execution** - Added JWT error handling directly in executeMiddleware method
  - **Issue**: JWT errors were still being thrown from middleware execution even with main handler error catching
  - **Root Cause**: Middleware execution was rejecting JWT errors before they could be caught by main error handler
  - **Solution**: Added JWT error handling directly in both sync and async middleware execution paths
  - **Impact**: JWT errors are now caught and handled immediately at the middleware level
  - **Coverage**: Handles both synchronous and asynchronous middleware JWT errors

## [1.5.13] - 2025-09-28

### Fixed

- **CRITICAL: HTTP Server JWT Error Handling** - Fixed unhandled JWT errors in HTTP server middleware execution
  - **Issue**: `TokenExpiredError` and other JWT errors were crashing the server instead of returning proper HTTP responses
  - **Root Cause**: HTTP server's `executeMiddleware` method wasn't catching JWT-specific errors from user middleware
  - **Solution**: Added specific JWT error handling in `MoroHttpServer.handleRequest()` method
  - **Impact**: JWT errors now return proper 401 responses instead of crashing the server
  - **Error Types**: Handles `TokenExpiredError`, `JsonWebTokenError`, and `NotBeforeError` gracefully

## [1.5.12] - 2025-09-28

### Added

- **NEW: JWT Error Handling Utilities** - Added utilities to help users handle JWT errors gracefully in custom middleware
  - **safeVerifyJWT()**: Safely verify JWT tokens with proper error categorization
  - **extractJWTFromHeader()**: Extract JWT tokens from Authorization headers
  - **createAuthErrorResponse()**: Create standardized error responses for JWT failures
  - **Documentation**: Complete guide for migrating from raw jwt.verify() to safe error handling

### Fixed

- **RESOLVED: Custom Middleware JWT Crashes** - Users with custom auth middleware can now handle TokenExpiredError gracefully
  - **Issue**: Custom middleware using raw jwt.verify() caused server crashes on expired tokens
  - **Solution**: Provided utilities and documentation for proper JWT error handling
  - **Migration Guide**: Clear examples showing before/after patterns for safe JWT verification

## [1.5.11] - 2025-09-28

### Fixed

- **REMOVED: Mock JWT Implementation** - Replaced mock JWT with proper dependency checking
  - **Issue**: JWT verification was using mock implementation instead of real jsonwebtoken library
  - **Impact**: JWT tokens were not properly verified in production
  - **Fix**: Now requires `jsonwebtoken` package with graceful error handling
  - **Enhancement**: Proper secret hierarchy (JWT_SECRET env var → jwt.secret config → secret config)

## [1.5.10] - 2025-09-28

### Security Fixes

- **CRITICAL: Fixed Authentication Bypass Vulnerability** - Chainable route builder `.auth()` method now properly enforces authentication
  - **Issue**: Routes using `.auth({ roles: ['admin'] })` were completely unprotected due to stub implementation
  - **Impact**: Critical security vulnerability allowing unauthorized access to protected routes
  - **Fix**: Implemented complete authentication checking in `ExecutableRoute.executeAuth()` method
  - **Verification**: Routes with `.auth()` now return proper 401/403 responses when authentication fails

- **FIXED: JWT Token Expiration Error Handling** - Enhanced JWT error handling to prevent server crashes
  - **Issue**: Unhandled `TokenExpiredError` exceptions when JWT tokens expire
  - **Impact**: Server crashes and poor user experience with expired tokens
  - **Fix**: Added comprehensive JWT error handling for `TokenExpiredError`, `JsonWebTokenError`, and `NotBeforeError`
  - **Enhancement**: Graceful degradation to unauthenticated state instead of throwing exceptions

### Added

- **NEW: Complete Route-Level Authentication Enforcement** - Chainable routes now have identical security as module routes
  - Role-based access control: `.auth({ roles: ['admin'] })`
  - Permission-based access control: `.auth({ permissions: ['read:users'] })`
  - Optional authentication: `.auth({ optional: true })`
  - Comprehensive error responses with proper HTTP status codes (401, 403, 500)

- **NEW: Enhanced JWT Error Handling** - Production-ready JWT token validation with proper error categorization
  - Specific handling for expired tokens (`TokenExpiredError`)
  - Invalid token format detection (`JsonWebTokenError`)
  - Not-yet-active token handling (`NotBeforeError`)
  - Detailed debug logging for token validation issues
  - Production implementation examples with `jsonwebtoken` library

## [1.5.9] - 2025-09-26

### Added

- **NEW: Enhanced Module Middleware and Extensibility System** - Complete support for custom middleware configurations in module routes
- **NEW: Route Property Extensibility** - Module routes now support any additional properties through extensible object spreading
- **NEW: Authentication Framework Foundation** - Built-in support for authentication configurations in module routes
  - Role-based access control: `auth: { roles: ['admin', 'moderator'] }`
  - Permission-based access control: `auth: { permissions: ['read:users', 'write:data'] }`
  - Optional authentication: `auth: { optional: true }`
- **NEW: Comprehensive Authentication Checking** - Framework automatically enforces auth configurations with proper HTTP responses
- **NEW: TypeScript Interface Enhancement** - Full TypeScript support for authentication and custom middleware properties

### Enhanced

- **Module Route Definition System** - `defineModule` now preserves ALL route properties for maximum extensibility
- **Framework Request Pipeline** - Added authentication middleware checking before route handler execution
- **Error Response System** - Detailed authentication and authorization error messages with proper HTTP status codes
- **Type Safety** - Enhanced interfaces with index signatures for future middleware expansions

### Technical Improvements

- **Extensible Architecture** - Route configurations automatically support future middleware without code changes
- **Backward Compatibility** - 100% compatible with existing modules and route definitions
- **Performance Optimized** - Authentication checks run early in request pipeline for maximum efficiency
- **Developer Experience** - Clear error messages and proper TypeScript intellisense for auth configurations

### Breaking Changes

- **None** - This release maintains full backward compatibility

## [1.5.8] - 2025-09-26

### Fixed

- **CRITICAL**: Fix compression middleware ERR_HTTP_HEADERS_SENT errors by removing redundant res.writeHead() calls
- **SECURITY**: Add comprehensive header-sent checks across all middleware to prevent header conflicts
- Fix SSE middleware missing res.headersSent check before calling res.writeHead()
- Fix Node runtime adapter cookie/redirect methods lacking header-sent validation
- Fix cache middleware setting Cache-Control headers without checking if headers were already sent
- Fix range middleware method chaining causing potential header conflicts

### Added

- Enhanced cookie handling with security-aware error management
  - Automatic detection of critical cookies (session, auth, csrf)
  - Configurable `critical` and `throwOnLateSet` options for cookie security
  - Detailed logging with stack traces for debugging late cookie setting
- New header management utilities for public API
  - `res.hasHeader(name)` - Check if header exists
  - `res.setBulkHeaders(headers)` - Set multiple headers safely
  - `res.appendHeader(name, value)` - Append to existing headers
  - `res.canSetHeaders()` - Check if headers can still be set
  - `res.getResponseState()` - Get complete response state for debugging
- Enhanced TypeScript interfaces with proper intersection types to avoid conflicts

### Security

- Prevent silent cookie failures that could break authentication and CSRF protection
- Add comprehensive header timing validation across all response methods
- Improve error visibility for header-related issues that could cause security vulnerabilities

## [1.5.7] - 2025-09-19

### Added

- feat: Add configurable middleware options for body size, request tracking, and error boundary

## [1.5.6] - 2025-09-19

### Added

- feat: major configuration system refactor

## [1.5.5] - 2025-09-18

### Fixed

- fix: resolve logger color inconsistency and enhance cluster algorithm
- fix: make changelog generation dynamic based on actual commits

## [1.5.4] - 2025-09-18

### Added

- Major logger performance optimizations
- Object pooling for LogEntry objects
- Aggressive level checking with numeric comparisons
- String builder pattern for efficient concatenation
- Buffered output with micro-batching (1ms intervals)
- Fast path optimization for different complexity levels
- Improved timestamp caching (100ms vs 1000ms)
- Static pre-allocated strings for levels and ANSI codes
- Comprehensive pre-release script for GitHub workflow
- Named loggers for better context (MODULE*\*, SERVICE*\*, etc.)

### Changed

- Replaced all console.log statements with proper logger usage
- Fixed Jest open handle issues with proper cleanup
- Performance improvements: 55% faster simple logs, 107% faster complex logs

### Fixed

- Jest open handle issues preventing clean test exits
- Logger performance bottlenecks
- Inconsistent logging across the codebase

# Changelog

All notable changes to the MoroJS framework will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.3] - 2025-09-17

### Added

- Major logger performance optimizations
- Object pooling for LogEntry objects
- Aggressive level checking with numeric comparisons
- String builder pattern for efficient concatenation
- Buffered output with micro-batching (1ms intervals)
- Fast path optimization for different complexity levels
- Improved timestamp caching (100ms vs 1000ms)
- Static pre-allocated strings for levels and ANSI codes
- Comprehensive pre-release script for GitHub workflow
- Named loggers for better context (MODULE*\*, SERVICE*\*, etc.)

### Changed

- Replaced all console.log statements with proper logger usage
- Performance improvements: 55% faster simple logs, 107% faster complex logs

### Fixed

- Jest open handle issues preventing clean test exits
- Logger performance bottlenecks
- Inconsistent logging across the codebase

## [1.5.2] - 2025-09-16

### Fixed

- **CRITICAL: Fixed clustering configuration isolation issue** - Resolved shared configuration object problem where all app instances were modifying the same global config
- Each app instance now gets its own deep copy of the configuration
- Clustering configuration now works correctly with both createApp options and moro.config.js
- Environment variables (CLUSTERING_ENABLED, CLUSTER_WORKERS) work as expected
- Configuration precedence: createApp options > moro.config.js > environment variables > defaults

### Technical Details

- Fixed configuration isolation in `Moro` constructor and config loader
- Enhanced configuration merging to prevent shared object mutations
- Maintained backward compatibility with existing clustering configurations

## [1.5.1] - 2025-09-16

### Added

- **Memory leak fixes and ES2022 optimizations** - Fixed memory leak in HTTP server object pooling
- Upgraded TypeScript target to ES2022 for better performance
- Optimized garbage collection with modern JavaScript features
- Added Object.hasOwn() for safer property checks
- Used optional chaining for cleaner GC calls
- Improved buffer acquisition with findIndex()

### Performance Improvements

- Consistent performance across benchmark runs
- Better memory management with modern JavaScript features
- Optimized object pooling system

### Quality Assurance

- All 233 tests passing
- ESLint clean (0 errors)
- Prettier formatted
- Production ready

## [1.5.0] - 2025-01-16

### Added

#### Universal Validation System

- **NEW: Zero-dependency core framework** - Core framework now has zero dependencies
- **NEW: Universal validation interface** - Single ValidationSchema interface supporting multiple validation libraries
- **NEW: Optional peer dependencies** - All validation libraries (Zod, Joi, Yup, class-validator) are now optional
- **NEW: Dynamic validation loading** - Validation libraries loaded only when available
- **NEW: Universal error handling** - Consistent validation error format across all libraries
- **NEW: TypeScript-based configuration** - Pure TypeScript interfaces replace Zod schemas in core config

#### Enhanced Developer Experience

- **NEW: Complete validation library choice** - Users can choose any validation library or none at all
- **NEW: Backward compatibility** - All existing code works unchanged
- **NEW: Smaller bundle size** - Reduced framework size with optional dependencies
- **NEW: Faster startup** - Improved performance with zero core dependencies

### Changed

#### Configuration System

- **CHANGED: Core configuration** - Replaced Zod schemas with TypeScript interfaces
- **CHANGED: Environment variable handling** - Enhanced type coercion and validation
- **CHANGED: Validation middleware** - Updated to use universal ValidationSchema interface
- **CHANGED: WebSocket validation** - Universal validation across HTTP and WebSocket

#### Project Structure

- **CHANGED: Type organization** - Moved configuration types to proper types directory
- **CHANGED: Dependency management** - All validation libraries moved to peerDependencies

### Technical Improvements

- **IMPROVED: Bundle optimization** - Smaller production bundles
- **IMPROVED: Memory usage** - Reduced memory footprint
- **IMPROVED: Type safety** - Enhanced TypeScript integration
- **IMPROVED: Error handling** - Universal error normalization

### Breaking Changes

- **NONE** - This release maintains 100% backward compatibility

## [1.4.0] - 2024-12-15

### Added

#### Comprehensive Validation System

- **NEW: Multi-library validation adapter system** - Support for Zod, Joi, Yup, and class-validator with unified interface
- **NEW: Schema interface standardization** - Common validation interface across all supported validation libraries
- **NEW: Advanced validation adapters** - Custom validation function support with seamless integration
- **NEW: TypeScript validation configuration** - Enhanced TypeScript config loading and validation
- **NEW: Validation error normalization** - Consistent error handling across different validation libraries

#### WebSocket Adapter System

- **NEW: Socket.IO adapter** - Full Socket.IO integration with room management and event handling
- **NEW: Native WebSocket adapter** - High-performance native WebSocket support with connection pooling
- **NEW: WebSocket adapter interface** - Standardized interface for different WebSocket implementations
- **NEW: Connection management** - Advanced connection lifecycle management with cleanup and monitoring

#### Configuration System Enhancements

- **NEW: TypeScript configuration loader** - Advanced TypeScript config file loading with validation
- **NEW: Configuration file validation** - Schema-based validation for configuration files
- **NEW: Enhanced configuration types** - Better TypeScript support for configuration options

#### Documentation and OpenAPI

- **NEW: Schema-to-OpenAPI conversion** - Automatic OpenAPI schema generation from validation schemas
- **NEW: Enhanced OpenAPI generator** - Improved OpenAPI documentation generation with better schema support
- **NEW: Zod-to-OpenAPI enhancement** - Better Zod schema conversion to OpenAPI specifications

### Enhanced

- **Improved validation system architecture** - Better performance and extensibility
- **Enhanced WebSocket management** - More robust connection handling and error recovery
- **Better configuration merging** - Improved configuration precedence and validation
- **Enhanced test coverage** - New comprehensive tests for validation adapters and WebSocket functionality

### Fixed

- **Configuration loading edge cases** - Better error handling for malformed configuration files
- **WebSocket connection cleanup** - Proper resource cleanup on connection termination
- **Validation error handling** - More consistent error messages across validation libraries

## [1.3.0] - 2024-09-15

### Added

#### High-Performance HTTP Server

- **NEW: Enterprise-grade performance optimizations** - Object pooling, string interning, and buffer management for ultra-fast request handling
- **NEW: Advanced buffer pooling system** - Zero-allocation response handling with pre-allocated buffer pools
- **NEW: Request handler optimization** - Middleware execution caching and minimal object creation overhead
- **NEW: String interning for HTTP methods and headers** - Massive memory savings through common value caching
- **NEW: Pre-compiled response templates** - Ultra-fast error responses with zero-allocation buffers

#### Configuration and Performance System

- **NEW: Performance configuration API** - Fine-grained control over clustering, compression, and circuit breaker settings
- **NEW: HTTP server performance tuning** - Configurable keep-alive timeouts, headers timeout, and request timeout settings
- **NEW: Runtime-aware optimizations** - Performance settings that adapt based on the detected runtime environment
- **NEW: Minimal mode support** - Ultra-lightweight server mode for edge deployments with compression disabled

#### Enhanced Framework Architecture

- **NEW: Improved MoroCore initialization** - Better configuration passing and runtime-specific optimizations
- **NEW: Enhanced middleware system integration** - Improved hook manager integration with HTTP server performance
- **NEW: Event bus performance improvements** - Optimized enterprise event bus with better memory management
- **NEW: Container and dependency injection enhancements** - Faster service resolution and improved memory efficiency

#### Developer Experience Improvements

- **NEW: Flexible listen() method overloads** - Support for `listen()`, `listen(callback)`, `listen(port, callback)`, and `listen(port, host, callback)`
- **NEW: Enhanced logging configuration** - Better framework logger configuration from config files and options
- **NEW: Improved error handling** - More robust error responses with pre-compiled templates
- **NEW: Configuration reference documentation** - Comprehensive configuration guide for all performance settings

### Enhanced

#### Performance Optimizations

- **Improved HTTP server throughput** - Up to 50% performance improvement in high-load scenarios
- **Enhanced memory management** - Reduced garbage collection pressure through object pooling and buffer reuse
- **Optimized middleware execution** - Faster middleware chain processing with execution caching
- **Better request parsing** - Optimized parameter object creation and reuse

#### Configuration System

- **Enhanced performance configuration merging** - Better precedence handling for performance settings from config files and options
- **Improved configuration validation** - Better error handling for invalid performance configuration values
- **Enhanced documentation integration** - Performance settings now properly documented in configuration reference

#### Runtime Compatibility

- **Better edge runtime support** - Optimized performance settings for edge deployments
- **Enhanced Node.js optimizations** - Full performance feature set for Node.js runtime
- **Improved multi-runtime handling** - Runtime-specific performance optimizations

### Fixed

#### HTTP Server Issues

- **Fixed buffer pool memory leaks** - Proper buffer return and pool size management
- **Resolved middleware execution overhead** - Eliminated function creation in request handling loops
- **Fixed response template caching** - Proper pre-compiled response buffer management

#### Configuration Issues

- **Fixed performance configuration precedence** - Config file settings now properly merge with createApp options
- **Resolved logging configuration timing** - Framework logger configuration now applies correctly during initialization
- **Fixed configuration validation edge cases** - Better handling of invalid or missing performance configuration

### Technical Details

#### Performance Architecture

- **Buffer pooling system** - Pre-allocated buffers for common response sizes (64B to 16KB)
- **String interning optimization** - Common HTTP methods and headers cached for memory efficiency
- **Middleware execution caching** - Function-level caching to avoid repeated middleware compilation
- **Object pool management** - Reusable parameter objects and request state management

#### Configuration Enhancements

- **Performance configuration schema** - Full typing and validation for all performance settings
- **Runtime-aware defaults** - Different default performance settings based on detected runtime
- **Configuration precedence system** - Environment variables → Config file → createApp options

#### Backward Compatibility

- **No breaking changes** - All existing applications continue to work without modification
- **Optional performance features** - Performance optimizations are enabled by default but can be disabled
- **Graceful degradation** - Framework falls back to standard performance when optimizations are unavailable

### Migration Notes

**Automatic Performance Improvements** - No code changes required. Your existing applications will automatically benefit from the performance improvements.

**Optional Performance Tuning** - You can now fine-tune performance settings:

```javascript
// moro.config.js
module.exports = {
  performance: {
    clustering: {
      enabled: true,
      workers: 'auto',
    },
    compression: {
      enabled: true,
      threshold: 1024,
    },
    circuitBreaker: {
      enabled: true,
      timeout: 5000,
    },
  },
};
```

**Enhanced listen() Method** - New flexible overloads:

```javascript
// All these are now supported
app.listen(() => console.log('Started on configured port'));
app.listen(3000, () => console.log('Started on port 3000'));
app.listen(3000, 'localhost', () => console.log('Started on localhost:3000'));
```

---

## [1.2.1] - 2025-09-11

### Fixed

#### Configuration System

- **CRITICAL: Fixed logger configuration from config files not being applied** - Configuration file logging settings (like `logging.level: 'warn'`) now properly override the global logger
- **Fixed child logger level inheritance** - Framework loggers created with `createFrameworkLogger()` now correctly inherit level changes from the parent logger
- **Fixed configuration timing issue** - Logger configuration from config files is now applied after the configuration system initializes, ensuring proper precedence
- **Improved configuration application flow** - Added proper sequencing: Environment variables → Config file → createApp options (with correct precedence)

#### Logger System

- **Enhanced child logger architecture** - Child loggers now maintain a reference to their parent for proper level inheritance
- **Fixed log level checking** - Child loggers now respect the parent logger's level when filtering log messages
- **Improved configuration validation** - Better error handling and validation for invalid log levels and configuration options

### Technical Details

- Fixed initialization sequence in `Moro` constructor to apply config file logging settings after config loading
- Enhanced `MoroLogger.child()` method to maintain parent reference for level inheritance
- Updated log level checking logic to use parent level for child loggers
- Maintained backward compatibility with existing logger API

### Migration Notes

- **No breaking changes** - This is a pure bug fix release
- Existing applications using config files for logging will now work as expected
- No code changes required for existing applications

---

## [1.2.0] - 2025-09-11

### Added

#### Enterprise Authentication System

- **NEW: Complete Auth.js integration** - Full-featured authentication middleware with OAuth, JWT, and session support
- **Multiple OAuth providers** - GitHub, Google, Discord, Microsoft, LinkedIn with easy configuration
- **Enterprise SSO providers** - Okta, Auth0, AWS Cognito for enterprise deployment
- **Role-Based Access Control (RBAC)** - Fine-grained permissions and role-based route protection
- **Native Auth.js adapter** - Custom `@auth/morojs` adapter with zero external dependencies, ready for Auth.js contribution

#### Authentication Middleware and Helpers

- **NEW: `auth()` middleware** - Complete Auth.js middleware with provider configuration and security features
- **NEW: `requireAuth()` middleware** - Route protection with role and permission-based access control
- **NEW: `requireRole()` and `requireAdmin()` helpers** - Simplified role-based route protection
- **NEW: `authUtils` utilities** - Manual authentication checks, user data access, and session management
- **NEW: `authResponses` helpers** - Standardized authentication response patterns
- **NEW: Extended provider factories** - `extendedProviders` and `enterpriseProviders` with advanced configurations

#### Security and Production Features

- **Session management** - JWT and database session strategies with configurable security settings
- **CSRF protection** - Built-in Cross-Site Request Forgery protection
- **Security audit logging** - Track authentication events for compliance and monitoring
- **Custom callbacks and events** - Extensible authentication flow with business logic integration
- **Production security** - Secure cookies, host trust, and environment-based configuration

#### Native Auth.js Adapter Architecture

- **Request/response transformers** - Seamless conversion between MoroJS and Auth.js Web API formats
- **Hooks system integration** - Native integration with MoroJS middleware and hooks architecture
- **Zero dependency design** - No reliance on Express or other framework adapters
- **Performance optimized** - Built specifically for MoroJS request/response patterns

### Enhanced

#### Middleware System

- **Improved MiddlewareManager** - Better middleware installation and execution with hooks integration
- **Enhanced HookManager** - Proper integration with HTTP request pipeline for reliable middleware execution
- **Response enhancement** - Robust error handling with defensive fallbacks for HTTP response methods

#### Documentation

- **NEW: Authentication Guide** - Complete guide covering Auth.js integration, RBAC, and security best practices
- **NEW: Native Auth Adapter documentation** - Comprehensive guide for the custom Auth.js adapter
- **Enhanced README** - Added authentication as a core feature with examples and benefits
- **Updated API documentation** - Complete authentication middleware and helper function documentation

#### Examples and Testing

- **Working authentication examples** - Multiple complete examples demonstrating different authentication patterns
- **Advanced enterprise example** - RBAC, audit logging, and multi-provider authentication patterns
- **Native adapter example** - Custom adapter usage with Auth.js callbacks and events
- **Comprehensive test coverage** - 200+ tests covering authentication middleware and integration patterns

### Fixed

#### HTTP Response Handling

- **Resolved "res.status is not a function" errors** - Enhanced error handling with proper response object validation
- **Improved response enhancement** - Defensive programming for HTTP response method availability
- **Better error recovery** - Graceful fallbacks when response objects are not fully enhanced

#### Middleware Integration

- **Fixed middleware installation** - Proper detection and installation of MiddlewareInterface objects
- **Resolved hooks execution** - Correct integration of HookManager with HTTP request pipeline
- **Session dependency resolution** - Auth middleware now self-contained without external session dependencies

### Technical Details

#### Architecture Improvements

- **Native Auth.js integration** - Direct Auth.js core integration without Express dependencies
- **Middleware composition** - Helper functions for proper middleware chaining in route handlers
- **Type safety enhancements** - Full TypeScript support for authentication types and middleware
- **Production error handling** - Robust error handling patterns for enterprise deployment

#### Performance Optimizations

- **Efficient request processing** - Optimized auth object injection and session management
- **Memory usage optimization** - Reduced overhead for authentication operations
- **Error handling performance** - Fast-path error responses with minimal overhead

## [1.1.0] - 2025-09-10

### Added

#### Configuration File Support

- **NEW: `moro.config.js` and `moro.config.ts` support** - Load configuration from dedicated config files for better developer experience
- **Automatic configuration discovery** - Place config files in project root for zero-setup configuration
- **Environment variable override** - Config files provide defaults while environment variables take precedence
- **TypeScript configuration support** - Full type safety and IDE autocompletion for config files
- **Backward compatibility** - Existing projects work unchanged without any migration needed

#### Enhanced Module Configuration

- **NEW: `createModuleConfig()` function** - Create module-specific configuration with environment override support
- **Improved type coercion** - Automatic conversion of environment variable strings to appropriate types (numbers, booleans, JSON)
- **Better integration** - Module configs now properly merge with global application configuration
- **Environment prefix support** - Use prefixed environment variables for module-specific settings

#### Comprehensive Documentation

- **Complete configuration guide** - Updated API documentation with extensive configuration examples
- **Getting Started configuration section** - Step-by-step setup guide for new projects
- **Configuration examples document** - Real-world examples for development, staging, and production environments
- **TypeScript configuration examples** - Full typing and validation patterns
- **Best practices guide** - Security, performance, and maintainability recommendations

#### Enhanced Testing

- **Comprehensive test coverage** - Full test suite for configuration file loading and module configuration
- **Integration tests** - End-to-end testing of configuration priority and merging
- **Test isolation improvements** - Better test cleanup and state management

### Changed

#### Configuration Loading Priority

Configuration is now loaded in the following priority order:

1. **Environment Variables** (highest priority)
2. **Configuration File** (`moro.config.js` or `moro.config.ts`)
3. **Schema Defaults** (lowest priority)

#### Internal Improvements

- **Synchronous configuration loading** - Improved startup performance and reliability
- **Better error handling** - Graceful fallback when config files have errors
- **Enhanced logging** - Detailed configuration loading information for debugging

### Technical Details

#### Configuration File Examples

**Basic Configuration:**

```javascript
// moro.config.js
module.exports = {
  server: {
    port: 3000,
    host: 'localhost',
    environment: 'development',
  },
  database: {
    type: 'postgresql',
    host: 'localhost',
    port: 5432,
    username: 'myapp',
    password: 'development-password',
    database: 'myapp_dev',
  },
  security: {
    cors: {
      enabled: true,
      origin: ['http://localhost:3000'],
    },
  },
};
```

**TypeScript Configuration:**

```typescript
// moro.config.ts
import type { AppConfig } from '@morojs/moro';

const config: Partial<AppConfig> = {
  server: {
    port: 3000,
    environment: 'development',
  },
  // ... other configuration
};

export default config;
```

**Module Configuration:**

```typescript
import { createModuleConfig, z } from '@morojs/moro';

const emailConfig = createModuleConfig(
  z.object({
    apiKey: z.string(),
    timeout: z.number().default(5000),
  }),
  { timeout: 3000 },
  'EMAIL_' // Environment prefix
);
```

### Migration Guide

**No migration required!** This release is fully backward compatible. Existing projects will continue to work exactly as before.

**Optional upgrade path:**

1. Create a `moro.config.js` file in your project root
2. Move your environment-based configuration to the config file
3. Keep sensitive data (passwords, API keys) in environment variables
4. Enjoy improved developer experience with IDE autocompletion

### Breaking Changes

**None** - This release maintains full backward compatibility.

---

## [1.0.3] - Previous Release

### Features

- Core framework functionality
- Intelligent routing system
- Automatic middleware ordering
- Type-safe validation with Zod
- Multi-runtime support (Node.js, Edge, Lambda, Workers)
- WebSocket support
- Database integration
- Performance optimizations
- Comprehensive testing framework

---

## Support

- **Documentation**: [docs/](./docs/)
- **Examples**: [GitHub Examples Repository](https://github.com/Moro-JS/examples)
- **Issues**: [GitHub Issues](https://github.com/Moro-JS/moro/issues)
- **Community**: [Discord Community](https://morojs.com/discord)
