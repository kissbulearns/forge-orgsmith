import type { Ctx } from '../context';
import { getBlob } from '../db';
import { impactOf } from '../graph/build';
import { openRead } from '../orgs/credentials';
import type { ReadConnection } from '../sf/connection';
import { searchWikis } from '../wiki/adapter';

/**
 * Read-only investigation tools for the change-request agent. Every result becomes a numbered piece of
 * evidence with a label (spec §16, the wiki method's labels):
 *   Live          read from the sandbox just now
 *   Stored        from Orgsmith's last metadata snapshot (date given)
 *   Stored-stale  the same, but the snapshot is older than 7 days
 *   Wiki          from a wiki page (untrusted text, cited by page)
 *   Gap           looked for and not found
 * The agent must cite evidence ids for every factual statement.
 */

export interface Evidence {
  id: string;
  label: 'Live' | 'Stored' | 'Stored-stale' | 'Wiki' | 'Gap';
  source: string;
  summary: string;
}

export class Investigation {
  readonly evidence: Evidence[] = [];
  private conn?: ReadConnection;
  private snapshotAge?: number;

  constructor(
    readonly ctx: Ctx,
    readonly sandboxId: string,
    readonly productionId: string,
  ) {}

  add(label: Evidence['label'], source: string, summary: string): string {
    const id = `E${this.evidence.length + 1}`;
    this.evidence.push({ id, label, source, summary: summary.slice(0, 600) });
    return id;
  }

  private async live(): Promise<ReadConnection> {
    this.conn ??= await openRead(this.ctx, this.sandboxId);
    return this.conn;
  }

  private async storedLabel(): Promise<'Stored' | 'Stored-stale'> {
    if (this.snapshotAge === undefined) {
      const r = await this.ctx.db.one<{ age: number }>('SELECT EXTRACT(EPOCH FROM now() - last_refresh_at) / 86400 AS age FROM org WHERE org_id = $1', [this.sandboxId]);
      this.snapshotAge = Number(r?.age ?? 999);
    }
    return this.snapshotAge > 7 ? 'Stored-stale' : 'Stored';
  }

  async searchComponents(query: string, types?: string[]): Promise<{ evidence: string; results: any[] }> {
    const q = String(query ?? '').trim().slice(0, 100);
    const rows = await this.ctx.db.q(
      `SELECT type, full_name, label, last_modified_by, last_modified_at FROM component
       WHERE org_id = $1 AND deleted_at IS NULL AND ($3::text[] IS NULL OR type = ANY($3))
         AND (full_name ILIKE '%' || $2 || '%' OR label ILIKE '%' || $2 || '%' OR search @@ plainto_tsquery('simple', $2))
       ORDER BY (lower(full_name) = lower($2) OR lower(label) = lower($2)) DESC, length(full_name) LIMIT 25`,
      [this.sandboxId, q, types?.length ? types : null],
    );
    const ev = rows.length ? this.add(await this.storedLabel(), `component search "${q}"`, `${rows.length} components: ${rows.slice(0, 8).map((r) => `${r.type} ${r.full_name}`).join(', ')}`) : this.add('Gap', `component search "${q}"`, 'No component matches.');
    return { evidence: ev, results: rows };
  }

  async getComponent(type: string, fullName: string): Promise<{ evidence: string; found: boolean; content?: string; label?: string; lastModifiedBy?: string; lastModifiedAt?: string; openFindings?: any[] }> {
    const c = await this.ctx.db.one('SELECT id, type, full_name, label, content_hash, last_modified_by, last_modified_at FROM component WHERE org_id = $1 AND type = $2 AND lower(full_name) = lower($3) AND deleted_at IS NULL', [this.sandboxId, type, fullName]);
    if (!c) return { evidence: this.add('Gap', `${type} ${fullName}`, 'Not in the sandbox metadata.'), found: false };
    const content = (await getBlob(this.ctx.db, c.content_hash)) ?? '';
    const findings = await this.ctx.db.q("SELECT rule_id, severity, title, line_start FROM finding WHERE component_id = $1 AND status = 'open' ORDER BY severity LIMIT 20", [c.id]);
    const ev = this.add(await this.storedLabel(), `${c.type} ${c.full_name}`, `${c.label ? `"${c.label}", ` : ''}last changed by ${c.last_modified_by ?? 'unknown'} on ${c.last_modified_at ? new Date(c.last_modified_at).toISOString().slice(0, 10) : 'unknown date'}; ${findings.length} open findings.`);
    return { evidence: ev, found: true, content: content.length > 14000 ? `${content.slice(0, 14000)}\n… [${content.length - 14000} more characters]` : content, label: c.label, lastModifiedBy: c.last_modified_by, lastModifiedAt: c.last_modified_at, openFindings: findings };
  }

