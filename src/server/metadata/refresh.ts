import { audit } from '../audit';
import type { Ctx } from '../context';
import { putBlob } from '../db';
import { runRules } from '../findings/engine';
import { rebuildGraph } from '../graph/build';
import type { JobApi } from '../jobs';
import { openRead } from '../orgs/credentials';
import type { FileProperties, ReadConnection } from '../sf/connection';
import { normalizeOrgId } from '../sf/ids';
import { sha256 } from '../util/misc';
import { CHILD_PARENT_TYPE, decompose, LISTED_CHILDREN, TYPES } from './types';

/**
 * Metadata refresh (spec §11.2), incremental by default:
 *  1. Sign in, and check Salesforce's own org id and type against the registry.
 *  2. listMetadata for every configured type and the child types that reveal container changes.
 *  3. Pick what to retrieve: new or changed list dates (all of it on a full refresh).
 *  4. Retrieve in batches, split container files into components, hash, store new versions as revisions.
 *  5. Mark components that disappeared as deleted.
 *  6. Load new Setup Audit Trail rows, rebuild the dependency graph, run the rules on what changed.
 */

const TICKET_KEY = /\b([A-Z][A-Z0-9]{1,9}-\d{1,7})\b/g;

interface Listed {
  type: string;
  fullName: string;
  props: FileProperties;
}

