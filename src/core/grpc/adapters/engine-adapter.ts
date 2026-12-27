// gRPC served by MoroJS itself (`adapter: 'engine'`): on the application's own
// port beside its HTTP routes, or on a port of its own, and in either case by
// every worker of a cluster. The calls come from @morojs/engine, or from
// Node's HTTP/2 server where there is no engine; no gRPC library is involved
// in serving them, and handlers are given what the 'grpc-js' adapter gives them.

import { markAsUntransferable } from 'worker_threads';
import type { Http2SecureServer, Http2Server, IncomingHttpHeaders, ServerHttp2Stream } from 'http2';
import { createFrameworkLogger } from '../../logger/index.js';
import { requireBuiltin } from '../../utilities/builtin.js';
import { isPackageAvailable, loadNativeEngine } from '../../utilities/package-utils.js';
import { MoroEngineServer, type EngineGrpcBridge } from '../../http/moro-engine-server.js';
import { MoroHttp2Server } from '../../http/http2-server.js';
import type { GrpcAdapter } from '../grpc-adapter.js';
import { findServiceDefinition } from '../grpc-adapter.js';
import { EngineWire, type GrpcEngine } from '../native/engine-wire.js';
import { Http2Wire } from '../native/http2-wire.js';
import { isGrpcRequest } from '../../http/utils/grpc-request.js';
import { Http2Sessions } from '../../http/utils/http2-sessions.js';
import { CallRuntime, type Compress } from '../native/runtime.js';
import {
  HEALTH_PROTO_DESCRIPTOR,
  HEALTH_PROTO_OPTIONS,
  isLoopbackHost,
  jsonDeserialize,
  jsonSerialize,
  loadProtoLoader,
  matchHandlers,
  protoLoadOptions,
  runChain,
  servicesOf,
} from '../service-support.js';
import type {
  GrpcClient,
  GrpcClientOptions,
  GrpcOptions,
  GrpcServer,
  ProtoLoadOptions,
  ServiceDefinition,
  ServiceImplementation,
  ServiceRegistration,
} from '../types.js';
import { HealthCheckStatus } from '../types.js';

/** The application the calls are served for, as far as this adapter needs to know it. */
export interface GrpcHost {
  /** Its HTTP server */
  server: unknown;
  /** Its workers each bind the port they listen on */
  reusePort: boolean;
  /** How long a shutdown waits for what is under way, in milliseconds */
  shutdownTimeout?: number;
}

const DEFAULT_MESSAGE = 4 * 1024 * 1024;
const LONGEST_MESSAGE = 0x7fffffff;
/** Calls one connection may have open at once, unless `maxConcurrentCalls` says how many. */
const CALLS_AT_ONCE = 10_000;

/** The grpc-js channel arguments that mean something here, and what they are called in the engine's HTTP/2 settings. */
const HTTP2_ARGUMENTS: Record<string, string> = {
  'grpc.max_concurrent_streams': 'maxConcurrentStreams',
  'grpc.keepalive_time_ms': 'pingIntervalMs',
  'grpc.keepalive_timeout_ms': 'pingTimeoutMs',
  'grpc.max_connection_age_ms': 'maxConnectionAgeMs',
  'grpc.max_connection_age_grace_ms': 'maxConnectionAgeGraceMs',
  'grpc-node.flow_control_window': 'initialWindowSize',
};

/**
 * The engine adapter for MoroJS
 */
export class EngineGrpcAdapter implements GrpcAdapter {
  private readonly logger = createFrameworkLogger('GRPC_ENGINE');
  private options: GrpcOptions = {};
  private runtime = new CallRuntime(this.logger);
  private protoLoader: any = null;
  private wire: EngineWire | Http2Wire | null = null;
  /** The listener of a port of its own, when it has one */
  private own: { close(done: () => void, drainMs?: number): void } | null = null;
  private started = false;
  private clients: Promise<GrpcAdapter> | null = null;
  private reflectionWarned = false;

  constructor(private readonly host: GrpcHost) {}

