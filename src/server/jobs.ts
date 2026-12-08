import * as os from 'node:os';
import type { Ctx } from './context';
import { log, sleep } from './util/misc';
import { redact } from './util/redact';

/**
 * Durable job queue in PostgreSQL (FOR UPDATE SKIP LOCKED). The web process only enqueues; the worker
 * claims and runs. At most one job runs per org at a time, so a refresh never races a deployment.
 *
 * NOTE FOR CODING AGENTS: to add a job kind, add it to JobKind, write a handler in worker.ts and register
 * it in HANDLERS. Handlers must be idempotent: a job interrupted by a restart is run again.
 */

export type JobKind = 'sync_registry' | 'verify_sandbox' | 'refresh_metadata' | 'model_review' | 'cr_analysis' | 'validate_change' | 'deploy_change' | 'test_connection';

export interface Job {
  id: number;
  kind: JobKind;
  org_id: string | null;
  payload: any;
  status: string;
  progress: number;
  message: string | null;
  result: any;
  error: string | null;
  created_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  attempts: number;
}

export async function enqueue(ctx: Ctx, kind: JobKind, orgId: string | null, payload: Record<string, unknown>, by: string, dedupe = true): Promise<Job> {
  if (dedupe) {
    const same = await ctx.db.one<Job>("SELECT * FROM job WHERE kind = $1 AND org_id IS NOT DISTINCT FROM $2 AND status IN ('queued', 'running') AND payload = $3 ORDER BY id LIMIT 1", [kind, orgId, JSON.stringify(payload)]);
    if (same) return same;
  }
  const j = await ctx.db.one<Job>('INSERT INTO job(kind, org_id, payload, created_by) VALUES ($1, $2, $3, $4) RETURNING *', [kind, orgId, JSON.stringify(payload), by]);
  await ctx.db.q("SELECT pg_notify('orgsmith_job', $1)", [String(j!.id)]);
  return j!;
}

export async function getJob(ctx: Ctx, id: number): Promise<Job | undefined> {
  return ctx.db.one<Job>('SELECT * FROM job WHERE id = $1', [id]);
}

export async function cancelJob(ctx: Ctx, id: number): Promise<void> {
  await ctx.db.q("UPDATE job SET status = 'cancelled', finished_at = now(), message = 'Cancelled' WHERE id = $1 AND status = 'queued'", [id]);
  // A running job sees the flag at its next progress report.
  await ctx.db.q("UPDATE job SET payload = payload || '{\"cancel\": true}' WHERE id = $1 AND status = 'running'", [id]);
}

export class Cancelled extends Error {
  constructor() {
    super('Cancelled by a user.');
  }
}

export interface JobApi {
  progress(pct: number, message: string): Promise<void>;
}

export type Handler = (ctx: Ctx, job: Job, api: JobApi) => Promise<unknown>;

export class Worker {
  private running = 0;
  private stopped = false;
  private readonly id = `${os.hostname()}:${process.pid}`;

  constructor(
    private readonly ctx: Ctx,
    private readonly handlers: Partial<Record<JobKind, Handler>>,
    private readonly slots = 3,
  ) {}

  async start(): Promise<void> {
    await this.recover();
    log('info', `Worker ${this.id} started with ${this.slots} slots.`);
    void this.loop();
    // Recover jobs whose worker died (no heartbeat for ten minutes).
    setInterval(() => void this.recover().catch(() => undefined), 60_000).unref();
  }

  stop(): void {
    this.stopped = true;
  }

  private async recover(): Promise<void> {
    await this.ctx.db.q("UPDATE job SET status = 'queued', message = 'Restarted after an interruption' WHERE status = 'running' AND heartbeat_at < now() - interval '10 minutes' AND attempts < 3");
    await this.ctx.db.q("UPDATE job SET status = 'failed', finished_at = now(), error = 'Interrupted three times' WHERE status = 'running' AND heartbeat_at < now() - interval '10 minutes' AND attempts >= 3");
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        if (this.running < this.slots) {
          const job = await this.claim();
          if (job) {
            this.running++;
            void this.run(job).finally(() => this.running--);
            continue;
          }
        }
      } catch (e) {
        log('error', `Job queue: ${(e as Error).message}`);
      }
      await sleep(1000);
    }
  }

  private async claim(): Promise<Job | undefined> {
    return this.ctx.db.one<Job>(
      `UPDATE job SET status = 'running', started_at = now(), heartbeat_at = now(), attempts = attempts + 1
       WHERE id = (
         SELECT j.id FROM job j WHERE j.status = 'queued' AND j.run_after <= now()
           AND (j.org_id IS NULL OR NOT EXISTS (SELECT 1 FROM job r WHERE r.status = 'running' AND r.org_id = j.org_id))
         ORDER BY j.id FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING *`,
    );
  }

  private async run(job: Job): Promise<void> {
    const handler = this.handlers[job.kind];
    const ctx = this.ctx;
    const api: JobApi = {
      async progress(pct, message) {
        const r = await ctx.db.one<{ cancel: boolean }>("UPDATE job SET progress = $2, message = $3, heartbeat_at = now() WHERE id = $1 RETURNING (payload->>'cancel')::boolean AS cancel", [job.id, Math.max(0, Math.min(100, Math.round(pct))), message.slice(0, 300)]);
        if (r?.cancel) throw new Cancelled();
      },
    };
    const t0 = Date.now();
    try {
      if (!handler) throw new Error(`No handler for job kind ${job.kind}.`);
      const result = await handler(ctx, job, api);
      await ctx.db.q("UPDATE job SET status = 'done', progress = 100, finished_at = now(), result = $2, message = COALESCE(message, 'Done') WHERE id = $1", [job.id, JSON.stringify(result ?? null)]);
      log('info', `Job ${job.id} ${job.kind} done in ${Math.round((Date.now() - t0) / 1000)}s`);
    } catch (e) {
      const cancelled = e instanceof Cancelled;
      const msg = redact((e as Error).message ?? String(e)).slice(0, 2000);
      await ctx.db.q('UPDATE job SET status = $2, finished_at = now(), error = $3 WHERE id = $1', [job.id, cancelled ? 'cancelled' : 'failed', msg]);
      log(cancelled ? 'info' : 'warn', `Job ${job.id} ${job.kind} ${cancelled ? 'cancelled' : 'failed'}: ${msg}`);
    }
  }
}
