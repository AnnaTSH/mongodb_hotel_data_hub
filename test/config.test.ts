import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

it('applies defaults', () => {
  expect(loadConfig({}).MONGO_DB).toBe('hotel_hub');
});

it('rejects an invalid log level', () => {
  expect(() => loadConfig({ LOG_LEVEL: 'loud' })).toThrow();
});
