// @grpc/grpc-js Adapter Implementation
// High-performance Node.js gRPC implementation

import {
  resolveUserPackage,
  isPackageAvailable,
  filePathToImportURL,
} from '../../utilities/package-utils.js';
import { createFrameworkLogger } from '../../logger/index.js';
import { findServiceDefinition, qualifiedServiceName } from '../grpc-adapter.js';
import type { GrpcAdapter } from '../grpc-adapter.js';
import {
  HEALTH_PROTO_DESCRIPTOR,
  HEALTH_PROTO_OPTIONS,
  failureStatus,
  isLoopbackHost,
  jsonDeserialize,
  jsonSerialize,
  loadProtoLoader,
  matchHandlers,
  methodDefinition,
  moduleExports,
  protoLoadOptions,
  runChain,
} from '../service-support.js';
import type {
  GrpcOptions,
  ServiceImplementation,
  GrpcServer,
  GrpcClient,
  GrpcClientOptions,
  GrpcCredentials,
  ServiceDefinition,
  MethodDefinition,
  ProtoLoadOptions,
  ServiceRegistration,
  GrpcCall,
  GrpcStats,
  HealthCheckResponse,
} from '../types.js';
import { HealthCheckStatus } from '../types.js';

// (They were defined here before there was a second adapter)
export { explicitGrpcStatus, isLoopbackHost } from '../service-support.js';

// Lazy-loaded gRPC modules, shared by every adapter instance
let loadedGrpcJs: any = null;

/**
 * @grpc/grpc-js adapter for MoroJS
 * Provides full gRPC support for Node.js applications
 */
export class GrpcJsAdapter implements GrpcAdapter {
  private server: any; // grpc.Server instance
  // The @grpc/grpc-js and @grpc/proto-loader modules, set by initialize()
  private grpcJs: any = null;
  private protoLoader: any = null;
  private options: GrpcOptions = {};
  private logger = createFrameworkLogger('GRPC_JS');
  private serviceRegistrations = new Map<string, ServiceRegistration>();
  private stats: GrpcStats = {
    totalCalls: 0,
    activeCalls: 0,
    successfulCalls: 0,
    failedCalls: 0,
    averageLatency: 0,
    byMethod: {},
  };
  private isStarted = false;
  private boundAddress: string = '';
  private reflectionWarned = false;

  async initialize(options: GrpcOptions): Promise<void> {
    this.options = { ...options };

    try {
      // Lazy load @grpc/grpc-js
      if (!loadedGrpcJs) {
        const grpcPath = resolveUserPackage('@grpc/grpc-js');
        loadedGrpcJs = moduleExports(await import(filePathToImportURL(grpcPath)), 'Server');
        this.logger.info('@grpc/grpc-js loaded successfully', 'Init');
      }
      this.grpcJs = loadedGrpcJs;

      this.protoLoader = await loadProtoLoader(this.logger);

      // Create gRPC server with options
      const serverOptions: any = {};

      if (options.maxReceiveMessageLength) {
        serverOptions['grpc.max_receive_message_length'] = options.maxReceiveMessageLength;
      }
      if (options.maxSendMessageLength) {
        serverOptions['grpc.max_send_message_length'] = options.maxSendMessageLength;
      }
      if (options.maxConcurrentCalls) {
        serverOptions['grpc.max_concurrent_streams'] = options.maxConcurrentCalls;
      }
      if (options.keepaliveTimeMs) {
        serverOptions['grpc.keepalive_time_ms'] = options.keepaliveTimeMs;
      }
      if (options.keepaliveTimeoutMs) {
        serverOptions['grpc.keepalive_timeout_ms'] = options.keepaliveTimeoutMs;
      }
      if (options.keepalivePermitWithoutCalls !== undefined) {
        serverOptions['grpc.keepalive_permit_without_calls'] = options.keepalivePermitWithoutCalls
          ? 1
          : 0;
      }

      // Merge with custom channel options
      const channelOptions = { ...serverOptions, ...options.channelOptions };

      this.server = new this.grpcJs.Server(channelOptions);

      this.logger.info('gRPC server created', 'Init');
    } catch (error) {
      throw new Error(
        'Failed to load @grpc/grpc-js (optional dependency)\n' +
          'To use gRPC, install the required packages:\n' +
          '  npm install @grpc/grpc-js @grpc/proto-loader\n' +
          'Error: ' +
          (error instanceof Error ? error.message : String(error))
      );
    }
  }

