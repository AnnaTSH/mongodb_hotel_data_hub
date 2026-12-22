import { Router } from 'express';
import type { Db } from 'mongodb';

/** Liveness plus DB connectivity. Open (no API key) so a load balancer or Docker can probe it. */
export function healthRoutes(db: Db): Router {
  const r = Router();
  r.get('/health', async (_req, res) => {
    try {
      await db.command({ ping: 1 });
      res.json({ status: 'ok', db: 'up' });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'down' });
    }
  });
  return r;
}
