import type { Ctx } from '../context';
import type { RemoteTracker, Status, Ticket } from './adapter';

/**
 * Jira Data Center / Server binding (REST API v2, personal access token as a bearer token).
 *
 * STATUS: written against the documented API, NOT yet tested against a real Jira. It is off unless
 * tickets.adapter = "jira-dc". docs/agents/JIRA.md lists what to check and finish:
 *   - the issue type and any required custom fields of the target project,
 *   - the mapping from Orgsmith statuses to that project's workflow transitions (STATUS_TO_TRANSITION),
 *   - whether the server needs a proxy or a custom CA certificate.
 *
 * Config:   tickets.jira = { baseUrl, projectKey, tokenEnv, issueType }
 * Secrets:  <tokenEnv>=<personal access token>
 */

/** Orgsmith status -> name of the Jira transition to run. Adjust to the project's workflow. */
const STATUS_TO_TRANSITION: Partial<Record<Status, string>> = {
  'In analysis': 'Start Progress',
  'In progress': 'Start Progress',
  'Awaiting approval': 'Ready for Review',
  'Deployed to sandbox': 'Deployed to Sandbox',
  Done: 'Done',
  Rejected: "Won't Do",
  Cancelled: "Won't Do",
};

export class JiraDataCenter implements RemoteTracker {
  readonly name = 'Jira Data Center';

  constructor(private readonly ctx: Ctx) {}

  private get conf() {
    const j = this.ctx.cfg.tickets.jira;
    if (!j?.baseUrl || !j.projectKey) throw new Error('tickets.jira.baseUrl and tickets.jira.projectKey must be set.');
    const token = this.ctx.secret(j.tokenEnv || 'JIRA_TOKEN');
    if (!token) throw new Error(`The Jira token variable ${j.tokenEnv || 'JIRA_TOKEN'} is missing from the secrets file.`);
    return { ...j, baseUrl: j.baseUrl.replace(/\/+$/, ''), token };
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const c = this.conf;
    const res = await fetch(`${c.baseUrl}/rest/api/2${path}`, {
      method,
      headers: { Authorization: `Bearer ${c.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try {
        const j = JSON.parse(text);
        msg = [...(j.errorMessages ?? []), ...Object.values(j.errors ?? {})].join('; ') || msg;
      } catch {
        // keep raw
      }
      throw new Error(`Jira ${method} ${path}: HTTP ${res.status} ${msg}`);
    }
    return text ? JSON.parse(text) : undefined;
  }

  async createIssue(t: Ticket): Promise<string> {
    const c = this.conf;
    const r = await this.call('POST', '/issue', {
      fields: {
        project: { key: c.projectKey },
        issuetype: { name: c.issueType || 'Task' },
        summary: `[${t.key}] ${t.title}`.slice(0, 250),
        description: `${t.description}\n\n----\nCreated by Forge Orgsmith. Production org ${t.production_org_id}${t.sandbox_org_id ? `, sandbox ${t.sandbox_org_id}` : ''}.`,
        labels: ['orgsmith'],
      },
    });
    return String(r.key);
  }

  async addComment(key: string, body: string): Promise<void> {
    await this.call('POST', `/issue/${encodeURIComponent(key)}/comment`, { body: body.slice(0, 30000) });
  }

  async transition(key: string, status: Status): Promise<void> {
    const name = STATUS_TO_TRANSITION[status];
    if (!name) return;
    const r = await this.call('GET', `/issue/${encodeURIComponent(key)}/transitions`);
    const tr = (r.transitions ?? []).find((x: any) => String(x.name).toLowerCase() === name.toLowerCase());
    if (!tr) return;
    await this.call('POST', `/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: tr.id } });
  }

  async status(): Promise<{ ok: boolean; detail: string }> {
    try {
      const me = await this.call('GET', '/myself');
      return { ok: true, detail: `Signed in as ${me.displayName ?? me.name}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}
