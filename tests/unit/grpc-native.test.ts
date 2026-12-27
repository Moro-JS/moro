// The parts gRPC calls are served with (`adapter: 'engine'`), one at a time:
// metadata and statuses as @grpc/grpc-js has them, the fields of an answer,
// timeouts and deadlines, and how calls come out of the engine's inbox. What
// they do together is in tests/integration/grpc.test.ts and grpc-engine.test.ts.
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { isPackageAvailable, resolveUserPackage } from '../../src/core/utilities/package-utils.js';
import { CallMetadata, isMetadata, pushMetadata } from '../../src/core/grpc/native/metadata.js';
import {
  EngineWire,
  headFields,
  statusFields,
  statusText,
} from '../../src/core/grpc/native/engine-wire.js';
import { timeoutOf } from '../../src/core/grpc/native/http2-wire.js';
import { CallRuntime, Deadlines } from '../../src/core/grpc/native/runtime.js';
import { statusOf, type CallState } from '../../src/core/grpc/native/call.js';
import { isGrpcRequest } from '../../src/core/http/utils/grpc-request.js';

const grpc: any = isPackageAvailable('@grpc/grpc-js')
  ? require(resolveUserPackage('@grpc/grpc-js'))
  : null;
const itBeside = grpc ? it : it.skip;

const quiet: any = { debug() {}, info() {}, warn() {}, error() {} };

// The same numbers every time
function random(seed: number): (below: number) => number {
  let state = seed;
  return below => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
}

