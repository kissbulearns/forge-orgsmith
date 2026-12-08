import type { Ctx } from '../context';
import { getBlob } from '../db';
import { CHILD_ELEMENT, CHILD_PARENT_TYPE, composeContainer, fileFromName, NAMESPACE, TYPES } from '../metadata/types';
import { child, children, E, El, local, parseXml, text, writeDoc, writeEl } from '../sf/xml';
import { writeZip } from '../sf/zip';
import { sha256, stableJson } from '../util/misc';

/**
 * Change operations: the only way a change request turns into metadata.
 *
 * The model (or the demo planner) never writes XML. It proposes operations from this closed list; this
 * module checks each against the sandbox's stored metadata and produces the exact files. That keeps
 * output deterministic, reviewable as a diff and impossible to smuggle anything else through.
 *
 * NOTE FOR CODING AGENTS: to add an operation, add it to ChangeOp and OP_SCHEMA, implement it in apply(),
 * add a test in test/ops.test.ts, and describe it in docs/agents/CHANGE_OPS.md (the model reads OP_SCHEMA).
 */

export type FieldType = 'Text' | 'TextArea' | 'LongTextArea' | 'Number' | 'Currency' | 'Percent' | 'Checkbox' | 'Date' | 'DateTime' | 'Email' | 'Phone' | 'Url' | 'Picklist' | 'MultiselectPicklist';

export type ChangeOp =
  | { op: 'addPicklistValues'; object: string; field: string; values: string[]; includeRecordTypes?: boolean }
  | { op: 'createField'; object: string; apiName: string; label: string; type: FieldType; length?: number; precision?: number; scale?: number; values?: string[]; required?: boolean; description?: string; helpText?: string; defaultValue?: string }
  | { op: 'updateField'; object: string; field: string; label?: string; description?: string; helpText?: string; required?: boolean; length?: number }
  | { op: 'createValidationRule'; object: string; name: string; formula: string; errorMessage: string; errorField?: string; description?: string; active?: boolean }
  | { op: 'updateValidationRule'; object: string; name: string; formula?: string; errorMessage?: string; errorField?: string; description?: string; active?: boolean }
  | { op: 'grantFieldAccess'; permissionSet: string; object: string; field: string; editable: boolean }
  | { op: 'addFieldToLayout'; layout: string; field: string; section?: string; behavior?: 'Edit' | 'Readonly' | 'Required' }
  | { op: 'updateApexClass'; name: string; body: string };

/** JSON schema of the operations, given to the model. */
export const OP_SCHEMA = {
  oneOf: [
    { type: 'object', required: ['op', 'object', 'field', 'values'], properties: { op: { const: 'addPicklistValues' }, object: { type: 'string' }, field: { type: 'string', description: 'Field API name without the object' }, values: { type: 'array', items: { type: 'string' } }, includeRecordTypes: { type: 'boolean', description: 'Also make the values available on record types that list this field (default true)' } } },
    { type: 'object', required: ['op', 'object', 'apiName', 'label', 'type'], properties: { op: { const: 'createField' }, object: { type: 'string' }, apiName: { type: 'string', description: 'Ends with __c' }, label: { type: 'string' }, type: { enum: ['Text', 'TextArea', 'LongTextArea', 'Number', 'Currency', 'Percent', 'Checkbox', 'Date', 'DateTime', 'Email', 'Phone', 'Url', 'Picklist', 'MultiselectPicklist'] }, length: { type: 'integer' }, precision: { type: 'integer' }, scale: { type: 'integer' }, values: { type: 'array', items: { type: 'string' } }, required: { type: 'boolean' }, description: { type: 'string' }, helpText: { type: 'string' }, defaultValue: { type: 'string' } } },
    { type: 'object', required: ['op', 'object', 'field'], properties: { op: { const: 'updateField' }, object: { type: 'string' }, field: { type: 'string' }, label: { type: 'string' }, description: { type: 'string' }, helpText: { type: 'string' }, required: { type: 'boolean' }, length: { type: 'integer' } } },
    { type: 'object', required: ['op', 'object', 'name', 'formula', 'errorMessage'], properties: { op: { const: 'createValidationRule' }, object: { type: 'string' }, name: { type: 'string', description: 'API name, letters digits underscores' }, formula: { type: 'string', description: 'Error condition formula: TRUE means the record is rejected' }, errorMessage: { type: 'string' }, errorField: { type: 'string' }, description: { type: 'string' }, active: { type: 'boolean' } } },
    { type: 'object', required: ['op', 'object', 'name'], properties: { op: { const: 'updateValidationRule' }, object: { type: 'string' }, name: { type: 'string' }, formula: { type: 'string' }, errorMessage: { type: 'string' }, errorField: { type: 'string' }, description: { type: 'string' }, active: { type: 'boolean' } } },
    { type: 'object', required: ['op', 'permissionSet', 'object', 'field', 'editable'], properties: { op: { const: 'grantFieldAccess' }, permissionSet: { type: 'string' }, object: { type: 'string' }, field: { type: 'string' }, editable: { type: 'boolean' } } },
    { type: 'object', required: ['op', 'layout', 'field'], properties: { op: { const: 'addFieldToLayout' }, layout: { type: 'string', description: 'Layout full name, for example Account-Account Layout' }, field: { type: 'string' }, section: { type: 'string' }, behavior: { enum: ['Edit', 'Readonly', 'Required'] } } },
    { type: 'object', required: ['op', 'name', 'body'], properties: { op: { const: 'updateApexClass' }, name: { type: 'string' }, body: { type: 'string', description: 'The complete new class source' } } },
  ],
};

