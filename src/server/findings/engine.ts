import type { Ctx } from '../context';
import { getBlob } from '../db';
import { sha256 } from '../util/misc';
import { checkComponent, RawFinding } from './rules';

/**
 * Runs the rules and keeps the finding table in step:
 *  - a finding is identified by a fingerprint (org, component, rule, anchor text, occurrence), so it
 *    keeps its status (accepted, dismissed) when lines move;
 *  - a finding that no longer appears is marked fixed; one that comes back is re-opened.
 * Cross-component checks (several triggers on one object, objects near the field limit) run org-wide.
 */

const RULE_TYPES = ['ApexClass', 'ApexTrigger', 'Flow', 'ValidationRule', 'PermissionSet', 'CustomField'];

export async function runRules(ctx: Ctx, orgId: string, componentIds?: string[]): Promise<{ checked: number; open: number; fixed: number }> {
  const comps = await ctx.db.q<{ id: string; type: string; full_name: string; content_hash: string }>(
    `SELECT id, type, full_name, content_hash FROM component WHERE org_id = $1 AND deleted_at IS NULL AND type = ANY($2) ${componentIds ? 'AND id = ANY($3::bigint[])' : ''}`,
    componentIds ? [orgId, RULE_TYPES, componentIds] : [orgId, RULE_TYPES],
  );
  let fixed = 0;
  for (const c of comps) {
    const src = await getBlob(ctx.db, c.content_hash);
    if (!src) continue;
    fixed += await store(ctx, orgId, c.id, `${c.type}:${c.full_name}`, c.content_hash, checkComponent(c.type, c.full_name, src));
  }
  fixed += await orgWide(ctx, orgId);
  const open = await ctx.db.one<{ n: number }>("SELECT count(*)::int AS n FROM finding WHERE org_id = $1 AND status = 'open'", [orgId]);
  return { checked: comps.length, open: open?.n ?? 0, fixed };
}

async function store(ctx: Ctx, orgId: string, componentId: string, key: string, hash: string | null, found: RawFinding[], ruleIds?: string[]): Promise<number> {
  const counts = new Map<string, number>();
  const prints: string[] = [];
  for (const f of found) {
    const base = `${key}|${f.ruleId}|${f.anchor.replace(/\s+/g, ' ').trim()}`;
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    const fp = sha256(`${orgId}|${base}|${n}`);
    prints.push(fp);
    await ctx.db.q(
      `INSERT INTO finding(org_id, component_id, rule_id, source, severity, category, title, message, line_start, line_end, fingerprint, content_hash)
       VALUES ($1, $2, $3, 'rule', $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (org_id, fingerprint) DO UPDATE SET message = EXCLUDED.message, line_start = EXCLUDED.line_start, line_end = EXCLUDED.line_end, last_seen = now(),
         severity = EXCLUDED.severity, title = EXCLUDED.title, content_hash = EXCLUDED.content_hash,
         status = CASE WHEN finding.status = 'fixed' THEN 'open' ELSE finding.status END`,
      [orgId, componentId, f.ruleId, f.severity, f.category, f.title, f.message.slice(0, 2000), f.lineStart ?? null, f.lineEnd ?? null, fp, hash],
    );
  }
  const r = await ctx.db.q(
    `UPDATE finding SET status = 'fixed', status_note = 'No longer found', last_seen = now()
     WHERE component_id = $1 AND source = 'rule' AND status = 'open' AND NOT (fingerprint = ANY($2::text[])) ${ruleIds ? 'AND rule_id = ANY($3)' : "AND rule_id NOT LIKE 'ORG-%'"} RETURNING id`,
    ruleIds ? [componentId, prints, ruleIds] : [componentId, prints],
  );
  return r.length;
}

async function orgWide(ctx: Ctx, orgId: string): Promise<number> {
  let fixed = 0;
  // ORG-001: more than one trigger on the same object.
  const triggers = await ctx.db.q<{ id: string; obj: string; names: string[]; ids: string[] }>(
    `SELECT o.id, o.full_name AS obj, array_agg(t.full_name ORDER BY t.full_name) AS names, array_agg(t.id) AS ids
     FROM dependency d JOIN component t ON t.id = d.from_id AND t.type = 'ApexTrigger' AND t.deleted_at IS NULL
     JOIN component o ON o.id = d.to_id AND o.type = 'CustomObject'
     WHERE d.org_id = $1 AND d.kind = 'trigger on' GROUP BY o.id, o.full_name`,
    [orgId],
  );
  const objects = await ctx.db.q<{ id: string; full_name: string; content_hash: string }>("SELECT id, full_name, content_hash FROM component WHERE org_id = $1 AND type = 'CustomObject' AND deleted_at IS NULL", [orgId]);
  const fieldCounts = new Map((await ctx.db.q<{ parent: string; n: number }>("SELECT parent, count(*)::int AS n FROM component WHERE org_id = $1 AND type = 'CustomField' AND deleted_at IS NULL AND full_name LIKE '%\\_\\_c' GROUP BY parent", [orgId])).map((r) => [r.parent, r.n]));
  for (const o of objects) {
    const found: RawFinding[] = [];
    const t = triggers.find((x) => x.id === o.id);
    if (t && t.names.length > 1) {
      found.push({ ruleId: 'ORG-001', severity: 'medium', category: 'Reliability', title: 'Several triggers on one object', message: `${t.names.length} triggers run on ${o.full_name} (${t.names.join(', ')}). Salesforce does not guarantee their order. Merge them into one trigger with a handler.`, anchor: 'triggers' });
    }
    const n = fieldCounts.get(o.full_name) ?? 0;
    if (n >= 400) found.push({ ruleId: 'ORG-002', severity: n >= 475 ? 'high' : 'medium', category: 'Maintainability', title: 'Object close to the custom field limit', message: `${o.full_name} has ${n} custom fields. The usual edition limit is 500 (800 with an add-on). Retire unused fields before adding more.`, anchor: 'field-limit' });
    fixed += await store(ctx, orgId, o.id, `CustomObject:${o.full_name}`, o.content_hash, found, ['ORG-001', 'ORG-002']);
  }
  return fixed;
}
