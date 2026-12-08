import type { Ctx } from '../context';
import { getBlob } from '../db';
import type { ReadConnection } from '../sf/connection';
import { descendants, local, parseXml, text, El } from '../sf/xml';

/**
 * Dependency graph (spec §13). An edge A -> B means "A uses B": changing B may break A.
 * Two sources, merged:
 *  - parsers over the stored source (always available): Apex, triggers, flows, formulas, validation
 *    rules, layouts, permission sets, lookups;
 *  - Salesforce's own MetadataComponentDependency (Tooling API) when the org allows it.
 *
 * NOTE FOR CODING AGENTS: add a parser by extending refsOf(). Keep edges conservative: a wrong edge
 * makes impact analysis noisy, a missing one makes it unsafe. Prefer exact name matches.
 */

export interface Comp {
  id: string;
  type: string;
  full_name: string;
  parent: string | null;
  content_hash: string | null;
}

type Edge = { from: string; to: string; kind: string; source: string };

const APEX_KEYWORDS = new Set(
  'abstract after before break catch class continue delete do else enum extends false final finally for global if implements insert instanceof interface new null on override private protected public return static super switch this throw transient trigger true try undelete update upsert virtual void while with without sharing inherited select from where limit and or not in like order by group having string integer decimal boolean double long date datetime id list set map object system database schema test'.split(' '),
);

