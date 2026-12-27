// Package and Module Resolution Utilities
// ESM-compatible helpers for detecting and resolving optional dependencies

import { createRequire } from 'module';
import { dirname, join } from 'path';
import { existsSync, realpathSync } from 'fs';
import { pathToFileURL } from 'url';
import { selfRequire } from './self-require.js';

/**
 * Check if a package is available in the user's node_modules
 * Uses ESM-compatible module resolution from the user's working directory
 *
 * @param packageName - The name of the package to check (e.g., 'socket.io', 'zod')
 * @returns true if the package is installed, false otherwise
 *
 * @example
 * if (isPackageAvailable('socket.io')) {
 *   // socket.io is installed, safe to import
 *   const { Server } = await import('socket.io');
 * }
 */
export function isPackageAvailable(packageName: string): boolean {
  try {
    const userRequire = createRequire(join(process.cwd(), 'package.json'));
    userRequire.resolve(packageName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a package path from the user's node_modules
 * Uses ESM-compatible module resolution from the user's working directory
 *
 * @param packageName - The name of the package to resolve
 * @returns The resolved package path. Pass it through filePathToImportURL()
 * before handing it to import(): on Windows import() rejects a bare absolute
 * path and takes a file URL only.
 * @throws Error if the package is not found
 *
 * @example
 * const socketIOPath = resolveUserPackage('socket.io');
 * const { Server } = await import(filePathToImportURL(socketIOPath));
 */
export function resolveUserPackage(packageName: string): string {
  const userRequire = createRequire(join(process.cwd(), 'package.json'));
  return userRequire.resolve(packageName);
}

/**
 * Create a require function for the user's working directory
 * Useful for resolving packages installed by the user, not in Moro's dependencies
 *
 * @returns A require function scoped to the user's working directory
 *
 * @example
 * const userRequire = createUserRequire();
 * const packagePath = userRequire.resolve('some-package');
 */
export function createUserRequire() {
  return createRequire(join(process.cwd(), 'package.json'));
}

// ---------------------------------------------------------------------------
// Native HTTP engine loading
// ---------------------------------------------------------------------------

/**
 * Package names probed for the native HTTP engine. '@morojs/engine' is Moro's
 * own engine, installed as a dependency of the framework.
 */
export const NATIVE_ENGINE_PACKAGES = ['@morojs/engine'] as const;

const FRAMEWORK_PACKAGE_NAME = '@morojs/moro';

/** Feature flags the framework gates option-passing on, so it never hands a
 *  serve() option to an engine build that predates it. Everything defaults
 *  false, so an older engine behaves exactly as it did before these existed. */
export interface EngineCapabilities {
  /** The full serve() limit surface is parsed (engine >= 1.1.0). */
  limits: boolean;
  /** In-process TLS termination via options.ssl (engine >= 1.1.x). */
  tls: boolean;
  /** ALPN HTTP/2 via options.http2 (reserved). */
  http2: boolean;
  /** HTTP/3 via options.http3 (engine >= 1.4.0), beside a TLS listener on the
   *  UDP port of the same number. False on the engine binary that uses Node's
   *  OpenSSL. */
  http3: boolean;
  /** gRPC via options.grpc (engine >= 1.4.2): calls are told apart from other
   *  requests, framed, and ended in trailers by the engine. */
  grpc: boolean;
  /** WebSocket permessage-deflate via options.wsDeflate. */
  wsDeflate: boolean;
  /** responseTimeoutMs / responseBackpressureLimit / maxUriSize are parsed. */
  responseLimits: boolean;
  /** ssl.ciphers / ssl.ciphersuites / ssl.ecdhCurve are parsed. */
  tlsPolicy: boolean;
  /** updateSsl(serverId, ssl) exists: certificate rotation without a restart
   *  (engine >= 1.1.8). Gates app.reloadTLS() on the engine. */
  tlsReload: boolean;
  /** ssl.crl and ssl.maxVersion are honoured (engine >= 1.2.0). Without it
   *  the two are named in the start-up warning as not applied. */
  tlsCrl: boolean;
  /** setStaticRoute()/clearStaticRoutes() exist. Used for a literal body
   *  given to the route builder's .handler() when the route has nothing
   *  else configured, because a static route bypasses middleware, hooks,
   *  auth and validation by design. */
  staticRoutes: boolean;
  /** prepareResponse()/respondPrepared()/respondPreparedEmpty()/endWith()
   *  exist (engine >= 1.1.6): the adapter replays prepared header blocks for
   *  the responses it emits itself. */
  responseTemplates: boolean;
  /** onAborted/onWritable are delivered on a later loop turn, never from
   *  inside respond()/write()/end() (engine >= 1.1.6). */
  asyncNotify: boolean;
  /** A server left open at environment teardown is closed by the engine's
   *  cleanup hook, so the engine may run inside worker threads that can be
   *  terminate()d (engine >= 1.1.6). Gates thread-based clustering. */
  workerThreads: boolean;
  /** close(serverId, callback) says when everything of the server is gone
   *  (engine >= 1.4.0). */
  closeCallback: boolean;
  /** V8 fast API calls are installed on the hot entry points (informational). */
  fastCalls: boolean;
  /** Batched pipelined dispatch (onRequestBatch / getBatchBuffers / getPath). */
  batchDispatch: boolean;
  /** Every callback into JS runs inside a Node callback scope, so nextTicks
   *  and microtasks queued during dispatch run when the callback returns;
   *  the adapter then needs no drain of its own (engine > 1.1.6). */
  callbackScope: boolean;
  /** setParamRoute()/clearParamRoutes() exist (engine >= 1.1.9): a route
   *  with one variable path segment, echoed as the body, answered inside the
   *  engine. Used for param(name) handlers on bare routes. */
  paramRoutes: boolean;
  /** setWsAutoUpgrade()/wsGetHeaders()/wsGetQuery()/wsGetRemoteAddress()
   *  exist (engine >= 1.1.15): the engine answers a valid WebSocket
   *  handshake itself and fires onWsOpen, so an upgrade never round-trips
   *  through onRequest; the handshake stays readable on the socket. */
  wsAutoUpgrade: boolean;
  /** Engine-side upgrades are safe together with batched dispatch: the
   *  engine no longer upgrades a pipelined handshake from inside a response
   *  call. Without it the framework turns engine-side upgrades on only when
   *  batched dispatch is off, and upgrades in onRequest otherwise. */
  wsAutoUpgradeBatch: boolean;
  /** I/O transport in use ('epoll', 'uv', 'uring'), when the engine reports it. */
  transport?: string;
  /** getBodyType()/getBodyText() exist (engine >= 1.1.19): the body's media
   *  type in one call, and an all-ASCII body as a heap string. */
  bodyText: boolean;
  /** getBodyLent() exists (engine >= 1.1.19): the body as a buffer valid for
   *  the request only. Gates server.lendBodies. */
  bodyLent: boolean;
  /** The idle sweep leaves alone a connection that still has a response to
   *  deliver: a response written in one piece to a slow reader is not cut at
   *  idleTimeoutMs. Gates the default for server.timeouts.idle; engines
   *  without it get an idle timeout only when one is configured. */
  idleSparesDrainingResponse: boolean;
  /** What all connections hold in buffers together is bounded, and the
   *  memoryBudget option sets the bound. Gates server.limits.memoryBudget. */
  bufferBudget: boolean;
  /** respondCompressed() and its like exist (engine >= 1.4.1): the engine
   *  compresses replies itself. Gates compression.native. */
  compression: boolean;
}

// One place to name every boolean flag: getEngineCapabilities coerces each
// with `=== true`, and NO_CAPABILITIES is derived from the same list, so a
// flag added here can never be read on one path and forgotten on the other.
const CAP_KEYS = [
  'limits',
  'tls',
  'http2',
  'http3',
  'grpc',
  'wsDeflate',
  'responseLimits',
  'tlsPolicy',
  'tlsReload',
  'tlsCrl',
  'staticRoutes',
  'responseTemplates',
  'asyncNotify',
  'workerThreads',
  'closeCallback',
  'fastCalls',
  'callbackScope',
  'batchDispatch',
  'paramRoutes',
  'wsAutoUpgrade',
  'wsAutoUpgradeBatch',
  'bodyText',
  'bodyLent',
  'idleSparesDrainingResponse',
  'bufferBudget',
  'compression',
] as const;

/** The TLS library a loaded @morojs/engine terminates TLS with (1.1.20+). */
export interface EngineTlsInfo {
  library: 'boringssl' | 'openssl';
  /** BoringSSL: the upstream snapshot tag; OpenSSL: that library's version. */
  version: string;
  /** BoringSSL only: the day of that snapshot (YYYY-MM-DD). */
  date?: string;
  /** Why this library ('default', 'selectTls()', 'MORO_ENGINE_TLS', ...). */
  reason: string;
  /** With reason 'fallback': why the BoringSSL binary could not be loaded. */
  fallbackReason?: string;
}

export type EngineTlsLibrary = 'boringssl' | 'openssl' | 'auto';

// server.ssl.library and the ssl options the server will be created with,
// handed to the engine before its binary is loaded.
let preferredTlsLibrary: EngineTlsLibrary | undefined;
let plannedEngineSsl: Record<string, unknown> | undefined;
let tlsLibraryNote: string | undefined;

/**
 * Tell the engine which TLS library to load, and what TLS configuration it is
 * about to serve. Effective only before the engine's binary is loaded in this
 * thread (the first probe()/serve()), so the framework calls it before it
 * resolves the engine.
 *
 * `ssl` is the engine-shaped ssl options (sslForEngine). With no library
 * named, the engine checks that its bundled BoringSSL accepts them and loads
 * its OpenSSL binary when it does not - a key type or cipher BoringSSL lacks
 * keeps being served by the engine instead of failing over to Node's server.
 */
export function setNativeEngineTlsLibrary(
  library: EngineTlsLibrary | undefined,
  ssl?: Record<string, unknown>
): void {
  preferredTlsLibrary = library;
  plannedEngineSsl = ssl;
}

/** Why server.ssl.library could not be applied, when it could not. */
export function getNativeEngineTlsNote(): string | undefined {
  return tlsLibraryNote;
}

/**
 * Apply the preference to a freshly required engine module. Never throws: a
 * choice that cannot be honoured is reported (getNativeEngineTlsNote), and the
 * engine serves with the library it has.
 * @internal
 */
export function applyTlsPreference(surface: any): void {
  tlsLibraryNote = undefined;
  if (!preferredTlsLibrary && !plannedEngineSsl) return;
  // `in`, not typeof: reading a native function off the engine's module loads
  // its binary, and this has to run before that.
  const canSelect = surface !== null && typeof surface === 'object' && 'selectTls' in surface;
  if (!canSelect || typeof surface.selectTls !== 'function') {
    if (preferredTlsLibrary && preferredTlsLibrary !== 'auto') {
      tlsLibraryNote = `server.ssl.library: '${preferredTlsLibrary}' needs @morojs/engine 1.1.20 or later; this engine has one TLS library (Node's OpenSSL)`;
    }
    return;
  }
  try {
    surface.selectTls(preferredTlsLibrary ?? 'auto', plannedEngineSsl);
  } catch (error) {
    tlsLibraryNote = error instanceof Error ? error.message.split('\n')[0] : String(error);
  }
}

/** probe().tls of a loaded engine module, when it reports one. */
export function getEngineTlsInfo(module: any): EngineTlsInfo | undefined {
  const surface = module?.default || module;
  try {
    const tls = typeof surface?.probe === 'function' ? surface.probe()?.tls : undefined;
    if (tls && (tls.library === 'boringssl' || tls.library === 'openssl')) {
      return {
        library: tls.library,
        version: String(tls.version ?? ''),
        ...(typeof tls.date === 'string' ? { date: tls.date } : {}),
        reason: String(tls.reason ?? ''),
        ...(typeof tls.fallbackReason === 'string' ? { fallbackReason: tls.fallbackReason } : {}),
      };
    }
  } catch {
    // an engine that cannot be probed reports nothing
  }
  return undefined;
}

export interface NativeEngineLoadResult {
  /** The loaded engine module (CJS namespace: App, SSLApp, ...) */
  module: any;
  /** Which package satisfied the load */
  source: string;
  /** The engine package's version, when its package.json is resolvable */
  version?: string;
  /** Feature flags (all-false for an engine too old to advertise them). */
  capabilities?: EngineCapabilities;
  /** The TLS library in use (@morojs/engine 1.1.20+). */
  tls?: EngineTlsInfo;
  /**
   * The path in `MORO_ENGINE_BINARY` when that variable was set as the
   * engine loaded its native binary: the engine then loads that file and no
   * other. The engine does not report where its binary came from, so this is
   * the variable as it stood at load.
   */
  binaryOverride?: string;
}

/**
 * What the start-up lines that name the engine add when `MORO_ENGINE_BINARY`
 * chose its binary: the override is for builds and diagnostics, and a process
 * running on a binary other than the installed one should say so every time
 * it starts.
 */
export function engineBinaryNote(binaryOverride: string | undefined): string {
  return binaryOverride
    ? `; native binary loaded from MORO_ENGINE_BINARY=${binaryOverride}, not from the installed package`
    : '';
}

const NO_CAPABILITIES: EngineCapabilities = Object.freeze(
  Object.fromEntries(CAP_KEYS.map(k => [k, false]))
) as unknown as EngineCapabilities;

const capabilitiesCache = new WeakMap<object, EngineCapabilities>();

/**
 * Feature-detect a loaded engine module. Reads probe().capabilities when the
 * engine exposes it (>= 1.1.0); otherwise everything is false so the framework
 * passes only the options an older engine understood.
 */
export function getEngineCapabilities(module: any): EngineCapabilities {
  const surface = module?.default || module;
  if (!surface || typeof surface !== 'object') return NO_CAPABILITIES;
  const cached = capabilitiesCache.get(surface);
  if (cached) return cached;

  let caps: EngineCapabilities = NO_CAPABILITIES;
  try {
    if (typeof surface.probe === 'function') {
      const probe = surface.probe();
      const c = probe?.capabilities;
      if (c && typeof c === 'object') {
        const next: Record<string, boolean | string> = {};
        for (const key of CAP_KEYS) next[key] = c[key] === true;
        if (typeof probe.transport === 'string') next.transport = probe.transport;
        caps = next as unknown as EngineCapabilities;
      }
    }
  } catch {
    caps = NO_CAPABILITIES;
  }
  capabilitiesCache.set(surface, caps);
  return caps;
}

// undefined = never attempted, null = attempted and failed
let cachedEngine: NativeEngineLoadResult | null | undefined;
let engineLoadErrors: string[] = [];

/**
 * Locate the installed framework package directory so the engine (a dependency
 * of moro, not of the user's app) resolves under strict layouts like pnpm's.
 * Walks up from cwd looking for node_modules/@morojs/moro, resolving symlinks
 * so pnpm's store-linked layout anchors requires next to moro's own deps.
 * Inside the framework repo itself (tests, examples) cwd is the framework dir.
 */
function findFrameworkAnchor(): ReturnType<typeof createRequire> | null {
  // Primary: anchor to moro's OWN compiled location, so moro's `@morojs/engine`
  // dependency resolves relative to where moro is installed regardless of
  // `process.cwd()` (Docker WORKDIR, supervisord, pm2, a subdirectory, …). The
  // cwd-based walk below is a defensive fallback for exotic layouts.
  if (selfRequire) return selfRequire;

  try {
    const cwdPackageJson = join(process.cwd(), 'package.json');
    if (existsSync(cwdPackageJson)) {
      const require = createRequire(cwdPackageJson);
      const name = require(cwdPackageJson)?.name;
      if (name === FRAMEWORK_PACKAGE_NAME) {
        return require;
      }
    }
  } catch {
    // fall through to the node_modules walk
  }

  let dir = process.cwd();
  for (;;) {
    const packageJson = join(dir, 'node_modules', '@morojs', 'moro', 'package.json');
    try {
      if (existsSync(packageJson)) {
        return createRequire(join(realpathSync(dirname(packageJson)), 'package.json'));
      }
    } catch {
      // unreadable/broken link - keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Synchronously load the native HTTP engine ('@morojs/engine'). Loading is
 * require-based (the package is CJS at its core - .node addon loading is
 * require-based), so the instance is shared with any later import() via the
 * CJS module cache.
 *
 * The default call is memoized: the engine either loads once per process or it
 * doesn't. Failure details are retained for logging via
 * getNativeEngineLoadErrors().
 *
 * @param options.candidates - Override the probed package names (testing).
 *   When provided, the call bypasses the cache.
 * @returns The loaded engine and its source package, or null if none loads
 */
export function loadNativeEngine(options?: {
  candidates?: readonly string[];
  /** When provided, every per-attempt failure message is appended here, so a
   *  candidate-override caller (which bypasses the memoized diagnostics) can
   *  still report exactly WHY the engine didn't load — not just "not installed". */
  collectErrors?: string[];
}): NativeEngineLoadResult | null {
  const useCache = !options?.candidates;
  if (useCache && cachedEngine !== undefined) {
    if (options?.collectErrors && !cachedEngine) {
      options.collectErrors.push(...engineLoadErrors);
    }
    return cachedEngine;
  }

  const candidates = options?.candidates ?? NATIVE_ENGINE_PACKAGES;
  const errors: string[] = [];
  let result: NativeEngineLoadResult | null = null;

  const frameworkRequire = findFrameworkAnchor();
  const userRequire = createUserRequire();

  for (const candidate of candidates) {
    // The engine lives in moro's dependencies (framework anchor first); the
    // user's node_modules is the fallback for exotic layouts.
    const anchors = [frameworkRequire, userRequire];

    for (const anchor of anchors) {
      if (!anchor) continue;
      try {
        const module = anchor(candidate);
        // Capability check: the HTTP server needs the engine surface
        // (serve()/respond()). A package that loads but can't serve (e.g. a
        // pre-M1 @morojs/engine that only exposes probe()) is not usable.
        const surface = module?.default || module;
        // First of all, and before anything reads a native function off the
        // module: that read is what loads @morojs/engine's binary, and the
        // TLS library is chosen by which binary gets loaded.
        if (candidate === '@morojs/engine') applyTlsPreference(surface);
        const moroStyle =
          typeof surface?.serve === 'function' && typeof surface?.respond === 'function';
        if (!moroStyle) {
          errors.push(
            `${candidate}: loaded but does not provide serve()/respond() - not a usable HTTP engine`
          );
          continue;
        }
        let version: string | undefined;
        try {
          // May be blocked by the package's exports map - version is optional
          version = anchor(`${candidate}/package.json`)?.version;
        } catch {
          version = undefined;
        }
        const tls = getEngineTlsInfo(module);
        // Read here, after the checks above made the engine load its binary
        const binaryOverride =
          candidate === '@morojs/engine' ? process.env.MORO_ENGINE_BINARY : undefined;
        result = {
          module,
          source: candidate,
          ...(version !== undefined ? { version } : {}),
          capabilities: getEngineCapabilities(module),
          ...(tls ? { tls } : {}),
          ...(binaryOverride ? { binaryOverride } : {}),
        };
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
        errors.push(`${candidate}: ${message}`);
      }
    }
    if (result) break;
  }

  // Candidate-override probes must not clobber the diagnostics of the real
  // default load, which
  // framework startup logging reads via getNativeEngineLoadErrors().
  if (useCache) {
    engineLoadErrors = result ? [] : [...new Set(errors)];
    cachedEngine = result;
  }
  // Hand this specific call's failure detail back to a caller that asked for it,
  // regardless of caching (so the fallback reason is precise).
  if (options?.collectErrors && !result) {
    options.collectErrors.push(...new Set(errors));
  }
  return result;
}

/**
 * Failure details from the most recent unsuccessful loadNativeEngine() call,
 * one entry per package/anchor attempt. Empty after a successful load.
 */
export function getNativeEngineLoadErrors(): readonly string[] {
  return engineLoadErrors;
}

/**
 * Clear the memoized engine load result. Testing only.
 */
export function resetNativeEngineLoaderForTesting(): void {
  cachedEngine = undefined;
  engineLoadErrors = [];
}

/**
 * Convert a file path to a file URL for ESM dynamic imports
 * This is required on Windows where absolute paths like C:\path\to\module
 * need to be converted to file:/// URLs for dynamic import() to work
 *
 * @param filePath - The file path to convert (absolute or relative)
 * @returns A proper URL string for ESM import() that works cross-platform
 *
 * @example
 * const modulePath = 'C:\\Users\\project\\module.js';
 * const module = await import(filePathToImportURL(modulePath));
 */
export function filePathToImportURL(filePath: string): string {
  if (!filePath) {
    return filePath;
  }

  // If it's already a URL (starts with file:// or http(s)://), return as-is
  if (
    filePath.startsWith('file://') ||
    filePath.startsWith('http://') ||
    filePath.startsWith('https://')
  ) {
    return filePath;
  }

  // Check if it's a Windows absolute path (C:\ or C:/)
  const windowsAbsolutePathRegex = /^[A-Za-z]:[\\//]/;
  const isWindowsAbsolute = windowsAbsolutePathRegex.test(filePath);

  // Check if it's a Unix absolute path (starts with /)
  const isUnixAbsolute = filePath.startsWith('/');

  // Check if it's a Windows UNC path (\\server\share)
  const isWindowsUNC = filePath.startsWith('\\\\');

  // Convert absolute paths to file URLs
  if (isWindowsAbsolute || isUnixAbsolute || isWindowsUNC) {
    return pathToFileURL(filePath).href;
  }

  // For relative paths, return as-is (they work in import())
  return filePath;
}
