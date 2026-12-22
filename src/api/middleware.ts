import { createHash, timingSafeEqual } from 'node:crypto';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Logger } from 'pino';
import { ApiError, notFound } from './errors.js';

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/** Requires the `x-api-key` header to equal the configured key (SPEC 7). */
export function requireApiKey(apiKey: string): RequestHandler {
  const expected = digest(apiKey);
  return (req: Request, _res: Response, next: NextFunction) => {
    const given = req.header('x-api-key');
    // Hash both sides first: timingSafeEqual needs equal lengths and the compare time then leaks nothing.
    if (given === undefined || !timingSafeEqual(digest(given), expected)) {
      next(new ApiError(401, 'unauthorized', 'missing or invalid x-api-key header'));
      return;
    }
    next();
  };
}

/** One structured log line per request (method, path, status, ms). */
export function requestLog(log: Logger): RequestHandler {
  return (req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      log.info(
        { method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - t0 },
        'request',
      );
    });
    next();
  };
}

/** Unknown route: same error shape as everything else. */
export const unknownRoute: RequestHandler = (req, _res, next) => {
  next(notFound(`no route for ${req.method} ${req.path}`));
};

/** Last handler: ApiError keeps its status; anything else is a 500 that does not leak internals. */
export function errorHandler(log: Logger): ErrorRequestHandler {
  // Express identifies error handlers by their four parameters, so `_next` must stay.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return (err: unknown, _req, res, _next) => {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    log.error({ err }, 'unhandled error');
    res.status(500).json({ error: { code: 'internal_error', message: 'internal server error' } });
  };
}
