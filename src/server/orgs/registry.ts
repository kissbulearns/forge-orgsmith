import { audit } from '../audit';
import { col, qualified } from '../config';
import type { Ctx } from '../context';
import { normalizeLoginUrl, isSandboxLoginUrl } from '../sf/hosts';
import { normalizeOrgId } from '../sf/ids';
import { seal } from '../util/seal';

/**
 * The org registry.
 *
 * Production orgs live in the customer's existing table (registry.productionTable). Orgsmith only ever
 * READS that table. Its non-secret columns are mirrored into Orgsmith's own "org" table; its secret
 * columns are read by the worker at sign-in time and nowhere else.
 *
 * Sandboxes live in registry.sandboxTable, which Orgsmith creates with a foreign key to the production
 * table's org id column. Secrets typed by an administrator are sealed with the public key before they
 * are stored (see util/seal.ts); the web process cannot open them again.
 *
 * NOTE FOR CODING AGENTS: the sandbox table's column names are fixed here and in credentials.ts.
 * If you rename a column, change both files and docs/agents/REGISTRY.md.
 */

export interface ProductionRow {
  orgId: string;
  name: string;
  customer: string;
  loginUrl: string;
}

export interface SandboxInput {
  productionOrgId: string;
  orgId: string;
  sandboxName?: string;
  loginUrl: string;
  clientId?: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  securityToken?: string;
}

const P = (ctx: Ctx) => ctx.cfg.registry.productionColumns;

export async function prodColumnType(ctx: Ctx): Promise<string> {
  const [schema, table] = ctx.cfg.registry.productionTable.includes('.') ? ctx.cfg.registry.productionTable.split('.') : ['public', ctx.cfg.registry.productionTable];
  const r = await ctx.db.registry.query(
    `SELECT format_type(a.atttypid, a.atttypmod) AS t FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3 AND NOT a.attisdropped`,
    [schema, table, P(ctx).orgId],
  );
  if (!r.rows[0]) throw new Error(`The production table ${ctx.cfg.registry.productionTable} or its column ${P(ctx).orgId} was not found. Check registry.productionTable and registry.productionColumns.orgId in orgsmith.config.json.`);
  return r.rows[0].t;
}

/** Creates the sandbox table if it is missing, typed to match the production org id column so the foreign key holds. */
export async function ensureSandboxTable(ctx: Ctx): Promise<'created' | 'exists'> {
  const t = ctx.cfg.registry.sandboxTable;
  const [schema, table] = t.includes('.') ? t.split('.') : ['public', t];
  const exists = await ctx.db.registry.query('SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2', [schema, table]);
  if (exists.rows.length) return 'exists';
  if (!ctx.cfg.registry.createSandboxTable) throw new Error(`The sandbox table ${t} does not exist and registry.createSandboxTable is false.`);
  const type = await prodColumnType(ctx);
  await ctx.db.registry.query(`
    CREATE TABLE IF NOT EXISTS ${qualified(t)} (
      id                     bigserial PRIMARY KEY,
      production_org         ${type} NOT NULL REFERENCES ${qualified(ctx.cfg.registry.productionTable)}(${col(P(ctx).orgId)}) ON UPDATE CASCADE ON DELETE CASCADE,
      org                    varchar(18) NOT NULL UNIQUE,
      sandbox_name           text,
      connected_app_url      text NOT NULL,
      client_id              text,
      client_secret_sealed   text,
      username               text,
      password_sealed        text,
      security_token_sealed  text,
      status                 text NOT NULL DEFAULT 'pending',
      verification           jsonb,
      added_by               text NOT NULL,
      added_at               timestamptz NOT NULL DEFAULT now(),
      verified_at            timestamptz,
      CONSTRAINT sandbox_is_not_its_production CHECK (org::text <> production_org::text),
      CONSTRAINT sandbox_secrets_sealed CHECK (
        (client_secret_sealed IS NULL OR client_secret_sealed LIKE 'seal1:%') AND
        (password_sealed IS NULL OR password_sealed LIKE 'seal1:%') AND
        (security_token_sealed IS NULL OR security_token_sealed LIKE 'seal1:%'))
    )`);
  return 'created';
}

export async function readProductions(ctx: Ctx): Promise<ProductionRow[]> {
  const p = P(ctx);
  const where = ctx.cfg.registry.productionWhere ? `WHERE ${ctx.cfg.registry.productionWhere}` : '';
  const r = await ctx.db.registry.query(
    `SELECT ${col(p.orgId)}::text AS org_id, ${col(p.name)}::text AS name, ${p.customer ? `${col(p.customer)}::text` : 'NULL::text'} AS customer, ${col(p.loginUrl)}::text AS login_url
     FROM ${qualified(ctx.cfg.registry.productionTable)} ${where} ORDER BY 2`,
  );
  const out: ProductionRow[] = [];
  for (const row of r.rows) {
    try {
      out.push({ orgId: normalizeOrgId(row.org_id), name: String(row.name ?? row.org_id).trim(), customer: String(row.customer ?? row.name ?? 'Unassigned').trim(), loginUrl: String(row.login_url ?? '').trim() });
    } catch {
      // A row with a malformed org id is skipped; the sync result counts it.
    }
  }
  return out;
}