export interface ChangeFile {
  type: string;
  fullName: string;
  /** Content before the change (null when new). */
  before: string | null;
  after: string;
  beforeHash: string | null;
  afterHash: string;
  meta?: string;
  ops: number[];
}

const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,38}[A-Za-z0-9]$/;
const FIELD_API = /^[A-Za-z][A-Za-z0-9_]{0,37}__c$/;

/** Field XML keeps fullName first and the rest alphabetical, as Salesforce writes it. */
function sortField(el: El): El {
  const first = el.children.filter((c) => local(c.name) === 'fullName');
  const rest = el.children.filter((c) => local(c.name) !== 'fullName').sort((a, b) => local(a.name).localeCompare(local(b.name)));
  return { ...el, children: [...first, ...rest] };
}
function setLeaf(el: El, name: string, value: string | undefined): void {
  if (value === undefined) return;
  const c = child(el, name);
  if (c) c.text = value;
  else el.children.push(E(name, value));
}
const valueEl = (v: string): El => E('value', [E('fullName', v), E('default', 'false'), E('label', v)]);

interface State {
  ctx: Ctx;
  orgId: string;
  /** Current content per "Type:FullName" (lower-case key), loaded lazily, updated as operations apply. */
  files: Map<string, { type: string; fullName: string; before: string | null; content: string | null; meta?: string; ops: number[] }>;
}

async function load(s: State, type: string, fullName: string): Promise<{ type: string; fullName: string; before: string | null; content: string | null; meta?: string; ops: number[] }> {
  const k = `${type}:${fullName}`.toLowerCase();
  const have = s.files.get(k);
  if (have) return have;
  const row = await s.ctx.db.one<{ full_name: string; content_hash: string; meta_hash: string }>('SELECT full_name, content_hash, meta_hash FROM component WHERE org_id = $1 AND type = $2 AND lower(full_name) = lower($3) AND deleted_at IS NULL', [s.orgId, type, fullName]);
  const content = row ? ((await getBlob(s.ctx.db, row.content_hash)) ?? null) : null;
  const meta = row?.meta_hash ? await getBlob(s.ctx.db, row.meta_hash) : undefined;
  const f = { type, fullName: row?.full_name ?? fullName, before: content, content, meta, ops: [] as number[] };
  s.files.set(k, f);
  return f;
}

