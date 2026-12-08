import * as zlib from 'node:zlib';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import type { Config } from './config';
import schemaV1 from './schema.sql';
import { sha256 } from './util/misc';
import { redact } from './util/redact';
import { secret } from './util/secrets';

/**
 * PostgreSQL access. Orgsmith keeps its own tables in one schema (database.schema, default "orgsmith").
 * The customer's production-org table may live in the same database or another one (registry.urlEnv).
 */

export interface Db {
  pool: Pool;
  /** Pool for the database holding the production and sandbox tables. Same object as pool when shared. */
  registry: Pool;
  schema: string;
  q<T extends QueryResultRow = any>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends QueryResultRow = any>(sql: string, params?: unknown[]): Promise<T | undefined>;
  tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const MIGRATIONS: { version: number; sql: string }[] = [{ version: 1, sql: schemaV1 }];

function makePool(url: string, schema: string | undefined, size: number): Pool {
  const pool = new Pool({ connectionString: url, max: size, application_name: 'forge-orgsmith', connectionTimeoutMillis: 15_000, ...(schema ? { options: `-c search_path=${schema},public` } : {}) });
  // An idle client that drops must not crash the process.
  pool.on('error', () => undefined);
  return pool;
}

export function openDb(cfg: Config, secretsFile: string): Db {
  const url = secret(secretsFile, cfg.database.urlEnv);
  if (!url) throw new Error(`No database URL. Put ${cfg.database.urlEnv}=postgres://user:password@host:5432/database in the secrets file (${secretsFile}).`);
  const schema = cfg.database.schema;
  const pool = makePool(url, schema, cfg.database.poolSize);
  const regUrl = cfg.registry.urlEnv ? secret(secretsFile, cfg.registry.urlEnv) : undefined;
  if (cfg.registry.urlEnv && !regUrl) throw new Error(`registry.urlEnv is ${cfg.registry.urlEnv}, but the secrets file has no such variable.`);
  const registry = regUrl ? makePool(regUrl, undefined, 4) : pool;
  const clean = (e: unknown): Error => {
    const err = e as Error & { code?: string };
    let msg = redact(String(err?.message ?? e));
    for (const s of [url, regUrl]) if (s) msg = msg.split(s).join('[REDACTED]');
    const out = new Error(msg);
    (out as any).code = err?.code;
    return out;
  };
  const db: Db = {
    pool,
    registry,
    schema,
    async q(sql, params) {
      try {
        return (await pool.query(sql, params as any[])).rows;
      } catch (e) {
        throw clean(e);
      }
    },
    async one(sql, params) {
      return (await db.q(sql, params))[0];
    },
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn(c);
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw clean(e);
      } finally {
        c.release();
      }
    },
    async close() {
      await pool.end();
      if (registry !== pool) await registry.end();
    },
  };
  return db;
}

export async function migrate(db: Db): Promise<number[]> {
  const c = await db.pool.connect();
  try {
    await c.query(`CREATE SCHEMA IF NOT EXISTS "${db.schema}"`);
    await c.query(`SET search_path TO "${db.schema}", public`);
    // One migrator at a time, even with several Orgsmith processes starting together.
    await c.query('SELECT pg_advisory_lock(727001)');
    await c.query('CREATE TABLE IF NOT EXISTS schema_migration (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT version FROM schema_migration')).rows.map((r) => r.version));
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await c.query('BEGIN');
      try {
        await c.query(m.sql);
        await c.query('INSERT INTO schema_migration(version) VALUES ($1)', [m.version]);
        await c.query('COMMIT');
        applied.push(m.version);
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      }
    }
    return applied;
  } finally {
    await c.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    c.release();
  }
}

// ---------- content-addressed blobs ----------

export async function putBlob(db: Db, content: string | Buffer, c?: PoolClient): Promise<string> {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const hash = sha256(buf);
  const sql = 'INSERT INTO blob(hash, size, gz) VALUES ($1, $2, $3) ON CONFLICT (hash) DO NOTHING';
  const params = [hash, buf.length, zlib.gzipSync(buf)];
  if (c) await c.query(sql, params);
  else await db.q(sql, params);
  return hash;
}

const blobCache = new Map<string, string>();
export async function getBlob(db: Db, hash: string | null | undefined): Promise<string | undefined> {
  if (!hash) return undefined;
  const hit = blobCache.get(hash);
  if (hit !== undefined) return hit;
  const row = await db.one<{ gz: Buffer }>('SELECT gz FROM blob WHERE hash = $1', [hash]);
  if (!row) return undefined;
  const text = zlib.gunzipSync(row.gz).toString('utf8');
  if (blobCache.size > 2000) blobCache.clear();
  blobCache.set(hash, text);
  return text;
}

// ---------- settings ----------

export async function getSetting<T>(db: Db, key: string, fallback: T): Promise<T> {
  const r = await db.one<{ value: T }>('SELECT value FROM setting WHERE key = $1', [key]);
  return r ? r.value : fallback;
}
export async function setSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db.q('INSERT INTO setting(key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(value)]);
}
