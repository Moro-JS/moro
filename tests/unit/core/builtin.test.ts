// Unit tests - requireBuiltin, the lazy loader for Node built-ins: the base it
// hands to createRequire on each platform, and that it loads built-ins only.
import { describe, it, expect } from '@jest/globals';
import { createRequire } from 'module';
import * as path from 'path';
import * as zlib from 'zlib';
import { fileURLToPath } from 'url';

import { builtinRequireBase, requireBuiltin } from '../../../src/core/utilities/builtin.js';

// What createRequire does with a string base on Windows: an absolute path is
// taken as it is, anything else has to be a file URL that converts to one.
function acceptedOnWindows(base: string): boolean {
  if (path.win32.isAbsolute(base)) return true;
  try {
    fileURLToPath(base, { windows: true });
    return true;
  } catch {
    return false;
  }
}

describe('requireBuiltin', () => {
  describe('createRequire base', () => {
    it('is a base Windows accepts on win32', () => {
      expect(acceptedOnWindows(builtinRequireBase('win32'))).toBe(true);
    });

    it('is not a drive-less file URL on win32', () => {
      // The base every platform used to get. Windows rejects it, which made
      // the framework fail at import time there.
      expect(acceptedOnWindows('file:///')).toBe(false);
      expect(builtinRequireBase('win32')).not.toBe('file:///');
    });

    it('is the running binary on win32, an absolute path on every platform', () => {
      const base = builtinRequireBase('win32');
      expect(base).toBe(process.execPath);
      expect(path.isAbsolute(base)).toBe(true);
    });

    it.each(['linux', 'darwin', 'freebsd'])('is unchanged on %s', platform => {
      expect(builtinRequireBase(platform)).toBe('file:///');
    });

    // The win32 base is an absolute path wherever the suite runs. The POSIX
    // base is one Windows rejects, so only the host's own base is tried too.
    it('loads built-ins from the win32 base and from the base of this platform', () => {
      for (const base of [builtinRequireBase('win32'), builtinRequireBase()]) {
        expect(typeof createRequire(base)('node:http').createServer).toBe('function');
      }
    });
  });

  describe('loading', () => {
    it('returns the module object the built-in import gives', () => {
      const loaded = requireBuiltin<typeof import('zlib')>('zlib');
      expect(loaded.gzipSync).toBe(zlib.gzipSync);
    });

    it('accepts an id with or without the node: scheme', () => {
      expect(requireBuiltin('node:zlib')).toBe(requireBuiltin('zlib'));
    });

    it('refuses a package that is installed and resolvable', () => {
      // `typescript` is a dev dependency here: a plain require resolves it.
      expect(() =>
        createRequire(path.join(process.cwd(), 'package.json'))('typescript')
      ).not.toThrow();
      expect(() => requireBuiltin('typescript')).toThrow();
    });

    it('refuses a file path', () => {
      expect(() => requireBuiltin(path.join(process.cwd(), 'package.json'))).toThrow();
      expect(() => requireBuiltin('./package.json')).toThrow();
    });
  });
});
