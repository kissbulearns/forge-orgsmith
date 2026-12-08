import type { Ticket } from '../tickets/adapter';
import type { JobApi } from '../jobs';
import type { Analysis } from './agent';
import type { ChangeOp, FieldType } from './ops';
import type { Investigation } from './tools';

/**
 * Deterministic planner used when no model is configured (demo, or Azure not yet connected).
 * It understands common configuration requests and runs the same live, read-only investigation tools as
 * the model agent, so the evidence, impact and wiki grounding are real. It does not invent business rules.
 *
 * Understood requests (quote the values):
 *   - add picklist values "A", "B" to the <Field label or API name> field on <Object>
 *   - create a <text|number|checkbox|picklist|date|currency|percent|email|phone|url|long text> field "Label" on <Object> [with values "A", "B"]
 *   - make <Field> required on <Object> [when <Other field> is "Value"]
 *   - change the help text of <Field> on <Object> to "..."
 *   - rename the <Field> field on <Object> to "New label"
 *   - deactivate the validation rule <Name> on <Object>
 */

const quoted = (s: string): string[] => [...s.matchAll(/["“”']([^"“”']{1,120})["“”']/g)].map((m) => m[1].trim()).filter(Boolean);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const has = (text: string, phrase: string) => phrase.length > 1 && new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(phrase)}([^A-Za-z0-9_]|$)`, 'i').test(text);

interface Named {
  full_name: string;
  label: string | null;
}

function best<T extends Named>(text: string, items: T[], short: (x: T) => string): T | undefined {
  let pick: T | undefined;
  let len = 0;
  for (const it of items) {
    for (const cand of [it.full_name, short(it), it.label ?? '']) {
      if (cand && cand.length > len && has(text, cand)) {
        pick = it;
        len = cand.length;
      }
    }
  }
  return pick;
}

const TYPE_WORDS: [RegExp, FieldType][] = [
  [/long\s*text/i, 'LongTextArea'],
  [/multi-?select/i, 'MultiselectPicklist'],
  [/picklist|drop-?down/i, 'Picklist'],
  [/check\s*box|yes\/no|boolean/i, 'Checkbox'],
  [/date\s*time/i, 'DateTime'],
  [/\bdate\b/i, 'Date'],
  [/currency|amount/i, 'Currency'],
  [/percent/i, 'Percent'],
  [/number|numeric|integer/i, 'Number'],
  [/e-?mail/i, 'Email'],
  [/phone/i, 'Phone'],
  [/\burl\b|link/i, 'Url'],
  [/\btext\b/i, 'Text'],
];

const apiFromLabel = (label: string) => `${label.replace(/[^A-Za-z0-9 ]/g, '').trim().replace(/\s+/g, '_').replace(/^(\d)/, 'X$1').slice(0, 37) || 'New_Field'}__c`;

export async function planDemo(inv: Investigation, ticket: Ticket, api: JobApi, trace: any[]): Promise<Analysis> {
  const text = `${ticket.title}\n${ticket.description}`;
  const db = inv.ctx.db;
  const step = async (pct: number, msg: string) => {
    trace.push({ step: trace.length + 1, tool: msg });
    await api.progress(pct, msg);
  };

  await step(10, 'Reading the request and the wiki');
  const objects = await db.q<Named>("SELECT full_name, label FROM component WHERE org_id = $1 AND type = 'CustomObject' AND deleted_at IS NULL", [inv.sandboxId]);
  const obj = best(text, objects, (o) => o.full_name.replace(/__c$/, '').replace(/_/g, ' '));
  const wiki = await inv.searchWiki(text.slice(0, 300), undefined);
  const wikiLines = wiki.hits.slice(0, 3).map((h) => ({ statement: `The wiki (${h.module}, "${h.title}") says: ${h.text.replace(/\s+/g, ' ').slice(0, 260)}${h.text.length > 260 ? '…' : ''}`, evidence: [h.evidence] }));

  const base: Analysis = {
    schema: 'orgsmith.cr-analysis/1',
    summary: '',
    understanding: '',
    business_context: wiki.hits.length ? `Grounded in ${wiki.hits.length} wiki section(s) from the ${[...new Set(wiki.hits.map((h) => h.module))].join(' and ')} wiki.` : 'No wiki page covers this request; the analysis relies on the org itself.',
    current_state: [...wikiLines],
    impacted_components: [],
    options: [],
    recommendation: '',
    proposed_changes: [],
    risks: [],
    test_plan: [],
    rollback: '',
    assumptions: ['Production has the same configuration as the sandbox for the components named here; check the Drift view before release.'],
    open_questions: [],
    effort: 'S',
    confidence: 'medium',
  };

  if (!obj) {
    base.summary = 'The planner could not tell which object this request is about.';
    base.understanding = ticket.title;
    base.open_questions.push('Which object (for example Account or Order) does this request change? Name it in the description and run the analysis again.');
    base.confidence = 'low';
    return base;
  }

  await step(25, `Describing ${obj.full_name} in the sandbox`);
  const desc = await inv.describeObject(obj.full_name);
  if (desc.fields) base.current_state.push({ statement: `${obj.full_name} has ${desc.fields.length} fields and ${desc.recordTypes?.length ?? 0} active record types in the sandbox.`, evidence: [desc.evidence] });
  const fields = await db.q<Named>("SELECT full_name, label FROM component WHERE org_id = $1 AND type = 'CustomField' AND parent = $2 AND deleted_at IS NULL", [inv.sandboxId, obj.full_name]);
  const fieldIn = (t: string) => best(t, fields, (f) => f.full_name.split('.')[1]);
  const shortName = (f: Named) => f.full_name.split('.')[1];
  const values = quoted(text);
  const lower = text.toLowerCase();

  const impactOf = async (type: string, name: string) => {
    await step(55, `Checking what depends on ${name}`);
    const imp = await inv.impact(type, name);
    for (const d of imp.dependents.slice(0, 12)) base.impacted_components.push({ type: d.type, fullName: d.name, why: `Uses ${name} (${d.via}, ${d.depth} step${d.depth === 1 ? '' : 's'} away).`, evidence: [imp.evidence] });
    base.current_state.push({ statement: imp.dependents.length ? `${imp.dependents.length} component(s) depend on ${name}.` : `Nothing in the sandbox depends on ${name}.`, evidence: [imp.evidence] });
    return imp;
  };

  // ---- add picklist values ----
  if (/picklist value|add (the )?values?|new values?|add .* to the .* (picklist|list)/i.test(text) && !/(create|new|add an?) .*field/i.test(lower.replace(/new values?/g, ''))) {
    const f = fieldIn(text);
    if (!f || !values.length) {
      base.summary = 'A picklist change was asked for, but the field or the values could not be identified.';
      base.open_questions.push(`Which ${obj.full_name} field, and which exact values (in quotes)?`);
      base.confidence = 'low';
      return base;
    }
    const field = shortName(f);
    await step(35, `Reading ${f.full_name}`);
    const comp = await inv.getComponent('CustomField', f.full_name);
    const live = desc.fields?.find((x: any) => x.name.toLowerCase() === field.toLowerCase());
    const current: string[] = live?.values ?? [];
    const already = values.filter((v) => current.some((c) => c.toLowerCase() === v.toLowerCase()));
    const fresh = values.filter((v) => !already.includes(v));
    base.current_state.push({ statement: `${f.full_name} ("${f.label ?? field}") is a ${live?.type ?? 'picklist'} with ${current.length} active values${current.length ? `: ${current.slice(0, 12).join(', ')}${current.length > 12 ? ', …' : ''}` : ''}.`, evidence: [desc.evidence, comp.evidence] });
    if (already.length) base.current_state.push({ statement: `Already present: ${already.join(', ')}.`, evidence: [desc.evidence] });
    await step(45, 'Counting records per value');
    const dist = await inv.queryRecords(`SELECT ${field}, COUNT(Id) n FROM ${obj.full_name} GROUP BY ${field}`);
    if (dist.records) base.current_state.push({ statement: `Current use of the values: ${dist.records.slice(0, 10).map((r: any) => `${r[field] ?? '(blank)'} ${r.n ?? r.expr0}`).join(', ') || 'no records'}.`, evidence: [dist.evidence] });
    await impactOf('CustomField', f.full_name);
    base.summary = fresh.length ? `Add ${fresh.map((v) => `"${v}"`).join(', ')} to the picklist ${f.full_name}. No other configuration has to change.` : 'Every requested value already exists; nothing to change.';
    base.understanding = `Make ${fresh.join(', ') || values.join(', ')} selectable in "${f.label ?? field}" on ${obj.label ?? obj.full_name}.`;
    if (fresh.length) base.proposed_changes.push({ op: 'addPicklistValues', object: obj.full_name, field, values: fresh, includeRecordTypes: true });
    base.options.push({ title: 'Add the values to the field (recommended)', description: 'Extend the field’s own value list and make the values available on record types that list the field.', pros: ['Smallest change', 'No data change'], cons: ['Reports and automation that list values explicitly will not include the new ones automatically'] });
    base.recommendation = 'Add the values to the field and its record types in the sandbox, test the dependants listed above, then release through the normal pipeline.';
    base.risks.push({ risk: 'Automation or reports compare against a fixed list of values and ignore the new ones.', severity: 'medium', mitigation: 'Review the dependants listed in section 4 that read this field.' });
    base.test_plan.push({ step: `Open a ${obj.label ?? obj.full_name} record of each record type and pick each new value in "${f.label ?? field}".`, expected: 'The values are listed and the record saves.' }, { step: 'Run the main automation on a record that uses a new value.', expected: 'No error; behaviour as for comparable values.' });
    base.rollback = 'Deactivate the new values (do not delete them if records already use them).';
    base.confidence = wiki.hits.length ? 'high' : 'medium';
    return base;
  }

  // ---- deactivate a validation rule ----
  if (/(deactivate|disable|turn off|switch off).{0,40}validation rule/i.test(text)) {
    const rules = await db.q<Named>("SELECT full_name, label FROM component WHERE org_id = $1 AND type = 'ValidationRule' AND parent = $2 AND deleted_at IS NULL", [inv.sandboxId, obj.full_name]);
    const r = best(text, rules, (x) => x.full_name.split('.')[1]) ?? best(text, rules, (x) => x.full_name.split('.')[1].replace(/_/g, ' '));
    if (!r) {
      base.summary = 'A validation rule should be switched off, but the rule could not be identified.';
      base.open_questions.push(`Which validation rule on ${obj.full_name}? Existing rules: ${rules.map((x) => x.full_name.split('.')[1]).join(', ') || 'none'}.`);
      base.confidence = 'low';
      return base;
    }
    const comp = await inv.getComponent('ValidationRule', r.full_name);
    base.current_state.push({ statement: `The rule ${r.full_name} exists. Formula and message are in the evidence.`, evidence: [comp.evidence] });
    base.summary = `Deactivate the validation rule ${r.full_name}.`;
    base.understanding = `Stop ${r.full_name} from blocking saves on ${obj.full_name}.`;
    base.proposed_changes.push({ op: 'updateValidationRule', object: obj.full_name, name: r.full_name.split('.')[1], active: false });
    base.recommendation = 'Deactivate rather than delete, so the rule can be switched back on quickly.';
    base.risks.push({ risk: 'Records that the rule used to stop can now be saved.', severity: 'medium', mitigation: 'Agree the end date and a data check with the business owner.' });
    base.test_plan.push({ step: 'Save a record that the rule used to reject.', expected: 'It saves.' });
    base.rollback = 'Set the rule active again.';
    return base;
  }

  // ---- make a field required (validation rule) ----
  if (/\brequired\b|mandatory/i.test(text) && !/(create|new|add an?) .{0,30}field/i.test(text)) {
    const reqPart = text.split(/\bwhen\b|\bif\b/i)[0];
    const f = fieldIn(reqPart) ?? fieldIn(text);
    if (!f) {
      base.summary = 'A field should become required, but the field could not be identified.';
      base.open_questions.push(`Which ${obj.full_name} field?`);
      base.confidence = 'low';
      return base;
    }
    const field = shortName(f);
    const condPart = /\b(?:when|if)\b([\s\S]*)/i.exec(text)?.[1] ?? '';
    const cf = condPart ? fieldIn(condPart) : undefined;
    const cv = condPart ? quoted(condPart)[0] : undefined;
    await step(35, `Reading ${f.full_name}`);
    const comp = await inv.getComponent('CustomField', f.full_name);
    const live = desc.fields?.find((x: any) => x.name.toLowerCase() === field.toLowerCase());
    const cLive = cf ? desc.fields?.find((x: any) => x.name.toLowerCase() === shortName(cf).toLowerCase()) : undefined;
    base.current_state.push({ statement: `${f.full_name} ("${f.label ?? field}") is a ${live?.type ?? 'field'} and is ${live?.required ? 'already required' : 'optional'} today.`, evidence: [desc.evidence, comp.evidence] });
    const blankTest = live?.type === 'picklist' ? `ISBLANK(TEXT(${field}))` : `ISBLANK(${field})`;
    let cond = '';
    if (cf && cv) cond = cLive?.type === 'picklist' ? `ISPICKVAL(${shortName(cf)}, "${cv}")` : cLive?.type === 'boolean' ? `${shortName(cf)}` : `${shortName(cf)} = "${cv}"`;
    await step(45, 'Counting records that would fail the new rule');
    const where = `${field} = null${cf && cv && cLive?.type !== 'boolean' ? ` AND ${shortName(cf)} = '${cv.replace(/'/g, "\\'")}'` : ''}`;
    const cnt = await inv.queryRecords(`SELECT COUNT() FROM ${obj.full_name} WHERE ${where}`);
    if (cnt.totalSize !== undefined) base.current_state.push({ statement: `${cnt.totalSize} existing record(s) have no value${cond ? ' and meet the condition' : ''}. They will fail the rule on their next edit.`, evidence: [cnt.evidence] });
    await impactOf('CustomField', f.full_name);
    const name = `Require_${field.replace(/__c$/, '')}`.slice(0, 40).replace(/_+$/, '');
    base.summary = `Make "${f.label ?? field}" required${cond ? ` when ${shortName(cf!)} is "${cv}"` : ''} with a validation rule.`;
    base.understanding = `Users must fill in ${f.full_name}${cond ? ` when ${shortName(cf!)} is "${cv}"` : ''}.`;
    base.proposed_changes.push({ op: 'createValidationRule', object: obj.full_name, name, formula: cond ? `AND(${cond}, ${blankTest})` : blankTest, errorMessage: `Please fill in ${f.label ?? field}.`, errorField: field, description: `Created from ${ticket.key}.`, active: true });
    base.options.push({ title: 'Validation rule (recommended)', description: 'A rule that rejects the save when the field is empty' + (cond ? ' under the condition.' : '.'), pros: ['Can be conditional', 'Easy to switch off'], cons: ['Applies to integrations and data loads too'] }, { title: 'Required on the page layout', description: 'Mark the field required on the layout only.', pros: ['Does not affect integrations'], cons: ['Not enforced through the API or other layouts', 'Cannot be conditional'] });
    base.recommendation = 'Use a validation rule, and fix the existing blank records first so users are not surprised on their next edit.';
    base.risks.push({ risk: 'Integrations and data loads that leave the field empty start failing.', severity: 'high', mitigation: 'Check integration users before release; consider a bypass custom permission.' });
    if ((cnt.totalSize ?? 0) > 0) base.risks.push({ risk: `${cnt.totalSize} existing records will fail on their next edit.`, severity: 'medium', mitigation: 'Back-fill them before release.' });
    base.test_plan.push({ step: `Save a ${obj.label ?? obj.full_name} with "${f.label ?? field}" empty${cond ? ' and the condition true' : ''}.`, expected: 'The save is rejected with the message on the field.' }, { step: 'Save one with the field filled in.', expected: 'It saves.' });
    base.rollback = `Deactivate the validation rule ${name}.`;
    base.confidence = cf || !condPart ? 'high' : 'medium';
    if (condPart && !cf) base.open_questions.push('The condition could not be matched to a field; the rule was proposed without it.');
    return base;
  }

  // ---- help text / label ----
  if (/help ?text|rename|relabel|change the label/i.test(text)) {
    const f = fieldIn(text.split(/\bto\b/i)[0]) ?? fieldIn(text);
    const newText = values[values.length - 1];
    if (!f || !newText) {
      base.summary = 'A field text change was asked for, but the field or the new text could not be identified.';
      base.open_questions.push('Which field, and what exact new text (in quotes)?');
      base.confidence = 'low';
      return base;
    }
    const comp = await inv.getComponent('CustomField', f.full_name);
    base.current_state.push({ statement: `${f.full_name} is labelled "${f.label ?? shortName(f)}".`, evidence: [comp.evidence] });
    await impactOf('CustomField', f.full_name);
    const isHelp = /help ?text/i.test(text);
    base.summary = isHelp ? `Set the help text of ${f.full_name} to "${newText}".` : `Rename the label of ${f.full_name} to "${newText}". The API name stays the same.`;
    base.understanding = base.summary;
    base.proposed_changes.push(isHelp ? { op: 'updateField', object: obj.full_name, field: shortName(f), helpText: newText } : { op: 'updateField', object: obj.full_name, field: shortName(f), label: newText });
    base.recommendation = 'Text-only change; no code or data is affected because the API name does not change.';
    base.risks.push({ risk: isHelp ? 'None significant.' : 'Reports, list views and user guides show the old label in screenshots and training material.', severity: 'low', mitigation: isHelp ? '—' : 'Tell the users.' });
    base.test_plan.push({ step: 'Open a record and look at the field.', expected: isHelp ? 'The new help text shows on hover.' : 'The new label shows.' });
    base.rollback = 'Set the previous text again.';
    base.confidence = 'high';
    return base;
  }

  // ---- create a field ----
  if (/(create|add|new).{0,40}field/i.test(text)) {
    const label = values[0];
    const type = TYPE_WORDS.find(([re]) => re.test(text))?.[1] ?? 'Text';
    if (!label) {
      base.summary = 'A new field was asked for, but its label could not be identified.';
      base.open_questions.push('What is the field label (in quotes) and its type?');
      base.confidence = 'low';
      return base;
    }
    const apiName = apiFromLabel(label);
    const picks = type === 'Picklist' || type === 'MultiselectPicklist' ? values.slice(1) : undefined;
    await step(35, `Checking that ${apiName} is free`);
    const exists = await inv.searchComponents(apiName, ['CustomField']);
    const clash = exists.results.find((r: any) => r.full_name.toLowerCase() === `${obj.full_name}.${apiName}`.toLowerCase());
    base.current_state.push({ statement: clash ? `${obj.full_name}.${apiName} already exists.` : `${obj.full_name} has no field ${apiName} yet.`, evidence: [exists.evidence] });
    if (clash) {
      base.summary = `The field ${obj.full_name}.${apiName} already exists.`;
      base.open_questions.push('Should the existing field be changed instead?');
      return base;
    }
    const layouts = await db.q<Named>("SELECT full_name, label FROM component WHERE org_id = $1 AND type = 'Layout' AND full_name LIKE $2 || '-%' AND deleted_at IS NULL ORDER BY full_name LIMIT 3", [inv.sandboxId, obj.full_name]);
    const sets = await db.q<Named>("SELECT full_name, label FROM component WHERE org_id = $1 AND type = 'PermissionSet' AND deleted_at IS NULL ORDER BY full_name", [inv.sandboxId]);
    const ps = sets.find((p) => has(text, p.full_name) || (p.label && has(text, p.label))) ?? sets.find((p) => /sales|user|standard/i.test(p.full_name));
    base.summary = `Create the ${type} field "${label}" (${apiName}) on ${obj.full_name}${layouts[0] ? `, put it on the ${layouts[0].full_name} layout` : ''}${ps ? ` and give the ${ps.full_name} permission set edit access` : ''}.`;
    base.understanding = `Capture "${label}" on ${obj.label ?? obj.full_name}.`;
    base.proposed_changes.push({ op: 'createField', object: obj.full_name, apiName, label, type, values: picks?.length ? picks : type.includes('Picklist') ? ['Option 1'] : undefined, description: `Created from ${ticket.key}: ${ticket.title}`.slice(0, 250) });
    if (ps) base.proposed_changes.push({ op: 'grantFieldAccess', permissionSet: ps.full_name, object: obj.full_name, field: apiName, editable: true });
    if (layouts[0]) base.proposed_changes.push({ op: 'addFieldToLayout', layout: layouts[0].full_name, field: apiName, behavior: 'Edit' });
    if (!ps) base.open_questions.push('Which permission sets should see the new field? Without access, users will not see it.');
    if (type.includes('Picklist') && !picks?.length) base.open_questions.push('Which values should the picklist offer? "Option 1" is a placeholder.');
    base.recommendation = 'Create the field with a description, grant access through a permission set (not profiles), and add it to the main layout.';
    base.risks.push({ risk: 'Users without the permission set do not see the field.', severity: 'low', mitigation: 'Grant the permission set to the right users.' });
    base.test_plan.push({ step: `Open a ${obj.label ?? obj.full_name} record as a user with ${ps?.full_name ?? 'the permission set'}.`, expected: `"${label}" shows on the layout and can be edited.` });
    base.rollback = 'Remove the field from the layout and permission set; delete the field only if no data was entered.';
    base.confidence = 'high';
    return base;
  }

  base.summary = 'The planner did not recognise this kind of request.';
  base.understanding = ticket.title;
  base.open_questions.push('Without a model, Orgsmith understands: adding picklist values, creating a field, making a field required, changing help text or a label, and deactivating a validation rule. Rephrase with the values in quotes, or connect Azure OpenAI.');
  base.confidence = 'low';
  return base;
}
