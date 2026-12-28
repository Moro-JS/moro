// Whether a request has been answered.
//
// `res.headersSent` tells whether the head of a reply has gone out, which is not
// the same. A reply may be on its way: a file is being read, a page rendered, a
// body compressed, a stream connected that has brought nothing yet. And once the
// client has gone nothing goes out any more, whatever is given. A guard that
// refuses a request has refused it all the same, and nothing behind it may run.
// So whatever decides whether a request goes on asks here.

/**
 * On a response: a reply has been given, whatever `headersSent` says. Set by the
 * methods that reply after a wait when they are called; or the stream that is piped
 * into the response, which is a reply for as long as something is to come of it.
 */
export interface Answering {
  _answering?: boolean | object;
}

export function answered(res: any): boolean {
  if (res.headersSent) return true;
  const how = res._answering;
  if (how === false) return false; // (first: it is asked at every step of a request)
  return how === true || (typeof how === 'object' && how !== null && isToCome(how, res));
}

/**
 * Whether it has been for good: not by a stream that has yet to bring something. That
 * may fail, and then whoever connected it calls next(): `stream.on('error',
 * next).pipe(res)`. So its next() is to be waited for.
 */
export function answeredForGood(res: any): boolean {
  return !!res.headersSent || res._answering === true;
}

/**
 * The same for an error that looks for who deals with it. A stream that has been
 * connected and has brought nothing yet is no reply then. It is let go: on Node's
 * server, what it brings behind the answer to the error would end the process. (Not
 * one that the answer may go through.) Nor is it a reply that the response has been cut
 * off, as `pipeline(file, res, next)` does when it fails.
 */
export function answeredForError(res: any): boolean {
  if (res.headersSent) return true;
  const how = res._answering;
  if (typeof how === 'object' && how !== null) {
    const through = isWrapped(res) || isWithinReach(how, res);
    if (!through && typeof how.unpipe === 'function') how.unpipe(res);
    goesOn(res);
  }
  return res.destroyed !== true && answered(res);
}

/**
 * Whether a stream that is piped into a response has something to bring. One that has
 * failed has not (a file that is not there): whoever hears of it answers. Nor has one
 * that waits for the handler to write to it. Some hook or middleware has put that in
 * front of the response, to compress or change what is sent, and has not called next(),
 * which would say so. Any other that has nothing yet will be filled by whoever
 * connected it: the output of a program, a page being rendered.
 */
function isToCome(source: any, res: any): boolean {
  if (source.destroyed || source.errored) return false;
  const waits = source.writable === true && !source.readableLength && !source.writableLength;
  if (!waits || !(isWrapped(res) || isWithinReach(source, res))) return true;
  return typeof source.listenerCount === 'function' && source.listenerCount('unpipe') > 0;
}

/** Whether the handler finds `stream` on its request or response. */
function isWithinReach(stream: object, res: any): boolean {
  const req = res.req ?? res._req ?? res._moroReq;
  return [req, res, res.locals].some(
    holder =>
      !!holder &&
      Object.keys(holder).some(
        key => key !== '_answering' && key !== '_given' && holder[key] === stream
      )
  );
}

const OURS = Symbol('moro.ours');

/** For a method of a response that the framework itself puts in place of another. */
export function ours<Method extends object>(method: Method): Method {
  (method as any)[OURS] = true;
  return method;
}

/** Whether somebody else has done so: what the handler sends goes somewhere else first. */
function isWrapped(res: any): boolean {
  return ['write', 'end', 'json', 'send'].some(
    name => Object.hasOwn(res, name) && res[name]?.[OURS] !== true
  );
}

/** For a method that replies after a wait: to be called first. */
export function answering(res: any): void {
  try {
    (res as Answering)._answering = true;
  } catch {
    // (a response that takes no properties)
  }
}

/**
 * For next(): the request is to go on, so the stream that is piped into the response,
 * if there is one, is not the reply. (An error it has met may have been what next()
 * was called with.)
 */
export function goesOn(res: any): void {
  const how = res._answering;
  if (how === false || typeof how !== 'object') return;
  res._answering = false;
  // (Who the reply is for has been noted as that was connected: too early.)
  if (res._begun !== undefined) res._begun = undefined;
}
