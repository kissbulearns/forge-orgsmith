import { audit } from './audit';
import type { Ctx } from './context';
import { runAnalysis } from './cr/agent';
import { runDeployment, runValidation } from './cr/changeset';
import { getSetting, setSetting } from './db';
import { runReview } from './findings/review';
import { type Handler, type JobKind, Worker } from './jobs';
import { refreshOrg } from './metadata/refresh';
import { openRead } from './orgs/credentials';
import { syncRegistry } from './orgs/registry';
import { verifySandbox } from './orgs/verify';
import { forgetSession } from './sf/connection';
import { normalizeOrgId } from './sf/ids';
import { log } from './util/misc';

/**
 * The worker: the only process that reads Salesforce credentials, talks to Salesforce and to the model.
 * It runs the job queue and the nightly refresh.
 */

export const HANDLERS: Partial<Record<JobKind, Handler>> = {
  async sync_registry(ctx, job, api) {
    await api.progress(20, 'Reading the production and sandbox tables');
    const r = await syncRegistry(ctx);
    await setSetting(ctx.db, 'last_registry_sync', { at: new Date().toISOString(), by: job.created_by, ...r });
    await audit(ctx.db, job.created_by, 'registry.synced', null, r);
    return r;
  },
  async verify_sandbox(ctx, job, api) {
    return verifySandbox(ctx, job.org_id!, job.created_by, api.progress);
  },
  async refresh_metadata(ctx, job, api) {
    return refreshOrg(ctx, job.org_id!, { full: !!job.payload.full, by: job.created_by, jobId: job.id }, api);
  },
  model_review: runReview,
  cr_analysis: runAnalysis,
  validate_change: runValidation,
  deploy_change: runDeployment,
  async test_connection(ctx, job, api) {
    await api.progress(30, 'Signing in');
    forgetSession(job.org_id!);
    const conn = await openRead(ctx, job.org_id!);
    const mode = await conn.signIn();
    const who = await conn.identity();
    const org = await ctx.db.one('SELECT kind FROM org WHERE org_id = $1', [job.org_id]);
    const matches = normalizeOrgId(who.Id) === job.org_id && (org?.kind === 'sandbox') === who.IsSandbox;
    await ctx.db.q('UPDATE org SET connection_mode = $2, instance_url = NULL WHERE org_id = $1', [job.org_id, mode]);
    await audit(ctx.db, job.created_by, 'org.connection_tested', job.org_id, { mode, matches });
    return { mode, organization: who.Name, isSandbox: who.IsSandbox, orgId: who.Id, matchesRegistry: matches };
  },
};

export async function startWorker(ctx: Ctx, slots = 3): Promise<Worker> {
  const w = new Worker(ctx, HANDLERS, slots);
  await w.start();
  const hour = ctx.cfg.salesforce.nightlyRefreshHour;
  if (hour !== null && hour >= 0 && hour <= 23) {
    const tick = async () => {
      try {
        const now = new Date();
        if (now.getHours() !== hour) return;
        const today = now.toISOString().slice(0, 10);
        if ((await getSetting(ctx.db, 'nightly_last', '')) === today) return;
        await setSetting(ctx.db, 'nightly_last', today);
        const orgs = await ctx.db.q("SELECT org_id FROM org WHERE status IN ('active', 'verified', 'confirmed_by_admin', 'unconfirmed') ORDER BY kind DESC, org_id");
        // Spread the refreshes over the hour so Salesforce and the database see a steady load.
        let i = 0;
        for (const o of orgs) {
          await ctx.db.q("INSERT INTO job(kind, org_id, payload, created_by, run_after) VALUES ('refresh_metadata', $1, '{}', 'nightly', now() + ($2 || ' seconds')::interval)", [o.org_id, String(Math.floor((i++ * 3300) / Math.max(1, orgs.length)))]);
        }
        log('info', `Nightly refresh queued for ${orgs.length} orgs.`);
      } catch (e) {
        log('warn', `Nightly scheduler: ${(e as Error).message}`);
      }
    };
    setInterval(() => void tick(), 5 * 60_000).unref();
  }
  return w;
}
