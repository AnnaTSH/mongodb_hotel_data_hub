import { loadConfig } from '../config.js';
import { connect } from '../db.js';
import { ensureIndexes } from '../db/indexes.js';
import { logger } from '../logger.js';
import { createApp } from './app.js';

async function main(): Promise<void> {
  const cfg = loadConfig();
  // D3: the default key is only acceptable on a developer machine.
  if (cfg.API_KEY === 'change-me' && cfg.NODE_ENV !== 'development') {
    throw new Error('Refusing to start: set a real API_KEY (the default "change-me" is dev only).');
  }
  const { db, close } = await connect();
  await ensureIndexes(db, { ingestTtlDays: cfg.INGEST_TTL_DAYS });
  const log = logger.child({ command: 'serve', db: cfg.MONGO_DB });
  const server = createApp(db, { apiKey: cfg.API_KEY, log }).listen(cfg.PORT, () =>
    log.info({ port: cfg.PORT }, 'api listening'),
  );

  const shutdown = (): void => {
    server.close(() => {
      void close().then(() => process.exit(0));
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  logger.error({ err }, 'serve failed');
  process.exitCode = 1;
});
