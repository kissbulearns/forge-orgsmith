import { audit } from '../audit';
import { levelAtLeast, levelFor, type User } from '../auth';
import type { Ctx } from '../context';
import { enqueue, type Job, type JobApi } from '../jobs';
import { refreshOrg } from '../metadata/refresh';
import { pipeline, type ChangeSetRow } from '../pipeline/adapter';
import { ticketStore } from '../tickets/adapter';
import { HttpError } from '../util/misc';
import { applyOps, ChangeOp, describeOp, packageHash } from './ops';

/**
 * Change sets: draft -> validating -> validated | validation_failed -> awaiting_approval -> approved | rejected
 *                    -> deploying -> deployed | deploy_failed
 *
 * Rules (spec §17):
 *  - only for sandboxes that are verified (the write gateway checks again at run time);
 *  - an approval is bound to package_hash (the operations and exact before/after files); any change to the
 *    change set clears it;
 *  - the approver must hold "approve" on the org and, unless approvals.allowSelfApproval, must not be the
 *    person who built the change set;
 *  - deploy needs a successful validation of the same package_hash and a matching approval.
 */

export async function createChangeSet(ctx: Ctx, user: User, input: { orgId: string; title: string; ops: ChangeOp[]; ticketKey?: string; analysisId?: number }): Promise<number> {
  const org = await ctx.db.one<{ kind: string; status: string; production_org_id: string }>('SELECT kind, status, production_org_id FROM org WHERE org_id = $1', [input.orgId]);
  if (!org) throw new HttpError(404, 'No such org.');
  if (org.kind !== 'sandbox') throw new HttpError(400, 'Change sets target sandboxes only. Production is read-only in Orgsmith.');
  if (!levelAtLeast(await levelFor(ctx, user, input.orgId), 'change')) throw new HttpError(403, 'You need "change" access to this org.');
  if (!Array.isArray(input.ops) || !input.ops.length || input.ops.length > 50) throw new HttpError(400, 'A change set needs 1 to 50 changes.');
  const { files, notes } = await applyOps(ctx, input.orgId, input.ops);
  if (!files.length) throw new HttpError(400, 'These changes produce no difference from the sandbox as stored.');
  let ticketId: number | null = null;
  if (input.ticketKey) {
    const t = await ctx.db.one<{ id: number; production_org_id: string }>('SELECT id, production_org_id FROM ticket WHERE key = $1', [input.ticketKey]);
    if (!t) throw new HttpError(404, `No change request ${input.ticketKey}.`);
    if (t.production_org_id.trim() !== org.production_org_id.trim()) throw new HttpError(400, 'That sandbox does not belong to the change request’s production org.');
    ticketId = t.id;
  }
  const hash = packageHash(input.ops, files);
  const row = await ctx.db.one<{ id: number }>(
    'INSERT INTO change_set(ticket_id, analysis_id, org_id, title, status, ops, files, package_hash, created_by, validation) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id',
    [ticketId, input.analysisId ?? null, input.orgId, input.title.slice(0, 200), 'draft', JSON.stringify(input.ops), JSON.stringify(files), hash, user.username, JSON.stringify({ notes })],
  );
  await audit(ctx.db, user.username, 'change_set.created', String(row!.id), { org: input.orgId, ticket: input.ticketKey, ops: input.ops.map(describeOp), package: hash });
  if (input.ticketKey) {
    const store = await ticketStore(ctx);
    await store.update(input.ticketKey, { status: 'In progress', sandbox_org_id: input.orgId }, user.username).catch(() => undefined);
    for (const f of files) await store.link(input.ticketKey, input.orgId, f.type, f.fullName, 'changes');
  }
  return row!.id;
}

export async function getChangeSet(ctx: Ctx, id: number): Promise<(ChangeSetRow & Record<string, any>) | undefined> {
  return ctx.db.one(
    `SELECT cs.*, t.key AS ticket_key, o.production_org_id, o.name AS org_name,
       (SELECT json_agg(a ORDER BY a.id) FROM approval a WHERE a.change_set_id = cs.id) AS approvals
     FROM change_set cs JOIN org o ON o.org_id = cs.org_id LEFT JOIN ticket t ON t.id = cs.ticket_id WHERE cs.id = $1`,
    [id],
  );
}

