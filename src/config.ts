import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  MONGO_URI: z.string().min(1).default('mongodb://localhost:27018'),
  MONGO_DB: z.string().min(1).default('hotel_hub'),
  API_KEY: z.string().min(1).default('change-me'),
  // Raw documents expire this many days after ingestion (SPEC 5.3). Canonical data is rebuilt from raw,
  // so keep this longer than your rebuild window.
  INGEST_TTL_DAYS: z.coerce.number().int().positive().default(90),
  // `npm run serve` refuses the default API_KEY unless this is 'development' (D3).
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof EnvSchema>;

/** Parse and validate environment variables; throws a readable error on bad values (fail fast). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return EnvSchema.parse(env);
}
