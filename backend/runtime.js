import { shutdownTelemetry } from './telemetry.js';

export function serve(app, port, worker, cleanup) {
  const host = process.env.BIND_HOST || '127.0.0.1';
  const server = app.listen(port, host, () => console.info(JSON.stringify({ event: 'listening', host, port })));
  let draining = false;
  async function stop(signal) {
    if (draining) return;
    draining = true;
    app.locals.draining = true;
    console.info(JSON.stringify({ event: 'draining', signal, port }));
    const deadline = setTimeout(() => process.exit(1), 35000);
    deadline.unref();
    try {
      await Promise.all([new Promise(resolve => server.close(resolve)), worker?.close()]);
      await cleanup();
      await shutdownTelemetry();
      clearTimeout(deadline);
      process.exit(0);
    } catch {
      process.exit(1);
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop(signal));
}
