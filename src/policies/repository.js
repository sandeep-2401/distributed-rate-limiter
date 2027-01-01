import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';
import { PolicyInputSchema, policyFields } from './validation.js';
import { logger } from '../utils/logger.js';

const schema = readFileSync(fileURLToPath(new URL('./schema.sql', import.meta.url)), 'utf8');

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id, scope: row.scope, strategy: row.strategy,
    limitRequests: row.limit_requests, windowSeconds: row.window_seconds,
    burstCapacity: row.burst_capacity ?? undefined, endpoint: row.endpoint ?? undefined,
    fallbackPolicy: row.fallback_policy ?? undefined, enabled: row.enabled,
    revision: row.revision,
  };
}

const columns = `id, scope, strategy, limit_requests, window_seconds,
  burst_capacity, endpoint, fallback_policy, enabled`;

function values(policy) {
  return [policy.id, policy.scope, policy.strategy, policy.limitRequests,
    policy.windowSeconds, policy.burstCapacity ?? null, policy.endpoint ?? null,
    policy.fallbackPolicy ?? null, policy.enabled];
}

export class PolicyRepository {
  constructor(pool = new Pool({ connectionTimeoutMillis: 5_000 })) {
    this.pool = pool;
    // pg emits errors from idle clients outside active queries; handle them to keep cached policy checks alive.
    this.pool.on('error', err => logger.error({ errorType: err.name }, 'Idle PostgreSQL client error'));
  }

  async initialize() { await this.pool.query(schema); }

  async list() {
    const result = await this.pool.query(
      'SELECT * FROM policies WHERE deleted_at IS NULL ORDER BY sort_order, id'
    );
    return result.rows.map(mapRow);
  }

  async listActive() {
    const result = await this.pool.query(
      'SELECT * FROM policies WHERE deleted_at IS NULL AND enabled ORDER BY sort_order, id'
    );
    return result.rows.map(mapRow);
  }

  async get(id) {
    const result = await this.pool.query(
      'SELECT * FROM policies WHERE id = $1 AND deleted_at IS NULL', [id]
    );
    return mapRow(result.rows[0]);
  }

  async create(policy) {
    const result = await this.pool.query(`
      INSERT INTO policies (${columns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (id) DO UPDATE SET
        scope = EXCLUDED.scope, strategy = EXCLUDED.strategy,
        limit_requests = EXCLUDED.limit_requests, window_seconds = EXCLUDED.window_seconds,
        burst_capacity = EXCLUDED.burst_capacity, endpoint = EXCLUDED.endpoint,
        fallback_policy = EXCLUDED.fallback_policy, enabled = EXCLUDED.enabled,
        revision = policies.revision + 1, deleted_at = NULL
      WHERE policies.deleted_at IS NOT NULL
      RETURNING *`, values(policy));
    return mapRow(result.rows[0]);
  }

  async update(id, patch) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query(
        'SELECT * FROM policies WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id]
      );
      if (!current.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const merged = PolicyInputSchema.parse({ ...policyFields(mapRow(current.rows[0])), ...patch });
      const updated = await client.query(`
        UPDATE policies SET scope=$2, strategy=$3, limit_requests=$4,
          window_seconds=$5, burst_capacity=$6, endpoint=$7,
          fallback_policy=$8, enabled=$9, revision=revision+1
        WHERE id=$1 RETURNING *`, values(merged));
      await client.query('COMMIT');
      return mapRow(updated.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async delete(id) {
    const result = await this.pool.query(`
      UPDATE policies SET deleted_at=NOW(), revision=revision+1
      WHERE id=$1 AND deleted_at IS NULL RETURNING id`, [id]);
    return result.rowCount > 0;
  }

  async seed(rules) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const rule of rules) {
        const policy = PolicyInputSchema.parse({ ...rule, enabled: true });
        await client.query(`
          INSERT INTO policies (${columns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT (id) DO NOTHING`, values(policy));
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close() { await this.pool.end(); }
}