async function setStatus(ctx: Ctx, id: number, status: string, extra: Record<string, unknown> = {}): Promise<void> {
  const sets = ['status = $2', 'updated_at = now()'];
  const vals: unknown[] = [id, status];
  for (const [k, v] of Object.entries(extra)) {
    vals.push(JSON.stringify(v));
    sets.push(`${k} = $${vals.length}`);
  }
  await ctx.db.q(`UPDATE change_set SET ${sets.join(', ')} WHERE id = $1`, vals);
}

export async function requestValidation(ctx: Ctx, user: User, id: number): Promise<Job> {
  const cs = await getChangeSet(ctx, id);
  if (!cs) throw new HttpError(404, 'No such change set.');
  if (!levelAtLeast(await levelFor(ctx, user, cs.org_id), 'change')) throw new HttpError(403, 'You need "change" access to this org.');
  if (!['draft', 'validated', 'validation_failed', 'rejected', 'deploy_failed'].includes(cs.status)) throw new HttpError(409, `A change set that is "${cs.status}" cannot be validated now.`);
  await setStatus(ctx, id, 'validating');
  return enqueue(ctx, 'validate_change', cs.org_id, { changeSetId: id }, user.username, false);
}

export async function requestApproval(ctx: Ctx, user: User, id: number): Promise<void> {
  const cs = await getChangeSet(ctx, id);
  if (!cs) throw new HttpError(404, 'No such change set.');
  if (!levelAtLeast(await levelFor(ctx, user, cs.org_id), 'change')) throw new HttpError(403, 'You need "change" access to this org.');
  if (cs.status !== 'validated') throw new HttpError(409, 'Validate the change set successfully before asking for approval.');
  await setStatus(ctx, id, 'awaiting_approval');
  await audit(ctx.db, user.username, 'change_set.approval_requested', String(id), { package: cs.package_hash });
  if (cs.ticket_key) await (await ticketStore(ctx)).update(cs.ticket_key, { status: 'Awaiting approval' }, user.username).catch(() => undefined);
}

export async function decide(ctx: Ctx, user: User, id: number, decision: 'approved' | 'rejected', packageHashSeen: string, comment: string): Promise<void> {
  const cs = await getChangeSet(ctx, id);
  if (!cs) throw new HttpError(404, 'No such change set.');
  if (!levelAtLeast(await levelFor(ctx, user, cs.org_id), 'approve')) throw new HttpError(403, 'You need "approve" access to this org.');
  if (cs.status !== 'awaiting_approval') throw new HttpError(409, 'This change set is not waiting for approval.');
  if (packageHashSeen !== cs.package_hash) throw new HttpError(409, 'The change set changed after you opened it. Reload and review it again.');
  if (!ctx.cfg.approvals.allowSelfApproval && user.username.toLowerCase() === String(cs.created_by).toLowerCase()) throw new HttpError(403, 'Two-person rule: someone other than the author must approve this change set.');
  if (decision === 'rejected' && (!comment || comment.trim().length < 5)) throw new HttpError(400, 'Say why you reject it (at least 5 characters).');
  await ctx.db.q('INSERT INTO approval(change_set_id, package_hash, decision, decided_by, comment) VALUES ($1, $2, $3, $4, $5)', [id, cs.package_hash, decision, user.username, comment?.slice(0, 2000) ?? null]);
  await setStatus(ctx, id, decision);
  await audit(ctx.db, user.username, `change_set.${decision}`, String(id), { package: cs.package_hash, comment });
  if (cs.ticket_key) {
    const store = await ticketStore(ctx);
    await store.comment(cs.ticket_key, user.username, `Change set #${id} ${decision}${comment ? `: ${comment}` : ''}`);
    if (decision === 'rejected') await store.update(cs.ticket_key, { status: 'In progress' }, user.username).catch(() => undefined);
  }
}

