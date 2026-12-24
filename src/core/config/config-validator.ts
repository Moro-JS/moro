/**
 * Configuration Validator - Type-Safe Schema Validation
 *
 * This module provides runtime validation for configuration objects using
 * simple TypeScript functions that match the type definitions exactly.
 */

import { AppConfig, OriginFunction } from '../../types/config.js';
import { createFrameworkLogger } from '../logger/index.js';
import {
  readTicketKeys,
  unappliedSSLKeys,
  unappliedSSLKeysWarning,
} from '../http/utils/ssl-config.js';
import { compileTrustProxy } from '../http/utils/trust-proxy.js';
import { DEFAULT_REQUEST_TIMEOUT_MS, parseSizeToBytes } from '../http/utils/size.js';

const logger = createFrameworkLogger('ConfigValidator');

/**
 * Configuration validation error with detailed context
 */
export class ConfigValidationError extends Error {
  /**
   * The rejected value, exactly as it was given. Readable as `error.value`,
   * but not enumerable: Node prints an uncaught error together with its
   * enumerable properties, and the rejected value can be a TLS key, a
   * passphrase or a database password.
   */
  declare public readonly value: unknown;

  constructor(
    public readonly field: string,
    value: unknown,
    public readonly expectedType: string,
    message: string
  ) {
    super(`Configuration validation failed for '${field}': ${message}`);
    this.name = 'ConfigValidationError';
    Object.defineProperty(this, 'value', {
      value,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }
}

/**
 * Settings that are accepted but do not mean what was written. They are
 * collected while one configuration is validated and reported together, one
 * warning per kind, once that configuration has been accepted.
 */
interface ValidationNotes {
  /** Size strings the size parser cannot read */
  sizes: string[];
  /** Numeric settings given as null, a blank string or a boolean */
  numbers: string[];
  /** server.timeout applied because server.timeouts.request was not given */
  timeout: string | null;
}

let notes: ValidationNotes = { sizes: [], numbers: [], timeout: null };

function describeValue(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : String(value);
}

function reportValidationNotes(collected: ValidationNotes): void {
  if (collected.timeout) {
    logger.warn(collected.timeout);
  }
  if (collected.sizes.length > 0) {
    logger.warn(
      'Size settings that cannot be read as a size are replaced by a fallback: ' +
        `${collected.sizes.join('; ')}. ` +
        "Write a number of bytes, or digits followed by b, kb, mb or gb with nothing after the unit ('512kb', '10mb')."
    );
  }
  if (collected.numbers.length > 0) {
    logger.warn(
      'Numeric settings given as null, an empty string or a boolean are converted, not rejected: ' +
        `${collected.numbers.join('; ')}. ` +
        'For most limits and timeouts 0 means unlimited or disabled. Write the number that is meant.'
    );
  }
}

/**
 * Validate and normalize a complete configuration object
 * This ensures type safety and provides helpful error messages
 */
export function validateConfig(config: any): AppConfig {
  logger.debug('Validating configuration');

  notes = { sizes: [], numbers: [], timeout: null };

  try {
    const validatedConfig: AppConfig = {
      server: validateServerConfig(config.server, 'server'),
      serviceDiscovery: validateServiceDiscoveryConfig(config.serviceDiscovery, 'serviceDiscovery'),
      database: validateDatabaseConfig(config.database, 'database'),
      modules: validateModuleDefaultsConfig(config.modules, 'modules'),
      routing: validateRoutingConfig(config.routing, 'routing'),
      logging: validateLoggingConfig(config.logging, 'logging'),
      security: validateSecurityConfig(config.security, 'security'),
      external: validateExternalServicesConfig(config.external, 'external'),
      performance: validatePerformanceConfig(config.performance, 'performance'),
      websocket: validateWebSocketConfig(config.websocket, 'websocket'),
      jobs: validateJobsConfig(config.jobs, 'jobs'),
      queue: validateQueueConfig(config.queue, 'queue'),
    };

    logger.debug('Configuration validation successful');
    reportValidationNotes(notes);
    return validatedConfig;
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      // error.message already reads "Configuration validation failed for '<field>': <reason>"
      logger.error(`❌ ${error.message}`);

      // Provide helpful hints
      provideValidationHints(error);

      throw error;
    }

    logger.error(`❌ Unexpected configuration validation error: ${String(error)}`);
    throw new Error(`Configuration validation failed: ${String(error)}`);
  }
}

/**
 * Validate server configuration
 */
function validateServerConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Server configuration must be an object'
    );
  }

  const result: any = {
    port: validatePort(config.port, `${path}.port`),
    host: validateString(config.host, `${path}.host`),
    // min 0: 0 = unlimited / disabled (these were never applied before, so 0
    // preserves the historical observed behavior — see schema.ts).
    maxConnections: validateNumber(config.maxConnections, `${path}.maxConnections`, { min: 0 }),
    timeout: validateNumber(config.timeout, `${path}.timeout`, { min: 0 }),
    bodySizeLimit: validateBodySize(config.bodySizeLimit, `${path}.bodySizeLimit`),
    maxUploadSize: validateBodySize(config.maxUploadSize, `${path}.maxUploadSize`),
    requestTracking: {
      enabled: validateBoolean(config.requestTracking?.enabled, `${path}.requestTracking.enabled`),
    },
    requestLogging: {
      enabled: validateBoolean(config.requestLogging?.enabled, `${path}.requestLogging.enabled`),
    },
    errorBoundary: {
      enabled: validateBoolean(config.errorBoundary?.enabled, `${path}.errorBoundary.enabled`),
    },
  };

  // Per-phase timeouts (all ms, >= 0; an explicit 0 disables that timeout).
  const timeouts =
    config.timeouts !== undefined
      ? validateServerTimeouts(config.timeouts, `${path}.timeouts`)
      : {};
  // The request timeout is resolved here, after every source has been merged,
  // because the schema defaults carry no timeouts.request: a value present at
  // this point is one the configuration gave (0 included). When it gave none,
  // the deprecated `timeout` is the request timeout if it is set, and the
  // default applies otherwise.
  if (timeouts.request === undefined) {
    if (result.timeout > 0) {
      timeouts.request = result.timeout;
      notes.timeout =
        `${path}.timeout is deprecated: its value (${result.timeout} ms) is applied as ` +
        `${path}.timeouts.request. Write ${path}.timeouts.request instead.`;
    } else {
      timeouts.request = DEFAULT_REQUEST_TIMEOUT_MS;
    }
  }
  result.timeouts = timeouts;

  // Optional fine-grained limits.
  if (config.limits !== undefined) {
    result.limits = validateServerLimits(config.limits, `${path}.limits`);
  }
  // Optional TCP backlog.
  if (config.backlog !== undefined) {
    result.backlog = validateNumber(config.backlog, `${path}.backlog`, { min: 0 });
  }
  // Optional HTTP/2 (boolean or options object).
  if (config.http2 !== undefined) {
    result.http2 = validateHttp2Config(config.http2, `${path}.http2`);
  }
  // Optional HTTP/3 (boolean or options object).
  if (config.http3 !== undefined) {
    result.http3 = validateHttp3Config(config.http3, `${path}.http3`);
  }

  // Optional HTTP engine selection ('moro' | 'node'). 'uws' named the
  // uWebSockets.js engine, removed in 1.8.24: it is still accepted so that an
  // existing configuration keeps booting, and the framework runs such an app
  // on the Moro engine and says so (framework.ts resolveEngineMode).
  if (config.engine !== undefined) {
    // Map legacy values from the earlier 'auto'/'native' scheme to 'moro'
    let engine = config.engine;
    if (engine === 'auto' || engine === 'native') {
      logger.warn(`${path}.engine: '${engine}' is deprecated - use 'moro' (Moro's native engine)`);
      engine = 'moro';
    }
    result.engine = validateEnum(engine, ['moro', 'node', 'uws'], `${path}.engine`);
  }

  if (config.lendBodies !== undefined) {
    result.lendBodies = validateBoolean(config.lendBodies, `${path}.lendBodies`);
  }

  // Process-signal handling, read when the server starts listening.
  if (config.gracefulShutdown !== undefined) {
    result.gracefulShutdown = validateBoolean(config.gracefulShutdown, `${path}.gracefulShutdown`);
  }
  if (config.handleUncaught !== undefined) {
    result.handleUncaught = validateBoolean(config.handleUncaught, `${path}.handleUncaught`);
  }
  // How long a shutdown serves on (delay) and waits for requests in flight
  // (timeout), in ms. Both are timer delays: at most what a timer can hold.
  if (config.shutdown !== undefined) {
    if (typeof config.shutdown !== 'object' || config.shutdown === null) {
      throw new ConfigValidationError(
        `${path}.shutdown`,
        config.shutdown,
        'object',
        'shutdown must be an object: { delay, timeout }'
      );
    }
    result.shutdown = {};
    for (const key of ['delay', 'timeout'] as const) {
      if (config.shutdown[key] !== undefined) {
        result.shutdown[key] = validateNumber(config.shutdown[key], `${path}.shutdown.${key}`, {
          min: 0,
          max: 2_147_483_647,
        });
      }
    }
  }

  // The oldest spelling of engine: 'uws'. Accepted for the same reason and
  // handled in the same place.
  if (config.useUWebSockets !== undefined) {
    result.useUWebSockets = validateBoolean(config.useUWebSockets, `${path}.useUWebSockets`);
  }

  // Optional SSL configuration
  if (config.ssl !== undefined) {
    result.ssl = validateSSLConfig(config.ssl, `${path}.ssl`);
  }

  // Optional trusted-proxy setting. Left out of the result when absent: the
  // servers tell "not set" (forwarded headers handled as before the setting
  // existed) from an explicit `false` (no proxy is trusted).
  if (config.trustProxy !== undefined && config.trustProxy !== null) {
    result.trustProxy = validateTrustProxy(config.trustProxy, `${path}.trustProxy`);
  }

  return result;
}

