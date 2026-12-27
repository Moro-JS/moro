// A clustered app that serves gRPC on its own port with every worker
// (grpc-engine.test.ts). Prints the port once it is up; 'close' on stdin ends it.
import cluster from 'node:cluster';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, threadId } from 'node:worker_threads';

const here = dirname(fileURLToPath(import.meta.url));
const dist = process.env.MORO_TEST_DIST || join(here, '..', '..', '..', 'dist');
const { createApp } = await import(pathToFileURL(join(dist, 'index.js')).href);
const primary = isMainThread && !cluster.isWorker;

const app = await createApp({
  logger: { level: 'error' },
  server: process.env.SERVER === 'node' ? { engine: 'node', http2: true } : {},
  performance: { clustering: { enabled: true, workers: 2 } },
});
app.get('/who', () => ({ who: `${process.pid}:${threadId}` }));
app.grpcInit({
  adapter: 'engine',
  ...(process.env.GRPC_PORT ? { port: +process.env.GRPC_PORT, host: '127.0.0.1' } : {}),
});
await app.grpcService(join(here, '..', 'grpc', 'lab.proto'), 'Lab', {
  One: (call, callback) =>
    callback(null, { text: `${process.pid}:${threadId}`, number: call.request.number }),
});
app.listen(+process.env.PORT, '127.0.0.1', () => {
  if (primary) console.log('UP');
});
if (primary) {
  process.stdin.on('data', async () => {
    await app.close();
    console.log('CLOSED');
    process.exit(0);
  });
}