  async loadProto(
    protoPath: string,
    packageName?: string,
    options?: ProtoLoadOptions
  ): Promise<ServiceDefinition[]> {
    if (!this.protoLoader || !this.grpcJs) {
      throw new Error('gRPC modules not initialized. Call initialize() first.');
    }

    try {
      // Load proto file
      const packageDefinition = await this.protoLoader.load(protoPath, protoLoadOptions(options));
      const services = this.collectServices(
        this.grpcJs.loadPackageDefinition(packageDefinition),
        packageName
      );

      this.logger.info(
        `Loaded proto file: ${protoPath}, found ${services.length} service(s)`,
        'Proto'
      );

      return services;
    } catch (error) {
      this.logger.error(`Failed to load proto file ${protoPath}: ${error}`, 'Proto');
      throw error;
    }
  }

  /**
   * The services of a loaded package definition.
   *
   * grpc.loadPackageDefinition() returns nested namespaces (plain objects, one
   * level per package segment). In them a service is its client constructor: a
   * function whose `service` member maps each method to its path, streaming
   * mode and protobuf serialisers. Message and enum types are objects that
   * carry a `format` string; they hold no services.
   */
  private collectServices(descriptor: any, defaultPackage?: string): ServiceDefinition[] {
    const services: ServiceDefinition[] = [];

    const walk = (namespace: any, currentPackage: string): void => {
      if (!namespace || typeof namespace !== 'object') return;

      for (const [key, value] of Object.entries(namespace)) {
        if (!value) continue;

        if (typeof value === 'function') {
          const loaded = (value as any).service;
          if (!loaded || typeof loaded !== 'object') continue;

          const serviceDef: ServiceDefinition = {
            serviceName: key,
            packageName: currentPackage || defaultPackage,
            methods: {},
          };

          for (const [methodName, methodDef] of Object.entries(loaded)) {
            if (!methodDef || typeof methodDef !== 'object') continue;
            serviceDef.methods[methodName] = methodDefinition(
              methodName,
              `/${currentPackage ? currentPackage + '.' : ''}${key}/${methodName}`,
              methodDef
            );
          }

          services.push(serviceDef);
        } else if (typeof value === 'object' && typeof (value as any).format !== 'string') {
          // A nested package
          walk(value, currentPackage ? `${currentPackage}.${key}` : key);
        }
      }
    };

    walk(descriptor, '');
    return services;
  }

  addService(
    serviceName: string,
    serviceDefinition: ServiceDefinition,
    implementation: ServiceImplementation
  ): ServiceRegistration {
    if (!this.server) {
      throw new Error('gRPC server not initialized. Call initialize() first.');
    }

    try {
      // Build service definition for grpc-js
      const grpcServiceDef: any = {};
      const methodNames = Object.keys(serviceDefinition.methods);
      for (const [methodName, methodDef] of Object.entries(serviceDefinition.methods)) {
        grpcServiceDef[methodName] = this.wireFormat(methodDef);
      }

      // Wrap implementation handlers with stats tracking
      const wrappedImplementation: any = {};
      for (const { name, method, middlewares, handler } of matchHandlers(
        serviceName,
        serviceDefinition,
        implementation,
        this.logger
      )) {
        wrappedImplementation[name] = async (call: any, callback?: any) => {
          const startTime = Date.now();
          this.stats.totalCalls++;
          this.stats.activeCalls++;
          const methodStats = (this.stats.byMethod[name] ??= {
            calls: 0,
            errors: 0,
            averageLatency: 0,
          });
          methodStats.calls++;

          try {
            if (middlewares.length > 0) {
              // Lets a logging middleware name the method it is reporting on
              if (call && call.methodPath === undefined) call.methodPath = method.path;
              const outcome = await runChain(middlewares, handler, implementation, call, callback);
              // Answered by a middleware, with an error: the handler never ran
              if (!outcome.reached && outcome.failed) {
                this.stats.failedCalls++;
                methodStats.errors++;
                return;
              }
            } else {
              // The handler runs with the implementation object as `this`, as in grpc-js
              await handler.call(implementation, call, callback);
            }
            this.stats.successfulCalls++;
            this.updateAverageLatency(Date.now() - startTime, name);
          } catch (error) {
            this.stats.failedCalls++;
            methodStats.errors++;
            const grpcError = failureStatus(error, name, this.logger);
            if (callback) callback(grpcError);
            else call.emit('error', grpcError);
          } finally {
            this.stats.activeCalls--;
          }
        };
      }

      // Add service to server
      this.server.addService(grpcServiceDef, wrappedImplementation);

      const registration: ServiceRegistration = {
        serviceName,
        methods: methodNames,
      };

      this.serviceRegistrations.set(serviceName, registration);

      this.logger.info(
        `Service registered: ${serviceName} with ${methodNames.length} method(s)`,
        'Service'
      );

      return registration;
    } catch (error) {
      this.logger.error(`Failed to register service ${serviceName}: ${error}`, 'Service');
      throw error;
    }
  }

