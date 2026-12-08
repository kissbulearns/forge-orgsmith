import { audit, verifyAudit } from '../audit';
import { createUser, passwordProblem, setPassword } from '../auth';
import type { WikiSource } from '../config';
import type { Ctx } from '../context';
import { getSetting, setSetting } from '../db';
import { enqueue } from '../jobs';
import { addSandbox, removeSandbox } from '../orgs/registry';
import { confirmByAdmin } from '../orgs/verify';
import { normalizeOrgId } from '../sf/ids';
import { ticketStore } from '../tickets/adapter';
import { HttpError } from '../util/misc';
import { adapterFor, wikiSources } from '../wiki/adapter';
import type { Router } from './http';

/** Administration: registry and sandboxes, users and grants, budgets, wiki sources, audit. */
export function adminRoutes(r: Router, ctx: Ctx): void {
  const db = ctx.db;
  const A = { admin: true };

  r.add(
    'GET',
    '/api/admin/registry',
    async () => {
      const prods = await db.q("SELECT o.org_id, o.name, o.login_url, o.status, o.connection_mode, o.last_refresh_at, c.name AS customer FROM org o LEFT JOIN customer c ON c.id = o.customer_id WHERE o.kind = 'production' ORDER BY c.name, o.name");
      const sbx = await db.q("SELECT org_id, name, sandbox_name, production_org_id, login_url, status, verification, write_enabled, connection_mode, last_refresh_at FROM org WHERE kind = 'sandbox' AND status <> 'removed' ORDER BY name");
      const lastSync = await getSetting(db, 'last_registry_sync', null);
      return {
        productions: prods,
        sandboxes: sbx,
        tables: { production: ctx.cfg.registry.productionTable, sandbox: ctx.cfg.registry.sandboxTable, columns: ctx.cfg.registry.productionColumns },
        lastSync,
        simulator: ctx.cfg.salesforce.allowSimulator,
      };
    },
    A,
  );
  r.add('POST', '/api/admin/registry/sync', async (q) => enqueue(ctx, 'sync_registry', null, {}, q.user.username), A);

  r.add(
    'POST',
    '/api/admin/sandboxes',
    async (q) => {
      const id = await addSandbox(ctx, q.user.username, q.body ?? {});
      const job = await enqueue(ctx, 'verify_sandbox', id, {}, q.user.username);
      return { orgId: id, job };
    },
    A,
  );
  r.add(
    'PUT',
    '/api/admin/sandboxes/:org',
    async (q) => {
      const id = await addSandbox(ctx, q.user.username, { ...(q.body ?? {}), orgId: q.params[0] }, true);
      return { orgId: id, job: await enqueue(ctx, 'verify_sandbox', id, {}, q.user.username) };
    },
    A,
  );
  r.add('POST', '/api/admin/sandboxes/:org/verify', async (q) => enqueue(ctx, 'verify_sandbox', normalizeOrgId(q.params[0]), {}, q.user.username), A);
  r.add(
    'POST',
    '/api/admin/sandboxes/:org/confirm',
    async (q) => {
      await confirmByAdmin(ctx, q.params[0], q.user.username, String(q.body?.reason ?? ''));
      return { ok: true };
    },
    A,
  );
  r.add(
    'DELETE',
    '/api/admin/sandboxes/:org',
    async (q) => {
      await removeSandbox(ctx, q.user.username, q.params[0]);
      return { ok: true };
    },
    A,
  );
  r.add('POST', '/api/admin/orgs/:org/test', async (q) => enqueue(ctx, 'test_connection', normalizeOrgId(q.params[0]), {}, q.user.username), A);

  // ---------- users and grants ----------
  r.add(
    'GET',
    '/api/admin/users',
    async () => {
      const users = await db.q('SELECT id, username, display_name, is_admin, disabled, must_change_password, created_at, last_login_at FROM app_user ORDER BY username');
      const grants = await db.q('SELECT g.user_id, g.production_org_id, g.level, o.name FROM org_grant g LEFT JOIN org o ON o.org_id = g.production_org_id ORDER BY o.name');
      const prods = await db.q("SELECT o.org_id, o.name, c.name AS customer FROM org o LEFT JOIN customer c ON c.id = o.customer_id WHERE o.kind = 'production' ORDER BY c.name, o.name");
      return { users: users.map((u) => ({ ...u, grants: grants.filter((g) => g.user_id === u.id) })), productions: prods };
    },
    A,
  );
  r.add(
    'POST',
    '/api/admin/users',
    async (q) => {
      const b = q.body ?? {};
      const u = await createUser(ctx, { username: String(b.username ?? ''), displayName: String(b.displayName ?? ''), password: String(b.password ?? ''), isAdmin: !!b.isAdmin, mustChange: true });
      await audit(db, q.user.username, 'user.created', u.username, { admin: u.is_admin });
      return u;
    },
    A,
  );
  r.add(
    'PATCH',
    '/api/admin/users/:id',
    async (q) => {
      const id = Number(q.params[0]);
      const b = q.body ?? {};
      const u = await db.one('SELECT id, username, is_admin FROM app_user WHERE id = $1', [id]);
      if (!u) throw new HttpError(404, 'No such user.');
      if (id === q.user.id && (b.isAdmin === false || b.disabled === true)) throw new HttpError(400, 'You cannot remove your own administrator rights or disable yourself.');
      if (b.isAdmin === false && u.is_admin) {
        const admins = await db.one<{ n: number }>('SELECT count(*)::int AS n FROM app_user WHERE is_admin AND NOT disabled');
        if ((admins?.n ?? 0) <= 1) throw new HttpError(400, 'Keep at least one administrator.');
      }
      if (b.displayName !== undefined) await db.q('UPDATE app_user SET display_name = $2 WHERE id = $1', [id, String(b.displayName).slice(0, 80)]);
      if (b.isAdmin !== undefined) await db.q('UPDATE app_user SET is_admin = $2 WHERE id = $1', [id, !!b.isAdmin]);
      if (b.disabled !== undefined) {
        await db.q('UPDATE app_user SET disabled = $2 WHERE id = $1', [id, !!b.disabled]);
        if (b.disabled) await db.q('DELETE FROM user_session WHERE user_id = $1', [id]);
      }
      if (b.password) {
        const p = passwordProblem(b.password);
        if (p) throw new HttpError(400, p);
        await setPassword(ctx, id, String(b.password), true);
      }
      await audit(db, q.user.username, 'user.updated', u.username, { isAdmin: b.isAdmin, disabled: b.disabled, passwordReset: !!b.password });
      return { ok: true };
    },
    A,
  );
  r.add(
    'PUT',
    '/api/admin/users/:id/grants',
    async (q) => {
      const id = Number(q.params[0]);
      const list = Array.isArray(q.body?.grants) ? q.body.grants : [];
      const u = await db.one('SELECT username FROM app_user WHERE id = $1', [id]);
      if (!u) throw new HttpError(404, 'No such user.');
      await db.tx(async (c) => {
        await c.query('DELETE FROM org_grant WHERE user_id = $1', [id]);
        for (const g of list) {
          const org = normalizeOrgId(g.productionOrgId);
          if (!['view', 'change', 'approve'].includes(g.level)) throw new HttpError(400, 'A level is view, change or approve.');
          const p = await c.query("SELECT 1 FROM org WHERE org_id = $1 AND kind = 'production'", [org]);
          if (!p.rows.length) throw new HttpError(400, `${org} is not a production org.`);
          await c.query('INSERT INTO org_grant(user_id, production_org_id, level, granted_by) VALUES ($1, $2, $3, $4)', [id, org, g.level, q.user.username]);
        }
      });
      await audit(db, q.user.username, 'user.grants', u.username, { grants: list.map((g: any) => `${g.productionOrgId}:${g.level}`) });
      return { ok: true };
    },
    A,
  );

  // ---------- settings ----------
  r.add(
    'GET',
    '/api/admin/settings',
    async () => {
      const customers = await db.q(
        `SELECT c.id, c.name, b.monthly_tokens,
           COALESCE((SELECT sum(input_tokens - cached_tokens / 2 + output_tokens) FROM model_usage u WHERE u.customer_id = c.id AND u.created_at >= date_trunc('month', now())), 0)::bigint AS used
         FROM customer c LEFT JOIN budget b ON b.customer_id = c.id ORDER BY c.name`,
      );
      const usage = await db.q("SELECT purpose, model, count(*)::int AS calls, sum(input_tokens)::bigint AS input, sum(output_tokens)::bigint AS output FROM model_usage WHERE created_at >= date_trunc('month', now()) GROUP BY 1, 2 ORDER BY 3 DESC");
      const wikis = [];
      for (const w of await wikiSources(ctx)) wikis.push({ ...w, fromConfig: ctx.cfg.wiki.sources.some((x) => x.id === w.id), status: await adapterFor(ctx, w).status() });
      let tracker = { ok: true, detail: 'Local tickets in the Orgsmith database' };
      if (ctx.cfg.tickets.adapter === 'jira-dc') {
        const { JiraDataCenter } = await import('../tickets/jira');
        tracker = await new JiraDataCenter(ctx).status();
      }
      return {
        llm: { provider: ctx.cfg.llm.provider, defaultMonthlyTokens: ctx.cfg.llm.monthlyTokensPerCustomer, allowRecordSamples: ctx.cfg.llm.allowRecordSamples, pricePer1kInput: ctx.cfg.llm.pricePer1kInput, pricePer1kOutput: ctx.cfg.llm.pricePer1kOutput },
        customers,
        usage,
        wikis,
        tickets: { adapter: ctx.cfg.tickets.adapter, projectKey: ctx.cfg.tickets.projectKey, kind: (await ticketStore(ctx)).kind, ...tracker },
        pipeline: { adapter: ctx.cfg.pipeline.adapter, testLevel: ctx.cfg.pipeline.testLevel, git: ctx.cfg.pipeline.git.enabled },
        salesforce: { apiVersion: ctx.cfg.salesforce.apiVersion, types: ctx.cfg.salesforce.metadataTypes, dailyApiCallCap: ctx.cfg.salesforce.dailyApiCallCap, nightlyRefreshHour: ctx.cfg.salesforce.nightlyRefreshHour },
        server: { https: ctx.cfg.server.https, allowedNetworks: ctx.cfg.server.allowedNetworks, sessionMinutes: ctx.cfg.server.sessionMinutes },
        approvals: ctx.cfg.approvals,
      };
    },
    A,
  );
  r.add(
    'PUT',
    '/api/admin/budgets/:customer',
    async (q) => {
      const n = Math.round(Number(q.body?.monthlyTokens));
      if (!Number.isFinite(n) || n < 0 || n > 2_000_000_000) throw new HttpError(400, 'Give a number of tokens.');
      await db.q('INSERT INTO budget(customer_id, monthly_tokens) VALUES ($1, $2) ON CONFLICT (customer_id) DO UPDATE SET monthly_tokens = EXCLUDED.monthly_tokens', [q.params[0], n]);
      await audit(db, q.user.username, 'budget.set', q.params[0], { monthlyTokens: n });
      return { ok: true };
    },
    A,
  );
  r.add(
    'POST',
    '/api/admin/wiki',
    async (q) => {
      const b = q.body ?? {};
      const w: WikiSource = { id: String(b.id ?? '').toLowerCase(), module: String(b.module ?? '').trim(), kind: b.kind === 'http' ? 'http' : 'folder', location: String(b.location ?? '').trim(), productionOrgIds: (Array.isArray(b.productionOrgIds) ? b.productionOrgIds : []).map(normalizeOrgId), tokenEnv: b.tokenEnv ? String(b.tokenEnv) : undefined };
      if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(w.id)) throw new HttpError(400, 'The id is lower-case letters, digits and dashes.');
      if (!w.module || !w.location) throw new HttpError(400, 'Give the module (for example Account) and the folder or URL.');
      if (w.kind === 'http' && !/^https?:\/\//.test(w.location)) throw new HttpError(400, 'An http wiki needs a URL.');
      const list = (await getSetting<WikiSource[]>(db, 'wiki_sources', [])).filter((x) => x.id !== w.id);
      await setSetting(db, 'wiki_sources', [...list, w]);
      await audit(db, q.user.username, 'wiki.source_saved', w.id, { module: w.module, kind: w.kind, location: w.location });
      return { ok: true, status: await adapterFor(ctx, w).status() };
    },
    A,
  );
  r.add(
    'DELETE',
    '/api/admin/wiki/:id',
    async (q) => {
      await setSetting(db, 'wiki_sources', (await getSetting<WikiSource[]>(db, 'wiki_sources', [])).filter((x) => x.id !== q.params[0]));
      await audit(db, q.user.username, 'wiki.source_removed', q.params[0], {});
      return { ok: true };
    },
    A,
  );
  r.add(
    'GET',
    '/api/admin/audit',
    async (q) => {
      const rows = await db.q('SELECT id, at, actor, action, target, detail FROM audit ORDER BY id DESC LIMIT $1', [Math.min(Number(q.url.searchParams.get('limit') ?? 300), 2000)]);
      return { rows, chain: await verifyAudit(db) };
    },
    A,
  );
}
