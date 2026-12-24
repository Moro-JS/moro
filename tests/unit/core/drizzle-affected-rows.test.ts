// Drizzle adapter: delete() returns how many rows it deleted, whichever driver
// Drizzle runs on. Drizzle passes on what the driver returned, and each of them
// has its own place for the number.
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import path from 'path';
import { DrizzleAdapter } from '../../../src/core/database/adapters/drizzle.js';
import * as packageUtils from '../../../src/core/utilities/package-utils.js';

const schema = { users: { id: { name: 'id' } } };

/** A Drizzle database whose deletes give `result`. */
function databaseWith(result: unknown) {
  const builder = { delete: () => ({ where: async () => result }) };
  return {
    ...builder,
    transaction: async <T>(callback: (tx: typeof builder) => Promise<T>) => callback(builder),
  };
}

describe('DrizzleAdapter delete() count', () => {
  beforeEach(() => {
    jest
      .spyOn(packageUtils, 'resolveUserPackage')
      .mockReturnValue(path.resolve(__dirname, '../../fixtures/drizzle-orm-fake/index.cjs'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[string, (count: number) => unknown]>([
    ['pg', count => ({ rowCount: count, rows: [] })],
    ['postgres', count => Object.assign([], { count, command: 'DELETE' })],
    ['better-sqlite3', count => ({ changes: count, lastInsertRowid: 0 })],
    ['mysql2', count => [{ affectedRows: count, insertId: 0 }, undefined]],
    ['PGlite', count => ({ rows: [], fields: [], affectedRows: count })],
  ])('on %s', async (_driver, result) => {
    for (const count of [3, 0]) {
      const adapter = new DrizzleAdapter({ database: databaseWith(result(count)), schema });
      await expect(adapter.delete('users', { id: 1 })).resolves.toBe(count);
      await expect(adapter.transaction(tx => tx.delete('users', { id: 1 }))).resolves.toBe(count);
    }
  });
});