/**
 * Validate server.trustProxy: true, false, a hop count, an address / CIDR
 * range / range name, or a list of those. The value is compiled once here so
 * that a mistyped address stops start-up instead of trusting nothing.
 */
function validateTrustProxy(value: any, path: string): boolean | number | string | string[] {
  try {
    compileTrustProxy(value);
  } catch (error) {
    throw new ConfigValidationError(
      path,
      value,
      'boolean | number | string | string[]',
      error instanceof Error ? error.message : String(error)
    );
  }
  return Array.isArray(value) ? [...value] : value;
}

/**
 * Validate the unified SSL configuration (superset of both historical
 * shapes). Passes recognized keys through, folds the file-path aliases, and
 * rejects a partial key-without-cert (or vice versa) so a half-configured TLS
 * server fails loudly at boot instead of silently serving plaintext.
 */
function validateSSLConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(path, config, 'object', 'SSL configuration must be an object');
  }

  // Only the keys read below are carried into the validated config. A TLS
  // option that is set and then dropped changes what the operator believes
  // the listener enforces, so each one is named at start-up.
  const unapplied = unappliedSSLKeys(config);
  if (unapplied.length > 0) {
    logger.warn(unappliedSSLKeysWarning(path, unapplied));
  }

  const result: any = {};
  // File-path shape (both the key_file_name and the keyFile spellings).
  if (config.keyFile !== undefined)
    result.keyFile = validateString(config.keyFile, `${path}.keyFile`);
  if (config.certFile !== undefined)
    result.certFile = validateString(config.certFile, `${path}.certFile`);
  if (config.key_file_name !== undefined) {
    result.key_file_name = validateString(config.key_file_name, `${path}.key_file_name`);
  }
  if (config.cert_file_name !== undefined) {
    result.cert_file_name = validateString(config.cert_file_name, `${path}.cert_file_name`);
  }
  if (config.ca_file_name !== undefined) result.ca_file_name = config.ca_file_name;
  if (config.caFile !== undefined) result.caFile = config.caFile;
  // Inline-PEM shape (string or Buffer — pass through without stringifying).
  if (config.key !== undefined) result.key = config.key;
  if (config.cert !== undefined) result.cert = config.cert;
  if (config.ca !== undefined) result.ca = config.ca;
  if (config.passphrase !== undefined) {
    result.passphrase = validateString(config.passphrase, `${path}.passphrase`);
  }
  if (config.minVersion !== undefined) {
    result.minVersion = validateEnum(
      config.minVersion,
      ['TLSv1.2', 'TLSv1.3'],
      `${path}.minVersion`
    );
  }
  if (config.library !== undefined) {
    result.library = validateEnum(
      config.library,
      ['boringssl', 'openssl', 'auto'],
      `${path}.library`
    );
  }
  if (config.requestCert !== undefined) {
    result.requestCert = validateBoolean(config.requestCert, `${path}.requestCert`);
  }
  // Certificate rotation on file change: true, or { debounceMs }
  if (config.watch !== undefined) {
    if (typeof config.watch === 'boolean') {
      result.watch = config.watch;
    } else if (config.watch && typeof config.watch === 'object') {
      result.watch = {};
      if (config.watch.debounceMs !== undefined) {
        result.watch.debounceMs = validateNumber(
          config.watch.debounceMs,
          `${path}.watch.debounceMs`,
          { min: 1 }
        );
      }
    } else {
      throw new ConfigValidationError(
        `${path}.watch`,
        config.watch,
        'boolean | { debounceMs }',
        'ssl.watch must be a boolean or an object'
      );
    }
  }
  if (config.rejectUnauthorized !== undefined) {
    result.rejectUnauthorized = validateBoolean(
      config.rejectUnauthorized,
      `${path}.rejectUnauthorized`
    );
  }
  // Handshake policy, handed to the TLS layer as written (Node's
  // tls.createSecureContext meanings)
  if (config.maxVersion !== undefined) {
    result.maxVersion = validateEnum(
      config.maxVersion,
      ['TLSv1.2', 'TLSv1.3'],
      `${path}.maxVersion`
    );
    if (result.minVersion === 'TLSv1.3' && result.maxVersion === 'TLSv1.2') {
      throw new ConfigValidationError(
        `${path}.maxVersion`,
        config.maxVersion,
        "'TLSv1.2' | 'TLSv1.3'",
        `maxVersion 'TLSv1.2' is below minVersion 'TLSv1.3': no TLS version would be accepted`
      );
    }
  }
  for (const key of ['ciphers', 'ecdhCurve', 'sigalgs'] as const) {
    if (config[key] !== undefined) result[key] = validateString(config[key], `${path}.${key}`);
  }
  if (config.honorCipherOrder !== undefined) {
    result.honorCipherOrder = validateBoolean(config.honorCipherOrder, `${path}.honorCipherOrder`);
  }
  // PEM, as a string, a Buffer or a list of them: passed through whole
  if (config.crl !== undefined) result.crl = config.crl;
  // Session-ticket keys: 48 bytes, or their base64 / hex text. Kept as the
  // bytes; the message of a wrong value names the key and not the value.
  if (config.ticketKeys !== undefined && config.ticketKeys !== null) {
    try {
      result.ticketKeys = readTicketKeys(config.ticketKeys, `${path}.ticketKeys`);
    } catch (error) {
      throw new ConfigValidationError(
        `${path}.ticketKeys`,
        '[redacted]',
        '48 bytes (Buffer, base64 or hex)',
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  const hasKey = Boolean(result.key || result.keyFile || result.key_file_name);
  const hasCert = Boolean(result.cert || result.certFile || result.cert_file_name);
  if (hasKey !== hasCert) {
    throw new ConfigValidationError(
      path,
      config,
      'key + cert',
      'SSL configuration must supply BOTH a key and a certificate (or neither)'
    );
  }

  return result;
}

/**
 * A size string is accepted as written, but the size parser falls back to a
 * fixed value for one it cannot read. Record those so that the fallback is
 * named at start-up.
 */
function noteUnreadableSize(value: string, path: string): void {
  const UNREADABLE = -1;
  if (parseSizeToBytes(value, UNREADABLE) !== UNREADABLE) return;
  notes.sizes.push(`${path} ${describeValue(value)} -> ${parseSizeToBytes(value)} bytes in force`);
}

/**
 * server.bodySizeLimit / server.maxUploadSize: any string (as before), or a
 * non-negative finite number of bytes.
 */
function validateBodySize(value: any, path: string): number | string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new ConfigValidationError(
        path,
        value,
        'size',
        'Must be a size string or a non-negative number of bytes'
      );
    }
    return value;
  }
  if (typeof value !== 'string') {
    throw new ConfigValidationError(path, value, 'string', 'Must be a string');
  }
  noteUnreadableSize(value, path);
  return value;
}

/** Size fields accept a number of bytes or a size string ('16kb', '10mb'). */
function validateSize(value: any, path: string): number | string {
  if (typeof value === 'number') return validateNumber(value, path, { min: 0 });
  if (typeof value === 'string') {
    if (!/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.test(value.trim())) {
      throw new ConfigValidationError(path, value, 'size', `Invalid size string: ${value}`);
    }
    noteUnreadableSize(value, path);
    return value;
  }
  throw new ConfigValidationError(
    path,
    value,
    'number|string',
    'Size must be a number or size string'
  );
}

function validateServerTimeouts(config: any, path: string) {
  if (typeof config !== 'object' || config === null) {
    throw new ConfigValidationError(path, config, 'object', 'timeouts must be an object');
  }
  const result: any = {};
  for (const key of ['request', 'idle', 'keepAlive', 'headers']) {
    if (config[key] !== undefined) {
      result[key] = validateNumber(config[key], `${path}.${key}`, { min: 0 });
    }
  }
  return result;
}