  async start(): Promise<GrpcServer> {
    if (!this.server) {
      throw new Error('gRPC server not initialized. Call initialize() first.');
    }

    if (this.isStarted) {
      throw new Error('gRPC server already started');
    }

    return new Promise((resolve, reject) => {
      try {
        const host = this.options.host || '0.0.0.0';
        const port = this.options.port || 50051;
        const address = `${host}:${port}`;

        // Setup credentials
        let credentials: any;

        if (this.options.credentials) {
          const { rootCerts, privateKey, certChain } = this.options.credentials;
          // `checkServerIdentity` is the earlier name of the same setting
          const requireClientCert =
            this.options.credentials.requireClientCert ??
            this.options.credentials.checkServerIdentity ??
            false;
          credentials = this.grpcJs.ServerCredentials.createSsl(
            rootCerts || null,
            privateKey && certChain
              ? [
                  {
                    private_key: privateKey,
                    cert_chain: certChain,
                  },
                ]
              : [],
            requireClientCert
          );
          this.logger.info('Using SSL/TLS credentials', 'Start');
        } else {
          credentials = this.grpcJs.ServerCredentials.createInsecure();
          this.logger.info('Using insecure credentials', 'Start');
          if (!isLoopbackHost(host)) {
            this.logger.warn(
              `gRPC is listening on ${address} without TLS: calls and their metadata ` +
                '(tokens included) are sent unencrypted, and any host that can reach the port ' +
                "can call the services. Either set `host: '127.0.0.1'` to accept local " +
                'connections only, or set `credentials` to serve TLS; with `rootCerts` and ' +
                '`requireClientCert: true` in them, only clients holding a certificate you ' +
                'issued can connect.',
              'Start'
            );
          }
        }

        // Bind and start server
        this.server.bindAsync(address, credentials, (error: Error | null, port: number) => {
          if (error) {
            this.logger.error(`Failed to bind server: ${error.message}`, 'Start');
            reject(error);
            return;
          }

          this.boundAddress = `${host}:${port}`;
          this.isStarted = true;

          this.logger.info(`gRPC server listening on ${this.boundAddress}`, 'Start');

          const serverInstance: GrpcServer = {
            start: async () => {
              // Already started
            },
            stop: async () => {
              await this.stop();
            },
            forceShutdown: () => {
              this.server?.forceShutdown();
              this.isStarted = false;
            },
            getPort: () => port,
            getStats: () => ({ ...this.stats }),
          };

          resolve(serverInstance);
        });
      } catch (error) {
        this.logger.error(`Failed to start gRPC server: ${error}`, 'Start');
        reject(error);
      }
    });
  }

  async stop(): Promise<void> {
    if (!this.server || !this.isStarted) {
      return;
    }

    return new Promise((resolve, reject) => {
      this.server.tryShutdown((error: Error | null) => {
        if (error) {
          this.logger.error(`Error during shutdown: ${error.message}`, 'Stop');
          reject(error);
          return;
        }

        this.isStarted = false;
        this.logger.info('gRPC server stopped gracefully', 'Stop');
        resolve();
      });
    });
  }