async function objectExists(s: State, obj: string): Promise<string> {
  const r = await s.ctx.db.one<{ full_name: string }>("SELECT full_name FROM component WHERE org_id = $1 AND type = 'CustomObject' AND lower(full_name) = lower($2) AND deleted_at IS NULL", [s.orgId, obj]);
  if (!r) throw new Error(`The object ${obj} is not in this sandbox's metadata. Refresh the sandbox or check the name.`);
  return r.full_name;
}

function fieldXml(op: Extract<ChangeOp, { op: 'createField' }>): El {
  const kids: El[] = [E('fullName', op.apiName)];
  const t = op.type;
  if (op.description) kids.push(E('description', op.description));
  if (op.helpText) kids.push(E('inlineHelpText', op.helpText));
  kids.push(E('label', op.label));
  if (t === 'Checkbox') kids.push(E('defaultValue', op.defaultValue === 'true' ? 'true' : 'false'));
  else if (op.defaultValue) kids.push(E('defaultValue', op.defaultValue));
  if (t === 'Text') kids.push(E('length', String(op.length ?? 255)));
  if (t === 'LongTextArea') kids.push(E('length', String(op.length ?? 32768)), E('visibleLines', '3'));
  if (t === 'Number' || t === 'Currency' || t === 'Percent') kids.push(E('precision', String(op.precision ?? 18)), E('scale', String(op.scale ?? (t === 'Number' ? 0 : 2))));
  if (t === 'MultiselectPicklist') kids.push(E('visibleLines', '4'));
  if (t !== 'Checkbox' && t !== 'LongTextArea' && t !== 'TextArea' && t !== 'MultiselectPicklist') kids.push(E('required', op.required ? 'true' : 'false'));
  kids.push(E('trackHistory', 'false'), E('type', t));
  if (t === 'Text' || t === 'Email' || t === 'Number') kids.push(E('unique', 'false'));
  if (t === 'Text' || t === 'Email' || t === 'Number') kids.push(E('externalId', 'false'));
  if (t === 'Picklist' || t === 'MultiselectPicklist') {
    if (!op.values?.length) throw new Error(`The picklist field ${op.apiName} needs at least one value.`);
    kids.push(E('valueSet', [E('restricted', 'true'), E('valueSetDefinition', [E('sorted', 'false'), ...op.values.map(valueEl)])]));
  }
  return sortField(E('fields', kids));
}

/** Applies operations in order. Throws with a plain message naming the operation that cannot apply. */
export async function applyOps(ctx: Ctx, orgId: string, ops: ChangeOp[]): Promise<{ files: ChangeFile[]; notes: string[] }> {
  const s: State = { ctx, orgId, files: new Map() };
  const notes: string[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    try {
      await applyOne(s, op, i, notes);
    } catch (e) {
      throw new Error(`Change ${i + 1} (${(op as any)?.op ?? '?'}): ${(e as Error).message}`);
    }
  }
  const files: ChangeFile[] = [];
  for (const f of s.files.values()) {
    if (f.content === null || f.content === f.before) continue;
    files.push({ type: f.type, fullName: f.fullName, before: f.before, after: f.content, beforeHash: f.before === null ? null : sha256(f.before), afterHash: sha256(f.content), meta: f.meta, ops: f.ops });
  }
  return { files, notes };
}