function validateServerLimits(config: any, path: string) {
  if (typeof config !== 'object' || config === null) {
    throw new ConfigValidationError(path, config, 'object', 'limits must be an object');
  }
  const result: any = {};
  for (const key of [
    'maxHeaderSize',
    'wsMaxMessageSize',
    'wsBackpressureLimit',
    'writeHighWaterMark',
    'maxPendingBytes',
    'responseBackpressureLimit',
  ]) {
    if (config[key] !== undefined) result[key] = validateSize(config[key], `${path}.${key}`);
  }
  if (config.maxHeaders !== undefined) {
    result.maxHeaders = validateNumber(config.maxHeaders, `${path}.maxHeaders`, { min: 1 });
  }
  if (config.allowNonAsciiTarget !== undefined) {
    result.allowNonAsciiTarget = validateBoolean(
      config.allowNonAsciiTarget,
      `${path}.allowNonAsciiTarget`
    );
  }
  if (config.multipart !== undefined) {
    const m = config.multipart;
    if (typeof m !== 'object' || m === null) {
      throw new ConfigValidationError(
        `${path}.multipart`,
        m,
        'object',
        'multipart must be an object'
      );
    }
    const mp: any = {};
    if (m.maxParts !== undefined)
      mp.maxParts = validateNumber(m.maxParts, `${path}.multipart.maxParts`, { min: 1 });
    if (m.maxFiles !== undefined)
      mp.maxFiles = validateNumber(m.maxFiles, `${path}.multipart.maxFiles`, { min: 0 });
    if (m.maxPartHeaderBytes !== undefined)
      mp.maxPartHeaderBytes = validateSize(
        m.maxPartHeaderBytes,
        `${path}.multipart.maxPartHeaderBytes`
      );
    if (m.maxFileSize !== undefined)
      mp.maxFileSize = validateSize(m.maxFileSize, `${path}.multipart.maxFileSize`);
    result.multipart = mp;
  }
  if (config.form !== undefined) {
    const f = config.form;
    if (typeof f !== 'object' || f === null) {
      throw new ConfigValidationError(`${path}.form`, f, 'object', 'form must be an object');
    }
    const form: any = {};
    if (f.maxFields !== undefined)
      form.maxFields = validateNumber(f.maxFields, `${path}.form.maxFields`, { min: 1 });
    result.form = form;
  }
  // A size, or false for "no budget"; unset leaves the budget to the engine.
  if (config.memoryBudget !== undefined) {
    result.memoryBudget =
      config.memoryBudget === false
        ? false
        : validateSize(config.memoryBudget, `${path}.memoryBudget`);
  }
  return result;
}

function validateHttp2Config(config: any, path: string) {
  if (typeof config === 'boolean') return config;
  if (typeof config !== 'object' || config === null) {
    throw new ConfigValidationError(
      path,
      config,
      'boolean|object',
      'http2 must be a boolean or an options object'
    );
  }
  const result: any = {};
  if (config.allowHTTP1 !== undefined)
    result.allowHTTP1 = validateBoolean(config.allowHTTP1, `${path}.allowHTTP1`);
  if (config.maxSessionMemory !== undefined) {
    result.maxSessionMemory = validateNumber(config.maxSessionMemory, `${path}.maxSessionMemory`, {
      min: 1,
    });
  }
  if (config.settings !== undefined) {
    if (typeof config.settings !== 'object' || config.settings === null) {
      throw new ConfigValidationError(
        `${path}.settings`,
        config.settings,
        'object',
        'http2.settings must be an object'
      );
    }
    const s: any = {};
    for (const key of [
      'maxConcurrentStreams',
      'initialWindowSize',
      'maxFrameSize',
      'maxHeaderListSize',
      'headerTableSize',
      'maxHeaderSize',
    ]) {
      if (config.settings[key] !== undefined) {
        s[key] = validateNumber(config.settings[key], `${path}.settings.${key}`, { min: 0 });
      }
    }
    for (const key of ['enablePush', 'enableConnectProtocol']) {
      if (config.settings[key] !== undefined) {
        s[key] = validateBoolean(config.settings[key], `${path}.settings.${key}`);
      }
    }
    result.settings = s;
  }
  return result;
}

function validateHttp3Config(config: any, path: string) {
  if (typeof config === 'boolean') return config;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new ConfigValidationError(
      path,
      config,
      'boolean|object',
      'http3 must be a boolean or an options object'
    );
  }
  const result: any = {};
  for (const [key, min] of [
    ['maxConcurrentStreams', 1],
    ['initialWindowSize', 1],
    ['connectionWindowSize', 1],
    ['maxHeaderListSize', 1],
    ['qpackMaxTableCapacity', 0],
    ['retryThreshold', 0],
    ['socketBufferSize', 1],
  ] as const) {
    if (config[key] !== undefined) {
      result[key] = validateNumber(config[key], `${path}.${key}`, { min });
    }
  }
  if (config.congestionControl !== undefined) {
    result.congestionControl = validateEnum(
      config.congestionControl,
      ['cubic', 'reno', 'bbr'],
      `${path}.congestionControl`
    );
  }
  if (config.altSvc !== undefined) {
    // It becomes the value of a response header as it is.
    const usable =
      typeof config.altSvc === 'boolean' ||
      (typeof config.altSvc === 'string' && /^[\x20-\x7e]+$/.test(config.altSvc));
    if (!usable) {
      throw new ConfigValidationError(
        `${path}.altSvc`,
        config.altSvc,
        'boolean|string',
        'http3.altSvc must be true, false or the value of an Alt-Svc header'
      );
    }
    result.altSvc = config.altSvc;
  }
  return result;
}

/**
 * Validate service discovery configuration
 */
function validateServiceDiscoveryConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Service discovery configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    type: validateEnum(config.type, ['memory', 'consul', 'kubernetes'], `${path}.type`),
    consulUrl: validateString(config.consulUrl, `${path}.consulUrl`),
    kubernetesNamespace: validateString(config.kubernetesNamespace, `${path}.kubernetesNamespace`),
    healthCheckInterval: validateNumber(config.healthCheckInterval, `${path}.healthCheckInterval`, {
      min: 1000,
    }),
    retryAttempts: validateNumber(config.retryAttempts, `${path}.retryAttempts`, { min: 0 }),
  };
}

/**
 * Validate database configuration
 */
function validateDatabaseConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Database configuration must be an object'
    );
  }

  const result: any = {};

  // Optional URL
  if (config.url !== undefined) {
    result.url = validateString(config.url, `${path}.url`);
  }

  // Optional Redis - only validate if present
  if (config.redis !== undefined) {
    result.redis = validateRedisConfig(config.redis, `${path}.redis`);
  }

  // Optional MySQL - only validate if present
  if (config.mysql !== undefined) {
    result.mysql = validateMySQLConfig(config.mysql, `${path}.mysql`);
  }

  // Optional PostgreSQL - only validate if present
  if (config.postgresql !== undefined) {
    result.postgresql = validatePostgreSQLConfig(config.postgresql, `${path}.postgresql`);
  }

  // Optional SQLite - only validate if present
  if (config.sqlite !== undefined) {
    result.sqlite = validateSQLiteConfig(config.sqlite, `${path}.sqlite`);
  }

  // Optional MongoDB - only validate if present
  if (config.mongodb !== undefined) {
    result.mongodb = validateMongoDBConfig(config.mongodb, `${path}.mongodb`);
  }

  return result;
}

/**
 * Defaults for the keys of a `database.redis` / `mysql` / `postgresql` object
 * that every such object must end up with. A section written in a config file
 * or passed to createApp() may leave any of them out (the config types are
 * DeepPartial); the missing ones take these values, the same ones the
 * environment loader uses when REDIS_URL / MYSQL_HOST is set. A key that is
 * present is validated as written.
 */
const REDIS_DEFAULTS = {
  url: 'redis://localhost:6379',
  maxRetries: 3,
  retryDelay: 1000,
  keyPrefix: 'moro:',
} as const;
const MYSQL_DEFAULTS = {
  host: 'localhost',
  port: 3306,
  connectionLimit: 10,
  acquireTimeout: 60000,
  timeout: 60000,
} as const;
const POSTGRESQL_DEFAULTS = {
  host: 'localhost',
  port: 5432,
  connectionLimit: 10,
} as const;

/** `value`, or `fallback` when the key was left out */
function orDefault<T>(value: unknown, fallback: T): unknown {
  return value === undefined ? fallback : value;
}

/**
 * Validate Redis configuration
 */
function validateRedisConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Redis configuration must be an object'
    );
  }

  return {
    url: validateString(orDefault(config.url, REDIS_DEFAULTS.url), `${path}.url`),
    maxRetries: validateNumber(
      orDefault(config.maxRetries, REDIS_DEFAULTS.maxRetries),
      `${path}.maxRetries`,
      { min: 0 }
    ),
    retryDelay: validateNumber(
      orDefault(config.retryDelay, REDIS_DEFAULTS.retryDelay),
      `${path}.retryDelay`,
      { min: 0 }
    ),
    keyPrefix: validateString(
      orDefault(config.keyPrefix, REDIS_DEFAULTS.keyPrefix),
      `${path}.keyPrefix`
    ),
  };
}

/**
 * Validate MySQL configuration
 */
function validateMySQLConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'MySQL configuration must be an object'
    );
  }

  const result: any = {
    host: validateString(orDefault(config.host, MYSQL_DEFAULTS.host), `${path}.host`),
    port: validatePort(orDefault(config.port, MYSQL_DEFAULTS.port), `${path}.port`),
    connectionLimit: validateNumber(
      orDefault(config.connectionLimit, MYSQL_DEFAULTS.connectionLimit),
      `${path}.connectionLimit`,
      { min: 1 }
    ),
    acquireTimeout: validateNumber(
      orDefault(config.acquireTimeout, MYSQL_DEFAULTS.acquireTimeout),
      `${path}.acquireTimeout`,
      { min: 1000 }
    ),
    timeout: validateNumber(orDefault(config.timeout, MYSQL_DEFAULTS.timeout), `${path}.timeout`, {
      min: 1000,
    }),
  };

  // Optional fields
  if (config.database !== undefined) {
    result.database = validateString(config.database, `${path}.database`);
  }
  if (config.username !== undefined) {
    result.username = validateString(config.username, `${path}.username`);
  }
  if (config.password !== undefined) {
    result.password = validateString(config.password, `${path}.password`);
  }

  return result;
}

/**
 * Validate PostgreSQL configuration
 */
function validatePostgreSQLConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'PostgreSQL configuration must be an object'
    );
  }

  const result: any = {
    host: validateString(orDefault(config.host, POSTGRESQL_DEFAULTS.host), `${path}.host`),
    port: validatePort(orDefault(config.port, POSTGRESQL_DEFAULTS.port), `${path}.port`),
    connectionLimit: validateNumber(
      orDefault(config.connectionLimit, POSTGRESQL_DEFAULTS.connectionLimit),
      `${path}.connectionLimit`,
      { min: 1 }
    ),
  };

  // Optional fields
  if (config.database !== undefined) {
    result.database = validateString(config.database, `${path}.database`);
  }
  if (config.user !== undefined) {
    result.user = validateString(config.user, `${path}.user`);
  }
  if (config.password !== undefined) {
    result.password = validateString(config.password, `${path}.password`);
  }
  if (config.ssl !== undefined) {
    result.ssl = validateBoolean(config.ssl, `${path}.ssl`);
  }
  if (config.driver !== undefined) {
    result.driver = validateEnum(config.driver, ['pg', 'postgres'] as const, `${path}.driver`);
  }
  if (config.prepare !== undefined) {
    result.prepare = validateBoolean(config.prepare, `${path}.prepare`);
  }
  if (config.pipeline !== undefined) {
    result.pipeline = validateBoolean(config.pipeline, `${path}.pipeline`);
  }

  return result;
}

/**
 * Validate SQLite configuration
 */
function validateSQLiteConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'SQLite configuration must be an object'
    );
  }

  const result: any = {
    filename: validateString(config.filename, `${path}.filename`),
  };

  // Optional fields
  if (config.memory !== undefined) {
    result.memory = validateBoolean(config.memory, `${path}.memory`);
  }
  if (config.verbose !== undefined) {
    result.verbose = validateBoolean(config.verbose, `${path}.verbose`);
  }

  return result;
}

/**
 * Validate MongoDB configuration
 */
function validateMongoDBConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'MongoDB configuration must be an object'
    );
  }

  const result: any = {};

  // Either url or host+port
  if (config.url !== undefined) {
    result.url = validateString(config.url, `${path}.url`);
  }
  if (config.host !== undefined) {
    result.host = validateString(config.host, `${path}.host`);
  }
  if (config.port !== undefined) {
    result.port = validatePort(config.port, `${path}.port`);
  }
  if (config.database !== undefined) {
    result.database = validateString(config.database, `${path}.database`);
  }
  if (config.username !== undefined) {
    result.username = validateString(config.username, `${path}.username`);
  }
  if (config.password !== undefined) {
    result.password = validateString(config.password, `${path}.password`);
  }

  return result;
}

/**
 * Validate module defaults configuration
 */
function validateModuleDefaultsConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Module defaults configuration must be an object'
    );
  }

  const validated: any = {
    cache: validateCacheConfig(config.cache, `${path}.cache`),
    rateLimit: validateRateLimitConfig(config.rateLimit, `${path}.rateLimit`),
    validation: validateValidationConfig(config.validation, `${path}.validation`),
    autoDiscovery: validateAutoDiscoveryConfig(config.autoDiscovery, `${path}.autoDiscovery`),
  };

  // Optional apiPrefix
  if (config.apiPrefix !== undefined) {
    if (typeof config.apiPrefix !== 'string') {
      throw new ConfigValidationError(
        `${path}.apiPrefix`,
        config.apiPrefix,
        'string',
        'API prefix must be a string'
      );
    }
    validated.apiPrefix = config.apiPrefix;
  }

  // Optional session config
  if (config.session !== undefined) {
    validated.session = validateSessionConfig(config.session, `${path}.session`);
  }

  return validated;
}

/**
 * Validate file-based routing configuration.
 * Accepts a boolean shorthand (routing: true/false) or an object
 * ({ enabled, paths }). Defaults to enabled when omitted.
 */
function validateRoutingConfig(
  config: any,
  path: string
): boolean | { enabled: boolean; paths?: string[]; strictMiddleware?: boolean } {
  if (config === undefined || config === null) {
    return true; // Enabled by default
  }

  if (typeof config === 'boolean') {
    return config;
  }

  if (typeof config === 'object' && !Array.isArray(config)) {
    const result: { enabled: boolean; paths?: string[]; strictMiddleware?: boolean } = {
      enabled:
        config.enabled !== undefined ? validateBoolean(config.enabled, `${path}.enabled`) : true,
    };
    if (config.paths !== undefined) {
      result.paths = validateStringArray(config.paths, `${path}.paths`);
    }
    if (config.strictMiddleware !== undefined) {
      result.strictMiddleware = validateBoolean(
        config.strictMiddleware,
        `${path}.strictMiddleware`
      );
    }
    return result;
  }

  throw new ConfigValidationError(
    path,
    config,
    'boolean | { enabled: boolean; paths?: string[]; strictMiddleware?: boolean }',
    'Routing must be a boolean or an object with enabled/paths/strictMiddleware'
  );
}

/**
 * Validate auto-discovery configuration
 */
function validateAutoDiscoveryConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Auto-discovery configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    paths: validateStringArray(config.paths, `${path}.paths`),
    patterns: validateStringArray(config.patterns, `${path}.patterns`),
    recursive: validateBoolean(config.recursive, `${path}.recursive`),
    loadingStrategy: validateEnum(
      config.loadingStrategy,
      ['eager', 'lazy', 'conditional'],
      `${path}.loadingStrategy`
    ),
    watchForChanges: validateBoolean(config.watchForChanges, `${path}.watchForChanges`),
    ignorePatterns: validateStringArray(config.ignorePatterns, `${path}.ignorePatterns`),
    loadOrder: validateEnum(
      config.loadOrder,
      ['alphabetical', 'dependency', 'custom'],
      `${path}.loadOrder`
    ),
    failOnError: validateBoolean(config.failOnError, `${path}.failOnError`),
    maxDepth: validateNumber(config.maxDepth, `${path}.maxDepth`),
  };
}

/**
 * Validate cache configuration
 */
function validateCacheConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Cache configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    defaultTtl: validateNumber(config.defaultTtl, `${path}.defaultTtl`, { min: 0 }),
    maxSize: validateNumber(config.maxSize, `${path}.maxSize`, { min: 1 }),
    strategy: validateEnum(config.strategy, ['lru', 'lfu', 'fifo'], `${path}.strategy`),
  };
}

/**
 * Validate rate limit configuration
 */
function validateRateLimitConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Rate limit configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    defaultRequests: validateNumber(config.defaultRequests, `${path}.defaultRequests`, { min: 1 }),
    defaultWindow: validateNumber(config.defaultWindow, `${path}.defaultWindow`, { min: 1000 }),
    skipSuccessfulRequests: validateBoolean(
      config.skipSuccessfulRequests,
      `${path}.skipSuccessfulRequests`
    ),
    skipFailedRequests: validateBoolean(config.skipFailedRequests, `${path}.skipFailedRequests`),
  };
}

/**
 * Validate validation configuration
 */
function validateValidationConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Validation configuration must be an object'
    );
  }

  const validated: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    stripUnknown: validateBoolean(config.stripUnknown, `${path}.stripUnknown`),
    abortEarly: validateBoolean(config.abortEarly, `${path}.abortEarly`),
  };

  // Optional allowUnknown
  if (config.allowUnknown !== undefined) {
    validated.allowUnknown = validateBoolean(config.allowUnknown, `${path}.allowUnknown`);
  }

  // Optional onError handler
  if (config.onError !== undefined) {
    if (typeof config.onError !== 'function') {
      throw new ConfigValidationError(
        `${path}.onError`,
        typeof config.onError,
        'function',
        'Validation error handler must be a function'
      );
    }
    validated.onError = config.onError;
  }

  return validated;
}

/**
 * Validate session configuration
 */
function validateSessionConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Session configuration must be an object'
    );
  }

  const validated: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    store: validateEnum(config.store, ['memory', 'redis', 'file'], `${path}.store`),
  };

  // Optional fields
  if (config.storeOptions !== undefined) {
    validated.storeOptions = config.storeOptions; // Complex object, allow through
  }
  if (config.secret !== undefined) {
    validated.secret = validateString(config.secret, `${path}.secret`);
  }
  if (config.name !== undefined) {
    validated.name = validateString(config.name, `${path}.name`);
  }
  if (config.rolling !== undefined) {
    validated.rolling = validateBoolean(config.rolling, `${path}.rolling`);
  }
  if (config.resave !== undefined) {
    validated.resave = validateBoolean(config.resave, `${path}.resave`);
  }
  if (config.saveUninitialized !== undefined) {
    validated.saveUninitialized = validateBoolean(
      config.saveUninitialized,
      `${path}.saveUninitialized`
    );
  }
  if (config.cookie !== undefined) {
    validated.cookie = config.cookie; // Complex object, allow through
  }
  if (config.proxy !== undefined) {
    validated.proxy = validateBoolean(config.proxy, `${path}.proxy`);
  }
  if (config.unset !== undefined) {
    validated.unset = validateEnum(config.unset, ['destroy', 'keep'], `${path}.unset`);
  }

  return validated;
}

/**
 * Validate logging configuration
 */
function validateLoggingConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Logging configuration must be an object'
    );
  }

  return {
    level: validateEnum(config.level, ['debug', 'info', 'warn', 'error', 'fatal'], `${path}.level`),
    format: validateEnum(config.format, ['pretty', 'json', 'compact'], `${path}.format`),
    enableColors: validateBoolean(config.enableColors, `${path}.enableColors`),
    enableTimestamp: validateBoolean(config.enableTimestamp, `${path}.enableTimestamp`),
    enableContext: validateBoolean(config.enableContext, `${path}.enableContext`),
    enableMetadata: validateBoolean(config.enableMetadata, `${path}.enableMetadata`),
    enablePerformance: validateBoolean(config.enablePerformance, `${path}.enablePerformance`),
    outputs: validateLoggingOutputsConfig(config.outputs, `${path}.outputs`),
    ...(config.redact !== undefined
      ? { redact: validateLogRedact(config.redact, `${path}.redact`) }
      : {}),
    ...(config.escapeControlChars !== undefined
      ? {
          escapeControlChars: validateBoolean(
            config.escapeControlChars,
            `${path}.escapeControlChars`
          ),
        }
      : {}),
  };
}

/** `logging.redact`: on, off, or on with extra key names to mask. */
function validateLogRedact(value: any, path: string): boolean | string[] {
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value) && value.every(entry => typeof entry === 'string')) {
    return value.slice();
  }
  throw new ConfigValidationError(
    path,
    value,
    'boolean | string[]',
    'Must be a boolean or an array of key names'
  );
}

/**
 * Validate logging outputs configuration
 */
function validateLoggingOutputsConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Logging outputs configuration must be an object'
    );
  }

  return {
    console: validateBoolean(config.console, `${path}.console`),
    file: validateLoggingFileConfig(config.file, `${path}.file`),
    webhook: validateLoggingWebhookConfig(config.webhook, `${path}.webhook`),
  };
}

/**
 * Validate logging file configuration
 */
function validateLoggingFileConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Logging file configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    path: validateString(config.path, `${path}.path`),
    maxSize: validateString(config.maxSize, `${path}.maxSize`),
    maxFiles: validateNumber(config.maxFiles, `${path}.maxFiles`, { min: 1 }),
  };
}

/**
 * Validate logging webhook configuration
 */
function validateLoggingWebhookConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Logging webhook configuration must be an object'
    );
  }

  const result: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    headers: validateObject(config.headers, `${path}.headers`),
  };

  // Optional URL
  if (config.url !== undefined) {
    result.url = validateString(config.url, `${path}.url`);
  }

  return result;
}

/**
 * Validate security configuration
 */
function validateSecurityConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Security configuration must be an object'
    );
  }

  const validated: any = {
    cors: validateCorsConfig(config.cors, `${path}.cors`),
    helmet: validateHelmetConfig(config.helmet, `${path}.helmet`),
    rateLimit: validateSecurityRateLimitConfig(config.rateLimit, `${path}.rateLimit`),
  };

  // Optional CSRF config
  if (config.csrf !== undefined) {
    validated.csrf = validateCsrfConfig(config.csrf, `${path}.csrf`);
  }

  // Optional CSP config
  if (config.csp !== undefined) {
    validated.csp = validateCspConfig(config.csp, `${path}.csp`);
  }

  return validated;
}

/**
 * Validate CORS configuration
 */
function validateCorsConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(path, config, 'object', 'CORS configuration must be an object');
  }

  const validated: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    origin: validateCorsOrigin(config.origin, `${path}.origin`),
    methods: validateStringArray(config.methods, `${path}.methods`),
    allowedHeaders: validateStringArray(config.allowedHeaders, `${path}.allowedHeaders`),
    credentials: validateBoolean(config.credentials, `${path}.credentials`),
  };

  // Optional fields
  if (config.exposedHeaders !== undefined) {
    validated.exposedHeaders = validateStringArray(config.exposedHeaders, `${path}.exposedHeaders`);
  }
  if (config.maxAge !== undefined) {
    validated.maxAge = validateNumber(config.maxAge, `${path}.maxAge`);
  }
  if (config.preflightContinue !== undefined) {
    validated.preflightContinue = validateBoolean(
      config.preflightContinue,
      `${path}.preflightContinue`
    );
  }

  return validated;
}

/**
 * Validate CORS origin (can be string, array, boolean, or function)
 */
function validateCorsOrigin(
  value: any,
  path: string
): string | string[] | boolean | OriginFunction {
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'function') {
    return value as OriginFunction;
  }
  if (Array.isArray(value)) {
    return validateStringArray(value, path);
  }
  throw new ConfigValidationError(
    path,
    value,
    'string | string[] | boolean | function',
    'Must be a string, array of strings, boolean, or function'
  );
}

/**
 * Validate helmet configuration
 */
function validateHelmetConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Helmet configuration must be an object'
    );
  }

  const validated: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
  };

  // Simplified options (backward compatible)
  if (config.contentSecurityPolicy !== undefined) {
    if (typeof config.contentSecurityPolicy === 'boolean') {
      validated.contentSecurityPolicy = config.contentSecurityPolicy;
    } else if (typeof config.contentSecurityPolicy === 'object') {
      validated.contentSecurityPolicy = config.contentSecurityPolicy;
    }
  }
  if (config.hsts !== undefined) {
    validated.hsts = validateBoolean(config.hsts, `${path}.hsts`);
  }
  if (config.noSniff !== undefined) {
    validated.noSniff = validateBoolean(config.noSniff, `${path}.noSniff`);
  }
  if (config.frameguard !== undefined) {
    validated.frameguard = validateBoolean(config.frameguard, `${path}.frameguard`);
  }

  // Detailed options (for advanced configuration)
  if (config.xFrameOptions !== undefined) {
    validated.xFrameOptions = config.xFrameOptions;
  }
  if (config.xContentTypeOptions !== undefined) {
    validated.xContentTypeOptions = validateBoolean(
      config.xContentTypeOptions,
      `${path}.xContentTypeOptions`
    );
  }
  if (config.xXssProtection !== undefined) {
    validated.xXssProtection = validateBoolean(config.xXssProtection, `${path}.xXssProtection`);
  }
  if (config.referrerPolicy !== undefined) {
    validated.referrerPolicy = config.referrerPolicy;
  }
  if (config.strictTransportSecurity !== undefined) {
    validated.strictTransportSecurity = config.strictTransportSecurity;
  }
  if (config.xDownloadOptions !== undefined) {
    validated.xDownloadOptions = validateBoolean(
      config.xDownloadOptions,
      `${path}.xDownloadOptions`
    );
  }
  if (config.xPermittedCrossDomainPolicies !== undefined) {
    validated.xPermittedCrossDomainPolicies = validateBoolean(
      config.xPermittedCrossDomainPolicies,
      `${path}.xPermittedCrossDomainPolicies`
    );
  }

  return validated;
}

/**
 * Validate CSRF configuration
 */
function validateCsrfConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(path, config, 'object', 'CSRF configuration must be an object');
  }

  const validated: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
  };

  if (config.secret !== undefined) {
    validated.secret = validateString(config.secret, `${path}.secret`);
  }
  if (config.tokenLength !== undefined) {
    validated.tokenLength = validateNumber(config.tokenLength, `${path}.tokenLength`);
  }
  if (config.cookieName !== undefined) {
    validated.cookieName = validateString(config.cookieName, `${path}.cookieName`);
  }
  if (config.headerName !== undefined) {
    validated.headerName = validateString(config.headerName, `${path}.headerName`);
  }
  if (config.ignoreMethods !== undefined) {
    validated.ignoreMethods = validateStringArray(config.ignoreMethods, `${path}.ignoreMethods`);
  }
  if (config.sameSite !== undefined) {
    validated.sameSite = validateBoolean(config.sameSite, `${path}.sameSite`);
  }

  return validated;
}

