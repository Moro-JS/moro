// What the gRPC adapters have in common: reading .proto files, matching a
// service's handlers to its methods, running the middleware in front of them,
// and the status a failed handler is answered with.

import { resolveUserPackage, filePathToImportURL } from '../utilities/package-utils.js';
import type {
  GrpcMethodHandler,
  MethodDefinition,
  ProtoLoadOptions,
  ServiceDefinition,
  ServiceImplementation,
} from './types.js';
import { GrpcStatusCode } from './types.js';

type Logger = {
  info(message: string, context?: string, meta?: any): void;
  warn(message: string, context?: string, meta?: any): void;
  error(message: string, context?: string, meta?: any): void;
};

/**
 * A CommonJS package imported from ESM: its exports are on the namespace when
 * Node can detect them statically, and always on `default`.
 */
export function moduleExports(namespace: any, probe: string): any {
  return namespace && namespace[probe] === undefined && namespace.default
    ? namespace.default
    : namespace;
}

let protoLoader: any = null;

/** The application's @grpc/proto-loader, loaded once. */
export async function loadProtoLoader(logger: Logger): Promise<any> {
  if (!protoLoader) {
    const path = resolveUserPackage('@grpc/proto-loader');
    protoLoader = moduleExports(await import(filePathToImportURL(path)), 'load');
    logger.info('@grpc/proto-loader loaded successfully', 'Init');
  }
  return protoLoader;
}

/** How messages come out of a .proto unless the application says otherwise. */
export function protoLoadOptions(options?: ProtoLoadOptions): Record<string, unknown> {
  return {
    keepCase: options?.keepCase ?? true,
    longs: options?.longs ?? String,
    enums: options?.enums ?? String,
    defaults: options?.defaults ?? true,
    oneofs: options?.oneofs ?? true,
    ...options,
  };
}

/** One method of a service, as proto-loader describes it. */
export function methodDefinition(name: string, path: string, method: any): MethodDefinition {
  const definition: MethodDefinition = {
    path: method.path || path,
    requestStream: method.requestStream || false,
    responseStream: method.responseStream || false,
    requestType: method.requestType,
    responseType: method.responseType,
    originalName: method.originalName || name,
  };
  // The protobuf serialisers of the method, as the .proto defines them
  for (const serialiser of [
    'requestSerialize',
    'requestDeserialize',
    'responseSerialize',
    'responseDeserialize',
  ] as const) {
    if (typeof method[serialiser] === 'function') definition[serialiser] = method[serialiser];
  }
  return definition;
}

/**
 * The services of what proto-loader returns: a flat object of everything the
 * files define, under its qualified name (`acme.inventory.v1.Inventory`). A
 * message or an enum there carries a `format` string; a service is an object
 * of its methods.
 */
export function servicesOf(packageDefinition: Record<string, any>): ServiceDefinition[] {
  const services: ServiceDefinition[] = [];
  for (const [qualified, value] of Object.entries(packageDefinition)) {
    if (!value || typeof value !== 'object' || typeof value.format === 'string') continue;
    const dot = qualified.lastIndexOf('.');
    const methods: ServiceDefinition['methods'] = {};
    for (const [name, method] of Object.entries(value)) {
      if (method && typeof method === 'object') {
        methods[name] = methodDefinition(name, `/${qualified}/${name}`, method);
      }
    }
    services.push({
      serviceName: qualified.slice(dot + 1),
      packageName: dot === -1 ? undefined : qualified.slice(0, dot),
      methods,
    });
  }
  return services;
}

/**
 * grpc.health.v1 (the standard gRPC health checking protocol), as a protobufjs
 * JSON descriptor: the Health service is registered with the same protobuf
 * serialisers any health probe uses.
 */