async function applyOne(s: State, op: ChangeOp, i: number, notes: string[]): Promise<void> {
  if (!op || typeof op !== 'object' || typeof (op as any).op !== 'string') throw new Error('Not an operation.');
  switch (op.op) {
    case 'addPicklistValues': {
      const obj = await objectExists(s, op.object);
      const f = await load(s, 'CustomField', `${obj}.${op.field}`);
      if (!f.content) throw new Error(`The field ${obj}.${op.field} does not exist.`);
      const el = parseXml(f.content);
      if (!['Picklist', 'MultiselectPicklist'].includes(text(el, 'type') ?? '')) throw new Error(`${obj}.${op.field} is not a picklist.`);
      const vs = child(el, 'valueSet');
      if (child(vs, 'valueSetName')) throw new Error(`${obj}.${op.field} uses a global value set (${text(vs, 'valueSetName')}). Add the values to that global value set instead.`);
      const def = child(vs, 'valueSetDefinition');
      if (!def) throw new Error(`${obj}.${op.field} has no value list in its metadata.`);
      const existing = new Set(children(def, 'value').map((v) => (text(v, 'fullName') ?? '').toLowerCase()));
      const fresh = (op.values ?? []).map((v) => String(v).trim()).filter((v) => v && !existing.has(v.toLowerCase()));
      if (!fresh.length) throw new Error('Every value is already in the picklist.');
      for (const v of fresh) {
        if (v.length > 255) throw new Error('A picklist value can be at most 255 characters.');
        def.children.push(valueEl(v));
      }
      f.content = `${writeEl(el)}\n`;
      f.ops.push(i);
      if (op.includeRecordTypes !== false) {
        const rts = await s.ctx.db.q<{ full_name: string }>("SELECT full_name FROM component WHERE org_id = $1 AND type = 'RecordType' AND parent = $2 AND deleted_at IS NULL", [s.orgId, obj]);
        for (const rt of rts) {
          const r = await load(s, 'RecordType', rt.full_name);
          if (!r.content) continue;
          const rel = parseXml(r.content);
          const pv = children(rel, 'picklistValues').find((p) => (text(p, 'picklist') ?? '').toLowerCase() === op.field.toLowerCase());
          if (!pv) continue;
          const have = new Set(children(pv, 'values').map((v) => (text(v, 'fullName') ?? '').toLowerCase()));
          let added = 0;
          for (const v of fresh) if (!have.has(v.toLowerCase())) {
            pv.children.push(E('values', [E('fullName', v), E('default', 'false')]));
            added++;
          }
          if (added) {
            r.content = `${writeEl(rel)}\n`;
            r.ops.push(i);
            notes.push(`The new values were also made available on the record type ${rt.full_name}.`);
          }
        }
      }
      return;
    }
    case 'createField': {
      const obj = await objectExists(s, op.object);
      if (!FIELD_API.test(op.apiName)) throw new Error(`"${op.apiName}" is not a valid custom field API name (letters, digits, underscores, ending in __c).`);
      if (!op.label?.trim()) throw new Error('The field needs a label.');
      const f = await load(s, 'CustomField', `${obj}.${op.apiName}`);
      if (f.content) throw new Error(`The field ${obj}.${op.apiName} already exists.`);
      f.content = `${writeEl(fieldXml({ ...op, label: op.label.trim().slice(0, 40) }))}\n`;
      f.ops.push(i);
      return;
    }
    case 'updateField': {
      const obj = await objectExists(s, op.object);
      const f = await load(s, 'CustomField', `${obj}.${op.field}`);
      if (!f.content) throw new Error(`The field ${obj}.${op.field} does not exist.`);
      const el = parseXml(f.content);
      setLeaf(el, 'label', op.label?.slice(0, 40));
      setLeaf(el, 'description', op.description);
      setLeaf(el, 'inlineHelpText', op.helpText?.slice(0, 510));
      if (op.required !== undefined) {
        if (text(el, 'type') === 'Checkbox') throw new Error('A checkbox cannot be required.');
        setLeaf(el, 'required', String(op.required));
      }
      if (op.length !== undefined) {
        const cur = Number(text(el, 'length') ?? 0);
        if (op.length < cur) throw new Error(`Shortening a field (${cur} to ${op.length}) can cut existing data. Not allowed here.`);
        setLeaf(el, 'length', String(op.length));
      }
      f.content = `${writeEl(sortField(el))}\n`;
      f.ops.push(i);
      return;
    }
    case 'createValidationRule':
    case 'updateValidationRule': {
      const obj = await objectExists(s, op.object);
      if (!API_NAME.test(op.name) || /__/.test(op.name)) throw new Error(`"${op.name}" is not a valid validation rule name.`);
      const f = await load(s, 'ValidationRule', `${obj}.${op.name}`);
      let el: El;
      if (op.op === 'createValidationRule') {
        if (f.content) throw new Error(`The validation rule ${obj}.${op.name} already exists.`);
        if (!op.formula?.trim() || !op.errorMessage?.trim()) throw new Error('A validation rule needs a formula and an error message.');
        el = E('validationRules', [E('fullName', op.name), E('active', op.active === false ? 'false' : 'true')]);
      } else {
        if (!f.content) throw new Error(`The validation rule ${obj}.${op.name} does not exist.`);
        el = parseXml(f.content);
        if (op.active !== undefined) setLeaf(el, 'active', String(op.active));
      }
      setLeaf(el, 'description', op.description);
      setLeaf(el, 'errorConditionFormula', op.formula);
      setLeaf(el, 'errorDisplayField', op.errorField);
      setLeaf(el, 'errorMessage', op.errorMessage?.slice(0, 255));
      f.content = `${writeEl(sortField(el))}\n`;
      f.ops.push(i);
      return;
    }
    case 'grantFieldAccess': {
      const obj = await objectExists(s, op.object);
      const fieldName = `${obj}.${op.field}`;
      const fld = await load(s, 'CustomField', fieldName);
      if (!fld.content) throw new Error(`The field ${fieldName} does not exist (or is created by an earlier change: put that change first).`);
      const ps = await load(s, 'PermissionSet', op.permissionSet);
      if (!ps.content) throw new Error(`The permission set ${op.permissionSet} does not exist.`);
      const root = parseXml(ps.content);
      const existing = children(root, 'fieldPermissions').find((fp) => (text(fp, 'field') ?? '').toLowerCase() === fieldName.toLowerCase());
      const fp = E('fieldPermissions', [E('editable', String(!!op.editable)), E('field', fieldName), E('readable', 'true')]);
      if (existing) existing.children = fp.children;
      else insertSorted(root, fp, (e) => text(e, 'field') ?? '');
      ps.content = writeDoc(root);
      ps.ops.push(i);
      return;
    }
    case 'addFieldToLayout': {
      const lay = await load(s, 'Layout', op.layout);
      if (!lay.content) throw new Error(`The layout ${op.layout} does not exist.`);
      const obj = op.layout.split('-')[0];
      const fld = await load(s, 'CustomField', `${obj}.${op.field}`);
      if (!fld.content && /__c$/.test(op.field)) throw new Error(`The field ${obj}.${op.field} does not exist (or is created by a later change: put it first).`);
      const root = parseXml(lay.content);
      if (root.children.some((sec) => local(sec.name) === 'layoutSections' && JSON.stringify(sec).includes(`"text":"${op.field}"`))) throw new Error(`${op.field} is already on the layout.`);
      const sections = children(root, 'layoutSections');
      const target = sections.find((sec) => op.section && (text(sec, 'label') ?? '').toLowerCase() === op.section.toLowerCase()) ?? sections.find((sec) => children(sec, 'layoutColumns').length > 0);
      if (!target) throw new Error('The layout has no section to add the field to.');
      const col = children(target, 'layoutColumns')[0];
      col.children.push(E('layoutItems', [E('behavior', op.behavior ?? 'Edit'), E('field', op.field)]));
      lay.content = writeDoc(root);
      lay.ops.push(i);
      return;
    }
    case 'updateApexClass': {
      const f = await load(s, 'ApexClass', op.name);
      if (!f.content) throw new Error(`The class ${op.name} does not exist in this sandbox.`);
      if (!op.body || op.body.length > 1_000_000) throw new Error('The class body is empty or too large.');
      if (!new RegExp(`\\bclass\\s+${op.name}\\b`, 'i').test(op.body)) throw new Error(`The new body does not declare class ${op.name}.`);
      f.content = op.body.replace(/\r\n/g, '\n');
      f.ops.push(i);
      return;
    }
    default:
      throw new Error(`Unknown operation "${(op as any).op}".`);
  }
}