/**
 * Validate CSP configuration
 */
function validateCspConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(path, config, 'object', 'CSP configuration must be an object');
  }

  const validated: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
  };

  if (config.directives !== undefined) {
    validated.directives = config.directives; // Complex object, allow through
  }
  if (config.reportOnly !== undefined) {
    validated.reportOnly = validateBoolean(config.reportOnly, `${path}.reportOnly`);
  }
  if (config.reportUri !== undefined) {
    validated.reportUri = validateString(config.reportUri, `${path}.reportUri`);
  }
  if (config.nonce !== undefined) {
    validated.nonce = validateBoolean(config.nonce, `${path}.nonce`);
  }

  return validated;
}

/**
 * Validate security rate limit configuration
 */
function validateSecurityRateLimitConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Security rate limit configuration must be an object'
    );
  }

  return {
    global: validateGlobalRateLimitConfig(config.global, `${path}.global`),
  };
}

/**
 * Validate global rate limit configuration
 */
function validateGlobalRateLimitConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Global rate limit configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    requests: validateNumber(config.requests, `${path}.requests`, { min: 1 }),
    window: validateNumber(config.window, `${path}.window`, { min: 1000 }),
  };
}

/**
 * Validate external services configuration
 */
function validateExternalServicesConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'External services configuration must be an object'
    );
  }

  const result: any = {};

  // Optional services - only validate if present
  if (config.stripe !== undefined) {
    result.stripe = validateStripeConfig(config.stripe, `${path}.stripe`);
  }
  if (config.paypal !== undefined) {
    result.paypal = validatePayPalConfig(config.paypal, `${path}.paypal`);
  }
  if (config.smtp !== undefined) {
    result.smtp = validateSMTPConfig(config.smtp, `${path}.smtp`);
  }

  return result;
}

/**
 * Validate Stripe configuration
 */
function validateStripeConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Stripe configuration must be an object'
    );
  }

  const result: any = {};

  // Optional fields
  if (config.secretKey !== undefined) {
    result.secretKey = validateString(config.secretKey, `${path}.secretKey`);
  }
  if (config.publishableKey !== undefined) {
    result.publishableKey = validateString(config.publishableKey, `${path}.publishableKey`);
  }
  if (config.webhookSecret !== undefined) {
    result.webhookSecret = validateString(config.webhookSecret, `${path}.webhookSecret`);
  }
  if (config.apiVersion !== undefined) {
    result.apiVersion = validateString(config.apiVersion, `${path}.apiVersion`);
  } else {
    result.apiVersion = '2023-10-16'; // Default API version
  }

  return result;
}

/**
 * Validate PayPal configuration
 */
function validatePayPalConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'PayPal configuration must be an object'
    );
  }

  const result: any = {
    environment: validateEnum(config.environment, ['sandbox', 'production'], `${path}.environment`),
  };

  // Optional fields
  if (config.clientId !== undefined) {
    result.clientId = validateString(config.clientId, `${path}.clientId`);
  }
  if (config.clientSecret !== undefined) {
    result.clientSecret = validateString(config.clientSecret, `${path}.clientSecret`);
  }
  if (config.webhookId !== undefined) {
    result.webhookId = validateString(config.webhookId, `${path}.webhookId`);
  }

  return result;
}

/**
 * Validate SMTP configuration
 */
function validateSMTPConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(path, config, 'object', 'SMTP configuration must be an object');
  }

  const result: any = {
    port: validatePort(config.port, `${path}.port`),
    secure: validateBoolean(config.secure, `${path}.secure`),
  };

  // Optional fields
  if (config.host !== undefined) {
    result.host = validateString(config.host, `${path}.host`);
  }
  if (config.username !== undefined) {
    result.username = validateString(config.username, `${path}.username`);
  }
  if (config.password !== undefined) {
    result.password = validateString(config.password, `${path}.password`);
  }

  return result;
}

/**
 * Validate performance configuration
 */
function validatePerformanceConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Performance configuration must be an object'
    );
  }

  return {
    compression: validateCompressionConfig(config.compression, `${path}.compression`),
    circuitBreaker: validateCircuitBreakerConfig(config.circuitBreaker, `${path}.circuitBreaker`),
    clustering: validateClusteringConfig(config.clustering, `${path}.clustering`),
  };
}

/**
 * Validate compression configuration
 */
function validateCompressionConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Compression configuration must be an object'
    );
  }

  const result: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    level: validateNumber(config.level, `${path}.level`, { min: 1, max: 9 }),
    threshold: validateNumber(config.threshold, `${path}.threshold`, { min: 0 }),
  };
  if (config.maxInlineBytes !== undefined) {
    result.maxInlineBytes = validateNumber(config.maxInlineBytes, `${path}.maxInlineBytes`, {
      min: 0,
    });
  }
  if (config.encodings !== undefined) {
    if (!Array.isArray(config.encodings)) {
      throw new ConfigValidationError(
        `${path}.encodings`,
        config.encodings,
        'array',
        'encodings must be an array'
      );
    }
    result.encodings = config.encodings.map((e: any) =>
      validateEnum(e, ['br', 'gzip', 'deflate'], `${path}.encodings[]`)
    );
  }
  // The encoder options (EncoderOptions in utils/compression): zlib and
  // brotli option objects pass through as they are, the compressor reads
  // them; reuseEncoders is the switch for the kept encoders.
  for (const key of ['gzip', 'brotli'] as const) {
    const value = config[key];
    if (value === undefined) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new ConfigValidationError(
        `${path}.${key}`,
        value,
        'object',
        `${key} options must be an object`
      );
    }
    result[key] = value;
  }
  if (config.reuseEncoders !== undefined) {
    result.reuseEncoders = validateBoolean(config.reuseEncoders, `${path}.reuseEncoders`);
  }
  if (config.native !== undefined) {
    result.native = validateBoolean(config.native, `${path}.native`);
  }
  return result;
}

/**
 * Validate circuit breaker configuration
 */
function validateCircuitBreakerConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Circuit breaker configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    failureThreshold: validateNumber(config.failureThreshold, `${path}.failureThreshold`, {
      min: 1,
    }),
    resetTimeout: validateNumber(config.resetTimeout, `${path}.resetTimeout`, { min: 1000 }),
    monitoringPeriod: validateNumber(config.monitoringPeriod, `${path}.monitoringPeriod`, {
      min: 1000,
    }),
  };
}

/**
 * Validate clustering configuration
 */
function validateClusteringConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Clustering configuration must be an object'
    );
  }

  const result: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
  };

  // Workers can be number or 'auto'
  if (typeof config.workers === 'string' && config.workers === 'auto') {
    result.workers = 'auto';
  } else {
    result.workers = validateNumber(config.workers, `${path}.workers`, { min: 1 });
  }

  // Optional memoryPerWorkerGB
  if (config.memoryPerWorkerGB !== undefined) {
    result.memoryPerWorkerGB = validateNumber(
      config.memoryPerWorkerGB,
      `${path}.memoryPerWorkerGB`,
      { min: 0.1 }
    );
  }

  // Optional mode (reuseport or proxy)
  if (config.mode !== undefined) {
    if (config.mode !== 'reuseport' && config.mode !== 'proxy') {
      throw new ConfigValidationError(
        `${path}.mode`,
        config.mode,
        "'reuseport' or 'proxy'",
        "Clustering mode must be 'reuseport' (fast, connection hashing) or 'proxy' (slower, strict round-robin)"
      );
    }
    result.mode = config.mode;
  } else {
    result.mode = 'reuseport'; // Default to reuseport for performance
  }

  return result;
}

/**
 * Validate WebSocket configuration
 */
function validateWebSocketConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'WebSocket configuration must be an object'
    );
  }

  const result: any = {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
  };

  // Optional fields
  if (config.adapter !== undefined) {
    result.adapter = validateString(config.adapter, `${path}.adapter`);
  }
  if (config.compression !== undefined) {
    result.compression = validateBoolean(config.compression, `${path}.compression`);
  }
  if (config.customIdGenerator !== undefined) {
    result.customIdGenerator = config.customIdGenerator; // Function - no validation needed
  }
  if (config.options !== undefined) {
    result.options = validateWebSocketOptions(config.options, `${path}.options`);
  }

  return result;
}

/**
 * Validate WebSocket options
 */
function validateWebSocketOptions(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(path, config, 'object', 'WebSocket options must be an object');
  }

  const result: any = {};

  if (config.cors !== undefined) {
    result.cors = validateWebSocketCorsOptions(config.cors, `${path}.cors`);
  }
  if (config.path !== undefined) {
    result.path = validateString(config.path, `${path}.path`);
  }
  if (config.maxPayloadLength !== undefined) {
    result.maxPayloadLength = validateNumber(config.maxPayloadLength, `${path}.maxPayloadLength`, {
      min: 1024,
    });
  }
  // Handshake checks: carried through, so a config file can set them as
  // createApp() options can.
  if (config.enforceHandshakeChecks !== undefined) {
    result.enforceHandshakeChecks = validateBoolean(
      config.enforceHandshakeChecks,
      `${path}.enforceHandshakeChecks`
    );
  }
  if (config.verifyClient !== undefined) {
    if (typeof config.verifyClient !== 'function') {
      throw new ConfigValidationError(
        `${path}.verifyClient`,
        config.verifyClient,
        'function',
        'verifyClient must be a function'
      );
    }
    result.verifyClient = config.verifyClient;
  }

  return result;
}

