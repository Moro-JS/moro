// Synchronous, lazy access to Node built-ins from ESM.
//
// `import x from 'node:x'` in an ESM package builds the built-in's ESM facade
// eagerly at import time - for node:http that pulls in http2, tls, zlib and
// worker_threads (~14 MB RSS against ~3 MB through require) - and it happens
// for every app, whether or not the code path that needs the module ever
// runs. requireBuiltin() resolves the same module object on first use, so a
// server that never clusters never loads node:cluster (which drags in
// child_process, dgram and net), one that never compresses never loads zlib,
// and so on. Built-ins are always synchronously requirable, so nothing on
// these paths becomes async.
//
// The base given to createRequire has to be an absolute path or a file URL
// that converts to one. 'file:///' converts on POSIX only: a Windows file URL
// must carry a drive letter, so createRequire('file:///') threw there and the
// framework could not be imported. Windows gets the path of the running
// binary, which is absolute on every platform; everywhere else keeps the base
// it has always had. (import.meta.url is not an option: the CJS transform Jest
// applies to the test suite does not compile it.)
//
// The base never decides what is loaded. Every id goes through the `node:`
// scheme, which names a built-in and nothing else: it is not looked up on
// disk, so no directory (the working directory, a node_modules beside the
// binary) can supply the module, and an id that is not a built-in throws.
import { createRequire } from 'module';

/** The createRequire base for `platform`. Exported for the unit test. */
export function builtinRequireBase(platform: string = process.platform): string {
  return platform === 'win32' ? process.execPath : 'file:///';
}

const req = createRequire(builtinRequireBase());
const cache = new Map<string, unknown>();

export function requireBuiltin<T = unknown>(id: string): T {
  let m = cache.get(id);
  if (m === undefined) {
    m = req(id.startsWith('node:') ? id : `node:${id}`);
    cache.set(id, m);
  }
  return m as T;
}