function insertSorted(root: El, el: El, key: (e: El) => string): void {
  const name = local(el.name);
  const same = root.children.filter((c) => local(c.name) === name);
  if (same.length) {
    const after = same.filter((c) => key(c).toLowerCase() < key(el).toLowerCase()).pop();
    const idx = after ? root.children.indexOf(after) + 1 : root.children.indexOf(same[0]);
    root.children.splice(idx, 0, el);
    return;
  }
  // Top-level elements are alphabetical in permission sets.
  const idx = root.children.findIndex((c) => local(c.name).localeCompare(name) > 0);
  root.children.splice(idx < 0 ? root.children.length : idx, 0, el);
}

// ---------- packaging ----------

/** Builds a metadata-format deploy package (singlePackage) from the changed files. */
export function buildPackage(files: ChangeFile[], apiVersion: string): { zip: Buffer; manifest: Record<string, string[]> } {
  const out = new Map<string, string>();
  const manifest: Record<string, string[]> = {};
  const containers = new Map<string, { type: 'CustomObject' | 'CustomLabels'; blocks: string[] }>();
  for (const f of files) {
    (manifest[f.type] ??= []).push(f.fullName);
    const parentType = CHILD_PARENT_TYPE[f.type];
    if (parentType) {
      const parent = parentType === 'CustomLabels' ? 'CustomLabels' : f.fullName.split('.')[0];
      const key = `${parentType}:${parent}`;
      if (!containers.has(key)) containers.set(key, { type: parentType as 'CustomObject', blocks: [] });
      containers.get(key)!.blocks.push(f.after);
      continue;
    }
    const info = TYPES[f.type];
    if (!info) throw new Error(`Deploying ${f.type} is not supported yet.`);
    const path = `${info.folder}/${fileFromName(f.fullName)}.${info.suffix}`;
    out.set(path, f.after);
    if (info.meta) out.set(`${path}-meta.xml`, f.meta ?? defaultMeta(f.type, apiVersion));
  }
  for (const [key, c] of containers) {
    const name = key.slice(key.indexOf(':') + 1);
    const info = TYPES[c.type];
    out.set(`${info.folder}/${fileFromName(name)}.${info.suffix}`, composeContainer(c.type, undefined, c.blocks));
  }
  const types = Object.entries(manifest)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, members]) => E('types', [...[...new Set(members)].sort().map((m) => E('members', m)), E('name', name)]));
  out.set('package.xml', writeDoc(E('Package', [...types, E('version', apiVersion)], { xmlns: NAMESPACE })));
  const zip = writeZip(new Map([...out.entries()].sort(([a], [b]) => a.localeCompare(b))));
  return { zip, manifest };
}

