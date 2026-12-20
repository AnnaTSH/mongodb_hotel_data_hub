import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll } from 'vitest';
import type { Db } from 'mongodb';
import { connect, type DbHandle } from '../src/db.js';

/**
 * Gives a test file its own throw-away database (hotel_hub_test_<random>) and drops it afterwards.
 * Dropping is confined to this clearly named test helper and only ever targets that unique name.
 */
export function useTestDb(): { db: () => Db } {
  const name = `hotel_hub_test_${randomBytes(4).toString('hex')}`;
  let handle: DbHandle;
  beforeAll(async () => {
    handle = await connect(name);
  });
  afterAll(async () => {
    await handle.db.dropDatabase();
    await handle.close();
  });
  return { db: () => handle.db };
}