  async createClient(
    protoPath: string,
    serviceName: string,
    options: GrpcClientOptions
  ): Promise<GrpcClient> {
    if (!this.grpcJs) {
      throw new Error('gRPC modules not initialized. Call initialize() first.');
    }

    try {
      // Load proto file
      const services = await this.loadProto(protoPath);
      const serviceDefinition = findServiceDefinition(services, serviceName);

      if (!serviceDefinition) {
        throw new Error(
          `Service ${serviceName} not found in proto file ${protoPath}. Available services: ${services.map(qualifiedServiceName).join(', ')}`
        );
      }

      // Setup credentials
      const credentials = this.clientCredentials(options.credentials);

      // Build client options
      const clientOptions: any = {};

      if (options.maxReceiveMessageLength) {
        clientOptions['grpc.max_receive_message_length'] = options.maxReceiveMessageLength;
      }
      if (options.maxSendMessageLength) {
        clientOptions['grpc.max_send_message_length'] = options.maxSendMessageLength;
      }

      // Custom channel options, as on the server
      Object.assign(clientOptions, options.channelOptions);

      // Accepted by GrpcClientOptions, applied by nothing
      for (const unapplied of ['deadline', 'interceptors'] as const) {
        if (options[unapplied] !== undefined) {
          this.logger.warn(
            `gRPC client option \`${unapplied}\` is not implemented and has no effect. Pass ` +
              `\`{ ${unapplied} }\` in the call options of each call instead: ` +
              `client.Method(request, { ${unapplied} }).`,
            'Client'
          );
        }
      }

      // Create client stub
      const ClientConstructor = this.buildClientConstructor(serviceDefinition);
      const client = new ClientConstructor(options.address, credentials, clientOptions);

      this.logger.info(`Created gRPC client for ${serviceName} at ${options.address}`, 'Client');

      return client as GrpcClient;
    } catch (error) {
      this.logger.error(`Failed to create gRPC client: ${error}`, 'Client');
      throw error;
    }
  }

  enableHealthCheck(): void {
    if (!this.server) {
      throw new Error('gRPC server not initialized. Call initialize() first.');
    }

    // Implement standard gRPC health checking protocol
    const healthService = {
      Check: (call: GrpcCall, callback: any) => {
        const response: HealthCheckResponse = {
          status: HealthCheckStatus.SERVING,
        };
        callback(null, response);
      },
      Watch: (call: GrpcCall) => {
        // Server streaming health check
        const response: HealthCheckResponse = {
          status: HealthCheckStatus.SERVING,
        };
        call.write?.(response);
      },
    };

    // grpc.health.v1.Health with its protobuf serialisers, so that standard
    // health probes can read the answer
    const healthPackage = this.protoLoader.fromJSON(HEALTH_PROTO_DESCRIPTOR, HEALTH_PROTO_OPTIONS);
    const healthServiceDef = findServiceDefinition(
      this.collectServices(this.grpcJs.loadPackageDefinition(healthPackage)),
      'grpc.health.v1.Health'
    );
    if (!healthServiceDef) {
      throw new Error('Could not build the grpc.health.v1.Health service definition');
    }

    this.addService('Health', healthServiceDef, healthService);
    this.logger.info('Health check service enabled', 'Health');
  }

  enableReflection(): void {
    if (!this.server) {
      throw new Error('gRPC server not initialized. Call initialize() first.');
    }

    // Server reflection (what lets grpcurl and similar tools discover
    // services) is not implemented: no reflection service is registered.
    if (this.reflectionWarned) return;
    this.reflectionWarned = true;
    this.logger.warn(
      'gRPC option `enableReflection` is not implemented and has no effect: no reflection ' +
        'service is registered, so tools such as grpcurl cannot discover services from this ' +
        'server. Give them the .proto files instead.',
      'Reflection'
    );
  }

  getAdapterName(): string {
    return '@grpc/grpc-js';
  }

