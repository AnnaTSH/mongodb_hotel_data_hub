import { MongoClient, type Db } from 'mongodb';
import { loadConfig } from './config.js';

export interface DbHandle {
  client: MongoClient;
  db: Db;
  close: () => Promise<void>;
}

/** Connect to MongoDB. `dbName` overrides the configured database (used by tests). */
export async function connect(dbName?: string): Promise<DbHandle> {
  const cfg = loadConfig();
  const client = new MongoClient(cfg.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  return { client, db: client.db(dbName ?? cfg.MONGO_DB), close: () => client.close() };
}