async function customerId(ctx: Ctx, name: string): Promise<number> {
  const r = await ctx.db.one<{ id: number }>('INSERT INTO customer(name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id', [name.slice(0, 120) || 'Unassigned']);
  return r!.id;
}

/** Mirrors the production and sandbox tables into Orgsmith's org table. Safe to run any time. */
export async function syncRegistry(ctx: Ctx): Promise<{ productions: number; sandboxes: number; skipped: number }> {
  await ensureSandboxTable(ctx);
  const prods = await readProductions(ctx);
  const raw = await ctx.db.registry.query(`SELECT count(*)::int AS n FROM ${qualified(ctx.cfg.registry.productionTable)}${ctx.cfg.registry.productionWhere ? ` WHERE ${ctx.cfg.registry.productionWhere}` : ''}`);
  for (const p of prods) {
    const cid = await customerId(ctx, p.customer);
    let login = p.loginUrl;
    try {
      login = normalizeLoginUrl(ctx.cfg, p.loginUrl);
    } catch {
      // Kept as typed; sign-in will report the problem.
    }
    await ctx.db.q(
      `INSERT INTO org(org_id, kind, customer_id, name, login_url, status) VALUES ($1, 'production', $2, $3, $4, 'active')
       ON CONFLICT (org_id) DO UPDATE SET customer_id = EXCLUDED.customer_id, name = EXCLUDED.name, login_url = EXCLUDED.login_url, kind = 'production', write_enabled = false`,
      [p.orgId, cid, p.name, login],
    );
  }
  const sbx = await ctx.db.registry.query(`SELECT org, production_org::text AS production_org, sandbox_name, connected_app_url, status, verification FROM ${qualified(ctx.cfg.registry.sandboxTable)}`);
  for (const s of sbx.rows) await mirrorSandbox(ctx, s);
  return { productions: prods.length, sandboxes: sbx.rows.length, skipped: Number(raw.rows[0].n) - prods.length };
}

async function mirrorSandbox(ctx: Ctx, s: any): Promise<void> {
  const prodId = normalizeOrgId(s.production_org);
  const prod = await ctx.db.one<{ customer_id: number; name: string }>('SELECT customer_id, name FROM org WHERE org_id = $1', [prodId]);
  if (!prod) return;
  const writable = s.status === 'verified' || s.status === 'confirmed_by_admin';
  await ctx.db.q(
    `INSERT INTO org(org_id, kind, customer_id, name, production_org_id, sandbox_name, login_url, status, verification, write_enabled)
     VALUES ($1, 'sandbox', $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (org_id) DO UPDATE SET customer_id = EXCLUDED.customer_id, name = EXCLUDED.name, production_org_id = EXCLUDED.production_org_id,
       sandbox_name = EXCLUDED.sandbox_name, login_url = EXCLUDED.login_url, status = EXCLUDED.status, verification = EXCLUDED.verification, write_enabled = EXCLUDED.write_enabled`,
    [normalizeOrgId(s.org), prod.customer_id, `${prod.name} / ${s.sandbox_name || 'sandbox'}`, prodId, s.sandbox_name, s.connected_app_url, s.status, s.verification ? JSON.stringify(s.verification) : null, writable],
  );
}

const trimOrUndef = (v: unknown, max = 500): string | undefined => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length > max) throw new Error('A value is too long.');
  return s || undefined;
};

