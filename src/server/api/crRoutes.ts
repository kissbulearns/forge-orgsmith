import { levelAtLeast, levelFor, visibleProductions } from '../auth';
import type { Ctx } from '../context';
import { getBlob } from '../db';
import { createChangeSet, decide, getChangeSet, requestApproval, requestDeploy, requestValidation } from '../cr/changeset';
import { applyOps, describeOp, type ChangeOp } from '../cr/ops';
import { cancelJob, enqueue, getJob } from '../jobs';
import { diffLines, diffStats, hunks } from '../metadata/diff';
import { STATUSES, ticketStore } from '../tickets/adapter';
import { HttpError } from '../util/misc';
import { need, Router } from './http';

/** Change requests (tickets), analyses, change sets, approvals and jobs. */
export function crRoutes(r: Router, ctx: Ctx): void {
  const db = ctx.db;

  const ticketFor = async (q: { user: any }, key: string, level: 'view' | 'change') => {
    const store = await ticketStore(ctx);
    const t = await store.get(key);
    if (!t) throw new HttpError(404, `No change request ${key}.`);
    await need(ctx, q.user, t.production_org_id.trim(), level);
    return { store, t };
  };

  r.add('GET', '/api/tickets', async (q) => {
    const vis = await visibleProductions(ctx, q.user);
    const s = q.url.searchParams;
    let prods = vis ? [...vis.keys()] : undefined;
    const org = s.get('org');
    if (org) {
      await need(ctx, q.user, org, 'view');
      const o = await db.one('SELECT COALESCE(production_org_id, org_id) AS p FROM org WHERE org_id = $1', [org]);
      prods = [o.p.trim()];
    }
    const store = await ticketStore(ctx);
    const tickets = await store.list({ productionOrgIds: prods, status: s.get('status') || undefined, q: s.get('q') || undefined });
    const names = new Map((await db.q('SELECT org_id, name FROM org')).map((o) => [o.org_id.trim(), o.name]));
    return { tickets: tickets.map((t) => ({ ...t, production_name: names.get(t.production_org_id.trim()), sandbox_name: t.sandbox_org_id ? names.get(t.sandbox_org_id.trim()) : null })), statuses: STATUSES, tracker: store.kind };
  });

  r.add('POST', '/api/tickets', async (q) => {
    const b = q.body ?? {};
    const prod = String(b.productionOrgId ?? '');
    await need(ctx, q.user, prod, 'change');
    const p = await db.one("SELECT kind FROM org WHERE org_id = $1", [prod]);
    if (p?.kind !== 'production') throw new HttpError(400, 'Pick the production org the change is for.');
    if (b.sandboxOrgId) {
      const s = await db.one('SELECT production_org_id, kind FROM org WHERE org_id = $1', [b.sandboxOrgId]);
      if (!s || s.kind !== 'sandbox' || s.production_org_id.trim() !== prod) throw new HttpError(400, 'The sandbox does not belong to that production org.');
    }
    const store = await ticketStore(ctx);
    return store.create({ title: String(b.title ?? ''), description: String(b.description ?? ''), type: String(b.type ?? 'Change'), priority: String(b.priority ?? 'Medium'), productionOrgId: prod, sandboxOrgId: b.sandboxOrgId || null, reporter: q.user.username });
  });

  r.add('GET', '/api/tickets/:key', async (q) => {
    const { store, t } = await ticketFor(q, q.params[0], 'view');
    const comments = await store.comments(t.key);
    const analyses = await db.q('SELECT id, version, status, model, created_by, created_at, job_id FROM cr_analysis WHERE ticket_id = $1 ORDER BY version DESC', [t.id]);
    const changeSets = await db.q('SELECT id, title, status, org_id, created_by, created_at, updated_at FROM change_set WHERE ticket_id = $1 ORDER BY id DESC', [t.id]);
    const components = await db.q('SELECT tc.org_id, tc.type, tc.full_name, tc.relation, c.id AS component_id FROM ticket_component tc LEFT JOIN component c ON c.org_id = tc.org_id AND c.type = tc.type AND c.full_name = tc.full_name WHERE tc.ticket_key = $1', [t.key]);
    const sandboxes = await db.q("SELECT org_id, name, sandbox_name, status, write_enabled, last_refresh_at FROM org WHERE production_org_id = $1 AND status <> 'removed' ORDER BY sandbox_name", [t.production_org_id]);
    const jobs = await db.q("SELECT id, kind, status, progress, message, error FROM job WHERE kind = 'cr_analysis' AND payload->>'ticketKey' = $1 ORDER BY id DESC LIMIT 3", [t.key]);
    const level = await levelFor(ctx, q.user, t.production_org_id.trim());
    return { ticket: t, comments, analyses, changeSets, components, sandboxes, jobs, level, statuses: STATUSES };
  });

  r.add('PATCH', '/api/tickets/:key', async (q) => {
    const { store, t } = await ticketFor(q, q.params[0], 'change');
    const b = q.body ?? {};
    if (b.sandbox_org_id) {
      const s = await db.one('SELECT production_org_id, kind FROM org WHERE org_id = $1', [b.sandbox_org_id]);
      if (!s || s.kind !== 'sandbox' || s.production_org_id.trim() !== t.production_org_id.trim()) throw new HttpError(400, 'The sandbox does not belong to the change request’s production org.');
    }
    return store.update(t.key, { title: b.title, description: b.description, priority: b.priority, assignee: b.assignee, sandbox_org_id: b.sandbox_org_id, status: b.status }, q.user.username);
  });

  r.add('POST', '/api/tickets/:key/comments', async (q) => {
    const { store, t } = await ticketFor(q, q.params[0], 'view');
    const body = String(q.body?.body ?? '').trim();
    if (!body) throw new HttpError(400, 'Write a comment.');
    await store.comment(t.key, q.user.username, body);
    return { ok: true };
  });

  r.add('POST', '/api/tickets/:key/analyse', async (q) => {
    const { t } = await ticketFor(q, q.params[0], 'change');
    if (!t.sandbox_org_id) throw new HttpError(400, 'Pick the sandbox to investigate first.');
    return enqueue(ctx, 'cr_analysis', t.sandbox_org_id, { ticketKey: t.key }, q.user.username);
  });

  r.add('GET', '/api/analyses/:id', async (q) => {
    const a = await db.one('SELECT a.*, t.key AS ticket_key, t.production_org_id FROM cr_analysis a JOIN ticket t ON t.id = a.ticket_id WHERE a.id = $1', [q.params[0]]);
    if (!a) throw new HttpError(404, 'No such analysis.');
    await need(ctx, q.user, a.production_org_id.trim(), 'view');
    return a;
  });

  // ---------- change sets ----------
  r.add('POST', '/api/change-sets/preview', async (q) => {
    const orgId = String(q.body?.orgId ?? '');
    await need(ctx, q.user, orgId, 'change');
    const ops = q.body?.ops as ChangeOp[];
    if (!Array.isArray(ops)) throw new HttpError(400, 'ops must be a list.');
    try {
      const { files, notes } = await applyOps(ctx, orgId, ops);
      return { ok: true, notes, described: ops.map(describeOp), files: files.map((f) => ({ type: f.type, fullName: f.fullName, isNew: f.before === null, diff: hunks(diffLines(f.before ?? '', f.after), 3), stats: diffStats(diffLines(f.before ?? '', f.after)) })) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  r.add('POST', '/api/change-sets', async (q) => {
    const b = q.body ?? {};
    let ops = b.ops as ChangeOp[];
    let title = String(b.title ?? '');
    let ticketKey: string | undefined = b.ticketKey || undefined;
    let orgId = String(b.orgId ?? '');
    if (b.analysisId) {
      const a = await db.one('SELECT a.id, a.body, a.status, t.key, t.title, t.sandbox_org_id, t.production_org_id FROM cr_analysis a JOIN ticket t ON t.id = a.ticket_id WHERE a.id = $1', [b.analysisId]);
      if (!a || a.status !== 'ready') throw new HttpError(400, 'That analysis is not ready.');
      ops = a.body.proposed_changes;
      title = title || a.title;
      ticketKey = a.key;
      orgId = orgId || a.sandbox_org_id;
    }
    if (b.reviewId) {
      const rv = await db.one('SELECT r.result, c.type, c.full_name, c.org_id FROM model_review r JOIN component c ON c.id = r.component_id WHERE r.id = $1', [b.reviewId]);
      if (!rv?.result?.rewrite?.content) throw new HttpError(400, 'That review has no proposed rewrite.');
      await need(ctx, q.user, rv.org_id, 'view');
      if (rv.type !== 'ApexClass') throw new HttpError(400, 'Only Apex class rewrites can become a change set.');
      ops = [{ op: 'updateApexClass', name: rv.full_name, body: rv.result.rewrite.content }];
      title = title || `Apply the reviewed rewrite of ${rv.full_name}`;
      // A review of a production class is applied to one of its sandboxes, chosen in the request.
      orgId = orgId || rv.org_id;
    }
    const id = await createChangeSet(ctx, q.user, { orgId, title: title || 'Change set', ops, ticketKey, analysisId: b.analysisId });
    if (b.analysisId) await db.q("UPDATE cr_analysis SET status = 'accepted' WHERE id = $1", [b.analysisId]);
    return { id };
  });

  r.add('GET', '/api/change-sets', async (q) => {
    const vis = await visibleProductions(ctx, q.user);
    const s = q.url.searchParams;
    return {
      changeSets: await db.q(
        `SELECT cs.id, cs.title, cs.status, cs.org_id, o.name AS org_name, cs.created_by, cs.created_at, cs.updated_at, t.key AS ticket_key, jsonb_array_length(cs.files) AS files
         FROM change_set cs JOIN org o ON o.org_id = cs.org_id LEFT JOIN ticket t ON t.id = cs.ticket_id
         WHERE ($1::text[] IS NULL OR o.production_org_id = ANY($1)) AND ($2::text IS NULL OR cs.status = $2) AND ($3::text IS NULL OR cs.org_id = $3)
         ORDER BY cs.id DESC LIMIT 300`,
        [vis ? [...vis.keys()] : null, s.get('status') || null, s.get('org') || null],
      ),
    };
  });

  r.add('GET', '/api/change-sets/:id', async (q) => {
    const cs = await getChangeSet(ctx, Number(q.params[0]));
    if (!cs) throw new HttpError(404, 'No such change set.');
    const level = await need(ctx, q.user, cs.org_id, 'view');
    const files = cs.files.map((f: any) => {
      const rows = diffLines(f.before ?? '', f.after);
      return { type: f.type, fullName: f.fullName, isNew: f.before === null, diff: hunks(rows, 3), stats: diffStats(rows) };
    });
    const jobs = await db.q("SELECT id, kind, status, progress, message, error, created_at FROM job WHERE kind IN ('validate_change', 'deploy_change') AND (payload->>'changeSetId')::int = $1 ORDER BY id DESC LIMIT 6", [cs.id]);
    const { files: _f, ...rest } = cs;
    return { changeSet: { ...rest, described: (cs.ops ?? []).map(describeOp) }, files, jobs, level, selfApproval: ctx.cfg.approvals.allowSelfApproval, me: q.user.username };
  });

  r.add('POST', '/api/change-sets/:id/validate', async (q) => requestValidation(ctx, q.user, Number(q.params[0])));
  r.add('POST', '/api/change-sets/:id/request-approval', async (q) => {
    await requestApproval(ctx, q.user, Number(q.params[0]));
    return { ok: true };
  });
  r.add('POST', '/api/change-sets/:id/decision', async (q) => {
    const d = q.body?.decision === 'approved' ? 'approved' : q.body?.decision === 'rejected' ? 'rejected' : undefined;
    if (!d) throw new HttpError(400, 'decision must be approved or rejected.');
    await decide(ctx, q.user, Number(q.params[0]), d, String(q.body?.packageHash ?? ''), String(q.body?.comment ?? ''));
    return { ok: true };
  });
  r.add('POST', '/api/change-sets/:id/deploy', async (q) => requestDeploy(ctx, q.user, Number(q.params[0])));
  r.add('POST', '/api/change-sets/:id/discard', async (q) => {
    const cs = await getChangeSet(ctx, Number(q.params[0]));
    if (!cs) throw new HttpError(404, 'No such change set.');
    await need(ctx, q.user, cs.org_id, 'change');
    if (['deploying', 'deployed', 'validating'].includes(cs.status)) throw new HttpError(409, `A change set that is "${cs.status}" cannot be discarded.`);
    await db.q("UPDATE change_set SET status = 'discarded', updated_at = now() WHERE id = $1", [cs.id]);
    return { ok: true };
  });

  r.add('GET', '/api/approvals', async (q) => {
    const vis = await visibleProductions(ctx, q.user);
    const rows = await db.q(
      `SELECT cs.id, cs.title, cs.status, cs.org_id, o.name AS org_name, o.production_org_id, cs.created_by, cs.updated_at, t.key AS ticket_key, jsonb_array_length(cs.files) AS files
       FROM change_set cs JOIN org o ON o.org_id = cs.org_id LEFT JOIN ticket t ON t.id = cs.ticket_id
       WHERE cs.status IN ('awaiting_approval', 'approved', 'validated', 'deploying') AND ($1::text[] IS NULL OR o.production_org_id = ANY($1)) ORDER BY cs.updated_at DESC LIMIT 200`,
      [vis ? [...vis.keys()] : null],
    );
    const out = [];
    for (const r0 of rows) out.push({ ...r0, canApprove: levelAtLeast(await levelFor(ctx, q.user, r0.org_id), 'approve') && (ctx.cfg.approvals.allowSelfApproval || r0.created_by !== q.user.username) });
    return { changeSets: out };
  });

  // ---------- jobs ----------
  r.add('GET', '/api/jobs/:id', async (q) => {
    const j = await getJob(ctx, Number(q.params[0]));
    if (!j) throw new HttpError(404, 'No such job.');
    if (j.org_id) await need(ctx, q.user, j.org_id, 'view');
    else if (!q.user.is_admin && j.created_by !== q.user.username) throw new HttpError(404, 'No such job.');
    const { payload: _p, ...rest } = j;
    return rest;
  });
  r.add('POST', '/api/jobs/:id/cancel', async (q) => {
    const j = await getJob(ctx, Number(q.params[0]));
    if (!j) throw new HttpError(404, 'No such job.');
    if (j.org_id) await need(ctx, q.user, j.org_id, 'change');
    else if (!q.user.is_admin) throw new HttpError(403, 'Administrators only.');
    await cancelJob(ctx, j.id);
    return { ok: true };
  });
  r.add('GET', '/api/jobs', async (q) => {
    const vis = await visibleProductions(ctx, q.user);
    return {
      jobs: await db.q(
        `SELECT j.id, j.kind, j.org_id, o.name AS org_name, j.status, j.progress, j.message, j.error, j.created_by, j.created_at, j.started_at, j.finished_at
         FROM job j LEFT JOIN org o ON o.org_id = j.org_id
         WHERE ($1::text[] IS NULL OR COALESCE(o.production_org_id, o.org_id) = ANY($1) OR (j.org_id IS NULL AND j.created_by = $2)) ORDER BY j.id DESC LIMIT 100`,
        [vis ? [...vis.keys()] : null, q.user.username],
      ),
    };
  });

  // Content of a file at a revision, for the analysis evidence links.
  r.add('GET', '/api/blob-of/:component', async (q) => {
    const c = await db.one('SELECT org_id, content_hash FROM component WHERE id = $1', [q.params[0]]);
    if (!c) throw new HttpError(404, 'No such component.');
    await need(ctx, q.user, c.org_id, 'view');
    return { content: (await getBlob(db, c.content_hash)) ?? '' };
  });
}