export async function refreshOrg(ctx: Ctx, orgId: string, opts: { full?: boolean; by: string; jobId?: number }, api: JobApi): Promise<Record<string, unknown>> {
  const id = normalizeOrgId(orgId);
  const org = await ctx.db.one<{ kind: string; last_snapshot_id: string | null }>('SELECT kind, last_snapshot_id FROM org WHERE org_id = $1', [id]);
  if (!org) throw new Error('This org is not in the registry.');
  await api.progress(2, 'Signing in');
  const conn = await openRead(ctx, id);
  const who = await conn.identity();
  if (normalizeOrgId(who.Id) !== id) throw new Error(`The stored credentials sign in to ${who.Id}, not ${id}. Fix the registry before refreshing.`);
  if ((org.kind === 'sandbox') !== who.IsSandbox) throw new Error(`The registry says this org is a ${org.kind}, but Salesforce says IsSandbox = ${who.IsSandbox}.`);
  await ctx.db.q('UPDATE org SET connection_mode = $2 WHERE org_id = $1', [id, conn.mode ?? null]);

  const first = !org.last_snapshot_id;
  const full = !!opts.full || first;
  const snap = (await ctx.db.one<{ id: string }>('INSERT INTO snapshot(org_id, job_id, full_refresh) VALUES ($1, $2, $3) RETURNING id', [id, opts.jobId ?? null, full]))!.id;

  // ---- 2. list ----
  await api.progress(6, 'Listing metadata');
  const types = ctx.cfg.salesforce.metadataTypes.filter((t) => TYPES[t]);
  const listTypes = [...types, ...types.flatMap((t) => LISTED_CHILDREN[t] ?? [])];
  const listed = (await conn.listMetadata(listTypes))
    .filter((p) => p && p.fullName && p.type)
    // Components installed from a managed package are not the customer's code.
    .filter((p) => !(p.manageableState === 'installed' || p.manageableState === 'installedEditable' || p.manageableState === 'released'))
    .map((p): Listed => ({ type: p.type, fullName: p.fullName, props: p }));
  const listedKey = new Map(listed.map((l) => [`${l.type}\u0000${l.fullName}`, l]));

  // ---- 3. decide ----
  const known = new Map<string, { id: string; list_date: string | null; deleted_at: string | null }>();
  for (const r of await ctx.db.q('SELECT id, type, full_name, list_date, deleted_at FROM component WHERE org_id = $1', [id])) known.set(`${r.type}\u0000${r.full_name}`, r);
  const changed = (l: Listed): boolean => {
    const k = known.get(`${l.type}\u0000${l.fullName}`);
    if (!k || k.deleted_at) return true;
    const d = l.props.lastModifiedDate ? Date.parse(l.props.lastModifiedDate) : NaN;
    return !k.list_date || !Number.isFinite(d) || Date.parse(k.list_date) !== d;
  };
  const want = new Map<string, Set<string>>();
  const add = (type: string, name: string) => {
    if (!want.has(type)) want.set(type, new Set());
    want.get(type)!.add(name);
  };
  for (const l of listed) {
    if (types.includes(l.type)) {
      if (full || changed(l)) add(l.type, l.fullName);
    } else {
      const parentType = CHILD_PARENT_TYPE[l.type];
      if (parentType && (full || changed(l))) add(parentType, parentType === 'CustomLabels' ? 'CustomLabels' : l.fullName.split('.')[0]);
    }
  }
  // CustomLabels is retrieved as one file named CustomLabels.
  if (types.includes('CustomLabels') && want.has('CustomLabels')) want.set('CustomLabels', new Set(['CustomLabels']));

  // ---- 4. retrieve ----
  const batches: { type: string; names: string[] }[][] = [];
  const size = Math.max(10, ctx.cfg.salesforce.retrieveBatchSize);
  let cur: { type: string; names: string[] }[] = [];
  let curCount = 0;
  for (const [type, names] of want) {
    const per = type === 'CustomObject' ? Math.max(5, Math.floor(size / 4)) : size;
    const list = [...names].sort();
    for (let i = 0; i < list.length; i += per) {
      const slice = list.slice(i, i + per);
      if (curCount + slice.length > size && cur.length) {
        batches.push(cur);
        cur = [];
        curCount = 0;
      }
      cur.push({ type, names: slice });
      curCount += slice.length;
    }
  }
  if (cur.length) batches.push(cur);

  const stats = { listed: listed.length, retrieved: 0, created: 0, changed: 0, deleted: 0, unchanged: 0, problems: [] as string[] };
  const touched = new Set<string>();
  const seenParents = new Map<string, Set<string>>();
  for (let b = 0; b < batches.length; b++) {
    await api.progress(10 + Math.round((70 * b) / Math.max(1, batches.length)), `Retrieving batch ${b + 1} of ${batches.length}`);
    const { files, messages } = await conn.retrieve(batches[b]);
    stats.problems.push(...messages.slice(0, 20));
    const { pieces, problems } = decompose(files);
    stats.problems.push(...problems);
    stats.retrieved += pieces.length;
    for (const p of pieces) {
      if (p.parent) {
        const k = `${CHILD_PARENT_TYPE[p.type]}\u0000${p.parent}`;
        if (!seenParents.has(k)) seenParents.set(k, new Set());
        seenParents.get(k)!.add(`${p.type}\u0000${p.fullName}`);
      } else if (p.type === 'CustomLabel') {
        const k = 'CustomLabels\u0000CustomLabels';
        if (!seenParents.has(k)) seenParents.set(k, new Set());
        seenParents.get(k)!.add(`${p.type}\u0000${p.fullName}`);
      }
      const props = listedKey.get(`${p.type}\u0000${p.fullName}`)?.props ?? (p.parent ? listedKey.get(`${CHILD_PARENT_TYPE[p.type]}\u0000${p.parent}`)?.props : undefined);
      const r = await storePiece(ctx, id, snap, p, props, first);
      stats[r]++;
      if (r !== 'unchanged') touched.add(`${p.type}\u0000${p.fullName}`);
    }
  }

  // ---- 5. deletions ----
  await api.progress(82, 'Looking for deleted components');
  const listedTypes = new Set(listTypes);
  for (const [key, k] of known) {
    if (k.deleted_at) continue;
    const [type, fullName] = key.split('\u0000');
    let gone = false;
    if (listedTypes.has(type) && type !== 'CustomLabels') gone = !listedKey.has(key);
    // Unlisted child types (list views, field sets...) disappear when their parent was retrieved without them.
    const parentType = CHILD_PARENT_TYPE[type];
    if (!gone && parentType && !listedTypes.has(type)) {
      const parentKey = parentType === 'CustomLabels' ? 'CustomLabels\u0000CustomLabels' : `${parentType}\u0000${fullName.split('.')[0]}`;
      const seen = seenParents.get(parentKey);
      if (seen && !seen.has(key)) gone = true;
    }
    if (gone) {
      await ctx.db.q("UPDATE component SET deleted_at = now(), last_seen_snapshot = $2 WHERE id = $1", [k.id, snap]);
      await ctx.db.q("INSERT INTO component_revision(component_id, snapshot_id, content_hash, source, modified_at) VALUES ($1, $2, $3, 'deleted', now())", [k.id, snap, '0'.repeat(64)]);
      await ctx.db.q("UPDATE finding SET status = 'fixed', status_note = 'Component deleted' WHERE component_id = $1 AND status = 'open'", [k.id]);
      stats.deleted++;
    }
  }

  // ---- 6. audit trail, graph, rules ----
  await api.progress(85, 'Reading the Setup Audit Trail');
  stats.problems.push(...(await loadAuditTrail(ctx, conn, id)));
  await api.progress(90, 'Rebuilding the dependency graph');
  const graph = await rebuildGraph(ctx, id, conn);
  await api.progress(95, 'Running the rules');
  // A full refresh re-checks everything (rules may have changed); otherwise only what changed.
  const rules = await runRules(ctx, id, full ? undefined : await idsOf(ctx, id, touched));

  const final = { ...stats, problems: stats.problems.slice(0, 50), graph, rules, full };
  await ctx.db.q("UPDATE snapshot SET finished_at = now(), status = 'done', stats = $2 WHERE id = $1", [snap, JSON.stringify(final)]);
  await ctx.db.q('UPDATE org SET last_refresh_at = now(), last_snapshot_id = $2 WHERE org_id = $1', [id, snap]);
  await audit(ctx.db, opts.by, 'metadata.refreshed', id, { snapshot: snap, full, created: stats.created, changed: stats.changed, deleted: stats.deleted });
  return final;
}

