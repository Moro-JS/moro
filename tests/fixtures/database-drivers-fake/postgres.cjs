// Stand-in for `postgres` (postgres.js 4): records its options and every statement
// with what came with it. As with the real one, a statement is sent when somebody
// waits for it, a result is an array with more to it, and `state` has the process
// id that the login gave. What the server says is up to registry().answer.
'use strict';
const { registry, assertTlsOptions, answer } = require('./registry.cjs');

/** The process id a connection is told when it logs in. */
const LOGIN_PID = 4711;

function result(rows) {
  if (rows.every(Array.isArray) && rows.length > 0) return rows.map(result);
  return Object.assign([...rows], {
    command: 'SELECT',
    count: rows.count === undefined ? rows.length : rows.count,
    columns: [],
    state: { pid: LOGIN_PID, secret: 1 },
  });
}

function postgres(options) {
  const pool = { options, statements: [], reserved: 0, released: 0, ended: false };
  registry().postgres.push(pool);

  const unsafe =
    connection =>
    (text, parameters = [], { prepare } = {}) => {
      const statement = { connection, text, parameters, prepare, parsers: undefined };
      return {
        parsers(parsers) {
          statement.parsers = parsers;
          return this;
        },
        then(resolve, reject) {
          pool.statements.push(statement);
          return answer(statement).then(result).then(resolve, reject);
        },
      };
    };

  const text = value => String(value);
  return {
    // The version 3 of the package does not have it
    ...(registry().postgresVersion === 3 ? {} : { batch() {} }),
    options: {
      ...options,
      serializers: new Proxy({}, { get: (own, type) => own[type] ?? text }),
    },
    unsafe: unsafe('pool'),
    typed: (value, type) => ({ value, type }),
    async reserve() {
      assertTlsOptions(options.ssl);
      pool.reserved++;
      return { unsafe: unsafe(pool.reserved), release: () => pool.released++ };
    },
    async end() {
      pool.ended = true;
    },
  };
}

module.exports = Object.assign(postgres, { LOGIN_PID });
