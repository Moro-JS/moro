import type { Server } from 'http';
import crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { requireBuiltin } from './utilities/builtin.js';
import { MoroHttpServer, HttpRequest, HttpResponse } from './http/index.js';
import { MoroEngineServer } from './http/moro-engine-server.js';
import { MoroHttp2Server, Http2ServerOptions } from './http/http2-server.js';
import { Router } from './routing/router.js';
import { hasExtendedSyntax } from './routing/path-matcher.js';
import {
  isStrictMiddlewareEnabled,
  strictMiddlewareList,
  strictNamedMiddleware,
} from './routing/strict-middleware.js';
import {
  UnifiedRouter,
  runAuthValidator,
  warnUncalledGuards,
  warnUnsupportedAuthKeys,
} from './routing/unified-router.js';
import { normalizeAuthList } from './middleware/built-in/auth/helpers.js';
import { Container, buildModuleBasePath } from './utilities/index.js';
import { ModuleLoader } from './modules/index.js';
import { WebSocketManager } from './networking/websocket-manager.js';
import { CircuitBreaker } from './utilities/circuit-breaker.js';
import {
  isPackageAvailable,
  loadNativeEngine,
  getNativeEngineLoadErrors,
  getEngineTlsInfo,
  getNativeEngineTlsNote,
  setNativeEngineTlsLibrary,
  engineBinaryNote,
  NativeEngineLoadResult,
  type EngineTlsInfo,
} from './utilities/package-utils.js';
import { parseSizeToBytes, type HttpRuntimeLimits } from './http/utils/size.js';
import {
  engineUnappliedSSLKeys,
  normalizeSSLConfig,
  sslForEngine,
  sslForNode,
  sslIsComplete,
  TLS_POLICY_KEYS,
  type NormalizedSSLConfig,
  type SSLConfigInput,
} from './http/utils/ssl-config.js';
import type { EngineStats } from './http/utils/engine-stats.js';
import {
  AsyncContext,
  callInKeptContext,
  contextAfterWaiting,
  decidesContext,
  handedOver,
  handOver,
  heldHere,
  inContext,
  inSameContext,
  keptContext,
  keptSince,
  leaveContext,
  sentHere,
} from './http/utils/async-context.js';
import { clientAddress, compileTrustProxy } from './http/utils/trust-proxy.js';
import {
  helmetOptionsFromConfig,
  installConfiguredMiddleware,
  type ConfiguredMiddleware,
} from './config/configured-middleware.js';
import type { MiddlewareManager } from './middleware/index.js';
import { MoroEventBus } from './events/index.js';
import { createFrameworkLogger, logger as globalLogger } from './logger/index.js';
import { ModuleConfig, InternalRouteDefinition } from '../types/module.js';
import { MoroOptions as CoreMoroOptions } from '../types/core.js';
import type { Http3Config } from '../types/config.js';
import {
  WebSocketAdapter,
  WebSocketAdapterOptions,
  mergeWebSocketConfig,
  wantsWebSocketCompression,
} from './networking/websocket-adapter.js';
import { cors, helmet, compression, MIDDLEWARE_FACTORY } from './middleware/built-in/index.js';
import { answered, answeredForError, answeredForGood } from './http/utils/answered.js';
import {
  atNextOf,
  failureOf,
  isPromise,
  nextOf,
  settledLater,
  Step,
} from './http/utils/middleware-dispatch.js';

// A client-supplied x-request-id is echoed into error bodies and log lines, so
// it is taken only when it looks like an id: 1-128 characters from the set
// that UUIDs, ULIDs, nanoid/base64 ids and trace ids are written in. Anything
// else gets a generated id, the same as a request without the header.
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:+/=-]{1,128}$/;

