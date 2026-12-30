// @ts-nocheck
// Integration Tests - many WebSocket frames in one segment on the native
// engine path. An engine that hands the messages of one read over together
// and one that does not (before 1.4.1) must look the same from a handler: every
// expectation here holds on both.
import { describe, it, expect, afterEach } from '@jest/globals';
import { AsyncLocalStorage } from 'node:async_hooks';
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

  it('a socket that is in no room and has no handler: asked, told to leave and closed', async () => {
    const seen: any = {};
    const open = await start(() => {});
    const ns = app.core.getWebSocketAdapter().createNamespace('/bare');
    ns.on('connection', (socket: any) => {
      seen.socket = socket;
      seen.rooms = [...socket.getRooms()];
      seen.in = socket.isInRoom('any');
      socket.leave('any');
      socket.leave(['one', 'two']);
    });
    const c = await open('/bare');
    await until(() => seen.socket);
    expect(seen.rooms).toEqual([]);
    expect(seen.in).toBe(false);
    // Frames nobody has a handler for
    c.send(
      event('message', 1),
      event('other', 2),
      frame(BINARY, 'x'),
      text('no envelope'),
      text('[]')
    );
    // Socket.IO has the rooms of a socket under this name
    expect(seen.socket.rooms).toEqual(new Set());
    seen.socket.join('a');
    seen.socket.join(['b', 'c']);
    seen.socket.leave('b');
    expect(seen.socket.rooms).toEqual(new Set(['a', 'c']));
    expect(seen.socket.getRooms()).toEqual(new Set(['a', 'c']));
    expect(seen.socket.getRooms()).not.toBe(seen.socket.rooms);
    expect([seen.socket.isInRoom('a'), seen.socket.isInRoom('b')]).toEqual([true, false]);
    c.socket.end();
    await until(() => !seen.socket.connected);
  });

  it('several handlers for each event, added at any time, are called in that order', async () => {
    const seen: string[] = [];
    const open = await start(() => {});
    const ns = app.core.getWebSocketAdapter().createNamespace('/many');
    ns.on('connection', (socket: any) => {
      for (const n of [1, 2]) {
        for (const name of ['message', 'binary', 'chat', 'disconnect']) {
          socket.on(name, (data: any) =>
            seen.push(`${name}${n} ${name === 'disconnect' ? '' : data}`)
          );
        }
        socket.onAny((name: string, data: any) => seen.push(`any${n} ${name} ${data}`));
      }
      socket.on('grow', () => {
        socket.on('chat', (data: any) => seen.push(`chat3 ${data}`));
        socket.on('new', (data: any) => seen.push(`new ${data}`));
      });
    });
    const c = await open('/many');
    c.send(
      event('message', 'a'),
      frame(BINARY, 'b'),
      event('chat', 'c'),
      event('grow', 'd'),
      event('chat', 'e'),
      event('new', 'f')
    );
    await until(() => seen.includes('new f'));
    c.socket.end();
    await until(() => seen.includes('disconnect2 '));
    expect(seen).toEqual([
      'any1 message a',
      'any2 message a',
      'message1 a',
      'message2 a',
      'binary1 [object ArrayBuffer]',
      'binary2 [object ArrayBuffer]',
      'any1 chat c',
      'any2 chat c',
      'chat1 c',
      'chat2 c',
      'any1 grow d',
      'any2 grow d',
      'any1 chat e',
      'any2 chat e',
      'chat1 e',
      'chat2 e',
      'chat3 e',
      'any1 new f',
      'any2 new f',
      'new f',
      'disconnect1 ',
      'disconnect2 ',
    ]);
  });

  it('a socket that the application copies, wraps, changes or looks up by its id', async () => {
    const sockets: any[] = [];
    const seen: string[] = [];
    const open = await start(app => app.websocket('/raw', { connection() {} }, { raw: true }));
    const adapter = app.core.getWebSocketAdapter();
    const ns = adapter.createNamespace('/looked');
    ns.on('connection', (socket: any) => {
      sockets.push(socket);
      // A wrapper with the socket behind it, as some helpers make one
      const wrapper = Object.create(socket);
      wrapper.on('chat', (data: any) => seen.push(`chat ${data}`));
      wrapper.onAny((name: string) => seen.push(`any ${name}`));
      wrapper.on('disconnect', () => seen.push('gone'));
      wrapper.join('through the wrapper');
    });
    const a = await open('/looked');
    await until(() => sockets.length === 1);
    // Asked for the first time with one member, and kept up from then on
    expect([...ns.sockets.keys()]).toEqual([sockets[0].id]);
    const b = await open('/looked');
    await until(() => sockets.length === 2);
    expect([...ns.sockets]).toEqual(sockets.map(s => [s.id, s]));
    expect(ns.sockets.get(sockets[1].id)).toBe(sockets[1]);

    a.send(event('chat', 1));
    await until(() => seen.length === 2);
    expect(seen).toEqual(['any chat', 'chat 1']);
    expect(sockets[0].isInRoom('through the wrapper')).toBe(true);

    expect({ ...sockets[0] }.rooms).toBe(sockets[0].rooms);
    sockets[0].rooms = new Set(['set by hand']);
    expect(sockets[0].isInRoom('set by hand')).toBe(true);
    ns.to('set by hand').emit('told', 2);
    await until(() => a.frames.length === 1);

    a.socket.end();
    await until(() => seen.includes('gone'));
    expect([...ns.sockets.keys()]).toEqual([sockets[1].id]);
    expect(ns.getSockets()).toEqual([sockets[1]]);
    b.socket.end();
    await until(() => ns.sockets.size === 0);

    // The first handler for an event, added while a frame of it is delivered
    const raw = adapter.createNamespace('/raw');
    raw.on('connection', (socket: any) => {
      let added = false;
      socket.onAny(() => {
        if (!added) socket.on('message', (data: any) => seen.push(`message ${data}`));
        added = true;
      });
    });
    const c = await open('/raw');
    c.send(text('one'), text('two'));
    await until(() => seen.includes('message two'));
    expect(seen.slice(-2)).toEqual(['message one', 'message two']);
  });

  it('ids are unique, and sockets that are given the same one are still two', async () => {
    const sockets: any[] = [];
    const open = await start(() => {});
    const adapter = app.core.getWebSocketAdapter();
    const ns = adapter.createNamespace('/ids');
    ns.on('connection', (socket: any) => {
      sockets.push(socket);
      socket.on('all', (data: any) => ns.emit('told', data));
      socket.on('others', (data: any) => socket.broadcast.emit('told', data));
    });
    const first = await Promise.all(Array.from({ length: 40 }, () => open('/ids')));
    await until(() => sockets.length === 40);
    expect(new Set(sockets.map(s => s.id)).size).toBe(40);
    for (const s of sockets) expect(s.id).toMatch(/^[0-9a-z]+-[0-9a-z]+-[0-9a-f]{8}$/);
    // (Read off the socket as any field is)
    expect({ ...sockets[0] }.id).toBe(sockets[0].id);
    first.forEach(c => c.socket.end());
    await until(() => sockets.every(s => !s.connected));

    adapter.setCustomIdGenerator(() => 'the same');
    sockets.length = 0;
    const [a, b, c] = [await open('/ids'), await open('/ids'), await open('/ids')];
    await until(() => sockets.length === 3);
    expect(sockets.map(s => s.id)).toEqual(['the same', 'the same', 'the same']);
    // (By their id there is one of them, the last.)
    expect([...ns.sockets]).toEqual([['the same', sockets[2]]]);
    const told = (x: any) => x.frames.map((f: any) => JSON.parse(String(f.payload)).data);
    a.send(event('all', 1));
    await until(() => [a, b, c].every(x => x.frames.length === 1));
    b.send(event('others', 2));
    await until(() => a.frames.length === 2 && c.frames.length === 2);
    c.socket.end();
    await until(() => sockets.some(s => !s.connected));
    a.send(event('all', 3));
    await until(() => a.frames.length === 3 && b.frames.length === 2);
    expect([told(a), told(b), told(c)]).toEqual([
      [1, 2, 3],
      [1, 3],
      [1, 2],
    ]);
  });

  it('what one socket enters in an AsyncLocalStorage is not there for another, however many send at once', async () => {
    const storage = new AsyncLocalStorage<string>();
    const found: any[] = [];
    const open = await start(app =>
      app.websocket(
        '/als',
        {
          message: async (socket: any, data: string) => {
            const before = storage.getStore();
            storage.enterWith(data);
            await null;
            found.push([before, storage.getStore() === data]);
            socket.send(data);
          },
        },
        { raw: true }
      )
    );
    const all = await Promise.all(Array.from({ length: 20 }, () => open('/als')));
    for (let round = 1; round <= 5; round++) {
      all.forEach((c, i) => c.send(text(`${round}:${i}`)));
      await until(() => all.every(c => c.frames.length === round));
      all.forEach((c, i) => expect(String(c.frames[round - 1].payload)).toBe(`${round}:${i}`));
    }
    expect(found).toHaveLength(100);
    expect(found.every(([before, own]) => before === undefined && own)).toBe(true);
  });
});
