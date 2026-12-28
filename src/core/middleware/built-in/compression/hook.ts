// Compression Hook Integration
import { CompressionCore, CompressionOptions } from './core.js';
import { answered } from '../../../http/utils/answered.js';

export function registerCompressionHooks(hookManager: any, options: CompressionOptions = {}): void {
  const core = new CompressionCore(options);

  hookManager.on('request', async (context: any) => {
    const { request, response } = context;
    // A request that has already been answered is finished
    if (!request || !response || answered(response)) return;

    if (core.shouldCompress(request, response)) {
      core.wrapResponse(request, response);
    }
  });
}
