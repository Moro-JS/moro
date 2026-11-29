// A cluster the application forks itself with node:cluster, each worker
// running a clustered Moro app: the worker is not one of Moro's own primary,
// so signals are all that stops it. tests/integration/cluster-threads.test.ts
// signals the worker and reads what ran.
//
//   PORT, MARKS                 where to listen, the file events are appended to
//   GRACEFUL=false              server.gracefulShutdown: false - the application
//                               owns the signals, and has a handler of its own
//   MORO_TEST_DIST              a built framework other than ../../../dist
import cluster from 'node:cluster';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mark = event => appendFileSync(process.env.MARKS, `${event}\n`);

if (cluster.isPrimary) {
  const worker = cluster.fork();
  worker.on('exit', code => {
    mark(`worker-exit ${code}`);
    process.exit(0);
  });
  worker.on('message', message => {
    if (message === 'listening') console.log(`WORKER_READY ${worker.process.pid}`);
  });
} else {
  const { createApp } = await import(
    process.env.MORO_TEST_DIST
      ? pathToFileURL(join(process.env.MORO_TEST_DIST, 'index.js')).href
      : '../../../dist/index.js'
  );
  const app = await createApp({
    server: {
      host: '127.0.0.1',
      engine: 'node',
      ...(process.env.GRACEFUL === 'false' ? { gracefulShutdown: false } : {}),
    },
    performance: { clustering: { enabled: true, workers: 1 } },
    jobs: { enabled: false },
    logger: { level: 'warn' },
  });
  app.get('/', (_req, res) => res.json({ pid: process.pid }));
  app.onShutdown(signal => mark(`onShutdown-${signal}`));
  app.onClose(() => mark('onClose'));

  if (process.env.GRACEFUL === 'false') {
    process.on('SIGTERM', () => {
      mark('application-handler');
      // Long enough for a second handler to have closed the app, had one run
      setTimeout(() => process.exit(0), 400);
    });
  }

  app.listen(parseInt(process.env.PORT, 10), () => process.send('listening'));
}