  async initialize(options: GrpcOptions): Promise<void> {
    this.options = { ...options };
    if (!isPackageAvailable('@grpc/proto-loader')) {
      throw new Error(
        '@grpc/proto-loader package not found.\n' +
          'It reads your .proto files. Install it with:\n' +
          '  npm install @grpc/proto-loader'
      );
    }
    this.protoLoader = await loadProtoLoader(this.logger);
    const channel = options.channelOptions ?? {};
    this.runtime = new CallRuntime(this.logger, {
      maxReceive:
        channel['grpc.max_receive_message_length'] ??
        options.maxReceiveMessageLength ??
        DEFAULT_MESSAGE,
      maxSend: channel['grpc.max_send_message_length'] ?? options.maxSendMessageLength ?? -1,
    });

    if (channel.interceptors !== undefined) {
      // (Who may call can depend on them: not something to go without)
      throw new Error(
        "gRPC channelOptions.interceptors are for the server of @grpc/grpc-js. With adapter: 'engine' " +
          'put what they do into gRPC middleware: an array of functions in front of the handler.'
      );
    }
    const ignored = Object.keys(channel).filter(
      name =>
        !(name in HTTP2_ARGUMENTS) && !/^grpc\.max_(?:receive|send)_message_length$/.test(name)
    );
    if (ignored.length > 0) {
      this.logger.warn(
        `gRPC channelOptions ${ignored.join(', ')} ${ignored.length > 1 ? 'are' : 'is'} for ` +
          "@grpc/grpc-js and has no effect with adapter: 'engine'.",
        'Init'
      );
    }
  }

  // ---- services ----

  async loadProto(
    protoPath: string,
    packageName?: string,
    options?: ProtoLoadOptions
  ): Promise<ServiceDefinition[]> {
    if (!this.protoLoader) {
      throw new Error('gRPC modules not initialized. Call initialize() first.');
    }
    try {
      const loaded = await this.protoLoader.load(protoPath, protoLoadOptions(options));
      const services = servicesOf(loaded);
      for (const service of services) service.packageName ??= packageName;
      this.logger.info(
        `Loaded proto file: ${protoPath}, found ${services.length} service(s)`,
        'Proto'
      );
      return services;
    } catch (error) {
      this.logger.error(`Failed to load proto file ${protoPath}: ${String(error)}`, 'Proto');
      throw error;
    }
  }

  addService(
    serviceName: string,
    serviceDefinition: ServiceDefinition,
    implementation: ServiceImplementation
  ): ServiceRegistration {
    for (const { name, method, middlewares, handler } of matchHandlers(
      serviceName,
      serviceDefinition,
      implementation,
      this.logger
    )) {
      if (this.runtime.methods.has(method.path)) {
        throw new Error(`Method handler for ${method.path} already provided.`);
      }
      this.runtime.methods.set(method.path, {
        path: method.path,
        name,
        requestStream: method.requestStream,
        responseStream: method.responseStream,
        serialize: method.responseSerialize ?? jsonSerialize,
        deserialize: method.requestDeserialize ?? jsonDeserialize,
        run:
          middlewares.length === 0
            ? (call, callback) => handler.call(implementation, call, callback)
            : (call, callback) => runChain(middlewares, handler, implementation, call, callback),
        calls: 0,
        errors: 0,
        finished: 0,
        milliseconds: 0,
      });
      if (this.wire instanceof EngineWire) this.wire.added(method.path, method.requestStream);
    }
    const methods = Object.keys(serviceDefinition.methods);
    this.logger.info(
      `Service registered: ${serviceName} with ${methods.length} method(s)`,
      'Service'
    );
    return { serviceName, methods };
  }

  enableHealthCheck(): void {
    // grpc.health.v1.Health, with its protobuf serialisers, so that standard
    // health probes can read the answer
    const loaded = this.protoLoader.fromJSON(HEALTH_PROTO_DESCRIPTOR, HEALTH_PROTO_OPTIONS);
    const definition = findServiceDefinition(servicesOf(loaded), 'grpc.health.v1.Health');
    if (!definition)
      throw new Error('Could not build the grpc.health.v1.Health service definition');
    const serving = { status: HealthCheckStatus.SERVING };
    this.addService('Health', definition, {
      Check: (_call, callback) => callback(null, serving),
      Watch: call => call.write?.(serving),
    });
    this.logger.info('Health check service enabled', 'Health');
  }

