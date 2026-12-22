import { Router } from 'express';
import type { Db } from 'mongodb';
import { parseQuery } from '../params.js';
import { z } from 'zod';

export function propertyRoutes(db: Db): Router {
  const r = Router();
  // Small reference collection (a handful of documents), so no pagination.
  r.get('/properties', async (req, res) => {
    parseQuery(req, z.strictObject({}));
    const docs = await db.collection('properties').find().sort({ _id: 1 }).toArray();
    res.json({ data: docs });
  });
  return r;
}
