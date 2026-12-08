import { col, qualified } from '../config';
import type { Ctx } from '../context';
import { ReadConnection, type SfCredentials } from '../sf/connection';
import { normalizeLoginUrl } from '../sf/hosts';
import { unseal } from '../util/seal';

/**
 * WORKER ONLY. The one place that reads Salesforce secrets: the production table's secret columns and
 * the sealed sandbox secrets. The web process never imports this module (test/invariants.test.ts checks).
 */

export async function credentialsFor(ctx: Ctx, orgId: string): Promise<{ kind: 'production' | 'sandbox'; creds: SfCredentials }> {
  const org = await ctx.db.one<{ kind: 'production' | 'sandbox'; status: string }>('SELECT kind, status FROM org WHERE org_id = $1', [orgId]);
  if (!org) throw new Error('This org is not in the registry.');
  if (org.status === 'removed') throw new Error('This org was removed from the registry.');
  if (org.kind === 'production') {
    const p = ctx.cfg.registry.productionColumns;
    const pick = (c?: string, as?: string) => (c ? `${col(c)}::text AS ${as}` : `NULL::text AS ${as}`);
    const r = await ctx.db.registry.query(
      `SELECT ${pick(p.loginUrl, 'login_url')}, ${pick(p.clientId, 'client_id')}, ${pick(p.clientSecret, 'client_secret')}, ${pick(p.username, 'username')}, ${pick(p.password, 'password')}, ${pick(p.securityToken, 'security_token')}
       FROM ${qualified(ctx.cfg.registry.productionTable)} WHERE ${col(p.orgId)}::text IN ($1, $2) LIMIT 2`,
      [orgId, orgId.slice(0, 15)],
    );
    if (r.rows.length !== 1) throw new Error(r.rows.length ? 'The production table has more than one row for this org id.' : 'The production table has no row for this org id.');
    const x = r.rows[0];
    const v = (s: unknown) => (typeof s === 'string' && s.trim() ? s.trim() : undefined);
    return { kind: 'production', creds: { loginUrl: normalizeLoginUrl(ctx.cfg, x.login_url), clientId: v(x.client_id), clientSecret: v(x.client_secret), username: v(x.username), password: typeof x.password === 'string' && x.password ? x.password : undefined, securityToken: v(x.security_token) } };
  }
  const r = await ctx.db.registry.query(`SELECT connected_app_url, client_id, client_secret_sealed, username, password_sealed, security_token_sealed FROM ${qualified(ctx.cfg.registry.sandboxTable)} WHERE org = $1`, [orgId]);
  const x = r.rows[0];
  if (!x) throw new Error('The sandbox table has no row for this org id.');
  const open = (s: string | null) => (s ? unseal(ctx.keys, s) : undefined);
  return {
    kind: 'sandbox',
    creds: { loginUrl: normalizeLoginUrl(ctx.cfg, x.connected_app_url), clientId: x.client_id || undefined, clientSecret: open(x.client_secret_sealed), username: x.username || undefined, password: open(x.password_sealed), securityToken: open(x.security_token_sealed) },
  };
}

/** A read-only connection to any registered org. */
export async function openRead(ctx: Ctx, orgId: string): Promise<ReadConnection> {
  const { kind, creds } = await credentialsFor(ctx, orgId);
  return new ReadConnection(ctx, orgId, kind, creds);
}