  enableReflection(): void {
    if (this.reflectionWarned) return;
    this.reflectionWarned = true;
    this.logger.warn(
      'gRPC option `enableReflection` is not implemented and has no effect: no reflection ' +
        'service is registered, so tools such as grpcurl cannot discover services from this ' +
        'server. Give them the .proto files instead.',
      'Reflection'
    );
  }

  // ---- the server ----

  /** Whether the calls come in on the application's own port. */
  get shared(): boolean {
    return this.options.port === undefined;
  }

  async start(): Promise<GrpcServer> {
    if (this.started) throw new Error('gRPC server already started');
    this.runtime.stopped = false;
    const port = this.shared ? this.joinApplication() : await this.listenAlone();
    this.started = true;
    return {
      start: async () => {
        // Already started
      },
      stop: () => this.stop(),
      forceShutdown: () => {
        this.wire?.endAll();
        this.own?.close(() => {}, 0);
        this.own = null;
        this.runtime.stopped = true;
        this.started = false;
      },
      getPort: port,
      getStats: () => this.runtime.stats(),
    };
  }

  // On the application's port. Has to happen before it listens.
  private joinApplication(): () => number {
    const { server } = this.host;
    const port = () => (server as any).getServer?.()?.address?.()?.port ?? 0;
    for (const option of ['credentials', 'host'] as const) {
      // Both say who can connect. Left at a warning, a server meant for local
      // or authenticated clients would be there for everybody.
      if (this.options[option] !== undefined) {
        throw new Error(
          `gRPC option \`${option}\` needs a \`port\`: without one, calls come in on the ` +
            `application's own port, and what holds there is ` +
            (option === 'host' ? 'the host given to listen().' : 'server.ssl.')
        );
      }
    }
    if (this.wire !== null) return port; // (it was stopped, and goes on)
    if (server instanceof MoroEngineServer && server.canServeGrpc) {
      server.enableGrpc(this.engineBridge((server as any)._engine));
    } else if (server instanceof MoroHttp2Server) {
      server.enableGrpc(this.http2Bridge());
    } else {
      throw new Error(
        "gRPC on the application's own port (adapter: 'engine' without `port`) needs " +
          (server instanceof MoroEngineServer
            ? '@morojs/engine 1.4.2 or later'
            : 'HTTP/2, which the server this app runs on does not speak: the native engine is not ' +
              'in use here') +
          '. Set `server: { http2: true }`, which serves it on the Node.js HTTP/2 server where ' +
          'there is no engine, or give grpcInit() a `port` for a listener of its own.'
      );
    }
    this.logger.info("gRPC is served on the app's own port", 'Start');
    return port;
  }

  // On a port of its own
  private listenAlone(): Promise<() => number> {
    const host = (this.options.host || '0.0.0.0').replace(/^\[(.*)\]$/, '$1'); // ([::1], as in a URL)
    const port = this.options.port as number;
    const { rootCerts, privateKey, certChain, requireClientCert, checkServerIdentity } =
      this.options.credentials ?? {};
    const ssl =
      this.options.credentials !== undefined
        ? {
            ...(privateKey ? { key: privateKey } : {}),
            ...(certChain ? { cert: certChain } : {}),
            ...(rootCerts ? { ca: rootCerts } : {}),
            // (`checkServerIdentity` is the earlier name of the same setting)
            ...((requireClientCert ?? checkServerIdentity)
              ? { requestCert: true, rejectUnauthorized: true }
              : {}),
          }
        : undefined;
    if (ssl === undefined && !isLoopbackHost(host)) {
      this.logger.warn(
        `gRPC is listening on ${host}:${port} without TLS: calls and their metadata ` +
          '(tokens included) are sent unencrypted, and any host that can reach the port ' +
          "can call the services. Either set `host: '127.0.0.1'` to accept local " +
          'connections only, or set `credentials` to serve TLS; with `rootCerts` and ' +
          '`requireClientCert: true` in them, only clients holding a certificate you ' +
          'issued can connect.',
        'Start'
      );
    }
    const engine = loadNativeEngine();
    const bound =
      engine?.capabilities?.grpc === true
        ? this.listenOnEngine(engine, host, port, ssl)
        : this.listenOnNode(host, port, ssl);
    return bound.then(actual => {
      this.logger.info(`gRPC server listening on ${host}:${actual}`, 'Start');
      return () => actual;
    });
  }