  async describeObject(object: string): Promise<{ evidence: string; fields?: any[]; recordTypes?: string[]; label?: string; error?: string }> {
    try {
      const d = await (await this.live()).describe(object);
      const fields = (d.fields ?? []).slice(0, 400).map((f: any) => ({
        name: f.name,
        label: f.label,
        type: f.type,
        ...(f.custom ? { custom: true } : {}),
        ...(f.nillable === false && f.createable && f.type !== 'boolean' && !f.defaultedOnCreate ? { required: true } : {}),
        ...(f.picklistValues?.length ? { values: f.picklistValues.filter((p: any) => p.active).slice(0, 80).map((p: any) => p.value) } : {}),
        ...(f.referenceTo?.length ? { references: f.referenceTo } : {}),
        ...(f.calculated ? { formula: true } : {}),
      }));
      const ev = this.add('Live', `describe ${object} (sandbox)`, `${d.label}: ${fields.length} fields, ${(d.recordTypeInfos ?? []).filter((r: any) => r.active && !r.master).length} record types.`);
      return { evidence: ev, label: d.label, fields, recordTypes: (d.recordTypeInfos ?? []).filter((r: any) => r.active && !r.master).map((r: any) => r.name) };
    } catch (e) {
      return { evidence: this.add('Gap', `describe ${object}`, (e as Error).message), error: (e as Error).message };
    }
  }

  /** Counts and grouped counts only, unless llm.allowRecordSamples is on: record values stay in the org. */
  async queryRecords(soql: string): Promise<{ evidence: string; totalSize?: number; records?: any[]; error?: string }> {
    const aggregate = /^\s*select\s+count\s*\(\s*\)\s+from/i.test(soql) || /\bgroup\s+by\b/i.test(soql);
    if (!aggregate && !this.ctx.cfg.llm.allowRecordSamples) {
      return { evidence: this.add('Gap', 'record query', 'Refused: only COUNT() or GROUP BY queries are allowed (record values are not sent to the model).'), error: 'Only COUNT() or GROUP BY queries are allowed.' };
    }
    try {
      const r = await (await this.live()).query(soql);
      const ev = this.add('Live', `SOQL on sandbox: ${soql.slice(0, 160)}`, `${r.totalSize} row(s): ${JSON.stringify(r.records.slice(0, 6)).slice(0, 300)}`);
      return { evidence: ev, totalSize: r.totalSize, records: r.records.slice(0, 50) };
    } catch (e) {
      return { evidence: this.add('Gap', `SOQL: ${soql.slice(0, 120)}`, (e as Error).message), error: (e as Error).message };
    }
  }

  async impact(type: string, fullName: string): Promise<{ evidence: string; dependents: any[] }> {
    const c = await this.ctx.db.one<{ id: string }>('SELECT id FROM component WHERE org_id = $1 AND type = $2 AND lower(full_name) = lower($3) AND deleted_at IS NULL', [this.sandboxId, type, fullName]);
    if (!c) return { evidence: this.add('Gap', `impact of ${type} ${fullName}`, 'Component not found.'), dependents: [] };
    const deps = (await impactOf(this.ctx, this.sandboxId, [c.id], 3)).slice(0, 60);
    const ev = this.add(await this.storedLabel(), `dependency graph: who uses ${type} ${fullName}`, deps.length ? `${deps.length} dependents: ${deps.slice(0, 10).map((d) => `${d.type} ${d.name}`).join(', ')}` : 'Nothing depends on it.');
    return { evidence: ev, dependents: deps.map((d) => ({ type: d.type, name: d.name, depth: d.depth, via: d.via })) };
  }

  async searchWiki(query: string, module?: string): Promise<{ evidence: string[]; hits: any[] }> {
    const hits = await searchWikis(this.ctx, this.productionId, query, 5, module);
    if (!hits.length) return { evidence: [this.add('Gap', `wiki search "${query}"`, 'No wiki page matched (or no wiki is connected for this org).')], hits: [] };
    const evidence = hits.map((h) => this.add('Wiki', `wiki ${h.sourceId}:${h.page}#${h.title}`, `${h.status ? `[${h.status}] ` : ''}${h.snippet.replace(/\s+/g, ' ').slice(0, 400)}`));
    return { evidence, hits: hits.map((h, i) => ({ evidence: evidence[i], module: h.module, page: h.page, title: h.title, status: h.status, text: h.snippet })) };
  }
}