/**
 * Validate WebSocket CORS options
 */
function validateWebSocketCorsOptions(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'WebSocket CORS options must be an object'
    );
  }

  const result: any = {};

  if (config.origin !== undefined) {
    result.origin = validateWebSocketCorsOrigin(config.origin, `${path}.origin`);
  }
  if (config.credentials !== undefined) {
    result.credentials = validateBoolean(config.credentials, `${path}.credentials`);
  }

  return result;
}

/**
 * Validate the WebSocket handshake origin rule. The WebSocket adapters take
 * what the HTTP CORS middleware takes and, in addition, a RegExp, alone or
 * as an entry of a list (`security.cors.origin` does not: the CORS middleware
 * has no use for one). A RegExp is handed on as the same object.
 */
function validateWebSocketCorsOrigin(
  value: any,
  path: string
): string | boolean | RegExp | Array<string | RegExp> | ((...args: any[]) => any) {
  if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'function') {
    return value;
  }
  if (value instanceof RegExp) {
    return value;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    const result: Array<string | RegExp> = new Array(len);
    for (let i = 0; i < len; i++) {
      const entry = value[i];
      if (typeof entry !== 'string' && !(entry instanceof RegExp)) {
        throw new ConfigValidationError(
          `${path}[${i}]`,
          entry,
          'string | RegExp',
          'Must be a string or a RegExp'
        );
      }
      result[i] = entry;
    }
    return result;
  }
  throw new ConfigValidationError(
    path,
    value,
    'string | RegExp | (string | RegExp)[] | boolean | function',
    'Must be a string, a RegExp, an array of strings and RegExps, a boolean, or a function'
  );
}

// Basic validation functions

/**
 * Number() turns null and a blank string into 0 and a boolean into 0 or 1.
 * Such a value is still accepted; record it so that the number in force is
 * named at start-up.
 */
function noteCoercedNumber(value: unknown, num: number, path: string): void {
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    notes.numbers.push(`${path} ${describeValue(value)} -> ${num} in force`);
  }
}

function validatePort(value: any, path: string): number {
  const num = Number(value);
  if (isNaN(num) || num < 1 || num > 65535) {
    throw new ConfigValidationError(
      path,
      value,
      'number (1-65535)',
      'Must be a number between 1 and 65535'
    );
  }
  noteCoercedNumber(value, num, path);
  return num;
}

function validateBoolean(value: any, path: string): boolean {
  if (value === 'true' || value === true) return true;
  if (value === 'false' || value === false) return false;
  if (value === '1' || value === 1) return true;
  if (value === '0' || value === 0) return false;
  throw new ConfigValidationError(
    path,
    value,
    'boolean',
    'Must be a boolean (true/false) or numeric (1/0)'
  );
}

function validateNumber(
  value: any,
  path: string,
  options: { min?: number; max?: number } = {}
): number {
  const num = Number(value);
  if (isNaN(num)) {
    throw new ConfigValidationError(path, value, 'number', 'Must be a valid number');
  }
  if (options.min !== undefined && num < options.min) {
    throw new ConfigValidationError(
      path,
      value,
      `number >= ${options.min}`,
      `Must be at least ${options.min}`
    );
  }
  if (options.max !== undefined && num > options.max) {
    throw new ConfigValidationError(
      path,
      value,
      `number <= ${options.max}`,
      `Must be at most ${options.max}`
    );
  }
  noteCoercedNumber(value, num, path);
  return num;
}

function validateString(value: any, path: string): string {
  if (typeof value !== 'string') {
    throw new ConfigValidationError(path, value, 'string', 'Must be a string');
  }
  return value;
}

function validateEnum<T extends string>(value: any, validValues: readonly T[], path: string): T {
  const str = validateString(value, path);

  // For small arrays (< 10 items), linear search is faster than Set
  // For larger arrays, we could use Set, but most enums in config are small
  let found = false;
  const len = validValues.length;
  for (let i = 0; i < len; i++) {
    if (validValues[i] === str) {
      found = true;
      break;
    }
  }

  if (!found) {
    throw new ConfigValidationError(
      path,
      value,
      `one of: ${validValues.join(', ')}`,
      `Must be one of: ${validValues.join(', ')}`
    );
  }
  return str as T;
}

function validateStringArray(value: any, path: string): string[] {
  if (!Array.isArray(value)) {
    // Try to parse comma-separated string
    if (typeof value === 'string') {
      // Avoid chained map().filter() - use single pass
      const parts = value.split(',');
      const result: string[] = [];
      for (const part of parts) {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          result.push(trimmed);
        }
      }
      return result;
    }
    throw new ConfigValidationError(
      path,
      value,
      'string[]',
      'Must be an array or comma-separated string'
    );
  }

  // Avoid creating intermediate arrays with map
  const len = value.length;
  const result: string[] = new Array(len);
  for (let i = 0; i < len; i++) {
    result[i] = validateString(value[i], `${path}[${i}]`);
  }
  return result;
}

function validateObject(value: any, path: string): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigValidationError(path, value, 'object', 'Must be an object');
  }
  return value;
}

/**
 * Validate queue configuration
 */
function validateQueueConfig(config: any, path: string) {
  if (config === undefined || config === null) {
    return undefined;
  }

  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Queue configuration must be an object'
    );
  }

  const result: any = {};

  if (config.adapter !== undefined) {
    const validAdapters = ['bull', 'rabbitmq', 'sqs', 'kafka', 'memory'];
    if (!validAdapters.includes(config.adapter)) {
      throw new ConfigValidationError(
        `${path}.adapter`,
        config.adapter,
        'string',
        `Must be one of: ${validAdapters.join(', ')}`
      );
    }
    result.adapter = config.adapter;
  }

  if (config.connection !== undefined) {
    result.connection = validateQueueConnectionConfig(config.connection, `${path}.connection`);
  }

  if (config.concurrency !== undefined) {
    result.concurrency = validateNumber(config.concurrency, `${path}.concurrency`, { min: 1 });
  }

  if (config.retry !== undefined) {
    result.retry = validateQueueRetryConfig(config.retry, `${path}.retry`);
  }

  if (config.deadLetterQueue !== undefined) {
    result.deadLetterQueue = validateQueueDeadLetterConfig(
      config.deadLetterQueue,
      `${path}.deadLetterQueue`
    );
  }

  if (config.defaultJobOptions !== undefined) {
    result.defaultJobOptions = validateQueueDefaultJobOptions(
      config.defaultJobOptions,
      `${path}.defaultJobOptions`
    );
  }

  if (config.prefix !== undefined) {
    result.prefix = validateString(config.prefix, `${path}.prefix`);
  }

  if (config.limiter !== undefined) {
    result.limiter = validateQueueLimiterConfig(config.limiter, `${path}.limiter`);
  }

  return result;
}

/**
 * Validate queue connection configuration
 */
function validateQueueConnectionConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Queue connection configuration must be an object'
    );
  }

  const result: any = {};

  if (config.host !== undefined) {
    result.host = validateString(config.host, `${path}.host`);
  }

  if (config.port !== undefined) {
    result.port = validatePort(config.port, `${path}.port`);
  }

  if (config.username !== undefined) {
    result.username = validateString(config.username, `${path}.username`);
  }

  if (config.password !== undefined) {
    result.password = validateString(config.password, `${path}.password`);
  }

  if (config.database !== undefined) {
    result.database = validateNumber(config.database, `${path}.database`, { min: 0 });
  }

  if (config.brokers !== undefined) {
    result.brokers = validateStringArray(config.brokers, `${path}.brokers`);
  }

  if (config.groupId !== undefined) {
    result.groupId = validateString(config.groupId, `${path}.groupId`);
  }

  if (config.region !== undefined) {
    result.region = validateString(config.region, `${path}.region`);
  }

  if (config.queueUrl !== undefined) {
    result.queueUrl = validateString(config.queueUrl, `${path}.queueUrl`);
  }

  return result;
}

/**
 * Validate queue retry configuration
 */
function validateQueueRetryConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Queue retry configuration must be an object'
    );
  }

  const validBackoffStrategies = ['fixed', 'exponential', 'linear'];

  return {
    maxAttempts: validateNumber(config.maxAttempts, `${path}.maxAttempts`, { min: 1 }),
    backoff:
      config.backoff && validBackoffStrategies.includes(config.backoff)
        ? config.backoff
        : (() => {
            throw new ConfigValidationError(
              `${path}.backoff`,
              config.backoff,
              'string',
              `Must be one of: ${validBackoffStrategies.join(', ')}`
            );
          })(),
    initialDelay: validateNumber(config.initialDelay, `${path}.initialDelay`, { min: 0 }),
    maxDelay:
      config.maxDelay !== undefined
        ? validateNumber(config.maxDelay, `${path}.maxDelay`, { min: 0 })
        : undefined,
  };
}

