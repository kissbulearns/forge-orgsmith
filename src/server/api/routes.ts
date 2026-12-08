import { checkPassword, logout, login, setPassword, visibleProductions } from '../auth';
import type { Ctx } from '../context';
import { getBlob } from '../db';
import { neighborhood } from '../graph/build';
import { enqueue } from '../jobs';
import { budget } from '../llm/gateway';
import { diffLines, diffStats, hunks } from '../metadata/diff';
import { TYPE_LABEL } from '../metadata/types';
import { RULES } from '../findings/rules';
import { HttpError } from '../util/misc';
import { need, Router } from './http';

/** Read-side API: session, portfolio, orgs, metadata explorer, history, graph, findings, drift. */
export function metadataRoutes(r: Router, ctx: Ctx): void {
  const db = ctx.db;

  // ---------- session ----------
  r.add(
    'POST',
    '/api/login',
    async (q) => {
      const out = await login(ctx, String(q.body?.username ?? ''), String(q.body?.password ?? ''), q.ip);
      if (!out.token) throw new HttpError(out.retryAfter ? 429 : 401, out.error!);
      q.res.setHeader('Set-Cookie', r.cookie(out.token, ctx.cfg.server.sessionMinutes));
      return { user: out.user, csrf: out.csrf };
    },
    { public: true },
  );
  r.add('POST', '/api/logout', async (q) => {
    await logout(ctx, q.token);
    q.res.setHeader('Set-Cookie', r.cookie(null, 0));
    return { ok: true };
  });
  r.add('GET', '/api/me', async (q) => ({
    user: q.user,
    csrf: q.csrf,
    demo: ctx.cfg.demo,
    llm: ctx.cfg.llm.provider,
    tickets: ctx.cfg.tickets.adapter,
    pipeline: ctx.cfg.pipeline.adapter,
    https: ctx.cfg.server.https,
  }));
  r.add('POST', '/api/me/password', async (q) => {
    const row = await db.one('SELECT password_hash FROM app_user WHERE id = $1', [q.user.id]);
    if (!checkPassword(String(q.body?.current ?? ''), row.password_hash)) throw new HttpError(400, 'The current password is not right.');
    if (q.body?.current === q.body?.next) throw new HttpError(400, 'Choose a new password that differs from the current one.');
    await setPassword(ctx, q.user.id, String(q.body?.next ?? ''), false);
    q.res.setHeader('Set-Cookie', r.cookie(null, 0));
    return { ok: true, signIn: true };
  });

  // ---------- portfolio ----------
  r.add('GET', '/api/portfolio', async (q) => {
    const vis = await visibleProductions(ctx, q.user);
    const orgs = await db.q(
      `SELECT o.org_id, o.kind, o.name, o.status, o.sandbox_name, o.production_org_id, o.last_refresh_at, o.write_enabled, o.connection_mode, c.name AS customer, c.id AS customer_id,
         (SELECT count(*)::int FROM component x WHERE x.org_id = o.org_id AND x.deleted_at IS NULL) AS components,
         (SELECT count(*)::int FROM finding f WHERE f.org_id = o.org_id AND f.status = 'open' AND f.severity = 'high') AS high,
         (SELECT count(*)::int FROM finding f WHERE f.org_id = o.org_id AND f.status = 'open' AND f.severity = 'medium') AS medium,
         (SELECT count(*)::int FROM finding f WHERE f.org_id = o.org_id AND f.status = 'open' AND f.severity = 'low') AS low,
         (SELECT count(*)::int FROM component_revision rv JOIN component x ON x.id = rv.component_id WHERE x.org_id = o.org_id AND rv.source <> 'baseline' AND rv.recorded_at > now() - interval '30 days') AS changes30
       FROM org o LEFT JOIN customer c ON c.id = o.customer_id
       WHERE o.status <> 'removed' AND ($1::text[] IS NULL OR COALESCE(o.production_org_id, o.org_id) = ANY($1))
       ORDER BY c.name, o.kind DESC, o.name`,
      [vis ? [...vis.keys()] : null],
    );
    const customers = new Map<string, any>();
    for (const o of orgs) {
      const k = o.customer ?? 'Unassigned';
      if (!customers.has(k)) customers.set(k, { name: k, id: o.customer_id, orgs: [] });
      customers.get(k).orgs.push({ ...o, level: vis ? vis.get((o.production_org_id ?? o.org_id).trim()) : 'approve' });
    }
    const pending = await db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM change_set cs JOIN org o ON o.org_id = cs.org_id WHERE cs.status = 'awaiting_approval' AND ($1::text[] IS NULL OR o.production_org_id = ANY($1))`,
      [vis ? [...vis.keys()] : null],
    );
    return { customers: [...customers.values()], pendingApprovals: pending?.n ?? 0 };
  });

  // ---------- org ----------
  r.add('GET', '/api/orgs/:org', async (q) => {
    const level = await need(ctx, q.user, q.params[0], 'view');
    const o = await db.one(
      `SELECT o.*, c.name AS customer, p.name AS production_name FROM org o LEFT JOIN customer c ON c.id = o.customer_id LEFT JOIN org p ON p.org_id = o.production_org_id WHERE o.org_id = $1`,
      [q.params[0]],
    );
    const types = await db.q("SELECT type, count(*)::int AS n, sum(revision_count)::int AS revisions FROM component WHERE org_id = $1 AND deleted_at IS NULL GROUP BY type ORDER BY type", [o.org_id]);
    const findings = await db.q("SELECT severity, category, count(*)::int AS n FROM finding WHERE org_id = $1 AND status = 'open' GROUP BY severity, category", [o.org_id]);
    const snapshots = await db.q('SELECT id, started_at, finished_at, status, full_refresh, stats FROM snapshot WHERE org_id = $1 ORDER BY id DESC LIMIT 8', [o.org_id]);
    const jobs = await db.q('SELECT id, kind, status, progress, message, error, created_by, created_at, finished_at FROM job WHERE org_id = $1 ORDER BY id DESC LIMIT 10', [o.org_id]);
    const sandboxes = o.kind === 'production' ? await db.q("SELECT org_id, name, sandbox_name, status, last_refresh_at, write_enabled FROM org WHERE production_org_id = $1 AND status <> 'removed' ORDER BY sandbox_name", [o.org_id]) : [];
    const recent = await db.q(
      `SELECT c.id, c.type, c.full_name, rv.modified_by, rv.modified_at, rv.source, rv.ticket_key FROM component_revision rv JOIN component c ON c.id = rv.component_id
       WHERE c.org_id = $1 AND rv.source <> 'baseline' ORDER BY rv.id DESC LIMIT 12`,
      [o.org_id],
    );
    const api = await db.one("SELECT calls FROM api_usage WHERE org_id = $1 AND day = current_date", [o.org_id]);
    const b = await budget(ctx, o.org_id);
    const { verification, ...rest } = o;
    return { org: { ...rest, verification: q.user.is_admin ? verification : undefined }, level, types: types.map((t) => ({ ...t, label: TYPE_LABEL[t.type] ?? t.type })), findings, snapshots, jobs, sandboxes, recent, apiCallsToday: api?.calls ?? 0, apiCap: ctx.cfg.salesforce.dailyApiCallCap, budget: b };
  });
  r.add('POST', '/api/orgs/:org/refresh', async (q) => {
    await need(ctx, q.user, q.params[0], 'change');
    return enqueue(ctx, 'refresh_metadata', q.params[0], { full: !!q.body?.full }, q.user.username);
  });

  // ---------- components ----------
  r.add('GET', '/api/orgs/:org/components', async (q) => {
    await need(ctx, q.user, q.params[0], 'view');
    const s = q.url.searchParams;
    const limit = Math.min(Number(s.get('limit') ?? 300), 1000);
    const rows = await db.q(
      `SELECT c.id, c.type, c.full_name, c.parent, c.label, c.revision_count, c.last_modified_by, c.last_modified_at, c.deleted_at,
         (SELECT count(*)::int FROM finding f WHERE f.component_id = c.id AND f.status = 'open') AS findings,
         (SELECT max(CASE f.severity WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END) FROM finding f WHERE f.component_id = c.id AND f.status = 'open') AS worst,
         (SELECT count(*)::int FROM ticket_component t WHERE t.org_id = c.org_id AND t.type = c.type AND t.full_name = c.full_name) AS tickets
       FROM component c WHERE c.org_id = $1 AND ($2::text IS NULL OR c.type = $2) AND ($3::text IS NULL OR c.parent = $3)
         AND ($4::text IS NULL OR c.full_name ILIKE '%' || $4 || '%' OR c.label ILIKE '%' || $4 || '%')
         AND ($5::boolean OR c.deleted_at IS NULL)
       ORDER BY ${s.get('sort') === 'revisions' ? 'c.revision_count DESC,' : s.get('sort') === 'findings' ? 'findings DESC,' : s.get('sort') === 'recent' ? 'c.last_modified_at DESC NULLS LAST,' : ''} c.type, c.full_name LIMIT $6`,
      [q.params[0], s.get('type') || null, s.get('parent') || null, s.get('q') || null, s.get('deleted') === '1', limit],
    );
    return { components: rows, typeLabels: TYPE_LABEL };
  });

  const component = async (q: { user: any; params: string[] }, level: 'view' | 'change' = 'view') => {
    const c = await db.one('SELECT c.*, o.kind AS org_kind, o.name AS org_name FROM component c JOIN org o ON o.org_id = c.org_id WHERE c.id = $1', [q.params[0]]);
    if (!c) throw new HttpError(404, 'No such component.');
    await need(ctx, q.user, c.org_id, level);
    return c;
  };

  r.add('GET', '/api/components/:id', async (q) => {
    const c = await component(q);
    const content = (await getBlob(db, c.content_hash)) ?? '';
    const findings = await db.q('SELECT id, rule_id, source, severity, category, title, message, line_start, line_end, status, status_by, status_note, first_seen FROM finding WHERE component_id = $1 ORDER BY status, CASE severity WHEN \'high\' THEN 0 WHEN \'medium\' THEN 1 ELSE 2 END, line_start NULLS LAST', [c.id]);
    const revisions = await db.q(
      `SELECT r.id, r.snapshot_id, r.content_hash, r.source, r.modified_by, r.modified_at, r.change_set_id, r.ticket_key, r.recorded_at FROM component_revision r WHERE r.component_id = $1 ORDER BY r.id DESC LIMIT 100`,
      [c.id],
    );
    const tickets = await db.q(
      `SELECT tc.ticket_key, tc.relation, t.title, t.status, t.id IS NOT NULL AS local FROM ticket_component tc LEFT JOIN ticket t ON t.key = tc.ticket_key
       WHERE tc.org_id = $1 AND tc.type = $2 AND tc.full_name = $3 ORDER BY tc.created_at DESC`,
      [c.org_id, c.type, c.full_name],
    );
    const shortName = c.full_name.includes('.') ? c.full_name.split('.').pop() : c.full_name;
    const auditRows = await db.q("SELECT created_at, created_by, action, section, display FROM setup_audit WHERE org_id = $1 AND display ILIKE '%' || $2 || '%' ORDER BY created_at DESC LIMIT 30", [c.org_id, shortName]);
    const review = await db.one('SELECT id, content_hash, result, model, created_by, created_at FROM model_review WHERE component_id = $1 ORDER BY id DESC LIMIT 1', [c.id]);
    const counterpart = await db.q(
      `SELECT o.org_id, o.kind, o.name, x.id AS component_id, x.content_hash = $2 AS same FROM org o
       LEFT JOIN component x ON x.org_id = o.org_id AND x.type = $3 AND x.full_name = $4 AND x.deleted_at IS NULL
       WHERE COALESCE(o.production_org_id, o.org_id) = (SELECT COALESCE(production_org_id, org_id) FROM org WHERE org_id = $1) AND o.org_id <> $1 AND o.status <> 'removed'`,
      [c.org_id, c.content_hash, c.type, c.full_name],
    );
    const { search: _s, ...rest } = c;
    return { component: { ...rest, typeLabel: TYPE_LABEL[c.type] ?? c.type }, content, findings, revisions, tickets, audit: auditRows, review: review ? { ...review, stale: review.content_hash !== c.content_hash } : null, counterparts: counterpart, rules: RULES.filter((x) => x.types.includes(c.type)).map((x) => ({ id: x.id, title: x.title })) };
  });

  r.add('GET', '/api/components/:id/revisions/:rev', async (q) => {
    const c = await component(q);
    const rev = await db.one('SELECT * FROM component_revision WHERE id = $1 AND component_id = $2', [q.params[1], c.id]);
    if (!rev) throw new HttpError(404, 'No such revision.');
    const prev = await db.one("SELECT * FROM component_revision WHERE component_id = $1 AND id < $2 AND source <> 'deleted' ORDER BY id DESC LIMIT 1", [c.id, rev.id]);
    const now = rev.source === 'deleted' ? '' : ((await getBlob(db, rev.content_hash)) ?? '');
    const before = prev ? ((await getBlob(db, prev.content_hash)) ?? '') : '';
    const rows = diffLines(before, now);
    return { revision: rev, previous: prev ?? null, diff: hunks(rows, 4), stats: diffStats(rows) };
  });

  r.add('GET', '/api/components/:id/graph', async (q) => {
    const c = await component(q);
    const s = q.url.searchParams;
    const direction = (['usedBy', 'uses', 'both'].includes(s.get('direction') ?? '') ? s.get('direction') : 'both') as 'usedBy' | 'uses' | 'both';
    const depth = Math.min(Math.max(Number(s.get('depth') ?? 2), 1), 5);
    const types = (s.get('types') ?? '').split(',').filter(Boolean);
    const g = await neighborhood(ctx, c.org_id, String(c.id), { direction, depth, types, max: Number(s.get('max') ?? 220) });
    return { center: { id: String(c.id), type: c.type, name: c.full_name }, ...g, typeLabels: TYPE_LABEL };
  });

  r.add('POST', '/api/components/:id/review', async (q) => {
    const c = await component(q, 'change');
    if (ctx.cfg.llm.provider === 'none') throw new HttpError(400, 'No model is configured. An administrator sets llm.provider to "azure".');
    const b = await budget(ctx, c.org_id);
    if (b.left <= 0) throw new HttpError(402, `The model budget for this customer is used up this month (${b.used.toLocaleString()} of ${b.limit.toLocaleString()} tokens).`);
    return enqueue(ctx, 'model_review', c.org_id, { componentId: String(c.id) }, q.user.username);
  });

  // ---------- findings ----------
  r.add('GET', '/api/orgs/:org/findings', async (q) => {
    await need(ctx, q.user, q.params[0], 'view');
    const s = q.url.searchParams;
    const rows = await db.q(
      `SELECT f.id, f.rule_id, f.source, f.severity, f.category, f.title, f.message, f.line_start, f.status, f.first_seen, c.id AS component_id, c.type, c.full_name
       FROM finding f JOIN component c ON c.id = f.component_id
       WHERE f.org_id = $1 AND f.status = COALESCE($2, 'open') AND ($3::text IS NULL OR f.severity = $3) AND ($4::text IS NULL OR f.category = $4) AND ($5::text IS NULL OR f.rule_id = $5) AND c.deleted_at IS NULL
       ORDER BY CASE f.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, f.rule_id, c.full_name LIMIT 1000`,
      [q.params[0], s.get('status') || null, s.get('severity') || null, s.get('category') || null, s.get('rule') || null],
    );
    const summary = await db.q("SELECT rule_id, severity, min(title) AS title, count(*)::int AS n FROM finding WHERE org_id = $1 AND status = 'open' GROUP BY rule_id, severity ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, n DESC", [q.params[0]]);
    return { findings: rows, summary, rules: RULES.map((x) => ({ id: x.id, title: x.title, severity: x.severity, category: x.category, why: x.why })) };
  });
  r.add('PATCH', '/api/findings/:id', async (q) => {
    const f = await db.one('SELECT org_id FROM finding WHERE id = $1', [q.params[0]]);
    if (!f) throw new HttpError(404, 'No such finding.');
    await need(ctx, q.user, f.org_id, 'change');
    const status = String(q.body?.status ?? '');
    if (!['open', 'accepted', 'dismissed'].includes(status)) throw new HttpError(400, 'Status must be open, accepted or dismissed.');
    if (status !== 'open' && String(q.body?.note ?? '').trim().length < 3) throw new HttpError(400, 'Say why (a short note).');
    await db.q('UPDATE finding SET status = $2, status_by = $3, status_note = $4 WHERE id = $1', [q.params[0], status, q.user.username, String(q.body?.note ?? '').slice(0, 500) || null]);
    return { ok: true };
  });

  // ---------- history ----------
  r.add('GET', '/api/orgs/:org/history', async (q) => {
    await need(ctx, q.user, q.params[0], 'view');
    const days = Math.min(Number(q.url.searchParams.get('days') ?? 90), 3650);
    const changes = await db.q(
      `SELECT r.id AS revision_id, r.source, r.modified_by, r.modified_at, r.recorded_at, r.ticket_key, r.change_set_id, c.id, c.type, c.full_name, c.revision_count
       FROM component_revision r JOIN component c ON c.id = r.component_id
       WHERE c.org_id = $1 AND r.source <> 'baseline' AND COALESCE(r.modified_at, r.recorded_at) > now() - ($2 || ' days')::interval ORDER BY COALESCE(r.modified_at, r.recorded_at) DESC LIMIT 500`,
      [q.params[0], String(days)],
    );
    const audit = await db.q("SELECT created_at, created_by, action, section, display FROM setup_audit WHERE org_id = $1 AND created_at > now() - ($2 || ' days')::interval ORDER BY created_at DESC LIMIT 300", [q.params[0], String(days)]);
    const top = await db.q("SELECT id, type, full_name, revision_count, last_modified_by, last_modified_at FROM component WHERE org_id = $1 AND deleted_at IS NULL ORDER BY revision_count DESC, last_modified_at DESC NULLS LAST LIMIT 15", [q.params[0]]);
    const people = await db.q(
      `SELECT COALESCE(r.modified_by, 'unknown') AS who, count(*)::int AS n FROM component_revision r JOIN component c ON c.id = r.component_id
       WHERE c.org_id = $1 AND r.source <> 'baseline' AND COALESCE(r.modified_at, r.recorded_at) > now() - ($2 || ' days')::interval GROUP BY 1 ORDER BY n DESC LIMIT 10`,
      [q.params[0], String(days)],
    );
    const tickets = await db.q(
      `SELECT tc.ticket_key, count(*)::int AS components, max(t.title) AS title, max(t.status) AS status FROM ticket_component tc LEFT JOIN ticket t ON t.key = tc.ticket_key
       WHERE tc.org_id = $1 GROUP BY tc.ticket_key ORDER BY tc.ticket_key DESC LIMIT 50`,
      [q.params[0]],
    );
    return { changes, audit, top, people, tickets };
  });

  // ---------- search ----------
  r.add('GET', '/api/orgs/:org/search', async (q) => {
    await need(ctx, q.user, q.params[0], 'view');
    const term = (q.url.searchParams.get('q') ?? '').slice(0, 80);
    if (term.length < 2) return { results: [] };
    return {
      results: await db.q(
        `SELECT id, type, full_name, label FROM component WHERE org_id = $1 AND deleted_at IS NULL AND (full_name ILIKE '%' || $2 || '%' OR label ILIKE '%' || $2 || '%')
         ORDER BY (lower(full_name) = lower($2)) DESC, length(full_name) LIMIT 20`,
        [q.params[0], term],
      ),
    };
  });

  // ---------- drift ----------
  r.add('GET', '/api/drift', async (q) => {
    const a = q.url.searchParams.get('a') ?? '';
    const b = q.url.searchParams.get('b') ?? '';
    await need(ctx, q.user, a, 'view');
    await need(ctx, q.user, b, 'view');
    const rows = await db.q(
      `SELECT COALESCE(x.type, y.type) AS type, COALESCE(x.full_name, y.full_name) AS full_name, x.id AS a_id, y.id AS b_id,
         x.last_modified_by AS a_by, x.last_modified_at AS a_at, y.last_modified_by AS b_by, y.last_modified_at AS b_at,
         CASE WHEN x.id IS NULL THEN 'only_b' WHEN y.id IS NULL THEN 'only_a' ELSE 'different' END AS state
       FROM (SELECT * FROM component WHERE org_id = $1 AND deleted_at IS NULL) x
       FULL OUTER JOIN (SELECT * FROM component WHERE org_id = $2 AND deleted_at IS NULL) y ON x.type = y.type AND x.full_name = y.full_name
       WHERE x.id IS NULL OR y.id IS NULL OR x.content_hash <> y.content_hash
       ORDER BY 1, 2 LIMIT 3000`,
      [a, b],
    );
    const same = await db.one<{ n: number }>('SELECT count(*)::int AS n FROM component x JOIN component y ON x.type = y.type AND x.full_name = y.full_name AND x.content_hash = y.content_hash WHERE x.org_id = $1 AND y.org_id = $2 AND x.deleted_at IS NULL AND y.deleted_at IS NULL', [a, b]);
    return { rows, same: same?.n ?? 0 };
  });
  r.add('GET', '/api/drift/diff', async (q) => {
    const a = q.url.searchParams.get('a') ?? '';
    const b = q.url.searchParams.get('b') ?? '';
    const type = q.url.searchParams.get('type') ?? '';
    const name = q.url.searchParams.get('name') ?? '';
    await need(ctx, q.user, a, 'view');
    await need(ctx, q.user, b, 'view');
    const get = async (org: string) => {
      const c = await db.one('SELECT content_hash FROM component WHERE org_id = $1 AND type = $2 AND full_name = $3 AND deleted_at IS NULL', [org, type, name]);
      return c ? ((await getBlob(db, c.content_hash)) ?? '') : '';
    };
    const rows = diffLines(await get(a), await get(b));
    return { diff: hunks(rows, 4), stats: diffStats(rows) };
  });
}
