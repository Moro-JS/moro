// Body Size Hook Integration
import { BodySizeCore, BodySizeOptions } from './core.js';
import { answered } from '../../../http/utils/answered.js';

export function registerBodySizeHooks(hookManager: any, options: BodySizeOptions = {}): void {
  const core = new BodySizeCore(options);

  hookManager.on('request', async (context: any) => {
    const { request, response } = context;
    // A request that has already been answered is finished
    if (!request || !response || answered(response)) return;

    core.checkBodySize(request, response);
  });
}