export const HEALTH_PROTO_DESCRIPTOR = {
  nested: {
    grpc: {
      nested: {
        health: {
          nested: {
            v1: {
              nested: {
                HealthCheckRequest: {
                  fields: { service: { type: 'string', id: 1 } },
                },
                HealthCheckResponse: {
                  fields: { status: { type: 'ServingStatus', id: 1 } },
                  nested: {
                    ServingStatus: {
                      values: { UNKNOWN: 0, SERVING: 1, NOT_SERVING: 2, SERVICE_UNKNOWN: 3 },
                    },
                  },
                },
                Health: {
                  methods: {
                    Check: {
                      requestType: 'HealthCheckRequest',
                      responseType: 'HealthCheckResponse',
                    },
                    Watch: {
                      requestType: 'HealthCheckRequest',
                      responseType: 'HealthCheckResponse',
                      responseStream: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

/** How proto-loader is asked for the health service. */
export const HEALTH_PROTO_OPTIONS = { keepCase: true, enums: String, defaults: true };

// The encoding of a method whose definition carries no protobuf serialisers
export const jsonSerialize = (value: any): Buffer => Buffer.from(JSON.stringify(value));
export const jsonDeserialize = (buffer: Buffer): any => JSON.parse(buffer.toString());

/** Whether a method's messages are protobuf: its definition has all four serialisers. */
export function isProtobuf(method: MethodDefinition): boolean {
  return (
    typeof method.requestSerialize === 'function' &&
    typeof method.requestDeserialize === 'function' &&
    typeof method.responseSerialize === 'function' &&
    typeof method.responseDeserialize === 'function'
  );
}

/** A handler and the method it is for. */
export interface MatchedHandler {
  name: string;
  method: MethodDefinition;
  middlewares: unknown[];
  handler: GrpcMethodHandler;
}

/**
 * The handlers of an implementation, each with its method. A handler is
 * registered under the method's name in the .proto (GetUser) or, as with
 * grpc-js itself, its lower-camel-case form (getUser); the name in the .proto
 * wins where there are both. Handlers that belong to no method, and methods
 * whose messages would not be protobuf, are said so.
 */
export function matchHandlers(
  serviceName: string,
  definition: ServiceDefinition,
  implementation: ServiceImplementation,
  logger: Logger
): MatchedHandler[] {
  const methodByHandlerName = new Map<string, string>();
  const jsonMethods: string[] = [];
  const methodNames = Object.keys(definition.methods);
  for (const [name, method] of Object.entries(definition.methods)) {
    if (!isProtobuf(method)) jsonMethods.push(name);
    if (method.originalName && !methodByHandlerName.has(method.originalName)) {
      methodByHandlerName.set(method.originalName, name);
    }
  }
  for (const name of methodNames) methodByHandlerName.set(name, name);

  if (jsonMethods.length > 0) {
    logger.warn(
      `Service ${serviceName}: no protobuf serialisers for ${jsonMethods.join(', ')} ` +
        '(the definition was not produced by loadProto()). Messages of these methods are ' +
        'sent as JSON, which other gRPC clients and servers cannot read.',
      'Service'
    );
  }

  const matched: MatchedHandler[] = [];
  const unknownHandlers: string[] = [];
  for (const [handlerName, value] of Object.entries(implementation)) {
    const name = methodByHandlerName.get(handlerName);
    const method = name ? definition.methods[name] : undefined;
    if (!name || !method) {
      unknownHandlers.push(handlerName);
      continue;
    }
    if (handlerName !== name && Object.prototype.hasOwnProperty.call(implementation, name)) {
      continue;
    }
    // Every element of an array before the last is a middleware
    const handlers = Array.isArray(value) ? value : [value];
    const handler = handlers[handlers.length - 1];
    if (!handler) continue;
    matched.push({ name, method, middlewares: handlers.slice(0, -1), handler });
  }

  if (unknownHandlers.length > 0) {
    logger.warn(
      `Service ${serviceName}: no method named ${unknownHandlers.join(', ')} in the service ` +
        `definition, so ${unknownHandlers.length === 1 ? 'that handler is' : 'those handlers are'} ` +
        `never called. Methods: ${methodNames.join(', ')}`,
      'Service'
    );
  }
  return matched;
}

/** How a call went that a middleware may have answered in the handler's place. */
export interface ChainOutcome {
  /** The handler was called */
  reached: boolean;
  /** The answer, given before it, was an error */
  failed: boolean;
}

/**
 * Run the middleware of a call in order, then its handler. A middleware stops
 * the chain by throwing, or by answering the call through the callback. One
 * that wraps the rest of the call (a logger, a timer) receives `next` as its
 * third argument and awaits it; passing a callback to next(call, callback)
 * lets it observe the response. The handler runs with the implementation
 * object as `this`, as in grpc-js.
 */
export async function runChain(
  middlewares: unknown[],
  handler: GrpcMethodHandler,
  implementation: ServiceImplementation,
  call: any,
  callback?: (...args: any[]) => any
): Promise<ChainOutcome> {
  const outcome: ChainOutcome = { reached: false, failed: false };
  let answered = false;
  const watched = callback
    ? (...args: any[]) => {
        answered = true;
        outcome.failed = !!args[0];
        return callback(...args);
      }
    : undefined;

  const runFrom = async (index: number, current: any): Promise<void> => {
    for (let i = index; i < middlewares.length; i++) {
      if (answered) return;
      const middleware = middlewares[i];
      if (typeof middleware !== 'function') continue;

      let rest: Promise<void> | undefined;
      const next = (_call?: unknown, replacement?: unknown) =>
        (rest ??= runFrom(i + 1, typeof replacement === 'function' ? replacement : current));
      await (middleware as any)(call, current, next);
      if (rest) {
        // The remainder ran inside this middleware; wait for it even if the
        // middleware did not, so a failure is never dropped
        await rest;
        return;
      }
    }
    if (answered) return;
    outcome.reached = true;
    await handler.call(implementation, call, current === watched ? (callback as any) : current);
  };

  await runFrom(0, watched);
  return outcome;
}

/**
 * The gRPC status code an error carries, if it carries one: an integer `code`
 * from 1 (CANCELLED) to 16 (UNAUTHENTICATED). String codes such as Node's
 * 'ENOENT' and out-of-range numbers are not gRPC statuses.
 */
export function explicitGrpcStatus(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'number' && Number.isInteger(code) && code >= 1 && code <= 16
    ? code
    : undefined;
}

// What a client is told in production about an error the handler did not
// give a status to: the name of the status it was mapped to, nothing more
const GENERIC_STATUS_TEXT: Readonly<Record<number, string>> = {
  [GrpcStatusCode.INTERNAL]: 'Internal server error',
  [GrpcStatusCode.NOT_FOUND]: 'Not found',
  [GrpcStatusCode.UNAUTHENTICATED]: 'Unauthenticated',
  [GrpcStatusCode.PERMISSION_DENIED]: 'Permission denied',
  [GrpcStatusCode.INVALID_ARGUMENT]: 'Invalid argument',
};

/**
 * The status a failed call is answered with.
 *
 * An error that carries a gRPC status code is the handler (or a middleware)
 * speaking to the client: code and message go out as given. Any other error
 * is something that went wrong inside the handler, and its text can hold
 * what a client has no business reading (a file path, a connection string,
 * a query). In production (`NODE_ENV=production`) such an error is logged
 * here and the client gets the status's standard text, as a failed HTTP
 * handler's client gets "Internal server error". Outside production the
 * message goes out, which is what makes a failing call debuggable.
 */
export function failureStatus(error: any, methodName: string | undefined, logger: Logger): any {
  const status: any = {
    code: GrpcStatusCode.INTERNAL,
    message: error instanceof Error ? error.message : String(error),
  };

  // Trailing metadata the error carries travels with the status
  if (error?.metadata && typeof error.metadata.getMap === 'function') {
    status.metadata = error.metadata;
  }

  // An error that already carries a gRPC status code keeps it (the built-in
  // auth and validation middleware set one; so can a handler)
  const explicitCode = explicitGrpcStatus(error);
  if (explicitCode !== undefined) {
    status.code = explicitCode;
    return status;
  }

  // Map common errors to gRPC status codes
  const text = error?.message;
  if (text?.includes?.('not found')) {
    status.code = GrpcStatusCode.NOT_FOUND;
  } else if (text?.includes?.('unauthorized') || text?.includes?.('unauthenticated')) {
    status.code = GrpcStatusCode.UNAUTHENTICATED;
  } else if (text?.includes?.('permission denied')) {
    status.code = GrpcStatusCode.PERMISSION_DENIED;
  } else if (text?.includes?.('invalid')) {
    status.code = GrpcStatusCode.INVALID_ARGUMENT;
  }

  if (process.env.NODE_ENV === 'production') {
    logger.error(
      `gRPC call${methodName ? ` ${methodName}` : ''} failed: ${status.message}`,
      'Handler',
      {
        code: status.code,
        ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
      }
    );
    status.message = GENERIC_STATUS_TEXT[status.code as number] ?? 'Internal server error';
  }

  return status;
}

/**
 * Whether a bind host only accepts connections from this machine:
 * `localhost`, an address in 127.0.0.0/8, or `::1` (with or without brackets).
 */
export function isLoopbackHost(host: string): boolean {
  const name = String(host)
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  return (
    name === 'localhost' ||
    name === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(name) ||
    /^::ffff:127(?:\.\d{1,3}){3}$/.test(name)
  );
}