describe('gRPC metadata', () => {
  itBeside('is what grpc-js has, whatever is done with it', () => {
    const keys = [
      'a',
      'B',
      'x-id',
      'data-bin',
      'Up-BIN',
      'é',
      '',
      'a b',
      ':pseudo',
      'grpc-x',
      '1.2_3',
    ];
    const values = ['1', '', ' led', 'tab\t', 'ü', 'a,b', Buffer.from('raw'), Buffer.alloc(0)];
    const attempt = (what: () => unknown) => {
      try {
        what();
        return 'done';
      } catch {
        return 'refused';
      }
    };
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed);
      const ours = [new CallMetadata(), new CallMetadata()];
      const theirs = [new grpc.Metadata(), new grpc.Metadata()];
      for (let step = 0; step < 25; step++) {
        const which = next(2);
        const [our, their] = [ours[which]!, theirs[which]];
        const key = keys[next(keys.length)]!;
        const value = values[next(values.length)]!;
        switch (next(6)) {
          case 0:
          case 1:
            expect(attempt(() => our.add(key, value))).toBe(attempt(() => their.add(key, value)));
            break;
          case 2:
            expect(attempt(() => our.set(key, value))).toBe(attempt(() => their.set(key, value)));
            break;
          case 3:
            our.remove(key);
            their.remove(key);
            break;
          case 4:
            our.merge(ours[1 - which]!);
            their.merge(theirs[1 - which]);
            break;
          default:
            ours[which] = our.clone();
            theirs[which] = their.clone();
        }
        expect(ours[which]!.get(key)).toEqual(theirs[which].get(key));
        expect(ours[which]!.toJSON()).toEqual(theirs[which].toJSON());
        expect(ours[which]!.getMap()).toEqual(theirs[which].getMap());
        expect(ours[which]!.toHttp2Headers()).toEqual(theirs[which].toHttp2Headers());
      }
    }
  });

  it('keeps options and what is only for this side', () => {
    const metadata = new CallMetadata({ waitForReady: true });
    metadata.setOpaque('user', { id: 7 });
    expect(metadata.getOpaque('user')).toEqual({ id: 7 });
    expect(metadata.getOpaque('other')).toBeUndefined();
    expect(metadata.toHttp2Headers()).toEqual({});
    const copy = metadata.clone();
    expect([copy.getOptions(), copy.getOpaque('user')]).toEqual([
      { waitForReady: true },
      undefined,
    ]);
    copy.setOptions({ corked: true });
    expect([copy.getOptions(), metadata.getOptions()]).toEqual([
      { corked: true },
      { waitForReady: true },
    ]);
  });

  it('is copied, not shared', () => {
    const metadata = new CallMetadata();
    metadata.set('raw-bin', Buffer.from('one'));
    const copy = metadata.clone();
    (copy.get('raw-bin')[0] as Buffer).write('two');
    (metadata.getMap()['raw-bin'] as Buffer).write('six');
    expect(metadata.get('raw-bin')).toEqual([Buffer.from('one')]);
  });

  it("of a request leaves out what is not the caller's, and what cannot be held", () => {
    const metadata = CallMetadata.ofRequest([
      [':peer', '127.0.0.1:1'],
      ['content-type', 'application/grpc'],
      ['te', 'trailers'],
      ['grpc-timeout', '1S'],
      ['grpc-encoding', 'gzip'],
      ['grpc-accept-encoding', 'gzip'],
      ['accept-encoding', 'gzip'],
      ['content-length', '5'],
      ['host', 'here'],
      ['user-agent', 'a client'],
      ['x-id', '1'],
      ['x-id', '2'],
      ['token-bin', 'aGV5,aG8 , aGE='],
      ['odd', 'ü'],
      ['bad key', '1'],
    ]);
    expect(metadata.toJSON()).toEqual({
      'user-agent': ['a client'],
      'x-id': ['1, 2'],
      'token-bin': [Buffer.from('hey'), Buffer.from('ho'), Buffer.from('ha')],
    });
  });

  it('of either kind goes into an answer', () => {
    const fields: string[] = [];
    const ours = new CallMetadata();
    ours.add('a', '1');
    ours.add('a', '2');
    ours.set('raw-bin', Buffer.from([0, 255]));
    pushMetadata(fields, ours);
    pushMetadata(fields, { getMap: () => ({ b: '3', 'c-bin': Buffer.from('hey') }) });
    pushMetadata(fields, { toHttp2Headers: () => ({ d: 4, e: undefined }) });
    pushMetadata(fields, null);
    expect(fields).toEqual([
      'a',
      '1',
      'a',
      '2',
      'raw-bin',
      'AP8=',
      'b',
      '3',
      'c-bin',
      'aGV5',
      'd',
      '4',
    ]);
    expect([ours, { getMap() {} }, null, undefined, {}, 'text'].map(isMetadata)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('gRPC statuses', () => {
  it('are read off whatever a handler fails with', () => {
    const metadata = new CallMetadata();
    const of = (error: unknown, trailers?: any) => {
      const { code, details, metadata: with_ } = statusOf(error, trailers);
      return [code, details, with_ === metadata];
    };
    expect(of({ code: 5, details: 'no such item', metadata })).toEqual([5, 'no such item', true]);
    expect(of({ code: 5, message: 'by its message' })).toEqual([5, 'by its message', false]);
    expect(of(new Error('plain'))).toEqual([2, 'plain', false]);
    expect(of(Object.assign(new Error('system'), { code: 'ENOENT' }))).toEqual([
      2,
      'system',
      false,
    ]);
    expect(of(Object.assign(new Error('half'), { code: 1.5 }))).toEqual([2, 'half', false]);
    expect(of('just text')).toEqual([2, 'just text', false]);
    expect(of({})).toEqual([2, 'Unknown Error', false]);
    expect(of(17)).toEqual([2, 'Unknown Error', false]);
    expect(of({ code: 3, details: 'x' }, metadata)).toEqual([3, 'x', true]);
  });

  it('are told in text every client can read back', () => {
    for (const [text, sent] of [
      ['', ''],
      ['plain text, with "quotes"', 'plain text, with "quotes"'],
      ['100%', '100%25'],
      [' around ', '%20around%20'],
      [' ', '%20'],
      ['two\nlines\r\n', 'two%0Alines%0D%0A'],
      ['ü ☺ 😈', '%C3%BC %E2%98%BA %F0%9F%98%88'],
      ['tab\tdel\x7f', 'tab%09del%7F'],
      ['half \ud83d pair', 'half %EF%BF%BD pair'],
    ] as const) {
      expect([text, statusText(text)]).toEqual([text, sent]);
      expect(decodeURIComponent(sent)).toBe(Buffer.from(text).toString());
      expect(sent).toMatch(/^[!-~]?(?:[ -~]*[!-~])?$/);
    }
  });

  it('come with the head when there was none', () => {
    const metadata = new CallMetadata();
    metadata.set('x', '1');
    expect(statusFields(0, '', null, true)).toEqual(['grpc-status', '0']);
    expect(statusFields(5, 'a%', metadata, false)).toEqual([
      'content-type',
      'application/grpc+proto',
      'grpc-status',
      '5',
      'grpc-message',
      'a%25',
      'x',
      '1',
    ]);
    expect(headFields(metadata, 'gzip')).toEqual([
      'content-type',
      'application/grpc+proto',
      'grpc-encoding',
      'gzip',
      'x',
      '1',
    ]);
  });
});

describe('what is a gRPC request', () => {
  it('is a POST with its content type and no other', () => {
    const is = (type: string | undefined, method = 'POST') =>
      isGrpcRequest({ ':method': method, ...(type === undefined ? {} : { 'content-type': type }) });
    expect(
      [
        'application/grpc',
        'application/grpc+proto',
        'application/grpc;x=1',
        'Application/GRPC',
      ].map(t => is(t))
    ).toEqual([true, true, true, true]);
    expect(
      [
        undefined,
        '',
        'application/grpc-web',
        'application/grpc-web+proto',
        'application/grpcs',
        'application/json',
        'text/application/grpc',
      ].map(t => is(t))
    ).toEqual(Array(7).fill(false));
    expect(is('application/grpc', 'GET')).toBe(false);
  });
});

describe('gRPC timeouts', () => {
  it('are taken in every unit, and never shortened', () => {
    for (const [text, milliseconds] of [
      ['1H', 3_600_000],
      ['2M', 120_000],
      ['3S', 3000],
      ['250m', 250],
      ['1500u', 2],
      ['1n', 1],
      ['0S', 0],
      ['99999999H', 359_999_996_400_000],
      ['', null],
      ['5', null],
      ['S', null],
      ['1s', null],
      ['-1S', null],
      ['1.5S', null],
      ['123456789S', null],
      [' 1S', null],
    ] as const) {
      expect([text, timeoutOf(text)]).toEqual([text, milliseconds]);
    }
  });

  describe('deadlines', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    const calls = (deadlines: Deadlines) => {
      const over: number[] = [];
      const add = (deadline: number) => {
        const call = {
          _deadline: deadline,
          _expired() {
            over.push(Date.now() - deadline);
            deadlines.remove(call as unknown as CallState);
          },
        };
        deadlines.add(call as unknown as CallState);
        return call as unknown as CallState;
      };
      return { over, add };
    };

    it('end calls in their time, whatever order they came in', () => {
      jest.useFakeTimers({ now: 1_000_001 });
      const deadlines = new Deadlines();
      const { over, add } = calls(deadlines);
      const next = random(3);
      for (let i = 0; i < 500; i++) add(Date.now() + 1 + next(1000));
      const gone = add(Date.now() + 500);
      deadlines.remove(gone);
      deadlines.remove(gone); // (twice is once)
      jest.advanceTimersByTime(300);
      expect(over.length).toBeGreaterThan(100);
      expect(over.length).toBeLessThan(200);
      jest.advanceTimersByTime(800);
      expect(over).toHaveLength(500);
      expect(Math.min(...over)).toBeGreaterThanOrEqual(0); // never too soon
      expect(Math.max(...over)).toBeLessThan(5);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('wait with one timer, and longer than a timer can', () => {
      jest.useFakeTimers({ now: 5 });
      const deadlines = new Deadlines();
      const { over, add } = calls(deadlines);
      const month = 31 * 24 * 3600 * 1000; // (setTimeout: 24.8 days)
      add(Date.now() + month);
      add(Date.now() + 100);
      add(Date.now() + 5000);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(6000);
      expect(over).toHaveLength(2);
      jest.advanceTimersByTime(25 * 24 * 3600 * 1000);
      expect(over).toHaveLength(2);
      jest.advanceTimersByTime(7 * 24 * 3600 * 1000);
      expect(over).toHaveLength(3);
      add(Date.now() + 50);
      deadlines.clear();
      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(1000);
      expect(over).toHaveLength(3);
    });
  });
});

describe('calls from the engine', () => {
  // An engine of which only the inbox is real
  function engineWith(room: number) {
    const said: any[] = [];
    let info = new Uint32Array(8);
    let chunk = new ArrayBuffer(room);
    let at = 0;
    let own: ArrayBuffer | null = null;
    let waiting: { bytes: Buffer; head: string } | null = null;
    const put = (): number => {
      const { bytes, head } = waiting!;
      const all = Buffer.concat([bytes, Buffer.from(head)]);
      info[0] = bytes.length;
      info[1] = head.length;
      if (all.length > room / 2) {
        own = all.buffer.slice(all.byteOffset, all.byteOffset + all.length) as ArrayBuffer;
        return -1;
      }
      if (at + all.length > chunk.byteLength) {
        // Full: another one is to be asked for, and the call opened again
        info = new Uint32Array(8);
        chunk = new ArrayBuffer(room);
        at = 0;
        said.push('full');
        return -3;
      }
      new Uint8Array(chunk).set(all, at);
      at += all.length;
      return at - all.length;
    };
    const engine: any = {
      prepareResponse: (_s: number, _status: number, headers: string[]) => headers.length,
      getGrpcInbox: () => ({ info, chunk }),
      setGrpcStreaming: () => {},
      grpcOpen: () => (waiting === null ? -2 : put()),
      grpcRead: () => -2,
      grpcTake: () => own,
      grpcRespond: (id: number, _h: number, message: Buffer) => said.push([id, message.toString()]),
      grpcWrite: () => true,
      writeHead: () => {},
      writeHeadPrepared: () => {},
      endWithTrailers: (id: number, trailers: any) => said.push([id, trailers]),
      resetRequest: (id: number) => said.push([id, 'reset']),
    };
    const call = (
      wire: EngineWire,
      id: number,
      text: string | null,
      head = ':peer:1.2.3.4:5\n'
    ) => {
      const body = Buffer.from(text ?? '');
      const prefix = Buffer.alloc(5);
      prefix.writeUInt32BE(body.length, 1);
      waiting = text === null ? null : { bytes: Buffer.concat([prefix, body]), head };
      wire.onCall(id, '/lab/Echo');
    };
    return { engine, said, call, info: () => info };
  }

  const echo = (run: (call: any, callback: any) => unknown): CallRuntime => {
    const runtime = new CallRuntime(quiet);
    runtime.methods.set('/lab/Echo', {
      path: '/lab/Echo',
      name: 'lab.Echo',
      requestStream: false,
      responseStream: false,
      serialize: (value: string) => Buffer.from(value),
      deserialize: (bytes: Buffer) => bytes.toString(),
      run,
      calls: 0,
      errors: 0,
      finished: 0,
      milliseconds: 0,
    });
    return runtime;
  };

  it('are read where they lie, across chunks, and from one of their own when long', () => {
    const { engine, said, call } = engineWith(200);
    const kept: ArrayBuffer[] = [];
    const peers = new Set<string>();
    const wire = new EngineWire(
      engine,
      echo((c, callback) => {
        peers.add(c.getPeer());
        callback(null, c.request);
      }),
      chunk => kept.push(chunk)
    );
    wire.attach(1);
    for (let id = 1; id <= 20; id++) call(wire, id, `message ${id}`);
    call(wire, 21, 'x'.repeat(150));
    call(wire, 22, null); // gone before it was opened
    expect(said.filter(what => what === 'full').length).toBeGreaterThan(1);
    expect(said.filter(what => what !== 'full')).toEqual([
      ...Array.from({ length: 20 }, (_, i) => [i + 1, `message ${i + 1}`]),
      [21, 'x'.repeat(150)],
    ]);
    expect([...peers]).toEqual(['1.2.3.4:5']);
    // Each chunk was kept from being transferred away
    expect(kept.length).toBe(1 + said.filter(what => what === 'full').length);
    expect(wire.active).toBe(0);
  });

  it('are known until they are answered, and no longer', () => {
    const { engine, said, call } = engineWith(1000);
    const callbacks: any[] = [];
    const runtime = echo((_c, callback) => callbacks.push(callback));
    const wire = new EngineWire(engine, runtime, () => {});
    wire.attach(1);
    for (let id = 1; id <= 3; id++) call(wire, id, 'later');
    expect([wire.active, runtime.active]).toEqual([3, 3]);
    callbacks[1](null, 'answer');
    callbacks[1](null, 'again');
    expect(wire.active).toBe(2);
    expect(wire.onAborted(3)).toBe(true);
    expect(wire.onAborted(3)).toBe(false);
    callbacks[2](null, 'to nobody');
    callbacks[0]({ code: 5, details: 'none' });
    expect(said).toEqual([
      [2, 'answer'],
      [1, ['content-type', 'application/grpc+proto', 'grpc-status', '5', 'grpc-message', 'none']],
    ]);
    expect([wire.active, runtime.active]).toEqual([0, 0]);
    expect(runtime.stats()).toMatchObject({
      totalCalls: 3,
      activeCalls: 0,
      successfulCalls: 1,
      failedCalls: 2,
    });
  });
});
