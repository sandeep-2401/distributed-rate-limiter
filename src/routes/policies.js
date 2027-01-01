import { Router } from 'express';
import { timingSafeEqual } from 'crypto';
import { ZodError } from 'zod';
import { logger } from '../utils/logger.js';
import { PolicyInputSchema, PolicyPatchSchema } from '../policies/validation.js';

function keyMatches(actual, expected) {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createPolicyRouter(repository, cache, adminKey) {
  if (!adminKey || typeof adminKey !== 'string') {
    throw new Error('ADMIN_API_KEY must be configured');
  }

  const router = Router();
  router.use((req, res, next) => {
    if (!keyMatches(req.get('X-Admin-Key'), adminKey)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  });

  async function synchronized(res) {
    const synced = await cache.refreshAfterMutation();
    res.set('X-Policy-Cache-Synced', String(synced));
  }

  function fail(res, err) {
    if (err instanceof ZodError) return res.status(400).json({ error: 'Invalid policy', details: err.flatten() });
    logger.error({ err }, 'Policy database operation failed');
    return res.status(503).json({ error: 'Policy database unavailable' });
  }

  router.post('/', async (req, res) => {
    const parsed = PolicyInputSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, parsed.error);
    try {
      const created = await repository.create(parsed.data);
      if (!created) return res.status(409).json({ error: 'Policy ID already exists' });
      await synchronized(res);
      return res.status(201).json(created);
    } catch (err) { return fail(res, err); }
  });

  router.get('/', async (_req, res) => {
    try { return res.json(await repository.list()); }
    catch (err) { return fail(res, err); }
  });

  router.get('/:id', async (req, res) => {
    try {
      const policy = await repository.get(req.params.id);
      return policy ? res.json(policy) : res.status(404).json({ error: 'Policy not found' });
    } catch (err) { return fail(res, err); }
  });

  router.patch('/:id', async (req, res) => {
    const parsed = PolicyPatchSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, parsed.error);
    try {
      const updated = await repository.update(req.params.id, parsed.data);
      if (!updated) return res.status(404).json({ error: 'Policy not found' });
      await synchronized(res);
      return res.json(updated);
    } catch (err) { return fail(res, err); }
  });

  router.delete('/:id', async (req, res) => {
    try {
      if (!await repository.delete(req.params.id)) {
        return res.status(404).json({ error: 'Policy not found' });
      }
      await synchronized(res);
      return res.status(204).end();
    } catch (err) { return fail(res, err); }
  });

  return router;
}
