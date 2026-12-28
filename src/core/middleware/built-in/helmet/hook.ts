// Helmet Hook Integration
import { HelmetCore, HelmetOptions } from './core.js';
import { answered } from '../../../http/utils/answered.js';

export function registerHelmetHooks(hookManager: any, options: HelmetOptions = {}): void {
  const core = new HelmetCore(options);

  hookManager.on('request', async (context: any) => {
    const { request, response } = context;
    // A request that has already been answered is finished
    if (!request || !response || answered(response)) return;

    core.applyHeaders(request, response);
  });
}
