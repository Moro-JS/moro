// A jest environment with `nodeCreateRequire`: Node's own createRequire(), for a
// package that jest's module system cannot load, such as one that is an ES module.
// Asked for with `@jest-environment` at the top of a test file.
'use strict';
const { createRequire } = require('module');
const { TestEnvironment } = require('jest-environment-node');

module.exports = class extends TestEnvironment {
  async setup() {
    await super.setup();
    this.global.nodeCreateRequire = createRequire;
  }
};