async function idsOf(ctx: Ctx, orgId: string, keys: Set<string>): Promise<string[]> {
  if (!keys.size) return [];
  const types: string[] = [];
  const names: string[] = [];
  for (const k of keys) {
    const [t, n] = k.split('\u0000');
    types.push(t);
    names.push(n);
  }
  return (await ctx.db.q('SELECT c.id FROM component c JOIN unnest($2::text[], $3::text[]) AS x(t, n) ON c.type = x.t AND c.full_name = x.n WHERE c.org_id = $1', [orgId, types, names])).map((r) => r.id);
}

async function storePiece(ctx: Ctx, orgId: string, snap: string, p: { type: string; fullName: string; parent?: string; label?: string; content: string; meta?: string; path: string }, props: FileProperties | undefined, baseline: boolean): Promise<'created' | 'changed' | 'unchanged'> {
  const hash = await putBlob(ctx.db, p.content);
  const metaHash = p.meta ? await putBlob(ctx.db, p.meta) : null;
  const existing = await ctx.db.one<{ id: string; content_hash: string; deleted_at: string | null }>('SELECT id, content_hash, deleted_at FROM component WHERE org_id = $1 AND type = $2 AND full_name = $3', [orgId, p.type, p.fullName]);
  const by = props?.lastModifiedByName || null;
  const at = props?.lastModifiedDate && !props.lastModifiedDate.startsWith('1970') ? props.lastModifiedDate : null;
  const search = `${p.fullName.replace(/[._]/g, ' ')} ${p.label ?? ''}`;
  if (!existing) {
    const row = await ctx.db.one<{ id: string }>(
      `INSERT INTO component(org_id, type, full_name, parent, label, sf_id, content_hash, meta_hash, file_path, revision_count, created_by, created_at_sf, last_modified_by, last_modified_at, list_date, first_seen_snapshot, last_seen_snapshot, search)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, $11, $12, $13, $13, $14, $14, to_tsvector('simple', $15)) RETURNING id`,
      [orgId, p.type, p.fullName, p.parent ?? null, p.label ?? null, props?.id ?? null, hash, metaHash, p.path, props?.createdByName ?? null, props?.createdDate ?? null, by, at, snap, search],
    );
    await ctx.db.q('INSERT INTO component_revision(component_id, snapshot_id, content_hash, source, modified_by, modified_at) VALUES ($1, $2, $3, $4, $5, $6)', [row!.id, snap, hash, baseline ? 'baseline' : 'snapshot', by, at]);
    await linkTicketMentions(ctx, orgId, p);
    return 'created';
  }
  const same = existing.content_hash === hash && !existing.deleted_at;
  await ctx.db.q(
    `UPDATE component SET parent = $2, label = $3, sf_id = COALESCE($4, sf_id), content_hash = $5, meta_hash = $6, file_path = $7, last_modified_by = COALESCE($8, last_modified_by),
       last_modified_at = COALESCE($9, last_modified_at), list_date = $9, last_seen_snapshot = $10, deleted_at = NULL, search = to_tsvector('simple', $11),
       revision_count = revision_count + $12 WHERE id = $1`,
    [existing.id, p.parent ?? null, p.label ?? null, props?.id ?? null, hash, metaHash, p.path, by, at, snap, search, same ? 0 : 1],
  );
  if (same) return 'unchanged';
  await ctx.db.q('INSERT INTO component_revision(component_id, snapshot_id, content_hash, source, modified_by, modified_at) VALUES ($1, $2, $3, $4, $5, $6)', [existing.id, snap, hash, 'snapshot', by, at]);
  await linkTicketMentions(ctx, orgId, p);
  return 'changed';
}