/**
 * Validate queue dead letter queue configuration
 */
function validateQueueDeadLetterConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Queue dead letter configuration must be an object'
    );
  }

  return {
    enabled: validateBoolean(config.enabled, `${path}.enabled`),
    maxRetries: validateNumber(config.maxRetries, `${path}.maxRetries`, { min: 1 }),
    queueName:
      config.queueName !== undefined
        ? validateString(config.queueName, `${path}.queueName`)
        : undefined,
  };
}

/**
 * Validate queue default job options
 */
function validateQueueDefaultJobOptions(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Queue default job options must be an object'
    );
  }

  const result: any = {};

  if (config.removeOnComplete !== undefined) {
    result.removeOnComplete =
      typeof config.removeOnComplete === 'boolean'
        ? config.removeOnComplete
        : validateNumber(config.removeOnComplete, `${path}.removeOnComplete`, { min: 0 });
  }

  if (config.removeOnFail !== undefined) {
    result.removeOnFail =
      typeof config.removeOnFail === 'boolean'
        ? config.removeOnFail
        : validateNumber(config.removeOnFail, `${path}.removeOnFail`, { min: 0 });
  }

  if (config.attempts !== undefined) {
    result.attempts = validateNumber(config.attempts, `${path}.attempts`, { min: 1 });
  }

  if (config.backoff !== undefined) {
    const validBackoffTypes = ['fixed', 'exponential', 'linear'];
    if (!config.backoff.type || !validBackoffTypes.includes(config.backoff.type)) {
      throw new ConfigValidationError(
        `${path}.backoff.type`,
        config.backoff.type,
        'string',
        `Must be one of: ${validBackoffTypes.join(', ')}`
      );
    }
    result.backoff = {
      type: config.backoff.type,
      delay: validateNumber(config.backoff.delay, `${path}.backoff.delay`, { min: 0 }),
    };
  }

  return result;
}

/**
 * Validate queue limiter configuration
 */
function validateQueueLimiterConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Queue limiter configuration must be an object'
    );
  }

  return {
    max: validateNumber(config.max, `${path}.max`, { min: 1 }),
    duration: validateNumber(config.duration, `${path}.duration`, { min: 1 }),
  };
}

/**
 * Validate jobs configuration
 */
function validateJobsConfig(config: any, path: string) {
  if (config === undefined || config === null) {
    return undefined;
  }

  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new ConfigValidationError(path, config, 'object', 'Jobs configuration must be an object');
  }

  const result: any = {};

  if (config.enabled !== undefined) {
    result.enabled = validateBoolean(config.enabled, `${path}.enabled`);
  }
  if (config.maxConcurrentJobs !== undefined) {
    result.maxConcurrentJobs = validateNumber(
      config.maxConcurrentJobs,
      `${path}.maxConcurrentJobs`,
      { min: 1 }
    );
  }
  if (config.gracefulShutdownTimeout !== undefined) {
    result.gracefulShutdownTimeout = validateNumber(
      config.gracefulShutdownTimeout,
      `${path}.gracefulShutdownTimeout`,
      { min: 0 }
    );
  }
  if (config.leaderElection !== undefined) {
    result.leaderElection = validateJobsLeaderElectionConfig(
      config.leaderElection,
      `${path}.leaderElection`
    );
  }
  if (config.executor !== undefined) {
    result.executor = validateJobsExecutorConfig(config.executor, `${path}.executor`);
  }
  if (config.stateManager !== undefined) {
    result.stateManager = validateJobsStateManagerConfig(
      config.stateManager,
      `${path}.stateManager`
    );
  }

  return result;
}

/**
 * Validate jobs leader election configuration
 */
function validateJobsLeaderElectionConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Jobs leader election configuration must be an object'
    );
  }

  const result: any = {};

  if (config.enabled !== undefined) {
    result.enabled = validateBoolean(config.enabled, `${path}.enabled`);
  }
  if (config.strategy !== undefined) {
    result.strategy = validateEnum(config.strategy, ['file', 'redis', 'none'], `${path}.strategy`);
  }
  if (config.lockPath !== undefined) {
    result.lockPath = validateString(config.lockPath, `${path}.lockPath`);
  }
  if (config.lockTimeout !== undefined) {
    result.lockTimeout = validateNumber(config.lockTimeout, `${path}.lockTimeout`, { min: 1000 });
  }
  if (config.heartbeatInterval !== undefined) {
    result.heartbeatInterval = validateNumber(
      config.heartbeatInterval,
      `${path}.heartbeatInterval`,
      { min: 1000 }
    );
  }
  // A live client object: handed on by reference, never copied or inspected.
  if (config.redisClient !== undefined && config.redisClient !== null) {
    result.redisClient = config.redisClient;
  }

  return result;
}

/**
 * Validate jobs executor configuration
 */
function validateJobsExecutorConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Jobs executor configuration must be an object'
    );
  }

  const result: any = {};

  if (config.maxRetries !== undefined) {
    result.maxRetries = validateNumber(config.maxRetries, `${path}.maxRetries`, { min: 0 });
  }
  if (config.retryDelay !== undefined) {
    result.retryDelay = validateNumber(config.retryDelay, `${path}.retryDelay`, { min: 0 });
  }
  if (config.retryBackoff !== undefined) {
    result.retryBackoff = validateEnum(
      config.retryBackoff,
      ['linear', 'exponential'],
      `${path}.retryBackoff`
    );
  }
  if (config.retryBackoffMultiplier !== undefined) {
    result.retryBackoffMultiplier = validateNumber(
      config.retryBackoffMultiplier,
      `${path}.retryBackoffMultiplier`,
      { min: 1 }
    );
  }
  if (config.maxRetryDelay !== undefined) {
    result.maxRetryDelay = validateNumber(config.maxRetryDelay, `${path}.maxRetryDelay`, {
      min: 0,
    });
  }
  if (config.timeout !== undefined) {
    result.timeout = validateNumber(config.timeout, `${path}.timeout`, { min: 0 });
  }
  if (config.enableCircuitBreaker !== undefined) {
    result.enableCircuitBreaker = validateBoolean(
      config.enableCircuitBreaker,
      `${path}.enableCircuitBreaker`
    );
  }
  if (config.circuitBreakerThreshold !== undefined) {
    result.circuitBreakerThreshold = validateNumber(
      config.circuitBreakerThreshold,
      `${path}.circuitBreakerThreshold`,
      { min: 1 }
    );
  }
  if (config.circuitBreakerResetTimeout !== undefined) {
    result.circuitBreakerResetTimeout = validateNumber(
      config.circuitBreakerResetTimeout,
      `${path}.circuitBreakerResetTimeout`,
      { min: 1000 }
    );
  }
  if (config.enableMemoryMonitoring !== undefined) {
    result.enableMemoryMonitoring = validateBoolean(
      config.enableMemoryMonitoring,
      `${path}.enableMemoryMonitoring`
    );
  }
  if (config.memoryThreshold !== undefined) {
    result.memoryThreshold = validateNumber(config.memoryThreshold, `${path}.memoryThreshold`, {
      min: 1,
    });
  }

  return result;
}

/**
 * Validate jobs state manager configuration
 */
function validateJobsStateManagerConfig(config: any, path: string) {
  if (!config || typeof config !== 'object') {
    throw new ConfigValidationError(
      path,
      config,
      'object',
      'Jobs state manager configuration must be an object'
    );
  }

  const result: any = {};

  if (config.persistPath !== undefined) {
    result.persistPath = validateString(config.persistPath, `${path}.persistPath`);
  }
  if (config.historySize !== undefined) {
    result.historySize = validateNumber(config.historySize, `${path}.historySize`, { min: 1 });
  }
  if (config.persistInterval !== undefined) {
    result.persistInterval = validateNumber(config.persistInterval, `${path}.persistInterval`, {
      min: 1000,
    });
  }
  if (config.enableAutoPersist !== undefined) {
    result.enableAutoPersist = validateBoolean(
      config.enableAutoPersist,
      `${path}.enableAutoPersist`
    );
  }
  if (config.enableRecovery !== undefined) {
    result.enableRecovery = validateBoolean(config.enableRecovery, `${path}.enableRecovery`);
  }

  return result;
}

/**
 * Provide helpful validation hints based on the error
 */
function provideValidationHints(error: ConfigValidationError): void {
  if (error.field.includes('port')) {
    logger.error('  💡 Hint: Ports must be numbers between 1 and 65535');
  }
  if (error.field.includes('url')) {
    logger.error('  💡 Hint: URLs must include protocol (http:// or https://)');
  }
  if (error.field.includes('environment')) {
    logger.error('  💡 Hint: NODE_ENV must be one of: development, staging, production');
  }
  if (error.field.includes('level')) {
    logger.error('  💡 Hint: Log level must be one of: debug, info, warn, error, fatal');
  }
}