export async function requestDeploy(ctx: Ctx, user: User, id: number): Promise<Job> {
  const cs = await getChangeSet(ctx, id);
  if (!cs) throw new HttpError(404, 'No such change set.');
  if (!levelAtLeast(await levelFor(ctx, user, cs.org_id), 'approve')) throw new HttpError(403, 'You need "approve" access to deploy.');
  if (cs.status !== 'approved') throw new HttpError(409, 'Only an approved change set can be deployed.');
  const ok = (cs.approvals ?? []).some((a: any) => a.decision === 'approved' && a.package_hash === cs.package_hash);
  if (!ok) throw new HttpError(409, 'The approval does not match the current change set.');
  if (cs.validation?.packageHash !== cs.package_hash || !cs.validation?.success) throw new HttpError(409, 'There is no successful validation of this exact change set.');
  await setStatus(ctx, id, 'deploying');
  return enqueue(ctx, 'deploy_change', cs.org_id, { changeSetId: id }, user.username, false);
}

// ---------- job handlers (worker) ----------

export async function runValidation(ctx: Ctx, job: Job, api: JobApi): Promise<unknown> {
  const cs = (await getChangeSet(ctx, job.payload.changeSetId))!;
  try {
    const r = await pipeline(ctx).validate(ctx, cs, job.created_by, api);
    const validation = { ...r, packageHash: cs.package_hash, at: new Date().toISOString(), by: job.created_by, notes: cs.validation?.notes ?? [] };
    await setStatus(ctx, cs.id, r.success ? 'validated' : 'validation_failed', { validation });
    await audit(ctx.db, job.created_by, 'change_set.validated', String(cs.id), { success: r.success, deployId: r.id, errors: r.numberComponentErrors });
    return { success: r.success, failures: r.failures.length, drift: r.drift.length };
  } catch (e) {
    await setStatus(ctx, cs.id, 'validation_failed', { validation: { success: false, errorMessage: (e as Error).message, packageHash: cs.package_hash, at: new Date().toISOString(), failures: [], drift: [] } });
    throw e;
  }
}

export async function runDeployment(ctx: Ctx, job: Job, api: JobApi): Promise<unknown> {
  const cs = (await getChangeSet(ctx, job.payload.changeSetId))!;
  const ok = (cs.approvals ?? []).some((a: any) => a.decision === 'approved' && a.package_hash === cs.package_hash);
  if (cs.status !== 'deploying' || !ok) throw new Error('The change set is not approved for deployment.');
  let r;
  try {
    r = await pipeline(ctx).deploy(ctx, cs, job.created_by, api);
  } catch (e) {
    await setStatus(ctx, cs.id, 'deploy_failed', { deployment: { success: false, errorMessage: (e as Error).message, at: new Date().toISOString() } });
    throw e;
  }
  const deployment = { ...r, at: new Date().toISOString(), by: job.created_by };
  await setStatus(ctx, cs.id, r.success ? 'deployed' : 'deploy_failed', { deployment });
  await audit(ctx.db, job.created_by, r.success ? 'change_set.deployed' : 'change_set.deploy_failed', String(cs.id), { org: cs.org_id, deployId: r.id, errors: r.numberComponentErrors });
  if (!r.success) return { success: false };

  await api.progress(80, 'Refreshing the changed components');
  await refreshOrg(ctx, cs.org_id, { by: job.created_by }, { progress: async (p, m) => api.progress(80 + p / 10, m) });
  for (const f of cs.files) {
    await ctx.db.q(
      `UPDATE component_revision SET source = 'orgsmith-deploy', change_set_id = $3, ticket_key = $4
       WHERE id = (SELECT r.id FROM component_revision r JOIN component c ON c.id = r.component_id WHERE c.org_id = $1 AND c.type = $2 AND c.full_name = $5 ORDER BY r.id DESC LIMIT 1)`,
      [cs.org_id, f.type, cs.id, cs.ticket_key, f.fullName],
    );
  }
  await api.progress(95, 'Writing the change to git');
  let published: Record<string, unknown> = {};
  try {
    published = await pipeline(ctx).publish(ctx, cs as any, job.created_by);
  } catch (e) {
    published = { error: (e as Error).message };
  }
  await setStatus(ctx, cs.id, 'deployed', { published });
  if (cs.ticket_key) {
    const store = await ticketStore(ctx);
    await store.update(cs.ticket_key, { status: 'Deployed to sandbox' }, job.created_by).catch(() => undefined);
    await store.comment(cs.ticket_key, 'orgsmith', `Change set #${cs.id} deployed to ${cs.org_name}. ${published.branch ? `Branch ${published.branch}${published.commit ? ` (commit ${published.commit})` : ''}.` : ''}`);
  }
  return { success: true, published };
}
