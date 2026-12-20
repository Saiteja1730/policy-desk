import type { ErrorRequestHandler, Request, Response } from 'express';
import { ZodError } from 'zod';
import multer from 'multer';

// One error shape for the whole API.
//
// Every failure response is `{ error, code, requestId }` with an optional `details`. The
// `error` string is the human sentence the UI shows; `code` is the stable machine name a
// client branches on; `requestId` is the correlation id that ties the response to the log
// line, the audit row and the trace. The pre-Phase-8 responses already carried `error` and
// some carried `code`, so this is additive: nothing that a client reads today disappears.

export type ErrorCode =
  | 'invalid_input' | 'unauthenticated' | 'forbidden' | 'not_found' | 'conflict'
  | 'rate_limited' | 'request_timeout' | 'unavailable' | 'internal_error'
  | 'policy_rejected' | 'action_expired' | 'action_already_confirmed';

export type ErrorBody = { error: string; code: ErrorCode; requestId?: string; details?: unknown };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function errorBody(req: Request, error: unknown): { status: number; body: ErrorBody } {
  const requestId = req.requestId;
  if (error instanceof ApiError) {
    return { status: error.status, body: { error: error.message, code: error.code, requestId, ...(error.details !== undefined ? { details: error.details } : {}) } };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: 'The request body or query is not valid.', code: 'invalid_input', requestId,
        details: error.issues.slice(0, 5).map(issue => ({ path: issue.path.join('.'), message: issue.message })),
      },
    };
  }
  if (error instanceof multer.MulterError) {
    return { status: 400, body: { error: error.code === 'LIMIT_FILE_SIZE' ? 'That file is too large.' : 'That upload could not be read.', code: 'invalid_input', requestId } };
  }
  const status = (error as { status?: number })?.status;
  if (status === 400 || status === 413) {
    return { status: 400, body: { error: 'Invalid request or upload too large.', code: 'invalid_input', requestId } };
  }
  return { status: 500, body: { error: 'The request failed.', code: 'internal_error', requestId } };
}

export function sendError(req: Request, res: Response, error: unknown): void {
  const { status, body } = errorBody(req, error);
  if (res.headersSent) { res.end(); return; }
  res.status(status).json(body);
}

/**
 * The terminal error handler. A response that already started is closed rather than
 * half-written, and an error raised after a timeout is swallowed: the client already has its
 * answer and writing a second one would only confuse the connection.
 */
export function apiErrorHandler(): ErrorRequestHandler {
  return (error, req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    if ((error as { code?: string })?.code === 'ERR_HTTP_HEADERS_SENT') return;
    sendError(req, res, error);
  };
}
