import type { Db } from './db';
import { sha256, stableJson } from './util/misc';
import { redactDeep } from './util/redact';

/**
 * Append-only, hash-chained audit log. Every row's hash covers the previous hash, so an edited or
 * deleted row breaks the chain and `verifyAudit` reports where. Details are redacted before storage.
 */
const GENESIS = '0'.repeat(64);

export async function audit(db: Db, actor: string, action: string, target: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  const clean = redactDeep(detail);
  await db.tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727002)');
    const prev = (await c.query('SELECT hash FROM audit ORDER BY id DESC LIMIT 1')).rows[0]?.hash ?? GENESIS;
    const at = new Date().toISOString();
    const hash = sha256(stableJson({ prev, at, actor, action, target, detail: clean }));
    await c.query('INSERT INTO audit(at, actor, action, target, detail, prev_hash, hash) VALUES ($1, $2, $3, $4, $5, $6, $7)', [at, actor, action, target, JSON.stringify(clean), prev, hash]);
  });
}

export async function verifyAudit(db: Db): Promise<{ ok: boolean; rows: number; brokenAt?: number }> {
  const rows = await db.q('SELECT id, at, actor, action, target, detail, prev_hash, hash FROM audit ORDER BY id');
  let prev = GENESIS;
  for (const r of rows) {
    const at = new Date(r.at).toISOString();
    const hash = sha256(stableJson({ prev, at, actor: r.actor, action: r.action, target: r.target, detail: r.detail }));
    if (r.prev_hash !== prev || r.hash !== hash) return { ok: false, rows: rows.length, brokenAt: Number(r.id) };
    prev = r.hash;
  }
  return { ok: true, rows: rows.length };
}