/** Validates and stores a sandbox typed by an administrator. Returns the 18-character org id. Verification runs as a job. */
export async function addSandbox(ctx: Ctx, actor: string, raw: Record<string, unknown>, replace = false): Promise<string> {
  const input: SandboxInput = {
    productionOrgId: normalizeOrgId(raw.productionOrgId),
    orgId: normalizeOrgId(raw.orgId),
    sandboxName: trimOrUndef(raw.sandboxName, 80),
    loginUrl: normalizeLoginUrl(ctx.cfg, raw.loginUrl),
    clientId: trimOrUndef(raw.clientId),
    clientSecret: trimOrUndef(raw.clientSecret),
    username: trimOrUndef(raw.username, 200),
    password: typeof raw.password === 'string' && raw.password ? raw.password : undefined,
    securityToken: trimOrUndef(raw.securityToken, 200),
  };
  if (input.sandboxName && !/^[A-Za-z][A-Za-z0-9]{0,9}$/.test(input.sandboxName)) throw new Error('A sandbox name is 1-10 letters and digits, starting with a letter (as in Setup > Sandboxes).');
  const hasApp = !!(input.clientId && input.clientSecret);
  const hasUser = !!(input.username && input.password);
  if (!replace && !hasApp && !hasUser) throw new Error('Give the connected app client id and secret, or a user name and password (with the security token if the org needs one).');
  if ((input.clientId && !input.clientSecret && !replace) || (!input.clientId && input.clientSecret)) throw new Error('Give both the client id and the client secret of the connected app.');
  if (!isSandboxLoginUrl(ctx.cfg, input.loginUrl)) {
    throw new Error('That sign-in URL is not a sandbox address. Sandboxes sign in at https://test.salesforce.com or at their My Domain ending in .sandbox.my.salesforce.com.');
  }
  const prod = await ctx.db.one('SELECT org_id FROM org WHERE org_id = $1 AND kind = $2', [input.productionOrgId, 'production']);
  if (!prod) throw new Error('The selected production org is not in the registry. Run "Sync registry" first.');
  if (input.orgId === input.productionOrgId) throw new Error('That is the production org id itself, not a sandbox.');
  const isProd = await ctx.db.one("SELECT name FROM org WHERE org_id = $1 AND kind = 'production'", [input.orgId]);
  if (isProd) throw new Error(`That org id belongs to the production org "${isProd.name}". A production org can never be added as a sandbox.`);
  await ensureSandboxTable(ctx);
  const t = qualified(ctx.cfg.registry.sandboxTable);
  const sealed = (v?: string) => (v ? seal(ctx.keys, v) : undefined);
  const existing = await ctx.db.registry.query(`SELECT org, production_org::text AS production_org FROM ${t} WHERE org = $1`, [input.orgId]);
  if (existing.rows[0] && !replace) throw new Error('This sandbox is already registered. Use "Update credentials" on it instead.');
  if (existing.rows[0] && normalizeOrgId(existing.rows[0].production_org) !== input.productionOrgId) throw new Error('This sandbox is registered under another production org.');
  if (replace && existing.rows[0]) {
    const sets: string[] = ['connected_app_url = $2', "status = 'pending'", 'verification = NULL', 'verified_at = NULL'];
    const vals: unknown[] = [input.orgId, input.loginUrl];
    const add = (c: string, v: unknown) => {
      vals.push(v);
      sets.push(`${c} = $${vals.length}`);
    };
    if (input.sandboxName) add('sandbox_name', input.sandboxName);
    if (input.clientId) add('client_id', input.clientId);
    if (input.clientSecret) add('client_secret_sealed', sealed(input.clientSecret));
    if (input.username) add('username', input.username);
    if (input.password) add('password_sealed', sealed(input.password));
    if (input.securityToken) add('security_token_sealed', sealed(input.securityToken));
    await ctx.db.registry.query(`UPDATE ${t} SET ${sets.join(', ')} WHERE org = $1`, vals);
  } else {
    await ctx.db.registry.query(
      `INSERT INTO ${t}(production_org, org, sandbox_name, connected_app_url, client_id, client_secret_sealed, username, password_sealed, security_token_sealed, added_by)
       VALUES ((SELECT ${col(P(ctx).orgId)} FROM ${qualified(ctx.cfg.registry.productionTable)} WHERE ${col(P(ctx).orgId)}::text IN ($1, $2) LIMIT 1), $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [input.productionOrgId, input.productionOrgId.slice(0, 15), input.orgId, input.sandboxName ?? null, input.loginUrl, input.clientId ?? null, sealed(input.clientSecret) ?? null, input.username ?? null, sealed(input.password) ?? null, sealed(input.securityToken) ?? null, actor],
    );
  }
  const row = (await ctx.db.registry.query(`SELECT org, production_org::text AS production_org, sandbox_name, connected_app_url, status, verification FROM ${t} WHERE org = $1`, [input.orgId])).rows[0];
  await mirrorSandbox(ctx, row);
  await audit(ctx.db, actor, replace ? 'sandbox.credentials_replaced' : 'sandbox.added', input.orgId, { production: input.productionOrgId, sandboxName: input.sandboxName, loginUrl: input.loginUrl, connectedApp: hasApp, userName: !!input.username });
  return input.orgId;
}

export async function setSandboxStatus(ctx: Ctx, orgId: string, status: string, verification: unknown): Promise<void> {
  const t = qualified(ctx.cfg.registry.sandboxTable);
  await ctx.db.registry.query(`UPDATE ${t} SET status = $2, verification = $3, verified_at = CASE WHEN $2 IN ('verified', 'confirmed_by_admin') THEN now() ELSE verified_at END WHERE org = $1`, [orgId, status, JSON.stringify(verification)]);
  const row = (await ctx.db.registry.query(`SELECT org, production_org::text AS production_org, sandbox_name, connected_app_url, status, verification FROM ${t} WHERE org = $1`, [orgId])).rows[0];
  if (row) await mirrorSandbox(ctx, row);
}

export async function removeSandbox(ctx: Ctx, actor: string, orgId: string): Promise<void> {
  const id = normalizeOrgId(orgId);
  await ctx.db.registry.query(`DELETE FROM ${qualified(ctx.cfg.registry.sandboxTable)} WHERE org = $1`, [id]);
  // Keep the metadata history; mark the org removed so it no longer appears in pickers and cannot be written.
  await ctx.db.q("UPDATE org SET status = 'removed', write_enabled = false WHERE org_id = $1 AND kind = 'sandbox'", [id]);
  await audit(ctx.db, actor, 'sandbox.removed', id, {});
}