function stripApex(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ').replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

export interface Index {
  byKey: Map<string, Comp>;
  classes: Map<string, Comp>;
  objects: Map<string, Comp>;
  fields: Map<string, Comp>;
  fieldsByObject: Map<string, Map<string, Comp>>;
  flows: Map<string, Comp>;
  labels: Map<string, Comp>;
}

export function buildIndex(comps: Comp[]): Index {
  const ix: Index = { byKey: new Map(), classes: new Map(), objects: new Map(), fields: new Map(), fieldsByObject: new Map(), flows: new Map(), labels: new Map() };
  for (const c of comps) {
    ix.byKey.set(`${c.type}:${c.full_name}`.toLowerCase(), c);
    const lower = c.full_name.toLowerCase();
    if (c.type === 'ApexClass') ix.classes.set(lower, c);
    else if (c.type === 'CustomObject') ix.objects.set(lower, c);
    else if (c.type === 'Flow') ix.flows.set(lower, c);
    else if (c.type === 'CustomLabel') ix.labels.set(lower, c);
    else if (c.type === 'CustomField') {
      ix.fields.set(lower, c);
      const [obj, f] = lower.split('.');
      if (!ix.fieldsByObject.has(obj)) ix.fieldsByObject.set(obj, new Map());
      ix.fieldsByObject.get(obj)!.set(f, c);
    }
  }
  return ix;
}

/** References from one component, as [target, kind]. */
export function refsOf(c: Comp, content: string, ix: Index): [Comp, string][] {
  const out: [Comp, string][] = [];
  const push = (t: Comp | undefined, kind: string) => {
    if (t && t.id !== c.id) out.push([t, kind]);
  };
  const objectOf = (name: string | null | undefined) => (name ? ix.objects.get(name.toLowerCase()) : undefined);
  const fieldsOn = (obj: string, names: Iterable<string>) => {
    const m = ix.fieldsByObject.get(obj.toLowerCase());
    if (!m) return;
    for (const n of names) push(m.get(n.toLowerCase()), 'uses');
  };

  if (c.type === 'ApexClass' || c.type === 'ApexTrigger') {
    const src = stripApex(content);
    const words = new Set((src.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((w) => !APEX_KEYWORDS.has(w.toLowerCase())));
    const objs: string[] = [];
    if (c.type === 'ApexTrigger') {
      const m = /\btrigger\s+\w+\s+on\s+(\w+)/i.exec(src);
      if (m) {
        push(objectOf(m[1]), 'trigger on');
        if (objectOf(m[1])) objs.push(m[1]);
      }
    }
    for (const w of words) {
      const lw = w.toLowerCase();
      push(ix.classes.get(lw), 'uses');
      const o = ix.objects.get(lw);
      if (o) {
        push(o, 'uses');
        objs.push(w);
      }
    }
    // Obj.Field or field tokens: resolved against the objects this code touches.
    for (const m of src.matchAll(/\b([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*__c)\b/g)) fieldsOn(m[1], [m[2]]);
    const customTokens = [...words].filter((w) => /__c$/i.test(w));
    for (const o of objs) fieldsOn(o, [...customTokens, ...words]);
    for (const m of src.matchAll(/\b(?:System\s*\.\s*)?Label\s*\.\s*([A-Za-z_]\w*)/g)) push(ix.labels.get(m[1].toLowerCase()), 'uses');
    return dedupe(out);
  }

  let root: El | undefined;
  try {
    root = parseXml(content);
  } catch {
    return out;
  }

  if (c.type === 'Flow') {
    const objs = new Set(descendants(root, 'object').map((e) => e.text.trim()).filter(Boolean));
    const start = descendants(root, 'start')[0];
    const triggerObj = start ? text(start, 'object') : undefined;
    for (const o of objs) push(objectOf(o), o === triggerObj && start && text(start, 'recordTriggerType') ? 'trigger on' : 'uses');
    const tokens = new Set<string>();
    for (const e of [...descendants(root, 'field'), ...descendants(root, 'elementReference'), ...descendants(root, 'leftValueReference'), ...descendants(root, 'assignToReference')]) {
      for (const part of e.text.split(/[.\s]/)) if (part) tokens.add(part);
    }
    for (const o of objs) fieldsOn(o, tokens);
    for (const a of descendants(root, 'actionCalls')) if (text(a, 'actionType') === 'apex') push(ix.classes.get((text(a, 'actionName') ?? '').toLowerCase()), 'calls');
    for (const s of descendants(root, 'subflows')) push(ix.flows.get((text(s, 'flowName') ?? '').toLowerCase()), 'calls');
    return dedupe(out);
  }

  if (c.type === 'CustomField' || c.type === 'ValidationRule' || c.type === 'RecordType' || c.type === 'ListView' || c.type === 'CompactLayout' || c.type === 'FieldSet' || c.type === 'WebLink' || c.type === 'BusinessProcess') {
    const obj = c.parent ?? c.full_name.split('.')[0];
    push(objectOf(obj), 'part of');
    const formula = c.type === 'ValidationRule' ? text(root, 'errorConditionFormula') : text(root, 'formula');
    if (formula) {
      const toks = formula.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
      fieldsOn(obj, toks);
      for (const m of formula.matchAll(/\$Label\.([A-Za-z_]\w*)/g)) push(ix.labels.get(m[1].toLowerCase()), 'uses');
    }
    if (c.type === 'ValidationRule') {
      const ef = text(root, 'errorDisplayField');
      if (ef) fieldsOn(obj, [ef]);
    }
    const ref = text(root, 'referenceTo');
    if (ref) push(objectOf(ref), 'looks up');
    if (c.type === 'ListView' || c.type === 'CompactLayout' || c.type === 'FieldSet') {
      const names = [...descendants(root, 'columns'), ...descendants(root, 'fields'), ...descendants(root, 'field')].map((e) => e.text.trim()).filter(Boolean);
      fieldsOn(obj, names);
    }
    return dedupe(out);
  }

  if (c.type === 'Layout') {
    const obj = c.full_name.split('-')[0];
    push(objectOf(obj), 'part of');
    fieldsOn(obj, descendants(root, 'field').map((e) => e.text.trim()));
    return dedupe(out);
  }

  if (c.type === 'PermissionSet') {
    for (const fp of descendants(root, 'fieldPermissions')) push(ix.fields.get((text(fp, 'field') ?? '').toLowerCase()), 'grants');
    for (const op of descendants(root, 'objectPermissions')) push(objectOf(text(op, 'object')), 'grants');
    for (const ca of descendants(root, 'classAccesses')) push(ix.classes.get((text(ca, 'apexClass') ?? '').toLowerCase()), 'grants');
    return dedupe(out);
  }

  if (c.type === 'CustomObject') {
    for (const e of root.children) if (local(e.name) === 'nameField') continue;
    return out;
  }
  return out;
}

function dedupe(list: [Comp, string][]): [Comp, string][] {
  const seen = new Set<string>();
  return list.filter(([t, k]) => {
    const key = `${t.id}:${k}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const TOOLING_TYPE: Record<string, string> = { ApexClass: 'ApexClass', ApexTrigger: 'ApexTrigger', Flow: 'Flow', CustomObject: 'CustomObject', CustomField: 'CustomField', ValidationRule: 'ValidationRule', Layout: 'Layout' };

export async function rebuildGraph(ctx: Ctx, orgId: string, conn?: ReadConnection): Promise<{ edges: number; fromSalesforce: number; note?: string }> {
  const comps = await ctx.db.q<Comp>('SELECT id, type, full_name, parent, content_hash FROM component WHERE org_id = $1 AND deleted_at IS NULL', [orgId]);
  const ix = buildIndex(comps);
  const edges: Edge[] = [];
  for (const c of comps) {
    const content = await getBlob(ctx.db, c.content_hash);
    if (!content) continue;
    for (const [t, kind] of refsOf(c, content, ix)) edges.push({ from: c.id, to: t.id, kind, source: 'parsed' });
  }
  let fromSf = 0;
  let note: string | undefined;
  if (conn) {
    try {
      const r = await conn.query('SELECT MetadataComponentName, MetadataComponentType, RefMetadataComponentName, RefMetadataComponentType FROM MetadataComponentDependency LIMIT 2000', { tooling: true, trusted: true, maxRecords: 2000 });
      for (const d of r.records) {
        const a = TOOLING_TYPE[d.MetadataComponentType] && ix.byKey.get(`${d.MetadataComponentType}:${d.MetadataComponentName}`.toLowerCase());
        const b = TOOLING_TYPE[d.RefMetadataComponentType] && ix.byKey.get(`${d.RefMetadataComponentType}:${d.RefMetadataComponentName}`.toLowerCase());
        if (a && b && a.id !== b.id) {
          edges.push({ from: a.id, to: b.id, kind: 'uses', source: 'salesforce' });
          fromSf++;
        }
      }
    } catch (e) {
      note = `Salesforce dependency API not used: ${(e as Error).message.slice(0, 200)}`;
    }
  }
  const uniq = new Map<string, Edge>();
  for (const e of edges) {
    const k = `${e.from}:${e.to}:${e.kind}`;
    if (!uniq.has(k) || e.source === 'salesforce') uniq.set(k, e);
  }
  const all = [...uniq.values()];
  await ctx.db.tx(async (c) => {
    await c.query('DELETE FROM dependency WHERE org_id = $1', [orgId]);
    for (let i = 0; i < all.length; i += 5000) {
      const chunk = all.slice(i, i + 5000);
      await c.query('INSERT INTO dependency(org_id, from_id, to_id, kind, source) SELECT $1, * FROM unnest($2::bigint[], $3::bigint[], $4::text[], $5::text[]) ON CONFLICT DO NOTHING', [orgId, chunk.map((e) => e.from), chunk.map((e) => e.to), chunk.map((e) => e.kind), chunk.map((e) => e.source)]);
    }
  });
  graphCache.delete(orgId);
  return { edges: all.length, fromSalesforce: fromSf, note };
}

// ---------- queries ----------

interface OrgGraph {
  at: number;
  out: Map<string, { to: string; kind: string }[]>;
  in: Map<string, { from: string; kind: string }[]>;
}
const graphCache = new Map<string, OrgGraph>();

async function load(ctx: Ctx, orgId: string): Promise<OrgGraph> {
  const hit = graphCache.get(orgId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit;
  const g: OrgGraph = { at: Date.now(), out: new Map(), in: new Map() };
  for (const e of await ctx.db.q('SELECT from_id::text AS f, to_id::text AS t, kind FROM dependency WHERE org_id = $1', [orgId])) {
    if (!g.out.has(e.f)) g.out.set(e.f, []);
    g.out.get(e.f)!.push({ to: e.t, kind: e.kind });
    if (!g.in.has(e.t)) g.in.set(e.t, []);
    g.in.get(e.t)!.push({ from: e.f, kind: e.kind });
  }
  if (graphCache.size > 50) graphCache.clear();
  graphCache.set(orgId, g);
  return g;
}
export const forgetGraph = (orgId: string): void => void graphCache.delete(orgId);

export interface Neighborhood {
  nodes: { id: string; type: string; name: string; label: string | null; depth: number; findings: number; direction: 'center' | 'usedBy' | 'uses' | 'both' }[];
  edges: { from: string; to: string; kind: string }[];
  truncated: boolean;
}

/** Components around one component. usedBy = who depends on it (impact); uses = what it depends on. */
export async function neighborhood(ctx: Ctx, orgId: string, centerId: string, opts: { direction: 'usedBy' | 'uses' | 'both'; depth: number; types?: string[]; max?: number }): Promise<Neighborhood> {
  const g = await load(ctx, orgId);
  const max = Math.min(opts.max ?? 250, 600);
  const depthOf = new Map<string, number>([[centerId, 0]]);
  const dirOf = new Map<string, 'center' | 'usedBy' | 'uses' | 'both'>([[centerId, 'center']]);
  const edges: { from: string; to: string; kind: string }[] = [];
  let truncated = false;
  const walk = (dir: 'usedBy' | 'uses') => {
    let frontier = [centerId];
    for (let d = 1; d <= opts.depth && frontier.length; d++) {
      const next: string[] = [];
      for (const n of frontier) {
        const list = dir === 'usedBy' ? (g.in.get(n) ?? []).map((e) => ({ other: e.from, from: e.from, to: n, kind: e.kind })) : (g.out.get(n) ?? []).map((e) => ({ other: e.to, from: n, to: e.to, kind: e.kind }));
        for (const e of list) {
          // "part of" edges from every field to its object would flood an object's impact; follow them only one step.
          if (e.kind === 'part of' && d > 1) continue;
          edges.push({ from: e.from, to: e.to, kind: e.kind });
          if (!depthOf.has(e.other)) {
            if (depthOf.size >= max) {
              truncated = true;
              continue;
            }
            depthOf.set(e.other, d);
            dirOf.set(e.other, dir);
            next.push(e.other);
          } else if (dirOf.get(e.other) !== dir && dirOf.get(e.other) !== 'center') dirOf.set(e.other, 'both');
        }
      }
      frontier = next;
    }
  };
  if (opts.direction !== 'uses') walk('usedBy');
  if (opts.direction !== 'usedBy') walk('uses');
  const ids = [...depthOf.keys()];
  const rows = await ctx.db.q(
    `SELECT c.id::text AS id, c.type, c.full_name AS name, c.label, (SELECT count(*)::int FROM finding f WHERE f.component_id = c.id AND f.status = 'open') AS findings
     FROM component c WHERE c.id = ANY($1::bigint[])`,
    [ids],
  );
  let nodes = rows.map((r) => ({ ...r, depth: depthOf.get(r.id)!, direction: dirOf.get(r.id)! }));
  if (opts.types?.length) nodes = nodes.filter((n) => n.id === centerId || opts.types!.includes(n.type));
  const keep = new Set(nodes.map((n) => n.id));
  const seen = new Set<string>();
  const es = edges.filter((e) => {
    const k = `${e.from}>${e.to}:${e.kind}`;
    if (seen.has(k) || !keep.has(e.from) || !keep.has(e.to)) return false;
    seen.add(k);
    return true;
  });
  return { nodes, edges: es, truncated };
}

/** Everything that transitively depends on the given components (what a change could break). */
export async function impactOf(ctx: Ctx, orgId: string, ids: string[], depth = 4): Promise<{ id: string; type: string; name: string; depth: number; via: string }[]> {
  const g = await load(ctx, orgId);
  const seen = new Map<string, { depth: number; via: string }>();
  let frontier = ids.map((i) => String(i));
  for (const i of frontier) seen.set(i, { depth: 0, via: '' });
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next: string[] = [];
    for (const n of frontier) {
      for (const e of g.in.get(n) ?? []) {
        if (e.kind === 'part of' || e.kind === 'grants') continue;
        if (!seen.has(e.from)) {
          seen.set(e.from, { depth: d, via: e.kind });
          next.push(e.from);
        }
      }
    }
    frontier = next;
  }
  const others = [...seen.entries()].filter(([, v]) => v.depth > 0);
  if (!others.length) return [];
  const rows = await ctx.db.q('SELECT id::text AS id, type, full_name AS name FROM component WHERE id = ANY($1::bigint[])', [others.map(([k]) => k)]);
  return rows.map((r) => ({ ...r, depth: seen.get(r.id)!.depth, via: seen.get(r.id)!.via })).sort((a, b) => a.depth - b.depth || a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
}