// An error that says the request was at fault: it carries a 4xx `status` or
// `statusCode`. A module route's circuit breaker does not count these.
function isClientError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const status =
    (error as { status?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Which HTTP server actually booted, and why, when the native engine was
 * bypassed. Exposed via getServerKind() / app.engine for logs, tests and
 * benchmarks that need to assert the transport in use.
 */
export interface ServerKind {
  server: 'engine' | 'node' | 'http2';
  /** Package backing the native engine ('@morojs/engine') */
  enginePackage?: string;
  engineVersion?: string | undefined;
  /**
   * The native binary the engine was told to load through the
   * `MORO_ENGINE_BINARY` environment variable, when that override is in force
   */
  engineBinary?: string;
  /** Present when the native engine was requested but the Node server booted */
  fallbackReason?: string | undefined;
  /** Protocols the booted server can speak (observability for app.engine). */
  protocols?: Array<'http/1.1' | 'h2' | 'h3'>;
  /** With TLS on the native engine: the library terminating it
   *  (@morojs/engine 1.1.20+; see server.ssl.library). */
  tls?: EngineTlsInfo;
}

// Flattened, size-resolved server limits built once and passed to whichever
// server boots (shared shape lives in http/utils/size.ts). Required fields
// here (maxBodySize/maxUploadSize/maxConnections/timeouts/multipart) are
// always populated by buildRuntimeLimits().
type RuntimeLimits = HttpRuntimeLimits &
  Required<
    Pick<
      HttpRuntimeLimits,
      'maxBodySize' | 'maxUploadSize' | 'maxConnections' | 'timeouts' | 'multipart'
    >
  >;

// Internal result of resolveEngineMode()
type EngineChoice =
  | {
      kind: 'engine';
      engine: NativeEngineLoadResult;
      requested: 'moro';
      /** Serve HTTP/2 natively via the engine's ALPN (engine caps.http2). */
      h2?: boolean;
    }
  | { kind: 'http2' }
  // explicitEngine: the user explicitly chose a native engine that could not
  // be honored (drives warn-level vs info-level fallback logging).
  | { kind: 'node'; fallbackReason?: string; explicitEngine?: boolean };

// Extended MoroOptions that includes both core options and framework-specific options
export interface MoroOptions extends CoreMoroOptions {
  http2?: boolean | Http2ServerOptions;
  https?: {
    key: string | Buffer;
    cert: string | Buffer;
    ca?: string | Buffer;
  };
  websocket?:
    | {
        enabled?: boolean;
        adapter?: WebSocketAdapter;
        compression?: boolean;
        customIdGenerator?: () => string;
        options?: WebSocketAdapterOptions;
      }
    | false;
  config?: any; // Full configuration object
}

export class Moro extends EventEmitter {
  private httpServer: MoroHttpServer | MoroEngineServer | MoroHttp2Server;
  private server: Server | any; // HTTP/2 server type or the engine's handle
  private websocketAdapter?: WebSocketAdapter | undefined;
  private container: Container;
  private moduleLoader: ModuleLoader;
  private websocketManager?: WebSocketManager;
  private circuitBreakers = new Map<string, CircuitBreaker>();
  private rateLimiters = new Map<string, Map<string, { count: number; resetTime: number }>>();
  // Enterprise-grade event system
  private eventBus: MoroEventBus;
  // Framework logger
  private logger: any;
  private options: MoroOptions;
  private config: any;
  // True when the native engine (@morojs/engine) backs this app
  private usingEngine = false;
  private usingHttp2 = false;
  // Which server actually booted
  private engineInfo: ServerKind = { server: 'node' };
  /** The normalized server.ssl in effect (updated by reloadTLS) */
  private sslConfig: NormalizedSSLConfig | null = null;
  private tlsWatchers: fs.FSWatcher[] = [];
  private tlsWatchTimer: NodeJS.Timeout | undefined;
  /** Hash of the last key/cert/CA bytes loaded from disk (skips no-op reloads) */
  private tlsMaterialHash: string | undefined;
  // WebSocket initialization promise to handle async adapter detection
  private websocketSetupPromise: Promise<void> | null = null;
  /** The built-ins installed from configuration sections, once the app set them up */
  private configuredMiddleware: ConfiguredMiddleware | undefined;
  /** The app's router: module routes, their rate limits and their cache live on it */
  private router: UnifiedRouter;

  /**
   * @param router The router of the app this core belongs to. The app passes
   *   its own; left out, it is the current app's (UnifiedRouter.getInstance()).
   */
  constructor(options: MoroOptions = {}, router?: UnifiedRouter) {
    super();
    this.options = options;
    this.config = options.config || {};
    this.router = router ?? UnifiedRouter.getInstance();

    // Configure global logger based on options
    if (options.logger !== undefined) {
      if (options.logger === false) {
        // Disable logging by setting level to fatal (highest level)
        globalLogger.setLevel('fatal');
      } else if (typeof options.logger === 'object') {
        // Configure logger with provided options
        if (options.logger.level) {
          globalLogger.setLevel(options.logger.level);
        }
        // Additional logger options can be configured here in the future
        // For now, we focus on the level setting which is the most common need
      }
    }

    // Initialize framework logger after global configuration
    this.logger = createFrameworkLogger('Core');

    // Resolve which HTTP server backs this app: the native engine
    // (@morojs/engine), Node's http server, or the http2 server. The engine
    // module is loaded SYNCHRONOUSLY here, so a load failure (package missing,
    // or no prebuilt binary for this Node ABI) is known before a server is
    // constructed and the Node.js server can take its place.
    // One normalized SSL config + one flattened limits object, built here and
    // projected per-runtime, so a single server.ssl / server.limits flows
    // everywhere regardless of which server boots.
    const ssl = normalizeSSLConfig(this.config.server?.ssl, options.https as any, this.logger);
    this.sslConfig = ssl;

    // The engine ships a binary with BoringSSL inside and one on Node's
    // OpenSSL, and which is loaded is decided when it is loaded. So
    // server.ssl.library, and the TLS configuration about to be served, reach
    // the loader before the engine is resolved: with no library named it
    // checks that BoringSSL takes this configuration and loads the OpenSSL
    // binary otherwise.
    setNativeEngineTlsLibrary(
      this.config.server?.ssl?.library,
      ssl && sslIsComplete(ssl) ? sslForEngine(ssl) : undefined
    );
    const engineChoice = this.resolveEngineMode(options);
    const http3 = this.resolveHttp3(engineChoice, ssl);
    const rt = this.buildRuntimeLimits();
    // The WebSocket settings, when WebSockets are enabled in config OR
    // options. Read here as well as for setupWebSockets() below: the engine
    // takes websocket.compression when its server is created.
    const wsConfig =
      this.config.websocket.enabled || (options.websocket && typeof options.websocket === 'object')
        ? mergeWebSocketConfig(this.config.websocket, options.websocket)
        : undefined;

    if (engineChoice.kind === 'engine') {
      try {
        const caps = engineChoice.engine.capabilities;
        this.httpServer = new MoroEngineServer({
          // Project to the engine's own option names (key_file_name / key,
          // ...). The normalized shape's keyFile/certFile mean nothing to
          // serve(), which would throw and silently fall back to Node https.
          ...(ssl ? { ssl: sslForEngine(ssl) } : {}),
          limits: rt,
          maxBodySize: rt.maxBodySize,
          maxUploadSize: rt.maxUploadSize,
          engineModule: engineChoice.engine.module,
          // Cluster workers each bind the port; SO_REUSEPORT lets the kernel
          // balance accepts across them (Windows is gated to Node earlier).
          reusePort: this.config.performance?.clustering?.enabled === true,
          lendBodies: this.config.server?.lendBodies === true,
          wsCompression: wantsWebSocketCompression(wsConfig),
          ...(caps ? { capabilities: caps } : {}),
          ...(engineChoice.h2 ? { http2Settings: this.resolveH2Settings(options) } : {}),
          ...(http3 ? { http3 } : {}),
        });
        this.server = (this.httpServer as MoroEngineServer).getServer();
        this.usingEngine = true;
        // Read after the server exists: creating it is the last point at which
        // the engine may still have settled on its other TLS library.
        const engineTls = ssl ? getEngineTlsInfo(engineChoice.engine.module) : undefined;
        this.engineInfo = {
          server: 'engine',
          enginePackage: engineChoice.engine.source,
          engineVersion: engineChoice.engine.version,
          ...(engineChoice.engine.binaryOverride
            ? { engineBinary: engineChoice.engine.binaryOverride }
            : {}),
          protocols: [
            ...(http3 ? (['h3'] as const) : []),
            ...(engineChoice.h2 && caps?.http2 ? (['h2'] as const) : []),
            'http/1.1',
          ],
          ...(engineTls ? { tls: engineTls } : {}),
        };
        if (ssl) {
          // A choice that could not be honoured, or a BoringSSL binary that
          // would not load, changes which library terminates TLS: say so once.
          const note = getNativeEngineTlsNote();
          if (note) this.logger.warn(note, 'TLS');
          if (engineTls?.fallbackReason) {
            this.logger.warn(
              `TLS is served by Node's OpenSSL instead of the engine's bundled BoringSSL: ${engineTls.fallbackReason}`,
              'TLS'
            );
          }
          // Policy keys the engine does not apply are named, once, so a
          // policy that is configured and absent is never silent.
          const unapplied = engineUnappliedSSLKeys(ssl, {
            tlsPolicy: caps?.tlsPolicy === true,
            tlsCrl: caps?.tlsCrl === true,
          });
          if (unapplied.length > 0) {
            this.logger.warn(
              `server.ssl.${unapplied.join(', server.ssl.')} ${unapplied.length > 1 ? 'are' : 'is'} ` +
                `NOT applied by the native engine: its TLS listener runs without ` +
                `${unapplied.length > 1 ? 'them' : 'it'}. The Node.js server applies every ` +
                `server.ssl key (server.engine: 'node').`,
              'TLS'
            );
          }
        }
        this.logger.info(
          `HTTP engine: ${engineChoice.engine.source}` +
            (engineChoice.engine.version ? ` v${engineChoice.engine.version}` : '') +
            ` (native, Node ABI ${process.versions.modules})` +
            engineBinaryNote(engineChoice.engine.binaryOverride),
          'ServerInit'
        );
      } catch (error) {
        // Construction failed after a successful module load - unexpected, but
        // never boot nothing: fall back to the Node.js http server.
        const reason = error instanceof Error ? error.message : String(error);
        // With TLS configured this is almost always a certificate/key problem,
        // and a deployment tuned for the engine would otherwise run on a
        // different server behind a warning buried among INFO lines.
        this.logger[ssl ? 'error' : 'warn'](
          `Native engine (${engineChoice.requested}) failed to initialize, falling back to Node.js http.Server. Error: ${reason}`,
          'ServerInit'
        );
        this.usingEngine = false;
        this.engineInfo = { server: 'node', fallbackReason: reason };
        this.httpServer = new MoroHttpServer({
          limits: rt,
          maxBodySize: rt.maxBodySize,
          maxUploadSize: rt.maxUploadSize,
          ...(ssl && sslIsComplete(ssl) ? { ssl: sslForNode(ssl) } : {}),
        });
        this.server = (this.httpServer as MoroHttpServer).getServer();
      }
    } else if (engineChoice.kind === 'http2') {
      // Use HTTP/2 with proper adapter
      const http2Options: Http2ServerOptions = this.resolveH2Settings(options);

      // SSL now flows from the unified config (either shape) as well as the
      // legacy options.https, via the normalizer: the certificate material
      // and every policy option (client certificates, version bounds, cipher
      // policy), exactly as the HTTPS server gets them.
      if (ssl) {
        Object.assign(http2Options, sslForNode(ssl));
      }

      this.httpServer = new MoroHttp2Server({
        ...http2Options,
        limits: rt,
        maxBodySize: rt.maxBodySize,
        maxUploadSize: rt.maxUploadSize,
      });
      this.server = (this.httpServer as MoroHttp2Server).getServer();
      this.usingHttp2 = true;
      // This server only handles HTTP/2 streams: a cleartext listener takes
      // prior-knowledge h2 and answers an HTTP/1.1 request with HTTP/2 frames,
      // and on TLS an HTTP/1.1 client is never answered. Report what it speaks.
      this.engineInfo = { server: 'http2', protocols: ['h2'] };
      this.logger.info('HTTP/2 server created with native adapter', 'ServerInit');
    } else {
      // Use standard HTTP/1.1 (Node), now with optional in-process HTTPS.
      this.httpServer = new MoroHttpServer({
        limits: rt,
        maxBodySize: rt.maxBodySize,
        maxUploadSize: rt.maxUploadSize,
        ...(ssl && sslIsComplete(ssl) ? { ssl: sslForNode(ssl) } : {}),
      });
      this.server = (this.httpServer as MoroHttpServer).getServer();
      this.engineInfo = { server: 'node', fallbackReason: engineChoice.fallbackReason };
      if (engineChoice.fallbackReason) {
        // The default engine simply not being installed is expected (it is an
        // optional dependency) - only an EXPLICIT engine choice that cannot be
        // honored deserves warn-level noise on every boot.
        // Worded for both cases: the engine could not be loaded, or the app
        // chose something (an adapter, a platform) that needs the Node server
        const message = `Using the Node.js http server instead of the native engine: ${engineChoice.fallbackReason}`;
        if (engineChoice.explicitEngine) {
          this.logger.warn(message, 'ServerInit');
        } else {
          this.logger.info(message, 'ServerInit');
        }
      }
    }

    this.container = new Container();
    this.moduleLoader = new ModuleLoader(this.container);

    // Setup WebSocket adapter if enabled in config OR options
    if (wsConfig) {
      // Store the promise so we can await it before using websockets
      this.websocketSetupPromise = this.setupWebSockets(wsConfig);
    }

    // Initialize enterprise event bus
    this.eventBus = new MoroEventBus({
      maxListeners: 200,
      enableMetrics: true,
      isolation: 'module',
    });

    // Register event bus in DI container as factory
    this.container.register('eventBus', () => this.eventBus);

    this.setupCore();
  }

  // Middleware support
  use(middleware: any): this {
    this.httpServer.use(middleware);
    return this;
  }

  /**
   * Install the built-ins the configuration enables as request hooks
   * (security.rateLimit.global, security.csp, modules.session,
   * security.csrf), on the app's middleware manager. Called once by the app
   * when its hook system exists; see config/configured-middleware.ts.
   */
  installConfiguredMiddleware(manager: MiddlewareManager): ConfiguredMiddleware {
    this.configuredMiddleware = installConfiguredMiddleware(this.config, manager);
    return this.configuredMiddleware;
  }

  private setupCore() {
    // The store behind route caching takes its size and the lifetime of a
    // route that names none from modules.cache. Nothing is cached because of
    // that section: only a route that declares caching is.
    const routeCache = this.config.modules?.cache;
    this.router.configureCache({
      maxEntries: routeCache?.maxSize,
      defaultTtl: routeCache?.defaultTtl,
    });

    // The server knows its app's router, so that code which runs inside a
    // request (a rate limiter naming the matched route, a validation error
    // looking for the app's handler) reaches this app's router through the
    // request instead of asking which app is current.
    this.httpServer.router = this.router;

    // PERFORMANCE FIX: Only apply middleware if enabled in config OR options

    // Security - check config enabled property OR options.security.*.enabled === true
    if (this.config.security.helmet.enabled || this.options.security?.helmet?.enabled === true) {
      // security.helmet's own keys choose the headers; with security.csp
      // enabled the Content-Security-Policy header is that section's.
      this.httpServer.use(
        helmet(
          helmetOptionsFromConfig(
            this.config.security.helmet,
            this.config.security.csp?.enabled === true
          )
        )
      );
    }

    if (this.config.security.cors.enabled || this.options.security?.cors?.enabled === true) {
      // The merged configuration (file, environment, options) is what applies.
      // An object given as the `cors` shorthand is laid over it so keys the
      // configuration does not carry still reach the middleware.
      const corsOptions =
        typeof this.options.cors === 'object' && this.options.cors !== null
          ? { ...(this.config.security.cors ?? {}), ...this.options.cors }
          : (this.config.security.cors ?? {});
      this.httpServer.use(cors(corsOptions));
    }

    // Performance middleware - check config enabled property OR options.performance.*.enabled === true
    if (
      this.config.performance.compression.enabled ||
      this.options.performance?.compression?.enabled === true
    ) {
      const compressionOptions =
        typeof this.options.compression === 'object' && this.options.compression !== null
          ? { ...(this.config.performance.compression ?? {}), ...this.options.compression }
          : (this.config.performance.compression ?? {});
      this.httpServer.use(compression(compressionOptions));
    }

    // Body size limits are enforced inside the HTTP server's parseBody
    // (configured via maxBodySize/maxUploadSize above), which responds 413.
    // No per-request middleware needed - keeps the default chain empty.

    // Configure request tracking (ID generation) in HTTP server
    if (this.httpServer.setRequestTracking) {
      this.httpServer.setRequestTracking(this.config.server.requestTracking.enabled);
    }

    // server.trustProxy, compiled once. Absent, the servers derive req.ip,
    // req.ips, req.protocol and req.hostname as they did before the setting
    // existed; nothing is read per request for it either way.
    const proxyTrust = compileTrustProxy(this.config.server?.trustProxy);
    if (proxyTrust !== undefined) {
      this.httpServer.setTrustProxy(proxyTrust);
    }

    // Request logging middleware - separate from request tracking (ID generation)
    if (this.config.server.requestLogging.enabled) {
      this.httpServer.use(this.requestLoggingMiddleware());
    }

    // Error boundary: handled by the HTTP server's top-level catch in
    // handleRequest (which invokes the registered errorHandler / default 500).
    // The old errorBoundaryMiddleware wrapped a callback-style next() in
    // try/catch, which can never observe downstream errors - it cost a promise
    // per request and caught nothing, so it is no longer installed.
  }

  /**
   * Setup WebSocket adapter and manager
   */
  private async setupWebSockets(wsConfig: any): Promise<void> {
    try {
      // The Moro-shaped @morojs/engine has native RFC 6455 WebSocket support:
      // upgrades share the HTTP listen socket, driven by the engine's C++ WS
      // path via the EngineWebSocketAdapter.
      if (this.usingEngine) {
        const { EngineWebSocketAdapter } = await import('./networking/adapters/engine-adapter.js');
        this.websocketAdapter = new EngineWebSocketAdapter();
        await this.websocketAdapter.initialize(this.httpServer, wsConfig.options);
        this.websocketManager = new WebSocketManager(this.websocketAdapter, this.container);
        if (wantsWebSocketCompression(wsConfig)) this.websocketAdapter.setCompression(true);
        if (wsConfig.customIdGenerator)
          this.websocketAdapter.setCustomIdGenerator(wsConfig.customIdGenerator);
        this.logger.info(
          'Engine WebSocket adapter initialized (integrated with @morojs/engine)',
          'WebSocketSetup'
        );
        return;
      }

      // Use provided adapter or try to auto-detect
      if (wsConfig.adapter && typeof wsConfig.adapter === 'object') {
        this.websocketAdapter = wsConfig.adapter;
      } else {
        this.websocketAdapter = (await this.detectWebSocketAdapter()) || undefined;
      }

      // websocket.compression reaches an adapter among its options, where it
      // is read while the adapter creates its server: neither Socket.IO nor
      // `ws` can be given permessage-deflate afterwards.
      const compression = wantsWebSocketCompression(wsConfig);
      if (this.websocketAdapter) {
        await this.websocketAdapter.initialize(
          this.server,
          compression ? { ...wsConfig.options, compression: true } : wsConfig.options
        );

        this.logger.info(
          `WebSocket adapter initialized: ${this.websocketAdapter.getAdapterName()}`,
          'WebSocketSetup'
        );
      }

      // Configure adapter features (if adapter was created)
      if (this.websocketAdapter) {
        this.websocketManager = new WebSocketManager(this.websocketAdapter, this.container);

        if (compression) {
          this.websocketAdapter.setCompression(true);
        }
        if (wsConfig.customIdGenerator) {
          this.websocketAdapter.setCustomIdGenerator(wsConfig.customIdGenerator);
        }
        // server.trustProxy decides the address a connection reports
        // (socket.ip), as it decides req.ip. (The engine adapter reads the
        // setting from its server.)
        const proxyTrust = this.httpServer.proxyTrust;
        if (proxyTrust !== undefined && this.websocketAdapter.setClientAddressResolver) {
          this.websocketAdapter.setClientAddressResolver((peer, forwardedFor) =>
            clientAddress(peer, forwardedFor, proxyTrust)
          );
        }
      }
    } catch (error) {
      this.logger.warn(
        'WebSocket setup failed, continuing without WebSocket support',
        'WebSocketSetup',
        { error: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  /**
   * Auto-detect available WebSocket adapter
   * Tests if the library is actually installed by checking require.resolve
   */
  private async detectWebSocketAdapter(): Promise<WebSocketAdapter | null> {
    // Check if adapter is specified in config
    if (this.config.websocket?.adapter) {
      const adapterType = this.config.websocket.adapter;

      if (adapterType === 'uws') {
        // 'uws' used to name the uWebSockets.js adapter, removed in 1.8.24. On
        // the native engine the name now simply means the engine's own
        // WebSocket support (setupWebSockets takes that path before detection
        // runs). Reaching this point means the Node.js server is serving, so
        // the Node-compatible adapters are what is left.
        this.logger.warn(
          "websocket adapter 'uws' (uWebSockets.js) was removed - the native engine " +
            'serves WebSockets itself; on the Node.js server, using socket.io/ws detection',
          'AdapterDetection'
        );
      } else if (adapterType === 'socket.io' && isPackageAvailable('socket.io')) {
        try {
          const { SocketIOAdapter } = await import('./networking/adapters/index.js');
          return new SocketIOAdapter();
        } catch {
          this.logger.warn('socket.io specified but failed to load', 'AdapterDetection');
        }
      } else if (adapterType === 'ws' && isPackageAvailable('ws')) {
        try {
          const { WSAdapter } = await import('./networking/adapters/index.js');
          return new WSAdapter();
        } catch {
          this.logger.warn('ws specified but failed to load', 'AdapterDetection');
        }
      }
    }

    // Auto-detect among the adapters that attach to a Node.js http.Server.

    // Try socket.io first
    if (isPackageAvailable('socket.io')) {
      try {
        const { SocketIOAdapter } = await import('./networking/adapters/index.js');
        this.logger.debug('socket.io detected and loaded', 'AdapterDetection');
        return new SocketIOAdapter();
      } catch {
        // Failed to load adapter
      }
    }

    // Try native ws library last
    if (isPackageAvailable('ws')) {
      try {
        const { WSAdapter } = await import('./networking/adapters/index.js');
        this.logger.debug('ws detected and loaded', 'AdapterDetection');
        return new WSAdapter();
      } catch {
        // Failed to load adapter
      }
    }

    this.logger.warn(
      'No WebSocket adapter found. Use the native engine (the default), or install socket.io or ws for WebSocket support on the Node.js server',
      'AdapterDetection'
    );
    return null;
  }

  private requestLoggingMiddleware() {
    return inSameContext((req: HttpRequest, res: HttpResponse, next: () => void) => {
      const startTime = Date.now();

      res.on('finish', () => {
        const duration = Date.now() - startTime;
        // Include request ID in log if request tracking is enabled
        const idPart = req.requestId ? ` [${req.requestId}]` : '';
        this.logger.info(`${req.method} ${req.path} - ${res.statusCode} - ${duration}ms${idPart}`);
      });

      next();
    });
  }

  // Public API for adding middleware
  addMiddleware(middleware: any) {
    // Check if it's a MiddlewareInterface object - don't add to globalMiddleware
    // MiddlewareInterface objects should be handled by MiddlewareManager
    if (middleware && typeof middleware === 'object' && middleware.install && middleware.metadata) {
      // This is a MiddlewareInterface - log warning and skip
      this.logger.warn(
        `MiddlewareInterface "${middleware.metadata.name}" passed to addMiddleware. ` +
          `This should be handled by MiddlewareManager.install() instead.`,
        'Middleware'
      );
      return this;
    }

    // Standard middleware function - add to HTTP server
    this.httpServer.use(middleware);
    this.emit('middleware:added', { middleware });
    return this;
  }

  // Public API for database registration
  registerDatabase(adapter: any) {
    this.container.register('database', () => adapter, true);
    this.emit('database:registered', { adapter });
    return this;
  }

  // Public API for accessing the DI container
  getContainer(): Container {
    return this.container;
  }

  // Public API for accessing HTTP server
  getHttpServer() {
    return this.httpServer;
  }

  // Public API for accessing Socket.IO server
  /**
   * Get WebSocket adapter (for backward compatibility)
   * @deprecated Use getWebSocketAdapter() instead
   */
  getIOServer() {
    if (!this.websocketAdapter) {
      throw new Error(
        'WebSocket adapter not available. Install socket.io or configure a WebSocket adapter.'
      );
    }
    return this.websocketAdapter;
  }

  /**
   * Get the WebSocket adapter
   */
  getWebSocketAdapter(): WebSocketAdapter | undefined {
    return this.websocketAdapter;
  }

  /**
   * Ensure WebSocket setup is complete (for async adapter detection)
   */
  async ensureWebSocketReady(): Promise<void> {
    if (this.websocketSetupPromise) {
      await this.websocketSetupPromise;
    }
  }

  /**
   * Get the WebSocket manager
   */
  getWebSocketManager(): WebSocketManager | undefined {
    return this.websocketManager;
  }

  async loadModule(moduleConfig: ModuleConfig): Promise<void> {
    this.logger.info(
      `Loading module: ${moduleConfig.name}@${moduleConfig.version}`,
      'ModuleLoader'
    );

    // Create module event bus once during module loading
    const moduleEventBus = this.eventBus.createModuleBus(moduleConfig.name);

    // Register services in DI container
    this.registerServices(moduleConfig);

    // Create module router with resilience patterns
    const router = await this.createModuleRouter(moduleConfig, moduleEventBus);

    // Setup WebSocket handlers
    if (moduleConfig.websockets) {
      await this.setupWebSocketHandlers(moduleConfig);
    }

    // Mount with versioning and configurable API prefix
    this.logger.debug(`Module version before basePath: "${moduleConfig.version}"`, 'ModuleLoader');
    const basePath = buildModuleBasePath(
      this.config.modules?.apiPrefix,
      moduleConfig.version,
      moduleConfig.name
    );
    this.logger.debug(`Generated basePath: "${basePath}"`, 'ModuleLoader');
    this.mountRouter(basePath, router);

    this.logger.info(`Module loaded: ${moduleConfig.name}`, 'ModuleLoader');
    this.emit('moduleLoaded', moduleConfig.name);
  }

  private registerServices(config: ModuleConfig): void {
    if (!config.services) return;

    for (const service of config.services) {
      const factory = () => {
        const dependencies = (service.dependencies || []).map(dep => this.container.resolve(dep));
        return new service.implementation(...dependencies);
      };

      // A module service is one instance for the app, with or without
      // `singleton` in its definition: route and socket handlers resolve it by
      // name on every call and get the same object.
      this.container.register(service.name, factory, { lifetime: 'singleton' });
    }

    // Register functional route handlers if they exist
    if (config.routeHandlers) {
      for (const [name, handler] of Object.entries(config.routeHandlers)) {
        this.container.register(name, () => handler, { lifetime: 'singleton' });
      }
    }

    // Register functional socket handlers if they exist
    if (config.socketHandlers) {
      for (const [name, handler] of Object.entries(config.socketHandlers)) {
        this.container.register(name, () => handler, { lifetime: 'singleton' });
      }
    }
  }

  private async createModuleRouter(config: ModuleConfig, moduleEventBus: any): Promise<Router> {
    const router = new Router(this.router);

    this.logger.debug(`Creating router for module: ${config.name}`, 'Router');
    this.logger.debug(`Module has ${config.routes?.length || 0} routes`, 'Router');

    if (!config.routes) return router;

    warnUncalledGuards((config as any).middleware, `Module '${config.name}' middleware`);

    // Calculate basePath for this module
    const basePath = buildModuleBasePath(
      this.config.modules?.apiPrefix,
      config.version,
      config.name
    );

    for (const route of config.routes) {
      this.logger.debug(
        `Adding route: ${route.method} ${route.path} -> ${route.handler}`,
        'Router'
      );
      const handler = await this.createResilientHandler(route, config, moduleEventBus);
      const method = route.method.toLowerCase() as keyof Router;

      warnUncalledGuards(
        (route as any).middleware,
        `Module '${config.name}' route ${route.method} ${route.path}`
      );

      if ((route as any).auth) {
        warnUnsupportedAuthKeys(
          (route as any).auth,
          `Module '${config.name}' route ${route.method} ${route.path}`
        );
      }

      // Transform path: module root '/' becomes the basePath, other paths are appended
      const routePath = route.path === '/' ? '' : route.path;
      const fullPath = basePath + routePath;

      // Add route to router with FULL PATH (including basePath)
      // This ensures UnifiedRouter sees the complete path like /api/v1.0.0/health
      (router[method] as CallableFunction)(fullPath, handler);
    }

    this.logger.debug(`Router created with ${router.getRoutes().length} total routes`, 'Router');
    return router;
  }

  private async createResilientHandler(
    route: InternalRouteDefinition,
    config: ModuleConfig,
    moduleEventBus: any
  ) {
    const handlerKey = `${config.name}.${route.handler}`;
    // Looked up for every request. As the key of an object it is a string V8 knows; one
    // that was put together (defineModule() does that) has V8 throw away what it has
    // compiled of the function that looks it up, each time.
    const [handlerName] = Object.keys({ [route.handler]: 0 }) as [string];
    const handlerNames = Object.keys(config.routeHandlers || {});

    // The module's middleware and the route's own. With
    // routing.strictMiddleware their three-parameter functions are put under
    // the strict contract here, once; without it these are the lists as given.
    let moduleMiddleware = config.middleware;
    let routeMiddleware = route.middleware;
    if (isStrictMiddlewareEnabled(this.config)) {
      const where = `${route.method} ${route.path} of module '${config.name}'`;
      moduleMiddleware = strictMiddlewareList(moduleMiddleware, where);
      routeMiddleware = strictMiddlewareList(routeMiddleware, where);
      this.strictNamedMiddleware = true;
    }

    // What the route declares, resolved once here so that a route without
    // them does nothing for them per request.
    const guards = [moduleMiddleware, routeMiddleware].filter(list => list?.length) as any[][];
    const rateLimitConfig = route.rateLimit || undefined;
    const cacheConfig = route.cache || undefined;
    const routeAuth = (route as any).auth;
    const authValidator =
      typeof routeAuth?.validator === 'function' ? routeAuth.validator : undefined;
    // With no auth middleware installed (no req.auth) and nothing but the
    // validator to check, the validator is the whole check.
    const authValidatorOnly =
      authValidator !== undefined && !routeAuth.roles?.length && !routeAuth.permissions?.length;
    // undefined unless performance.circuitBreaker.enabled is set
    const circuitBreaker = this.getCircuitBreaker(handlerKey);
    const circuitRetryAfter = String(
      Math.max(1, Math.ceil((this.config.performance?.circuitBreaker?.resetTimeout ?? 0) / 1000))
    );

    // For what tells of an error (it takes a random number, so only then)
    const requestIdOf = (headers: HttpRequest['headers']): string => {
      const clientRequestId = headers['x-request-id'];
      return typeof clientRequestId === 'string' && CLIENT_REQUEST_ID.test(clientRequestId)
        ? clientRequestId
        : crypto.randomBytes(8).toString('hex');
    };

    const fail = (error: any, headers: HttpRequest['headers'], res: HttpResponse): never => {
      answeredForError(res); // (lets go of a stream that has brought nothing)
      const requestId = requestIdOf(headers);
      this.logger.error(`Route handler error [${requestId}]: ${error.message}`, 'Handler', {
        requestId,
        handlerKey,
        stack: error.stack,
      });
      // An application that registered an error handler answers this error
      // itself, as it does for a route registered on the app: the error is
      // rethrown unanswered and the server offers it to that handler before
      // its own default. With no error handler the answer is the 500 below.
      if (!res.headersSent && !this.hasErrorHandler()) {
        res.status(500).json({
          success: false,
          error: 'Internal server error',
          requestId,
        });
      }
      throw error;
    };

    // What the route asks of a request before its handler, each in the async context
    // of the request (http/utils/async-context). false: it has been refused, and
    // answered; a promise: ask the response once it is there.
    const authorize = (req: HttpRequest, res: HttpResponse): boolean | void | Promise<void> => {
      const auth = (req as any).auth;

      if (!auth && !authValidatorOnly) {
        res.status(401);
        res.json({
          success: false,
          error: 'Authentication required',
          message: 'You must be logged in to access this resource',
        });
        return false;
      }

      // Check authentication requirement (default is required unless optional: true)
      if (auth && !routeAuth.optional && !auth.isAuthenticated) {
        res.status(401);
        res.json({
          success: false,
          error: 'Authentication required',
          message: 'You must be logged in to access this resource',
        });
        return false;
      }

      // Skip further checks if not authenticated but optional
      if (!auth || (!auth.isAuthenticated && routeAuth.optional)) {
        // Continue to handler
      } else if (auth.isAuthenticated) {
        const user = auth.user;

        // Check roles if specified
        if (routeAuth.roles && routeAuth.roles.length > 0) {
          const userRoles = user?.roles || [];
          // Compared entry by entry: on a string, includes() is a substring
          // test, and 'not-an-admin' would satisfy 'admin'.
          const roleList = normalizeAuthList(userRoles);
          const hasRole = routeAuth.roles.some((role: string) => roleList.includes(role));

          if (!hasRole) {
            res.status(403);
            res.json({
              success: false,
              error: 'Insufficient permissions',
              message: `Required roles: ${routeAuth.roles.join(', ')}`,
              userRoles,
            });
            return false;
          }
        }

        // Check permissions if specified
        if (routeAuth.permissions && routeAuth.permissions.length > 0) {
          const userPermissions = user?.permissions || [];
          const permissionList = normalizeAuthList(userPermissions);
          const hasPermission = routeAuth.permissions.every((permission: string) =>
            permissionList.includes(permission)
          );

          if (!hasPermission) {
            res.status(403);
            res.json({
              success: false,
              error: 'Insufficient permissions',
              message: `Required permissions: ${routeAuth.permissions.join(', ')}`,
              userPermissions,
            });
            return false;
          }
        }
      }

      // The route's own check of this request (for example that the user
      // owns the record), for a request that passed the checks above
      if (authValidator !== undefined) return runAuthValidator(routeAuth, req, res);
      return true;
    };

    const validate = (req: HttpRequest, res: HttpResponse): boolean => {
      const { validation } = route;
      if (!validation) return true;
      const { headers: received } = req;
      try {
        const { body, query, params, headers } = validation;
        if (body && req.body !== undefined) req.body = body.parse(req.body);
        if (query && req.query !== undefined) req.query = query.parse(req.query);
        if (params && req.params !== undefined) req.params = params.parse(req.params);
        if (headers && req.headers !== undefined) req.headers = headers.parse(req.headers);

        this.logger.debug('Module route validation passed', 'ModuleValidation', {
          route: `${route.method} ${route.path}`,
          module: config.name,
        });
      } catch (validationError: any) {
        if (validationError.issues) {
          const requestId = requestIdOf(received);
          this.logger.debug('Module route validation failed', 'ModuleValidation', {
            route: `${route.method} ${route.path}`,
            module: config.name,
            errors: validationError.issues.length,
          });

          // Format errors
          const errors = validationError.issues.map((issue: any) => ({
            field: issue.path.length > 0 ? issue.path.join('.') : 'request',
            message: issue.message,
            code: issue.code,
            path: issue.path,
          }));

          // Use route-level or global error handler
          const handler = route.onValidationError || this.config.modules.validation.onError;
          if (handler) {
            try {
              // Determine which field failed (simplified - checks first validation type)
              let failedField: 'body' | 'query' | 'params' | 'headers' = 'body';
              if (validation.query) failedField = 'query';
              if (validation.params) failedField = 'params';
              if (validation.headers) failedField = 'headers';

              const errorResponse = handler(errors, {
                request: {
                  method: req.method || 'UNKNOWN',
                  path: req.path || req.url || '',
                  url: req.url || '',
                  headers: req.headers || {},
                },
                route: {
                  path: route.path,
                  method: route.method,
                },
                field: failedField,
              });

              if (errorResponse.headers) {
                Object.entries(errorResponse.headers).forEach(([key, value]) => {
                  res.setHeader(key, String(value));
                });
              }

              res.status(errorResponse.status).json(errorResponse.body);
              return false;
            } catch (handlerError) {
              this.logger.error('Error in validation error handler', 'ValidationError', {
                error: handlerError instanceof Error ? handlerError.message : String(handlerError),
              });

              // Fallback if handler throws
              res.status(500).json({
                success: false,
                error: 'Internal error while handling validation error',
                requestId,
              });
              return false;
            }
          }

          // Default error response if no handler
          res.status(400).json({
            success: false,
            error: 'Validation failed',
            details: errors,
            requestId,
          });
          return false;
        }
        throw validationError;
      }
      return true;
    };

    // The request object of a functional handler
    const enhance = (req: HttpRequest): any => {
      // Use the pre-created module event bus
      // IMPORTANT: Spread operator doesn't copy getters from IncomingMessage
      // so we need to explicitly pass critical properties like headers
      const enhanced: any = {
        ...req,
        headers: req.headers, // Explicitly preserve headers
        params: req.params,
        query: req.query,
        body: req.body,
        path: req.path,
        method: req.method,
        url: req.url,
        ip: req.ip,
        requestId: req.requestId,
        cookies: req.cookies,
        database: this.container.has('database') ? this.container.resolve('database') : undefined,
        events: moduleEventBus, // Use pre-created event bus
        app: {
          get: (key: string) => (key === 'io' ? this.websocketAdapter : undefined),
        },
      };
      this.logger.debug(`Database available: ${!!enhanced.database}`, 'Handler', {
        moduleId: config.name,
      });
      return enhanced;
    };

    // The route. `guarded`: its middleware has let the request through
    const run = async (req: HttpRequest, res: HttpResponse, guarded: boolean): Promise<any> => {
      const { headers } = req; // (as they came: a route may replace them by what it makes of them)
      const entered = keptContext(res);
      const held = heldHere();
      // The async context to go on in behind the waits: whatever of the application
      // is called from there on is called in it (http/utils/async-context)
      let own: AsyncContext | undefined;
      try {
        if (!guarded) {
          // The module's own middleware first, then the route's
          for (const list of guards) {
            // false: one of them answered the request, or stopped it
            if (!(await this.executeModuleMiddleware(list, req, res, entered))) return;
          }
          const kept = keptSince(res, entered);
          if (kept !== undefined) return kept.runInAsyncScope(run, undefined, req, res, true);
        }

        // Try to get functional handler first, then fall back to service-based
        let handler;
        let useEnhancedReq = false;

        if (config.routeHandlers && config.routeHandlers[handlerName]) {
          // New functional handler
          handler = config.routeHandlers[handlerName];
          useEnhancedReq = true;
          this.logger.debug(`Using functional handler: ${route.handler}`, 'Handler', {
            availableHandlers: handlerNames,
          });
        } else if (this.container.has(config.name)) {
          // Old service-based handler
          const service = this.container.resolve(config.name) as any;
          handler = service[handlerName];
          this.logger.debug(`Using service handler: ${config.name}.${route.handler}`, 'Handler');
        } else {
          this.logger.error(`No handler found for route ${route.method} ${route.path}`, 'Handler', {
            routeHandlers: Object.keys(config.routeHandlers || {}),
            containerHasModule: this.container.has(config.name),
          });
          throw new Error(`Handler ${route.handler} not found for module ${config.name}`);
        }

        if (!handler || typeof handler !== 'function') {
          throw new Error(`Handler ${route.handler} is not a function`);
        }

        // The route's rate limit, ahead of auth and validation as on routes
        // registered on the app
        if (rateLimitConfig) {
          const checked = this.router.checkRateLimit(req, res, rateLimitConfig);
          own = contextAfterWaiting();
          await checked;
          if (answered(res)) return;
        }

        // Whether the request may have the route
        if (routeAuth) {
          const allowed = inContext(own, authorize, undefined, req, res);
          if (allowed === false) return;
          if (allowed && allowed !== true) {
            own ??= contextAfterWaiting();
            await allowed;
          }
          if (answered(res)) return;
        }

        if (!inContext(own, validate, undefined, req, res)) return;

        const requestToUse = useEnhancedReq ? inContext(own, enhance, undefined, req) : req;

        // The route's cache, once every guard above has let the request
        // through: a stored response is served here, and on a miss the
        // handler's JSON reply is stored on its way out.
        if (cacheConfig) {
          const { router } = this;
          const cached = inContext(own, router.tryCache, router, req, res, cacheConfig);
          own ??= contextAfterWaiting();
          if (await cached) return;
        }

        // The handler. With performance.circuitBreaker.enabled it runs behind
        // a breaker of its own: an open breaker answers 503 without running
        // it, and only server-side failures count towards opening one - an
        // error the handler throws (unless it carries a 4xx status) or a 5xx
        // it answers with. What a client can cause at will does not.
        let result: any;
        const answer = () => {
          const pending = inContext(own, () => sentHere(handler(requestToUse, res)), undefined);
          own ??= contextAfterWaiting();
          return pending;
        };
        if (circuitBreaker === undefined) {
          result = await answer();
        } else {
          if (circuitBreaker.isOpen()) {
            res.setHeader('Retry-After', circuitRetryAfter);
            inContext(own, res.status(503).json, res, {
              success: false,
              error: 'Service temporarily unavailable',
              requestId: requestIdOf(headers),
            });
            return;
          }
          try {
            result = await answer();
          } catch (handlerError) {
            if (!isClientError(handlerError)) circuitBreaker.recordFailure();
            throw handlerError;
          }
          if (res.statusCode >= 500) circuitBreaker.recordFailure();
          else circuitBreaker.recordSuccess();
        }

        // For functional handlers, ensure the response is sent
        if (useEnhancedReq && result !== undefined && result !== null && !answered(res)) {
          this.logger.debug(`Sending functional handler result`, 'Handler', {
            result,
          });
          inContext(own, res.json, res, result);
        }

        // What still comes behind this (the reply of a service's handler, the
        // application's error handler) sees what the handler has stored, as for a
        // route registered on the app
        if (!answered(res)) leaveContext(res, held, own);
        return result;
      } catch (error: any) {
        const kept = keptSince(res, entered); // (by a middleware)
        if (kept === undefined) leaveContext(res, held, own);
        inContext(kept ?? own, fail, undefined, error, headers, res);
      }
    };

    return (req: HttpRequest, res: HttpResponse) => run(req, res, guards.length === 0);
  }

  // Whether app.setErrorHandler() was called. The handler is kept by the
  // server, which is what calls it; every server keeps it under this name.
  private hasErrorHandler(): boolean {
    return typeof (this.httpServer as any)?.errorHandler === 'function';
  }

  /**
   * Execute module middleware (resolve strings or use functions directly)
   * Returns false if middleware stopped execution, true to continue.
   * `entered` is the async context the caller is in, as far as it was kept
   * (http/utils/async-context).
   */
  private async executeModuleMiddleware(
    middleware: any[],
    req: HttpRequest,
    res: HttpResponse,
    entered: AsyncContext | undefined
  ): Promise<boolean> {
    // Get middleware manager from container (may not exist in all contexts)
    let middlewareManager: any = null;
    try {
      middlewareManager = this.container.resolve('middlewareManager');
    } catch {
      // Middleware manager not registered, will fall back to built-in only
    }

    // They run behind awaits of this function: what one of them does to the
    // async context is handed over
    const held = handOver(res, entered);
    try {
      for (const mw of middleware) {
        let resolvedMiddleware: any;

        if (typeof mw === 'string') {
          resolvedMiddleware = await this.resolveNamedMiddleware(mw, middlewareManager);
          if (resolvedMiddleware === null) {
            // Name refers to a hook-based middleware already installed globally —
            // it runs through the hook pipeline, nothing to execute per-route.
            continue;
          }
          if (this.strictNamedMiddleware) {
            resolvedMiddleware = strictNamedMiddleware(resolvedMiddleware);
          }
        } else if (typeof mw === 'function') {
          if ((mw as any)[MIDDLEWARE_FACTORY]) {
            // A built-in factory passed uncalled — executing it as middleware
            // would silently misbehave. Fail loudly with the fix.
            throw new Error(
              `Built-in middleware factory '${mw.name || 'unknown'}' was passed uncalled in a middleware array. ` +
                `Call it first: middleware: [factory(options)] — e.g. middleware: [middleware.helmet()].`
            );
          }
          resolvedMiddleware = mw;
        } else if (mw && typeof mw === 'object' && typeof mw.install === 'function') {
          // A declared middleware that cannot run must fail the request, not be
          // silently skipped — it may be an auth guard.
          throw new Error(
            `Middleware '${mw.metadata?.name || mw.name || 'unknown'}' is a hook-based MiddlewareInterface and cannot run per-route. ` +
              `Install it globally with app.use(...) instead of listing it in a middleware array.`
          );
        } else {
          throw new Error(`Invalid module middleware entry of type ${typeof mw}`);
        }

        // Execute the middleware
        try {
          const kept = keptSince(res, entered);
          const step = new Step(decidesContext(resolvedMiddleware), kept);
          const next = nextOf(step, res);
          let result: any;
          try {
            result =
              kept === undefined
                ? resolvedMiddleware(req, res, next)
                : callInKeptContext(res, kept, atNextOf(step), resolvedMiddleware, req, res, next);
          } catch (error) {
            step.settle(failureOf(error));
          }
          step.returned(res, kept === undefined);

          // The standard (req, res, next) contract: next(err) aborts the chain
          // and goes to the error path. It must never reach the handler - that
          // is how a guard denies a request.
          //
          // Middleware may legitimately end the response instead of calling next()
          // (auth denial, rate limit, CORS preflight). Then it is done at once, or as
          // the promise it has returned settles or the response is finished: there may
          // be work behind the reply, and a serverless platform stops when this is over.
          const later = isPromise(result) ? result : undefined;
          const over =
            answeredForGood(res) && (later === undefined || (res as any).writableFinished === true);
          if (step.settled || over) later?.then(undefined, () => {});
          else {
            // (Only once it has responded: it may still be at it.)
            const finished = () => {
              if (answered(res)) step.settle(undefined);
            };
            if (typeof (res as any).once === 'function') (res as any).once('finish', finished);
            else if (typeof (res as any).on === 'function') (res as any).on('finish', finished);
            const settled = settledLater(step, later);
            // A serverless response is not finished before this returns. It says when it
            // has been answered.
            const { answeredOr } = res as any;
            const bySaying = later === undefined && typeof answeredOr === 'function';
            await (bySaying ? answeredOr.call(res, settled) : settled);
            if (typeof (res as any).removeListener === 'function') {
              (res as any).removeListener('finish', finished);
            }
          }
          if (step.error !== undefined) throw step.error;

          // Check if it has answered
          if (answered(res)) {
            return false; // Stop execution
          }
        } catch (error: any) {
          this.logger.error(`Module middleware error: ${error.message}`, 'ModuleMiddleware', {
            middleware: typeof mw === 'string' ? mw : mw.name || 'anonymous',
            stack: error.stack,
          });
          // Let error propagate
          throw error;
        }
      }
      return true; // Continue to handler
    } finally {
      handedOver(res, entered, held);
    }
  }

  // routing.strictMiddleware is on and a module was loaded: a middleware a
  // module names by string is put under the strict contract when it is
  // resolved (the lists of functions are done when the module is loaded)
  private strictNamedMiddleware = false;

  // String middleware names resolved once per framework instance. Unresolvable
  // names cache their Error so every request fails fast with the same message
  // without re-importing the built-in collections.
  private namedMiddlewareCache = new Map<
    string,
    ((req: HttpRequest, res: HttpResponse, next: () => void) => any) | Error
  >();

  /**
   * Resolve a string middleware name to an executable (req, res, next) function.
   * Resolution order: user-installed middleware (MiddlewareManager) → built-in
   * factories instantiated with default options.
   *
   * Returns null when the name refers to a hook-based middleware that is
   * already installed globally (nothing to run per-route). Throws when the name
   * cannot be resolved — declared middleware is never silently skipped.
   */
  private async resolveNamedMiddleware(
    name: string,
    middlewareManager: any
  ): Promise<((req: HttpRequest, res: HttpResponse, next: () => void) => any) | null> {
    // User-installed middleware first — checked live because the manager's
    // contents can change at runtime (install/uninstall).
    const managed = middlewareManager?.get?.(name);
    if (managed) {
      if (typeof managed === 'function') {
        return managed;
      }
      // Hook-based MiddlewareInterface installed via app.use(): already active
      // for every request through the hook pipeline.
      this.logger.debug(
        `Middleware '${name}' is installed globally as a hook; skipping per-route execution`,
        'ModuleMiddleware'
      );
      return null;
    }

    const cached = this.namedMiddlewareCache.get(name);
    if (cached) {
      if (cached instanceof Error) {
        throw cached;
      }
      return cached;
    }

    const { builtInMiddleware } = await import('./middleware/built-in/index.js');

    let resolved: ((req: HttpRequest, res: HttpResponse, next: () => void) => any) | null = null;
    let failure: Error | null = null;

    const factory = (builtInMiddleware as any)[name];

    if (typeof factory === 'function') {
      // Built-in factories take an options object; instantiate once with
      // defaults. Factories that require configuration throw here.
      try {
        const instance = factory();
        if (typeof instance === 'function') {
          resolved = instance;
        } else {
          failure = new Error(
            `Built-in middleware '${name}' is hook-based and cannot run per-route. ` +
              `Install it globally with app.use(${name}(options)) instead of using the string name.`
          );
        }
      } catch (error: any) {
        failure = new Error(
          `Built-in middleware '${name}' requires configuration and cannot be used by name alone (${error.message}). ` +
            `Pass the configured middleware function in the middleware array, or install it globally with app.use(${name}(options)).`
        );
      }
    } else {
      failure = new Error(
        `Middleware '${name}' not found. Use a built-in middleware name or install middleware before referencing it by name.`
      );
    }

    this.namedMiddlewareCache.set(name, resolved ?? (failure as Error));
    if (failure) {
      throw failure;
    }
    return resolved;
  }

  private mountRouter(basePath: string, router: Router): void {
    this.logger.debug(`Mounting router for basePath: ${basePath}`, 'Router');

    // Register module routes directly with http-server
    // Routes are already stored with full paths (basePath + route.path) from createModuleRouter
    const routes = router.getRoutes();
    for (const route of routes) {
      // Routes already have full paths, no need to transform
      const fullPath = route.path;
      // A route with optional parameters or a wildcard is matched by the
      // unified router alone: one matcher, so one answer on every server
      if (hasExtendedSyntax(fullPath)) continue;
      const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch';

      this.logger.debug(`Registering module route: ${route.method} ${fullPath}`, 'Router');

      // Register route directly with http-server using its routing methods
      // Cast to any to handle different server types (MoroHttpServer, MoroEngineServer, MoroHttp2Server)
      const server = this.httpServer as any;
      if (server[method] && typeof server[method] === 'function') {
        server[method](fullPath, route.handler);
      }
    }

    this.logger.info(`Router mounted for ${basePath} with ${routes.length} routes`, 'Router');
  }

  private finalModuleHandlerSetup = false;

  // Setup final module handler - NO LONGER NEEDED
  // Module routes are now registered directly with http-server via mountRouter()
  setupFinalModuleHandler(): void {
    // Prevent duplicate setup
    if (this.finalModuleHandlerSetup) {
      this.logger.debug('Final module handler already set up, skipping', 'ModuleSystem');
      return;
    }
    this.finalModuleHandlerSetup = true;

    this.logger.info(
      'Module routes registered directly with http-server (no deferred handling needed)',
      'ModuleSystem'
    );

    // No middleware needed - routes are in the http-server route table
  }

  private async setupWebSocketHandlers(config: ModuleConfig): Promise<void> {
    if (!this.websocketAdapter || !this.websocketManager) {
      this.logger.warn(
        `Module ${config.name} defines WebSocket handlers but no WebSocket adapter is available`,
        'WebSocketSetup'
      );
      return;
    }

    const namespace = this.websocketAdapter.createNamespace(`/${config.name}`);

    // Module socket handlers get a circuit breaker only when
    // performance.circuitBreaker.enabled is set
    this.websocketManager.setCircuitBreakerOptions(this.config.performance?.circuitBreaker);

    for (const wsConfig of config.websockets || []) {
      await this.websocketManager.registerHandler(namespace, wsConfig, config);
    }
  }

  private checkRateLimit(
    identifier: string,
    rateLimit: { requests: number; window: number }
  ): boolean {
    if (!this.rateLimiters.has(identifier)) {
      this.rateLimiters.set(identifier, new Map());
    }

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const handlerLimiter = this.rateLimiters.get(identifier)!;
    const now = Date.now();
    const limit = handlerLimiter.get(identifier);

    if (!limit || now > limit.resetTime) {
      handlerLimiter.set(identifier, {
        count: 1,
        resetTime: now + rateLimit.window,
      });
      return true;
    }

    if (limit.count >= rateLimit.requests) {
      return false;
    }

    limit.count++;
    return true;
  }

  /**
   * Rotate the TLS certificate/key on the running listener. The new material
   * is validated (files readable, PEM parses, key matches cert) BEFORE the
   * listener is touched, so a half-written file or a wrong pair rejects and
   * the current certificate keeps serving; connections that already
   * handshaked are never affected. Policy fields (minVersion, mTLS flags,
   * passphrase, revocation lists), the session-ticket keys and the CA carry
   * over unless the update sets them.
   */
  async reloadTLS(ssl?: SSLConfigInput): Promise<void> {
    const current = this.sslConfig;
    if (!current) {
      throw new Error('reloadTLS: this app was not started with TLS (server.ssl)');
    }
    let next: NormalizedSSLConfig;
    if (ssl) {
      const update = normalizeSSLConfig(ssl, undefined, this.logger);
      if (!update || !sslIsComplete(update)) {
        throw new Error('reloadTLS: ssl must carry both a key and a certificate');
      }
      const hasCa = Boolean(update.ca || update.caFile);
      next = {
        // operator policy carries over, and the session-ticket keys with
        // it: sessions keep resuming across a certificate rotation...
        passphrase: current.passphrase,
        ticketKeys: current.ticketKeys,
        ...Object.fromEntries(TLS_POLICY_KEYS.map(key => [key, current[key]])),
        // ...as does the CA when the update names none
        ...(hasCa ? {} : { ca: current.ca, caFile: current.caFile }),
        // and the update's own fields win (undefined entries dropped so they
        // do not shadow the carried-over values)
        ...Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined)),
      };
    } else {
      if (!current.keyFile || !current.certFile) {
        throw new Error(
          'reloadTLS() with no argument re-reads the server.ssl key/cert files, but this app was configured with inline PEM - pass the new material'
        );
      }
      next = { ...current };
    }

    // One consistent snapshot of the material, validated on every backend the
    // same way (node's own parser: bad PEM / key-cert mismatch throw here).
    const nodeSsl = sslForNode(next);
    const tls = requireBuiltin<typeof import('tls')>('tls');
    tls.createSecureContext(nodeSsl as import('tls').SecureContextOptions);

    if (this.usingEngine) {
      // Hand the engine the validated bytes rather than the paths, so it
      // cannot read a different (newer, half-written) file than we checked.
      const engineSsl = sslForEngine({
        ...next,
        key: nodeSsl.key,
        cert: nodeSsl.cert,
        ca: nodeSsl.ca,
        keyFile: undefined,
        certFile: undefined,
        caFile: undefined,
      });
      (this.httpServer as MoroEngineServer).updateSsl(engineSsl);
    } else if (this.usingHttp2) {
      (this.httpServer as MoroHttp2Server).updateSsl(nodeSsl);
    } else {
      (this.httpServer as MoroHttpServer).updateSsl(nodeSsl);
    }

    this.sslConfig = next;
    this.tlsMaterialHash = MoroCoreTls.hashMaterial(nodeSsl);
    this.logger.info('TLS certificate reloaded', 'TLS');
  }

  /**
   * `server.ssl.watch`: reload the certificate when its files change on disk.
   * The DIRECTORIES holding the files are watched (an ACME client or a
   * Kubernetes secret mount replaces files by rename/symlink swap, which a
   * per-file watcher misses), changes are debounced, unchanged bytes are
   * ignored, and a failed reload is logged while the current certificate
   * keeps serving. Watchers are non-persistent and closed by stopTlsWatch().
   */
  startTlsWatch(): void {
    const ssl = this.sslConfig;
    const watch = this.config.server?.ssl?.watch;
    if (!ssl || !watch || this.tlsWatchers.length > 0) return;
    if (!ssl.keyFile || !ssl.certFile) {
      this.logger.warn(
        'server.ssl.watch needs keyFile/certFile paths - inline PEM cannot be watched',
        'TLS'
      );
      return;
    }
    const debounceMs =
      typeof watch === 'object' && typeof watch.debounceMs === 'number' && watch.debounceMs > 0
        ? watch.debounceMs
        : 1000;

    try {
      this.tlsMaterialHash = MoroCoreTls.hashMaterial(sslForNode(ssl));
    } catch {
      // unreadable now; the first change event will report properly
    }

    const files = [ssl.keyFile, ssl.certFile, ...(ssl.caFile ?? [])].map(f => path.resolve(f));
    const schedule = () => {
      if (this.tlsWatchTimer) clearTimeout(this.tlsWatchTimer);
      this.tlsWatchTimer = setTimeout(() => {
        this.tlsWatchTimer = undefined;
        let hash: string;
        try {
          hash = MoroCoreTls.hashMaterial(sslForNode(this.sslConfig ?? ssl));
        } catch (err) {
          // Mid-rotation (one file replaced, the other not yet): wait for the
          // next event rather than logging a scary error per half-write.
          this.logger.debug(
            `TLS files not readable yet: ${err instanceof Error ? err.message : String(err)}`,
            'TLS'
          );
          return;
        }
        if (hash === this.tlsMaterialHash) return; // touched, not changed
        this.reloadTLS().catch(err => {
          this.logger.error(
            `TLS reload failed; the current certificate keeps serving: ${err instanceof Error ? err.message : String(err)}`,
            'TLS'
          );
        });
      }, debounceMs);
      this.tlsWatchTimer.unref?.();
    };

    for (const dir of new Set(files.map(f => path.dirname(f)))) {
      try {
        const watcher = fs.watch(dir, { persistent: false }, () => schedule());
        watcher.on('error', err => {
          this.logger.warn(`TLS file watcher error on ${dir}: ${err.message}`, 'TLS');
        });
        this.tlsWatchers.push(watcher);
      } catch (err) {
        this.logger.warn(
          `Cannot watch ${dir} for certificate changes: ${err instanceof Error ? err.message : String(err)}`,
          'TLS'
        );
      }
    }
    if (this.tlsWatchers.length > 0) {
      this.logger.info(`Watching TLS certificate files for changes (${files.length} files)`, 'TLS');
    }
  }

  stopTlsWatch(): void {
    if (this.tlsWatchTimer) {
      clearTimeout(this.tlsWatchTimer);
      this.tlsWatchTimer = undefined;
    }
    for (const watcher of this.tlsWatchers) {
      try {
        watcher.close();
      } catch {
        // already closed
      }
    }
    this.tlsWatchers = [];
  }

  /**
   * Which HTTP server backs this app, which package provides it, and the
   * fallback reason when the native engine was requested but unavailable.
   */
  getServerKind(): ServerKind {
    const info = { ...this.engineInfo };
    // gRPC on the app's port brings HTTP/2 with it
    if (
      this.usingEngine &&
      info.protocols &&
      !info.protocols.includes('h2') &&
      (this.httpServer as MoroEngineServer).servesHttp2
    ) {
      info.protocols = [...info.protocols.slice(0, -1), 'h2', 'http/1.1'];
    }
    return info;
  }

  /**
   * The native engine's run-time figures for this thread, or null when the
   * app is not served by it.
   */
  getEngineStats(): EngineStats | null {
    return this.usingEngine ? (this.httpServer as MoroEngineServer).getStats() : null;
  }

  // Decide which HTTP server to construct. Engine values:
  //   'moro' (default) - Moro's own native engine (@morojs/engine)
  //   'node'           - the Node.js http server (no native engine)
  // A native engine that cannot load on this platform/Node ABI (e.g. no
  // prebuilt binary) silently degrades to the Node.js http server and logs
  // why - the app never fails to boot. The engine load happens here,
  // synchronously; the CJS module cache shares the instance with the server.
  private resolveEngineMode(options: MoroOptions): EngineChoice {
    const server = this.config.server || {};
    // uWebSockets.js was removed in 1.8.24. An app still configured for it
    // (engine: 'uws', or the older useUWebSockets: true) is not broken by
    // that: it runs on the Moro engine, which replaced it, exactly as an app
    // with no engine setting does, and is told once.
    const askedForUws = server.engine === 'uws' || server.useUWebSockets === true;
    if (askedForUws) {
      this.logger.warn(
        (server.engine === 'uws' ? "server.engine: 'uws'" : 'server.useUWebSockets') +
          ' is no longer supported: uWebSockets.js was removed from MoroJS in 1.8.24. ' +
          "This app runs on the Moro engine instead (engine: 'moro', the default); " +
          'remove the setting to silence this warning.',
        'ServerInit'
      );
    }
    const engineExplicit = server.engine === 'moro' || server.engine === 'node';
    const mode: 'moro' | 'node' = server.engine === 'node' ? 'node' : 'moro';

    // HTTP/2 is wanted via either the top-level option or server.http2 config.
    const wantH2 = Boolean(options.http2 ?? this.config.server?.http2);

    if (mode === 'node') {
      // The Node runtime serves HTTP/2 via the separate MoroHttp2Server.
      return wantH2 ? { kind: 'http2' } : { kind: 'node' };
    }

    // Clustering forks workers that each bind the port themselves; the native
    // engines rely on SO_REUSEPORT for that, which Windows lacks. The Node
    // server shares the listener over cluster IPC instead, so fall back there
    // rather than letting workers 2..N crash with EADDRINUSE.
    if (this.config.performance?.clustering?.enabled === true && process.platform === 'win32') {
      return {
        kind: 'node',
        fallbackReason:
          'clustering on Windows requires the Node.js http server (SO_REUSEPORT is unavailable)',
        explicitEngine: engineExplicit,
      };
    }

    // Environments where a native engine cannot apply (edge runtime, an
    // explicit ws/socket.io adapter that needs a Node http.Server)
    const gate = this.nativeEngineGate(options);
    if (gate) {
      // The native engine can't apply here - but http2 still can, and works
      // fine with the ws/socket.io adapters that trigger the gate, so honor an
      // explicit http2 opt-in rather than silently dropping it.
      return wantH2 ? { kind: 'http2' } : { kind: 'node', fallbackReason: gate };
    }

    // Load the engine; it falls back only to Node. The load happens BEFORE
    // the http2 decision so we can feature-detect native ALPN h2.
    const pkg = '@morojs/engine';
    const loadErrors: string[] = [];
    const engine = loadNativeEngine({ candidates: [pkg], collectErrors: loadErrors });
    if (!engine) {
      // Prefer this load's own failure detail (missing prebuilt binary, ABI
      // mismatch, ...); only degrade to "not installed" when there is none.
      const detail =
        (loadErrors.length ? loadErrors : getNativeEngineLoadErrors())
          .map(e => e.split('\n')[0])
          .join('; ') || `${pkg} is not installed`;
      // An explicit http2 opt-in survives the engine's absence - falling all
      // the way to plain HTTP/1.1 would silently drop the user's choice.
      if (wantH2) {
        this.logger.warn(
          `Native engine (${mode}) unavailable (${detail}) - using the configured http2 server`,
          'ServerInit'
        );
        return { kind: 'http2' };
      }
      return { kind: 'node', fallbackReason: detail, explicitEngine: engineExplicit };
    }

    // HTTP/2 decision, now that the engine is loaded and its capabilities known.
    if (wantH2) {
      const canH2 = engine.capabilities?.http2 === true;
      if (canH2) {
        // The Moro engine speaks ALPN h2 + http/1.1 on one TLS port.
        return { kind: 'engine', engine, requested: mode, h2: true };
      }
      // Engine can't do h2. An explicit engine choice keeps the engine (h1);
      // the default engine yields to the dedicated MoroHttp2Server.
      if (engineExplicit) {
        this.logger.warn(
          `engine: '${mode}' (build ${engine.version ?? 'unknown'}) does not support ` +
            'HTTP/2 - serving HTTP/1.1. Upgrade @morojs/engine or use engine: ' +
            "'node' for the http2 server.",
          'ServerInit'
        );
        return { kind: 'engine', engine, requested: mode };
      }
      return { kind: 'http2' };
    }

    return { kind: 'engine', engine, requested: mode };
  }

  /**
   * What server.http3 comes to on the server that is about to run: its value,
   * or undefined. Only the native engine speaks HTTP/3, and only over TLS with
   * the TLS library it carries. An app that asks for it anywhere else is
   * served as it would be without the setting - a client that cannot use
   * HTTP/3 uses HTTP/2 or HTTP/1.1, so nothing stops working - and is told why
   * once.
   */
  private resolveHttp3(
    choice: EngineChoice,
    ssl: ReturnType<typeof normalizeSSLConfig>
  ): true | Http3Config | undefined {
    const wanted = this.config.server?.http3;
    if (!wanted) return undefined;
    let why: string | undefined;
    if (!ssl || !sslIsComplete(ssl)) {
      why = 'it needs server.ssl (a certificate and its key): there is no HTTP/3 without TLS';
    } else if (choice.kind !== 'engine') {
      why = "only the native engine (@morojs/engine, server.engine: 'moro') serves it";
    } else if (choice.engine.capabilities?.http3 !== true) {
      const tls = getEngineTlsInfo(choice.engine.module);
      why =
        tls?.library === 'openssl' && choice.engine.capabilities?.http3 === false
          ? `the engine runs on Node's OpenSSL here (${tls.fallbackReason ?? tls.reason}), and QUIC needs its bundled TLS library`
          : `@morojs/engine ${choice.engine.version ?? 'as installed'} does not have it: update to 1.4.0 or later`;
    } else if (ssl.maxVersion === 'TLSv1.2') {
      why = 'it needs TLS 1.3, which server.ssl.maxVersion rules out';
    }
    if (why === undefined) return wanted;
    this.logger.warn(
      `server.http3 is set, but this app is served without HTTP/3: ${why}`,
      'ServerInit'
    );
    return undefined;
  }

  // Reasons the native engine should not back this app even when loadable:
  // edge/serverless runtimes never use a listening server, and the ws /
  // socket.io adapters attach to a real Node http.Server for upgrades.
  private nativeEngineGate(options: MoroOptions): string | null {
    const runtimeType = (options as any).runtime?.type;
    if (runtimeType && runtimeType !== 'node') {
      return `runtime '${runtimeType}' does not use a Node listening server`;
    }

    const optionsAdapter =
      options.websocket && typeof options.websocket === 'object'
        ? options.websocket.adapter
        : undefined;
    if (optionsAdapter && typeof optionsAdapter.getAdapterName === 'function') {
      const name = optionsAdapter.getAdapterName();
      if (name) {
        return `websocket adapter '${name}' requires the Node.js http server`;
      }
    }

    // 'uws' named the uWebSockets.js adapter (removed in 1.8.24). It always
    // ran on a native engine, so it keeps meaning "the engine's own
    // WebSockets" rather than forcing an app onto the Node.js server.
    const configuredAdapter = this.config.websocket?.adapter;
    if (typeof configuredAdapter === 'string' && configuredAdapter !== 'uws') {
      return `websocket adapter '${configuredAdapter}' requires the Node.js http server`;
    }

    return null;
  }

  /**
   * Parse size string (e.g., "10mb", "5gb") to bytes.
   * Delegates to the shared utility so every server + config path agrees.
   */
  private parseSizeToBytes(size: string | number): number {
    return parseSizeToBytes(size);
  }

  /**
   * Merge HTTP/2 settings from config.server.http2 and the top-level
   * options.http2 (options win — the highest-precedence, back-compat path)
   * into one Http2ServerOptions used by both the engine (ALPN h2) and the
   * MoroHttp2Server fallback.
   */
  private resolveH2Settings(options: MoroOptions): Http2ServerOptions {
    const out: Http2ServerOptions = {};
    const cfg = this.config.server?.http2;
    if (cfg && typeof cfg === 'object') {
      if (cfg.allowHTTP1 !== undefined) out.allowHTTP1 = cfg.allowHTTP1;
      if (cfg.maxSessionMemory !== undefined) out.maxSessionMemory = cfg.maxSessionMemory;
      if (cfg.settings) out.settings = { ...cfg.settings };
    }
    if (typeof options.http2 === 'object') {
      Object.assign(out, options.http2);
      if ((options.http2 as any).settings) {
        out.settings = { ...(out.settings ?? {}), ...(options.http2 as any).settings };
      }
    }
    if (out.allowHTTP1 === undefined) out.allowHTTP1 = true;
    return out;
  }

  /**
   * Resolve every size string in server.limits/timeouts/backlog into one flat
   * object of bytes/ms, built once and passed to whichever server boots. A
   * value left undefined means "use the server's own documented default".
   */
  private buildRuntimeLimits(): RuntimeLimits {
    const s = this.config.server ?? ({} as any);
    const limits = s.limits ?? {};
    const timeouts = s.timeouts ?? {};
    const size = (v: unknown): number | undefined =>
      v === undefined ? undefined : parseSizeToBytes(v as string | number);
    const multipart = limits.multipart ?? {};
    const maxPartHeaderBytes = size(multipart.maxPartHeaderBytes);
    const maxFileSize = size(multipart.maxFileSize);
    // undefined = use that server's own documented default, so omit the key
    // entirely rather than pass an explicit undefined (exactOptionalPropertyTypes).
    const maxHeaderSize = size(limits.maxHeaderSize);
    const wsMaxMessageSize = size(
      limits.wsMaxMessageSize ?? this.config.websocket?.options?.maxPayloadLength
    );
    const wsBackpressureLimit = size(limits.wsBackpressureLimit);
    const writeHighWaterMark = size(limits.writeHighWaterMark);
    const maxPendingBytes = size(limits.maxPendingBytes);
    const responseBackpressureLimit = size(limits.responseBackpressureLimit);
    // false (no budget) is carried as written; a size is resolved to bytes.
    const memoryBudget = limits.memoryBudget === false ? false : size(limits.memoryBudget);
    return {
      maxBodySize: parseSizeToBytes(s.bodySizeLimit ?? '10mb'),
      maxUploadSize: parseSizeToBytes(s.maxUploadSize ?? '100mb'),
      maxConnections: typeof s.maxConnections === 'number' ? s.maxConnections : 0,
      backlog: s.backlog,
      timeouts: {
        request: timeouts.request,
        idle: timeouts.idle,
        keepAlive: timeouts.keepAlive,
        headers: timeouts.headers,
      },
      maxHeaders: limits.maxHeaders,
      ...(maxHeaderSize !== undefined ? { maxHeaderSize } : {}),
      ...(wsMaxMessageSize !== undefined ? { wsMaxMessageSize } : {}),
      ...(wsBackpressureLimit !== undefined ? { wsBackpressureLimit } : {}),
      ...(writeHighWaterMark !== undefined ? { writeHighWaterMark } : {}),
      ...(maxPendingBytes !== undefined ? { maxPendingBytes } : {}),
      ...(responseBackpressureLimit !== undefined ? { responseBackpressureLimit } : {}),
      ...(limits.allowNonAsciiTarget !== undefined
        ? { allowNonAsciiTarget: limits.allowNonAsciiTarget }
        : {}),
      ...(memoryBudget !== undefined ? { memoryBudget } : {}),
      multipart: {
        maxParts: multipart.maxParts,
        maxFiles: multipart.maxFiles,
        ...(maxPartHeaderBytes !== undefined ? { maxPartHeaderBytes } : {}),
        ...(maxFileSize !== undefined ? { maxFileSize } : {}),
      },
      ...(limits.form?.maxFields !== undefined
        ? { form: { maxFields: limits.form.maxFields } }
        : {}),
    };
  }

  // The circuit breaker of one module route handler, or undefined when
  // performance.circuitBreaker.enabled is not set (the default): module
  // routes then run with no breaker at all. Thresholds come from the same
  // config section.
  private getCircuitBreaker(key: string): CircuitBreaker | undefined {
    const settings = this.config.performance?.circuitBreaker;
    if (!settings || settings.enabled !== true) return undefined;
    if (!this.circuitBreakers.has(key)) {
      this.circuitBreakers.set(
        key,
        new CircuitBreaker({
          failureThreshold: settings.failureThreshold ?? 5,
          resetTimeout: settings.resetTimeout ?? 60000,
          monitoringPeriod: settings.monitoringPeriod ?? 10000,
        })
      );
    }
    return this.circuitBreakers.get(key);
  }

  listen(port: number, callback?: () => void): void;
  listen(port: number, host: string, callback?: () => void): void;
  listen(port: number, host?: string | (() => void), callback?: () => void): void {
    // Built-ins enabled in the configuration are created now, so what they
    // report (a missing secret, an unreachable store) is said at start-up
    this.configuredMiddleware?.ready();

    // Certificate watching (server.ssl.watch) starts once the listener is up
    const userCb = typeof host === 'function' ? host : callback;
    const onListening = () => {
      this.startTlsWatch();
      userCb?.();
    };
    if (typeof host === 'function') {
      this.httpServer.listen(port, onListening);
    } else if (host) {
      this.httpServer.listen(port, host, onListening);
    } else {
      this.httpServer.listen(port, onListening);
    }
  }

  // Compatibility method for existing controllers
  set(key: string, _value: any): void {
    if (key === 'io') {
      // Deprecated: Use websocket adapter instead
      this.logger.warn(
        'Setting io instance is deprecated. Use websocket adapter configuration.',
        'Deprecated'
      );
    }
  }

  get(key: string): any {
    if (key === 'io') {
      return this.websocketAdapter;
    }
    return undefined;
  }
}

/** TLS helpers kept out of the class body (no per-instance state). */
const MoroCoreTls = {
  hashMaterial(ssl: { key: string | Buffer; cert: string | Buffer; ca?: Array<string | Buffer> }) {
    const h = crypto.createHash('sha256');
    h.update(ssl.key);
    h.update(ssl.cert);
    for (const ca of ssl.ca ?? []) h.update(ca);
    return h.digest('hex');
  },
};
