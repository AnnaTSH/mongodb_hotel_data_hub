import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  MONGO_URI: z.string().min(1).default('mongodb://localhost:27017'),
  MONGO_DB: z.string().min(1).default('hotel_hub'),
  API_KEY: z.string().min(1).default('change-me'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof EnvSchema>;

/** Parse and validate environment variables; throws a readable error on bad values (fail fast). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return EnvSchema.parse(env);
}