/** Ticket keys written in code comments or descriptions (for example "// SUP-1234: guard null owner") link the component to the ticket. */
async function linkTicketMentions(ctx: Ctx, orgId: string, p: { type: string; fullName: string; content: string }): Promise<void> {
  const keys = new Set<string>();
  const src = TYPES[p.type]?.code ? (p.content.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g) ?? []).join('\n') : (p.content.match(/<description>[\s\S]*?<\/description>/g) ?? []).join('\n');
  for (const m of src.matchAll(TICKET_KEY)) if (!/^(UTF|ISO|SHA|API|HTTP|TLS|SSL)-/.test(m[1])) keys.add(m[1]);
  for (const k of [...keys].slice(0, 30)) {
    await ctx.db.q("INSERT INTO ticket_component(ticket_key, org_id, type, full_name, relation) VALUES ($1, $2, $3, $4, 'mentioned in source') ON CONFLICT DO NOTHING", [k, orgId, p.type, p.fullName]);
  }
}

async function loadAuditTrail(ctx: Ctx, conn: ReadConnection, orgId: string): Promise<string[]> {
  try {
    const last = await ctx.db.one<{ at: Date }>('SELECT max(created_at) AS at FROM setup_audit WHERE org_id = $1', [orgId]);
    const since = last?.at ? new Date(last.at).toISOString().replace(/\.\d+Z$/, 'Z') : new Date(Date.now() - 180 * 86400_000).toISOString().replace(/\.\d+Z$/, 'Z');
    const r = await conn.query(`SELECT Id, CreatedDate, CreatedBy.Name, Action, Section, Display FROM SetupAuditTrail WHERE CreatedDate >= ${since} ORDER BY CreatedDate DESC LIMIT 5000`, { trusted: true, maxRecords: 5000 });
    for (const x of r.records) {
      await ctx.db.q('INSERT INTO setup_audit(org_id, sf_id, created_at, created_by, action, section, display) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING', [orgId, x.Id, x.CreatedDate, x.CreatedBy?.Name ?? null, x.Action ?? null, x.Section ?? null, String(x.Display ?? '').slice(0, 1000)]);
    }
    return [];
  } catch (e) {
    return [`Setup Audit Trail not read: ${(e as Error).message}`];
  }
}

export const contentHash = sha256;
