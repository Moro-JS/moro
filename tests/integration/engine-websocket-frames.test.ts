// @ts-nocheck
// Integration Tests - many WebSocket frames in one segment on the native
// engine path. An engine that hands the messages of one read over together
// and one that does not (before 1.4.1) must look the same from a handler: every
// expectation here holds on both.
import { describe, it, expect, afterEach } from '@jest/globals';
import crypto from 'node:crypto';
import net from 'node:net';
import { createApp } from '../../src/index.js';
import { closeApp, createTestPort } from '../setup.js';
import { describeEngine } from './engine-test-utils.js';

const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;

const frame = (op: number, payload: string | Buffer) => {
  const body = Buffer.from(payload as any);
  const mask = crypto.randomBytes(4);
  const head =
    body.length < 126
      ? [0x80 | op, 0x80 | body.length]
      : [0x80 | op, 0xfe, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from(head), mask, body.map((b, i) => b ^ mask[i & 3]!)]);
};
const text = (s: string) => frame(TEXT, s);
const event = (name: string, data?: unknown, more = {}) =>
  text(JSON.stringify({ event: name, data, ...more }));

// A client on a raw socket, so that what it sends goes out in one segment.
const connect = async (port: number, path: string) => {
  const socket = net.connect(port, '127.0.0.1');
  const client = {
    socket,
    frames: [] as { op: number; payload: Buffer }[],
    closed: false,
    send: (...f: Buffer[]) => socket.write(Buffer.concat(f)),
  };
  let buf = Buffer.alloc(0);
  let open = false;
  socket.on('error', () => {});
  socket.on('close', () => (client.closed = true));
  socket.on('data', d => {
    buf = Buffer.concat([buf, d]);
    if (!open) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      open = true;
      buf = buf.subarray(end + 4);
    }
    for (;;) {
      if (buf.length < 2) return;
      const short = buf[1]! < 126;
      const at = short ? 2 : 4;
      if (buf.length < at) return;
      const n = short ? buf[1]! : buf.readUInt16BE(2);
      if (buf.length < at + n) return;
      client.frames.push({ op: buf[0]! & 15, payload: buf.subarray(at, at + n) });
      buf = buf.subarray(at + n);
    }
  });
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: t\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );
  await until(() => open);
  return client;
};
const until = async (check: () => boolean) => {
  const end = Date.now() + 15000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`not within 15 s: ${check}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

describeEngine('Engine WebSocket: many frames in one segment', () => {
  let app: any;
  const clients: any[] = [];
  const start = async (define: (app: any) => void) => {
    const port = createTestPort();
    app = await createApp({
      logger: { level: 'fatal' },
      server: { engine: 'moro' },
      websocket: {},
    });
    expect(app.engine.server).toBe('engine');
    define(app);
    await new Promise<void>(resolve => app.listen(port, () => resolve()));
    return async (path: string) => {
      const client = await connect(port, path);
      clients.push(client);
      return client;
    };
  };
  afterEach(async () => {
    for (const c of clients.splice(0)) c.socket.destroy();
    if (app) await closeApp(app);
    app = undefined;
  });

  it('raw: every frame reaches its handler as the string or the Buffer it is, and the replies keep the order', async () => {
    const seen: any[] = [];
    const open = await start(app =>
      app.websocket(
        '/raw',
        {
          message: (socket: any, data: any) => {
            seen.push(typeof data);
            socket.send(data);
          },
          binary: (_socket: any, data: any) => {
            seen.push(Buffer.isBuffer(data));
            return data; // what a handler returns is sent as well
          },
        },
        { raw: true }
      )
    );
    const c = await open('/raw');
    const sent = Array.from({ length: 200 }, (_, i) =>
      i % 5 === 4
        ? { op: BINARY, payload: Buffer.from([i, 0, 255]) }
        : { op: TEXT, payload: Buffer.from(`frame ${i} ${'é'.repeat(i % 90)}`) }
    );
    c.send(...sent.map(f => frame(f.op, f.payload)));
    await until(() => c.frames.length === sent.length);
    sent.forEach((f, i) => {
      expect(c.frames[i]!.op).toBe(f.op);
      expect(c.frames[i]!.payload.equals(f.payload)).toBe(true);
      expect(seen[i]).toBe(f.op === TEXT ? 'string' : true);
    });
  });

  it('a socket that its handler disconnects gets none of the frames behind that one', async () => {
    const seen: string[] = [];
    let gone = 0;
    const open = await start(app =>
      app.websocket(
        '/raw',
        {
          connection: (socket: any) => socket.on('disconnect', () => gone++),
          message: (socket: any, data: string) => {
            seen.push(data);
            socket.send(`re ${data}`);
            if (data === 'c') socket.disconnect();
          },
        },
        { raw: true }
      )
    );
    const c = await open('/raw');
    c.send(text('a'), text('b'), text('c'), text('d'), text('e'));
    await until(() => c.closed);
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(c.frames.map(f => (f.op === CLOSE ? 'close' : String(f.payload)))).toEqual([
      're a',
      're b',
      're c',
      'close',
    ]);
    expect(gone).toBe(1);
  });

  it('a handler that throws loses its own frame only', async () => {
    const errors: string[] = [];
    const open = await start(app => {
      app.on('websocket:error', (e: any) => errors.push(e.error.message));
      app.websocket(
        '/raw',
        {
          message: (_socket: any, data: string) => {
            if (data === 'b') throw new Error('no b');
            return data;
          },
        },
        { raw: true }
      );
    });
    const c = await open('/raw');
    c.send(text('a'), text('b'), text('c'));
    await until(() => c.frames.length === 2);
    expect(c.frames.map(f => String(f.payload))).toEqual(['a', 'c']);
    expect(errors).toEqual(['no b']);
  });

  it('events: named handlers, callbacks and onAny see the envelopes of one segment in order', async () => {
    const any: any[] = [];
    const open = await start(app =>
      app.websocket('/chat', {
        connection: (socket: any) => socket.onAny((...args: any[]) => any.push(args)),
        add: (_socket: any, data: any) => data.a + data.b,
        say: (socket: any, data: any) => socket.emit('said', data),
      })
    );
    const c = await open('/chat');
    c.send(
      event('add', { a: 1, b: 2 }, { callback: true }),
      text('not json'),
      event('say', 'x'),
      event('nobody'),
      event('add', { a: 3, b: 4 }),
      event('say', 'y')
    );
    await until(() => c.frames.length === 4);
    expect(c.frames.map(f => JSON.parse(String(f.payload)))).toEqual([
      { event: 'add:response', data: 3 },
      { event: 'said', data: 'x' },
      { event: 'add:response', data: 7 },
      { event: 'said', data: 'y' },
    ]);
    expect(any).toEqual([
      ['add', { a: 1, b: 2 }],
      ['say', 'x'],
      ['nobody', undefined],
      ['add', { a: 3, b: 4 }],
      ['say', 'y'],
    ]);
  });

  it('frames of several sockets, some of them gone, reach the socket they came from', async () => {
    const open = await start(app =>
      app.websocket(
        '/raw',
        {
          connection: (socket: any) => (socket.data.n = 0),
          message: (socket: any, data: string) => {
            if (data === 'bye') return void socket.disconnect();
            return `${socket.id} ${data} ${++socket.data.n}`;
          },
        },
        { raw: true }
      )
    );
    const own = async (c: any, ...names: string[]) => {
      const before = c.frames.length;
      c.send(...names.map(text));
      await until(() => c.frames.length === before + names.length);
      return c.frames.slice(before).map((f: any) => String(f.payload).split(' '));
    };
    const a = await open('/raw');
    const [[idA]] = await own(a, 'x', 'y');
    a.send(text('bye'), text('late'));
    await until(() => a.closed);
    const b = await open('/raw');
    const c = await open('/raw');
    const ids = new Set([idA]);
    for (let round = 0; round < 3; round++) {
      for (const s of [b, c]) {
        const got = await own(s, 'p', 'q');
        ids.add(got[0]![0]!);
        expect(got.map((g: string[]) => g[0])).toEqual([got[0]![0], got[0]![0]]);
        expect(got.map((g: string[]) => g[2])).toEqual([
          String(2 * round + 1),
          String(2 * round + 2),
        ]);
      }
    }
    expect(ids.size).toBe(3);
  });

  it('websocket:event and websocket:response are told to whoever listens at that frame', async () => {
    const events: string[] = [];
    const responses: string[] = [];
    const onEvent = (e: any) => events.push(e.data);
    const open = await start(app =>
      app.websocket(
        '/raw',
        {
          message: (_socket: any, data: string) => {
            if (data === 'on') app.on('websocket:event', onEvent);
            if (data === 'off') app.off('websocket:event', onEvent);
            if (data === 'once') app.once('websocket:event', onEvent);
            if (data === 'first')
              app.prependListener('websocket:response', (r: any) => responses.push(r.result));
            if (data === 'none') app.removeAllListeners('websocket:response');
            return data;
          },
        },
        { raw: true }
      )
    );
    const c = await open('/raw');
    const all = ['1', 'on', '2', '3', 'off', '4', 'once', '5', '6', 'first', '7', 'none', '8'];
    c.send(...all.map(text));
    await until(() => c.frames.length === all.length);
    expect(events).toEqual(['2', '3', 'off', '5']);
    expect(responses).toEqual(['first', '7']);
  });
});
