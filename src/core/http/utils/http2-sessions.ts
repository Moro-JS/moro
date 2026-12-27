// The connections of a node:http2 server. Node has no list of them, and
// server.close() waits for clients that keep theirs open for good.

import type { Http2SecureServer, Http2Server, ServerHttp2Session, Settings } from 'http2';

export class Http2Sessions {
  private readonly open = new Set<ServerHttp2Session>();
  private settings: Settings | null = null;

  constructor(server: Http2Server | Http2SecureServer) {
    server.on('session', (session: ServerHttp2Session) => {
      this.open.add(session);
      session.once('close', () => this.open.delete(session));
      if (this.settings !== null) session.settings(this.settings);
    });
  }

  /** What every client from now on is told, in place of what the server was made with. */
  announce(settings: Settings): void {
    this.settings = settings;
  }

  /** Tell the clients to go: no request is taken any more, those under way finish. */
  close(): void {
    for (const session of this.open) {
      if (!session.closed && !session.destroyed) session.close();
    }
  }

  destroy(): void {
    for (const session of this.open) session.destroy();
  }
}
