import { audit } from '../audit';
import type { Ctx } from '../context';

/**
 * Ticket port. Change requests live in Orgsmith's own ticket table today ("local"). When Jira is plugged
 * in, the same calls also create and update the Jira issue; the local row keeps the Orgsmith-only fields
 * (production org, sandbox) and the Jira key in external_key.
 *
 * NOTE FOR CODING AGENTS: docs/agents/JIRA.md explains how to finish and switch on the Jira Data Center
 * binding (jira.ts) and how to add Jira Cloud. Keep the TicketStore interface unchanged so the rest of
 * Orgsmith does not care which tracker is behind it.
 */

export const STATUSES = ['Open', 'In analysis', 'Analysis ready', 'In progress', 'Awaiting approval', 'Deployed to sandbox', 'Done', 'Rejected', 'Cancelled'] as const;
export type Status = (typeof STATUSES)[number];

export interface Ticket {
  id: number;
  key: string;
  title: string;
  description: string;
  type: string;
  status: Status;
  priority: string;
  reporter: string;
  assignee: string | null;
  production_org_id: string;
  sandbox_org_id: string | null;
  external_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewTicket {
  title: string;
  description: string;
  type?: string;
  priority?: string;
  productionOrgId: string;
  sandboxOrgId?: string | null;
  reporter: string;
}

/** What a remote tracker must do. Implemented by JiraDataCenter; a Cloud binding would be a second class. */
export interface RemoteTracker {
  readonly name: string;
  createIssue(t: Ticket): Promise<string>;
  addComment(key: string, body: string): Promise<void>;
  transition(key: string, status: Status): Promise<void>;
  status(): Promise<{ ok: boolean; detail: string }>;
}

export class TicketStore {
  constructor(
    private readonly ctx: Ctx,
    private readonly remote?: RemoteTracker,
  ) {}

  get kind(): string {
    return this.remote ? this.remote.name : 'local';
  }

  async create(n: NewTicket): Promise<Ticket> {
    const title = n.title.trim().slice(0, 250);
    if (title.length < 5) throw new Error('Give the change request a title of at least 5 characters.');
    const t = await this.ctx.db.tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727003)');
      const prefix = this.ctx.cfg.tickets.projectKey;
      const last = await c.query("SELECT max(substring(key from '[0-9]+$')::int) AS n FROM ticket WHERE key LIKE $1 || '-%'", [prefix]);
      const key = `${prefix}-${String((last.rows[0]?.n ?? 0) + 1).padStart(4, '0')}`;
      const r = await c.query(
        'INSERT INTO ticket(key, title, description, type, priority, reporter, production_org_id, sandbox_org_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
        [key, title, n.description.slice(0, 20000), n.type ?? 'Change', n.priority ?? 'Medium', n.reporter, n.productionOrgId, n.sandboxOrgId ?? null],
      );
      return r.rows[0] as Ticket;
    });
    if (this.remote) {
      try {
        const ext = await this.remote.createIssue(t);
        await this.ctx.db.q('UPDATE ticket SET external_key = $2 WHERE id = $1', [t.id, ext]);
        t.external_key = ext;
      } catch (e) {
        await this.comment(t.key, 'orgsmith', `Could not create the ${this.remote.name} issue: ${(e as Error).message}`, false);
      }
    }
    await audit(this.ctx.db, n.reporter, 'ticket.created', t.key, { title, production: n.productionOrgId });
    return t;
  }

  async get(key: string): Promise<Ticket | undefined> {
    return this.ctx.db.one<Ticket>('SELECT * FROM ticket WHERE key = $1', [key]);
  }

  async list(f: { productionOrgIds?: string[]; status?: string; q?: string; limit?: number }): Promise<Ticket[]> {
    return this.ctx.db.q<Ticket>(
      `SELECT * FROM ticket WHERE ($1::text[] IS NULL OR production_org_id = ANY($1)) AND ($2::text IS NULL OR status = $2)
         AND ($3::text IS NULL OR title ILIKE '%' || $3 || '%' OR key ILIKE $3 || '%' OR description ILIKE '%' || $3 || '%')
       ORDER BY id DESC LIMIT $4`,
      [f.productionOrgIds ?? null, f.status ?? null, f.q ?? null, Math.min(f.limit ?? 200, 1000)],
    );
  }

  async update(key: string, patch: Partial<Pick<Ticket, 'title' | 'description' | 'priority' | 'assignee' | 'sandbox_org_id' | 'status'>>, actor: string): Promise<Ticket> {
    const cur = await this.get(key);
    if (!cur) throw new Error(`No change request ${key}.`);
    if (patch.status && !STATUSES.includes(patch.status as Status)) throw new Error(`Unknown status "${patch.status}".`);
    const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as Ticket;
    await this.ctx.db.q('UPDATE ticket SET title = $2, description = $3, priority = $4, assignee = $5, sandbox_org_id = $6, status = $7, updated_at = now() WHERE key = $1', [key, next.title, next.description, next.priority, next.assignee, next.sandbox_org_id, next.status]);
    if (patch.status && patch.status !== cur.status) {
      await this.comment(key, actor, `Status: ${cur.status} → ${patch.status}`, false);
      if (this.remote && cur.external_key) await this.remote.transition(cur.external_key, patch.status as Status).catch(() => undefined);
    }
    return next;
  }

  async comment(key: string, author: string, body: string, push = true): Promise<void> {
    const t = await this.get(key);
    if (!t) throw new Error(`No change request ${key}.`);
    await this.ctx.db.q('INSERT INTO ticket_comment(ticket_id, author, body) VALUES ($1, $2, $3)', [t.id, author, body.slice(0, 20000)]);
    if (push && this.remote && t.external_key) await this.remote.addComment(t.external_key, `[${author} via Orgsmith] ${body}`).catch(() => undefined);
  }

  async comments(key: string): Promise<{ author: string; body: string; created_at: string }[]> {
    return this.ctx.db.q('SELECT c.author, c.body, c.created_at FROM ticket_comment c JOIN ticket t ON t.id = c.ticket_id WHERE t.key = $1 ORDER BY c.id', [key]);
  }

  async link(key: string, orgId: string, type: string, fullName: string, relation: string): Promise<void> {
    await this.ctx.db.q('INSERT INTO ticket_component(ticket_key, org_id, type, full_name, relation) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (ticket_key, org_id, type, full_name) DO UPDATE SET relation = EXCLUDED.relation', [key, orgId, type, fullName, relation]);
  }
}

export async function ticketStore(ctx: Ctx): Promise<TicketStore> {
  if (ctx.cfg.tickets.adapter === 'jira-dc') {
    const { JiraDataCenter } = await import('./jira');
    return new TicketStore(ctx, new JiraDataCenter(ctx));
  }
  return new TicketStore(ctx);
}
