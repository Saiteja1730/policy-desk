import type { RequestHandler } from 'express';

// A request deadline.
//
// Without one, a stuck dependency holds a socket and a pool connection until the OS gives
// up, and the client sees nothing at all. This answers with a 503 and a code the UI can
// explain, and marks the response so a handler that finishes later does not try to write a
// second one.
//
// It is a guard, not a cancellation: Node cannot interrupt a pending promise, so the
// underlying query may still complete. Every dependency this app talks to has its own
// timeout as well (pg query_timeout, fetch AbortSignal, the MCP client's call timeout), and
// this is the outer bound that catches the ones that do not.

export const TIMEOUT_CODE = 'request_timeout';

export function requestTimeout(ms: number): RequestHandler {
  return (req, res, next) => {
    if (!Number.isFinite(ms) || ms <= 0) { next(); return; }
    const timer = setTimeout(() => {
      if (res.headersSent || res.writableEnded) return;
      res.locals.timedOut = true;
      res.status(503).json({
        error: 'That request took too long and was stopped. Try again.',
        code: TIMEOUT_CODE,
        requestId: req.requestId,
      });
    }, ms);
    timer.unref?.();
    const clear = (): void => { clearTimeout(timer); };
    res.on('finish', clear);
    res.on('close', clear);
    next();
  };
}
