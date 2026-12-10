#!/usr/bin/env node
// Validation script to ensure the built dist/ output works correctly with Node.js ESM
// This runs the actual compiled JavaScript to catch any ESM issues before release

console.log('🔍 Validating built distribution...\n');

try {
  // Test 1: Import the main module
  console.log('✓ Testing module import...');
  const moroModule = await import('../dist/index.js');

  if (!moroModule.createApp || typeof moroModule.createApp !== 'function') {
    throw new Error('createApp export is missing or invalid');
  }
  if (!moroModule.Moro || typeof moroModule.Moro !== 'function') {
    throw new Error('Moro export is missing or invalid');
  }
  console.log(`  ✅ Main exports present (${Object.keys(moroModule).length} total exports)\n`);

  // Test 2: Create an app instance
  console.log('✓ Testing app creation...');
  const app = await moroModule.createApp({
    server: { port: 9999, host: 'localhost' },
  });

  if (!app || !app.get || !app.post || !app.listen) {
    throw new Error('App instance is missing expected methods');
  }
  console.log('  ✅ App instance created successfully\n');

  // Test 3: Test basic routing setup
  console.log('✓ Testing routing...');
  app.get('/test', (req, res) => {
    res.json({ message: 'ok' });
  });
  console.log('  ✅ Routes can be registered\n');

  // Test 4: Serve a request
  console.log('✓ Testing a served request...');
  const port = 39417;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('listen() did not call back in 10s')), 10000);
    app.listen(port, '127.0.0.1', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const response = await fetch(`http://127.0.0.1:${port}/test`);
  const body = await response.json();
  if (response.status !== 200 || body.message !== 'ok') {
    throw new Error(`GET /test answered ${response.status} ${JSON.stringify(body)}`);
  }
  await app.close();
  console.log('  ✅ GET /test answered 200\n');

  // Test 5: Load an optional package the way the framework does. The package
  // is resolved to an absolute path and imported by file URL; on Windows
  // import() takes nothing else for an absolute path.
  console.log('✓ Testing optional package loading...');
  const { loadGraphQL } = await import('../dist/core/graphql/loader.js');
  const graphql = await loadGraphQL();
  if (typeof graphql.parse !== 'function') {
    throw new Error('graphql loaded without its parse export');
  }
  console.log('  ✅ Optional package loaded (graphql)\n');

  console.log('✅ All validation checks passed!');
  console.log('📦 Built distribution is ready for release.\n');
  process.exit(0);
} catch (error) {
  console.error('\n❌ Distribution validation failed!');
  console.error('Error:', error.message);
  console.error('\nStack:', error.stack);
  console.error('\n⚠️  DO NOT RELEASE - Fix ESM issues first!\n');
  process.exit(1);
}
