// Stand-in for `pg`: Pool records its options and connect() applies Node's
// validation of the TLS options, as the real client does when it upgrades. As with
// the real one, the pool announces a new client with 'connect', and a client that
// loses its connection is an emitter of 'error'. What the server says to a
// statement is up to registry().answer.
'use strict';
const { EventEmitter } = require('events');
const { registry, assertTlsOptions, answer } = require('./registry.cjs');

class Client extends EventEmitter {
  constructor() {
    super();
    this.statements = [];
    this.released = [];
    registry().pgClients.push(this);
  }
  async query(text, parameters) {
    this.statements.push(text);
    const rows = await answer({ text, parameters });
    return { rows, rowCount: rows.count ?? rows.length };
  }
  release(...args) {
    this.released.push(args);
  }
}

class Pool extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    registry().pg.push(options);
  }
  async connect() {
    assertTlsOptions(this.options.ssl);
    const client = new Client();
    this.emit('connect', client);
    return client;
  }
  async query(text, parameters) {
    return new Client().query(text, parameters);
  }
  async end() {}
}

module.exports = { Pool };