function defaultMeta(type: string, apiVersion: string): string {
  return writeDoc(E(type, [E('apiVersion', apiVersion), E('status', 'Active')], { xmlns: NAMESPACE }));
}

/** The hash an approval is bound to: the operations and the exact files (before and after). */
export function packageHash(ops: ChangeOp[], files: ChangeFile[]): string {
  return sha256(stableJson({ ops, files: files.map((f) => ({ type: f.type, fullName: f.fullName, beforeHash: f.beforeHash, afterHash: f.afterHash })) }));
}

export function describeOp(op: ChangeOp): string {
  switch (op.op) {
    case 'addPicklistValues':
      return `Add ${op.values.map((v) => `"${v}"`).join(', ')} to the picklist ${op.object}.${op.field}`;
    case 'createField':
      return `Create the ${op.type} field ${op.object}.${op.apiName} ("${op.label}")${op.required ? ', required' : ''}`;
    case 'updateField':
      return `Update the field ${op.object}.${op.field} (${Object.keys(op).filter((k) => !['op', 'object', 'field'].includes(k)).join(', ')})`;
    case 'createValidationRule':
      return `Create the validation rule ${op.object}.${op.name}`;
    case 'updateValidationRule':
      return `Update the validation rule ${op.object}.${op.name}${op.active === false ? ' (deactivate)' : ''}`;
    case 'grantFieldAccess':
      return `Give the permission set ${op.permissionSet} ${op.editable ? 'edit' : 'read'} access to ${op.object}.${op.field}`;
    case 'addFieldToLayout':
      return `Add ${op.field} to the layout ${op.layout}`;
    case 'updateApexClass':
      return `Replace the source of the Apex class ${op.name}`;
    default:
      return 'Unknown change';
  }
}

export { CHILD_ELEMENT };