  async isAvailable(): Promise<boolean> {
    return isPackageAvailable('@grpc/grpc-js') && isPackageAvailable('@grpc/proto-loader');
  }

  private updateAverageLatency(latency: number, methodName: string): void {
    const totalCalls = this.stats.totalCalls;
    this.stats.averageLatency =
      (this.stats.averageLatency * (totalCalls - 1) + latency) / totalCalls;

    const methodStats = this.stats.byMethod[methodName];
    if (!methodStats) return;
    const methodCalls = methodStats.calls;
    methodStats.averageLatency =
      (methodStats.averageLatency * (methodCalls - 1) + latency) / methodCalls;
  }

  /**
   * What grpc-js needs to know about a method: its path, streaming mode and
   * serialisers. The serialisers are the protobuf ones the loaded .proto
   * carries. A definition built by hand, without them, keeps the JSON encoding
   * such definitions have always had.
   */
  private wireFormat(methodDef: MethodDefinition): any {
    const definition: any = {
      path: methodDef.path,
      requestStream: methodDef.requestStream,
      responseStream: methodDef.responseStream,
      requestSerialize: methodDef.requestSerialize ?? jsonSerialize,
      requestDeserialize: methodDef.requestDeserialize ?? jsonDeserialize,
      responseSerialize: methodDef.responseSerialize ?? jsonSerialize,
      responseDeserialize: methodDef.responseDeserialize ?? jsonDeserialize,
    };
    if (methodDef.originalName) {
      definition.originalName = methodDef.originalName;
    }
    return definition;
  }

  /**
   * Channel credentials for a client. No `credentials`, or the string
   * 'insecure', is a plaintext channel. A grpc-js ChannelCredentials object
   * (grpc.credentials.createInsecure(), createSsl(), ...) is used as given.
   * PEM contents `{ rootCerts, privateKey, certChain }` make a TLS channel.
   */
  private clientCredentials(value: unknown): any {
    const grpc = this.grpcJs;

    if (!value || value === 'insecure') {
      return grpc.credentials.createInsecure();
    }

    if (
      (typeof grpc.ChannelCredentials === 'function' && value instanceof grpc.ChannelCredentials) ||
      typeof (value as { _isSecure?: unknown })._isSecure === 'function'
    ) {
      return value;
    }

    const { rootCerts, privateKey, certChain } = value as GrpcCredentials;
    return grpc.credentials.createSsl(rootCerts, privateKey, certChain);
  }

  private buildClientConstructor(serviceDefinition: ServiceDefinition): any {
    if (!this.grpcJs) {
      throw new Error('gRPC modules not initialized');
    }

    const methodsDefinition: any = {};

    for (const [methodName, methodDef] of Object.entries(serviceDefinition.methods)) {
      methodsDefinition[methodName] = this.wireFormat(methodDef);
    }

    const Client = this.grpcJs.makeGenericClientConstructor(
      methodsDefinition,
      serviceDefinition.serviceName
    );

    // A unary method called without a callback returns a promise of the
    // response; with a callback it behaves as grpc-js defines it. Streaming
    // methods are left as they are: they return the grpc-js call stream.
    for (const [methodName, methodDef] of Object.entries(serviceDefinition.methods)) {
      if (methodDef.requestStream || methodDef.responseStream) continue;

      const callbackForm = Client.prototype[methodName];
      if (typeof callbackForm !== 'function') continue;

      const method = function (this: unknown, ...args: any[]) {
        if (typeof args[args.length - 1] === 'function') {
          return callbackForm.apply(this, args);
        }
        return new Promise((resolve, reject) => {
          callbackForm.call(this, ...args, (error: unknown, response: unknown) => {
            if (error) reject(error);
            else resolve(response);
          });
        });
      };
      // grpc-js keeps the method's attributes (path, serialisers) on the function
      Object.assign(method, callbackForm);

      const alias = methodDef.originalName;
      if (alias && alias !== methodName && Client.prototype[alias] === callbackForm) {
        Client.prototype[alias] = method;
      }
      Client.prototype[methodName] = method;
    }

    return Client;
  }
}
