import { afterAll, beforeAll, expect, it } from 'vitest';
import { connect, type DbHandle } from '../src/db.js';

let handle: DbHandle;

beforeAll(async () => {
  // Dedicated test database name; the smoke test only pings and never writes.
  handle = await connect('hotel_hub_test');
});

afterAll(async () => {
  await handle.close();
});

it('connects to MongoDB and answers ping', async () => {
  const res = await handle.db.command({ ping: 1 });
  expect(res.ok).toBe(1);
});