  private async listenOnEngine(
    engine: NonNullable<ReturnType<typeof loadNativeEngine>>,
    host: string,
    port: number,
    ssl: Record<string, unknown> | undefined
  ): Promise<number> {
    const server = new MoroEngineServer({
      engineModule: engine.module,
      ...(engine.capabilities ? { capabilities: engine.capabilities } : {}),
      ...(ssl ? { ssl } : {}),
      // As grpc-js has it: a connection may be silent for as long as it likes,
      // unless keepaliveTimeMs asks for signs of life
      limits: { timeouts: { idle: 0, request: 300_000 } },
      reusePort: this.host.reusePort,
    });
    server.enableGrpc(this.engineBridge((server as any)._engine));
    // Nothing but calls is served here (grpc-js answers the same)
    server.setRouterHandler((_req, res) => {
      (res as any).status(415).end();
      return true;
    });
    await new Promise<void>(resolve => server.listen(port, host, resolve));
    if (ssl?.requestCert) this.runtime.verified = true;
    this.own = { close: (done, drainMs) => server.close(() => done(), drainMs) };
    return server.getServer()?.address?.()?.port ?? port;
  }

  private listenOnNode(
    host: string,
    port: number,
    ssl: Record<string, unknown> | undefined
  ): Promise<number> {
    this.logger.info('@morojs/engine cannot serve gRPC here: Node.js does (node:http2)', 'Start');
    const http2 = requireBuiltin('http2') as typeof import('http2');
    const settings = this.http2Settings();
    const options = {
      settings: {
        ...(settings.maxConcurrentStreams
          ? { maxConcurrentStreams: settings.maxConcurrentStreams }
          : {}),
        ...(settings.initialWindowSize ? { initialWindowSize: settings.initialWindowSize } : {}),
      },
    };
    const server: Http2Server | Http2SecureServer = ssl
      ? http2.createSecureServer({ ...options, ...(ssl as object) })
      : http2.createServer(options);
    const bridge = this.http2Bridge();
    server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
      if (isGrpcRequest(headers)) bridge.onStream(stream, headers);
      else stream.respond({ ':status': 415 }, { endStream: true });
    });
    const sessions = new Http2Sessions(server);
    server.on('session', session => session.on('error', () => {}));
    this.own = {
      close: (done, drainMs = 2000) => {
        server.close(() => done());
        sessions.close();
        setTimeout(() => {
          bridge.endAll();
          setTimeout(() => sessions.destroy(), 20).unref();
        }, drainMs).unref();
      },
    };
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve((server.address() as { port: number }).port);
      });
    });
  }

  // ---- where the calls come from ----

  private engineBridge(engine: GrpcEngine): EngineGrpcBridge {
    const wire = new EngineWire(engine, this.runtime, chunk => markAsUntransferable(chunk));
    this.wire = wire;
    if (this.options.compression === true) {
      this.runtime.compress = compressWith(engine);
    }
    const { runtime } = this;
    return {
      maxMessageSize: Math.min(runtime.maxReceive, LONGEST_MESSAGE),
      http2: this.http2Settings(),
      get active() {
        return wire.active;
      },
      attach: (serverId, secure) => {
        const ssl = (this.host.server as { _ssl?: Record<string, unknown> } | undefined)?._ssl;
        if (this.shared) {
          runtime.verified =
            secure && ssl?.requestCert === true && ssl.rejectUnauthorized !== false;
        }
        wire.attach(serverId);
      },
      onCall: (reqId, path) => wire.onCall(reqId, path),
      onReadable: reqId => wire.onReadable(reqId),
      onWritable: reqId => wire.onWritable(reqId),
      onAborted: reqId => wire.onAborted(reqId),
      endAll: () => wire.endAll(),
    };
  }

  private http2Bridge(): Parameters<MoroHttp2Server['enableGrpc']>[0] {
    const wire = new Http2Wire(this.runtime);
    this.wire = wire;
    const all = this.http2Settings();
    const unknown = Object.keys(HTTP2_ARGUMENTS).filter(
      name =>
        /Ms$/.test(HTTP2_ARGUMENTS[name] as string) && (HTTP2_ARGUMENTS[name] as string) in all
    );
    if (unknown.length > 0) {
      this.logger.warn(
        "Keepalive and connection age settings of gRPC have no effect on Node.js's HTTP/2 server; " +
          'they need @morojs/engine.',
        'Start'
      );
    }
    if (this.options.compression === true) this.runtime.compress = compressWith(null);
    const settings: { maxConcurrentStreams?: number; initialWindowSize?: number } = {};
    if (all.maxConcurrentStreams) settings.maxConcurrentStreams = all.maxConcurrentStreams;
    if (all.initialWindowSize) settings.initialWindowSize = all.initialWindowSize;
    return {
      settings,
      onStream: (stream, headers) => wire.onStream(stream, headers),
      endAll: () => wire.endAll(),
    };
  }

  // What of the options is about the connection. A gRPC client keeps to one
  // connection and has every call on it: what is plenty for a browser's
  // requests would have calls wait for one another at the client.
  private http2Settings(): Record<string, number> {
    const { options } = this;
    const settings: Record<string, number> = {
      maxConcurrentStreams: options.maxConcurrentCalls || CALLS_AT_ONCE,
    };
    if (options.keepaliveTimeMs) settings.pingIntervalMs = options.keepaliveTimeMs;
    if (options.keepaliveTimeoutMs) settings.pingTimeoutMs = options.keepaliveTimeoutMs;
    for (const [name, value] of Object.entries(options.channelOptions ?? {})) {
      const setting = HTTP2_ARGUMENTS[name];
      if (setting && typeof value === 'number' && value > 0) settings[setting] = value;
    }
    return settings;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    const { own } = this;
    this.own = null;
    // On the application's port the calls under way finish, and no more are
    // taken; the port is the application's to close
    this.runtime.stopped = true;
    if (own !== null) {
      await new Promise<void>(resolve => own.close(resolve, this.host.shutdownTimeout));
      this.runtime.close();
    }
    this.logger.info('gRPC server stopped', 'Stop');
  }

  // ---- clients ----

  /** Clients are grpc-js's, with this adapter as with the other. */
  async createClient(
    protoPath: string,
    serviceName: string,
    options: GrpcClientOptions
  ): Promise<GrpcClient> {
    if (!isPackageAvailable('@grpc/grpc-js')) {
      throw new Error(
        "@grpc/grpc-js package not found.\nServing gRPC with adapter: 'engine' does without it, " +
          'but createGrpcClient() is built on it. Install it with:\n  npm install @grpc/grpc-js'
      );
    }
    this.clients ??= import('./grpc-js-adapter.js').then(async ({ GrpcJsAdapter }) => {
      const adapter = new GrpcJsAdapter();
      await adapter.initialize({});
      return adapter;
    });
    return (await this.clients).createClient(protoPath, serviceName, options);
  }

  getAdapterName(): string {
    return '@morojs/engine';
  }

  async isAvailable(): Promise<boolean> {
    return isPackageAvailable('@grpc/proto-loader');
  }
}

// gzip, by the engine's own compressor where it has one: a fast level either
// way, since every message is compressed for one client only
function compressWith(engine: GrpcEngine | null): Compress {
  const native = engine?.compress;
  if (typeof native === 'function') {
    return message => {
      const packed = native(message, 1);
      return packed === undefined ? null : Buffer.from(packed);
    };
  }
  const zlib = requireBuiltin('zlib') as typeof import('zlib');
  return message => zlib.gzipSync(message, { level: 1 });
}
