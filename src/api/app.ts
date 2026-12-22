import express, { type Express } from 'express';
import type { Db } from 'mongodb';
import type { Logger } from 'pino';
import { errorHandler, requestLog, requireApiKey, unknownRoute } from './middleware.js';
import { dqRoutes } from './routes/dq.js';
import { healthRoutes } from './routes/health.js';
import { metricsRoutes } from './routes/metrics.js';
import { propertyRoutes } from './routes/properties.js';
import { reservationRoutes } from './routes/reservations.js';

export interface AppOptions {
  apiKey: string;
  log: Logger;
}

/** Builds the Express app without listening, so tests can drive it directly. */
export function createApp(db: Db, opts: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestLog(opts.log));

  app.use(healthRoutes(db)); // open: liveness probe

  // Everything below needs the API key.
  app.use(requireApiKey(opts.apiKey));
  app.use(propertyRoutes(db));
  app.use(reservationRoutes(db));
  app.use(metricsRoutes(db));
  app.use(dqRoutes(db));

  app.use(unknownRoute);
  app.use(errorHandler(opts.log));
  return app;
}
