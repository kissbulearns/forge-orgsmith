import { children, descendants, El, local, parseXml, text } from '../sf/xml';

/**
 * Deterministic rules (spec §14.2). They run on every refresh, cost nothing and need no model.
 * Each rule returns findings with line numbers where they make sense (Apex).
 *
 * NOTE FOR CODING AGENTS: to add a rule, add an entry to RULES with a stable id (never reuse an id),
 * a severity and a check. Add a unit test in test/rules.test.ts with a positive and a negative example.
 * See docs/agents/RULES.md.
 */

export type Severity = 'high' | 'medium' | 'low';

export interface RawFinding {
  ruleId: string;
  severity: Severity;
  category: string;
  title: string;
  message: string;
  lineStart?: number;
  lineEnd?: number;
  /** Text that identifies the occurrence, used for the fingerprint so it survives line shifts. */
  anchor: string;
}

export interface RuleDef {
  id: string;
  types: string[];
  severity: Severity;
  category: 'Performance' | 'Reliability' | 'Security' | 'Maintainability' | 'Data quality';
  title: string;
  why: string;
  check: (src: string, ctx: { fullName: string; type: string }) => Omit<RawFinding, 'ruleId' | 'severity' | 'category' | 'title'>[];
}

// ---------- Apex helpers ----------

/** Replaces comments with spaces (keeping newlines) so positions and line numbers stay right. */
export function blankComments(src: string, blankStrings = false): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (; i < stop; i++) out += src[i] === '\n' ? '\n' : ' ';
    } else if (c === "'") {
      out += c;
      i++;
      while (i < src.length && src[i] !== "'" && src[i] !== '\n') {
        if (src[i] === '\\') {
          out += blankStrings ? '  ' : src.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += blankStrings ? ' ' : src[i];
        i++;
      }
      if (i < src.length) {
        out += src[i];
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export const lineAt = (src: string, pos: number): number => {
  let n = 1;
  for (let i = 0; i < pos && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
};
const lineText = (src: string, line: number): string => (src.split('\n')[line - 1] ?? '').trim();

function matchClose(src: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === o) depth++;
    else if (src[i] === c) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Body ranges [start, end] of for / while / do loops, in a source with comments and strings blanked. */
export function loopBodies(code: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of code.matchAll(/\b(for|while)\s*\(/g)) {
    const paren = code.indexOf('(', m.index!);
    const close = matchClose(code, paren, '(', ')');
    if (close < 0) continue;
    const after = code.slice(close + 1).match(/^\s*/)![0].length + close + 1;
    if (code[after] === '{') {
      const end = matchClose(code, after, '{', '}');
      if (end > 0) out.push([after, end]);
    } else {
      const semi = code.indexOf(';', after);
      if (semi > 0 && m[1] === 'for') out.push([after, semi]);
    }
  }
  for (const m of code.matchAll(/\bdo\s*\{/g)) {
    const open = code.indexOf('{', m.index!);
    const end = matchClose(code, open, '{', '}');
    if (end > 0) out.push([open, end]);
  }
  return out;
}

const inRanges = (pos: number, ranges: [number, number][]): boolean => ranges.some(([a, b]) => pos > a && pos < b);
const ID_LITERAL = /'((?:00|0[1-9A-Za-z]|a[0-9A-Za-z])[A-Za-z0-9]{13}(?:[A-Za-z0-9]{3})?)'/g;
const looksLikeId = (s: string): boolean => (s.length === 15 || s.length === 18) && /[0-9]/.test(s) && /[A-Za-z]/.test(s.slice(3)) && !/^[a-z]+$/i.test(s.slice(3));

function apexOccurrences(src: string, re: RegExp, within?: [number, number][]): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  for (const m of src.matchAll(re)) {
    if (within && !inRanges(m.index!, within)) continue;
    const line = lineAt(src, m.index!);
    out.push({ line, text: lineText(src, line) });
  }
  return out;
}

// ---------- Flow helpers ----------

/** Element name -> names of the elements it leads to. */
function flowGraph(root: El): Map<string, string[]> {
  const g = new Map<string, string[]>();
  for (const el of root.children) {
    const name = text(el, 'name');
    if (!name) continue;
    const targets = descendants(el, 'targetReference').map((t) => t.text.trim());
    g.set(name, targets);
  }
  return g;
}

// ---------- rules ----------

export const RULES: RuleDef[] = [
  {
    id: 'APX-001',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'high',
    category: 'Performance',
    title: 'SOQL query inside a loop',
    why: 'Each loop pass runs a query. With 200 records in a trigger this hits the limit of 100 queries per transaction.',
    check(src) {
      const code = blankComments(src);
      return apexOccurrences(code, /\[\s*select\b|\bDatabase\s*\.\s*query\s*\(/gi, loopBodies(blankComments(src, true))).map((o) => ({ message: 'Move the query before the loop: collect the ids first, query once, then use a Map.', lineStart: o.line, lineEnd: o.line, anchor: o.text }));
    },
  },
  {
    id: 'APX-002',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'high',
    category: 'Performance',
    title: 'DML statement inside a loop',
    why: 'Each loop pass writes to the database. The limit is 150 DML statements per transaction.',
    check(src) {
      const code = blankComments(src, true);
      return apexOccurrences(code, /\b(insert|update|upsert|delete|undelete)\s+(?!\s*\()[A-Za-z_\[]|\bDatabase\s*\.\s*(insert|update|upsert|delete|undelete)\s*\(/gi, loopBodies(code)).map((o) => ({ message: 'Add the records to a list inside the loop and write the list once after it.', lineStart: o.line, lineEnd: o.line, anchor: o.text }));
    },
  },
  {
    id: 'APX-003',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'medium',
    category: 'Reliability',
    title: 'Hard-coded record id',
    why: 'Record ids differ between production and sandboxes, so the code behaves differently after a refresh or deployment.',
    check(src) {
      const code = blankComments(src);
      const out: ReturnType<RuleDef['check']> = [];
      for (const m of code.matchAll(ID_LITERAL)) {
        if (!looksLikeId(m[1])) continue;
        const line = lineAt(code, m.index!);
        out.push({ message: `The id '${m[1]}' is written into the code. Look it up by a stable key (DeveloperName, a custom setting or custom metadata).`, lineStart: line, lineEnd: line, anchor: m[1] });
      }
      return out;
    },
  },
  {
    id: 'APX-004',
    types: ['ApexClass'],
    severity: 'medium',
    category: 'Security',
    title: 'Class does not declare its sharing',
    why: 'Without "with sharing" or "inherited sharing", the class may run with the caller’s or system sharing and show records a user should not see.',
    check(src) {
      const code = blankComments(src, true);
      const m = /^\s*((?:@\w+(?:\([^)]*\))?\s*)*)((?:public|global|private)\s+)?((?:virtual|abstract)\s+)?class\s+(\w+)/im.exec(code);
      if (!m || /@istest/i.test(m[1] ?? '') || /\b(with|without|inherited)\s+sharing\b/i.test(code.slice(m.index!, m.index! + m[0].length + 80))) return [];
      if (/^\s*(public|global)?\s*interface\b/im.test(code)) return [];
      const line = lineAt(code, m.index! + m[0].length - m[4].length);
      return [{ message: `Declare "with sharing" (or "inherited sharing") on ${m[4]}, unless it must deliberately bypass sharing; then say why in a comment.`, lineStart: line, lineEnd: line, anchor: `class ${m[4]}` }];
    },
  },
  {
    id: 'APX-005',
    types: ['ApexClass'],
    severity: 'medium',
    category: 'Security',
    title: 'Class runs without sharing',
    why: '"without sharing" ignores the sharing model. That is sometimes right, but it should be a reviewed decision.',
    check(src) {
      const code = blankComments(src, true);
      return apexOccurrences(code, /\bwithout\s+sharing\b/gi).map((o) => ({ message: 'Check that bypassing sharing is intended and documented.', lineStart: o.line, lineEnd: o.line, anchor: o.text }));
    },
  },
  {
    id: 'APX-006',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'medium',
    category: 'Reliability',
    title: 'Empty catch block',
    why: 'Errors are swallowed silently, so failures go unnoticed and data can be left half-updated.',
    check(src) {
      const code = blankComments(src, true);
      return apexOccurrences(code, /\bcatch\s*\([^)]*\)\s*\{\s*\}/gi).map((o) => ({ message: 'Log the error, rethrow it, or add a comment explaining why it is safe to ignore.', lineStart: o.line, lineEnd: o.line, anchor: o.text }));
    },
  },
  {
    id: 'APX-007',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'low',
    category: 'Maintainability',
    title: 'Debug statements left in code',
    why: 'System.debug calls cost CPU time and can write sensitive values to debug logs.',
    check(src) {
      const code = blankComments(src, true);
      const all = apexOccurrences(code, /\bSystem\s*\.\s*debug\s*\(/gi);
      if (!all.length) return [];
      return [{ message: `${all.length} System.debug call${all.length === 1 ? '' : 's'}. Remove them or guard them behind a logging setting.`, lineStart: all[0].line, lineEnd: all[all.length - 1].line, anchor: `debug x${Math.min(all.length, 10)}` }];
    },
  },
  {
    id: 'APX-008',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'high',
    category: 'Security',
    title: 'Dynamic SOQL built by joining text',
    why: 'Text joined into a query can be used for SOQL injection if any part comes from a user.',
    check(src) {
      const code = blankComments(src);
      if (/escapeSingleQuotes/i.test(code)) return [];
      const out: ReturnType<RuleDef['check']> = [];
      for (const m of code.matchAll(/\bDatabase\s*\.\s*(query|countQuery|getQueryLocator)\s*\(([^;]*)\)\s*;/gi)) {
        const arg = m[2];
        const variable = /^\s*(\w+)\s*$/.exec(arg)?.[1];
        const joined = /'\s*\+|\+\s*'/.test(arg) || (variable && new RegExp(`\\b${variable}\\s*(\\+=|=)[^;]*(\\+|'\\s*\\+)`, 'i').test(code) && new RegExp(`\\b${variable}\\s*(\\+=|=)[^;]*select`, 'i').test(code));
        if (!joined) continue;
        const line = lineAt(code, m.index!);
        out.push({ message: 'Use bind variables (:name) or String.escapeSingleQuotes on every user-supplied value.', lineStart: line, lineEnd: line, anchor: lineText(code, line) });
      }
      return out;
    },
  },
  {
    id: 'APX-009',
    types: ['ApexClass'],
    severity: 'low',
    category: 'Reliability',
    title: 'Test class without assertions',
    why: 'A test that asserts nothing only raises coverage; it does not prove the code works.',
    check(src) {
      const code = blankComments(src, true);
      if (!/@istest/i.test(code) || /\b(System\s*\.\s*)?assert\w*\s*\(|\bAssert\s*\.\s*\w+\s*\(/i.test(code)) return [];
      return [{ message: 'Add assertions on the outcome (records changed, values computed, errors raised).', lineStart: 1, lineEnd: 1, anchor: 'no-asserts' }];
    },
  },
  {
    id: 'APX-010',
    types: ['ApexClass', 'ApexTrigger'],
    severity: 'low',
    category: 'Reliability',
    title: 'Hard-coded Salesforce address',
    why: 'Org addresses differ between production and sandboxes and change with My Domain.',
    check(src) {
      const code = blankComments(src);
      return apexOccurrences(code, /'https?:\/\/[^']*(salesforce|force)\.com[^']*'/gi).map((o) => ({ message: 'Use URL.getOrgDomainUrl() or a named credential instead.', lineStart: o.line, lineEnd: o.line, anchor: o.text }));
    },
  },
  {
    id: 'TRG-001',
    types: ['ApexTrigger'],
    severity: 'medium',
    category: 'Maintainability',
    title: 'Logic written directly in the trigger',
    why: 'Logic in the trigger body cannot be reused, ordered or switched off; one handler class per object is the usual pattern.',
    check(src) {
      const code = blankComments(src, true);
      const body = code.slice(code.indexOf('{') + 1, code.lastIndexOf('}'));
      const lines = body.split('\n').filter((l) => l.trim()).length;
      const heavy = /\[\s*select\b|\b(insert|update|upsert|delete)\s+\w/i.test(body);
      if (lines <= 12 && !heavy) return [];
      return [{ message: `The trigger body has ${lines} lines${heavy ? ' with queries or DML' : ''}. Move the logic into a handler class and call it from here.`, lineStart: 1, lineEnd: lineAt(code, code.lastIndexOf('}')), anchor: 'trigger-logic' }];
    },
  },
  {
    id: 'TRG-002',
    types: ['ApexTrigger', 'ApexClass'],
    severity: 'high',
    category: 'Reliability',
    title: 'Only the first record of the trigger is handled',
    why: 'Trigger.new[0] ignores the other records when data is loaded or updated in bulk.',
    check(src) {
      const code = blankComments(src, true);
      return apexOccurrences(code, /\bTrigger\s*\.\s*(new|old)\s*\[\s*0\s*\]/gi).map((o) => ({ message: 'Loop over Trigger.new (or Trigger.newMap) so every record in the batch is handled.', lineStart: o.line, lineEnd: o.line, anchor: o.text }));
    },
  },
  {
    id: 'FLW-001',
    types: ['Flow'],
    severity: 'high',
    category: 'Performance',
    title: 'Get, create, update or delete records inside a loop',
    why: 'Each loop pass runs a query or a write; bulk changes hit the per-transaction limits.',
    check(src) {
      const root = parseXml(src);
      const g = flowGraph(root);
      const kinds = new Map<string, string>();
      for (const el of root.children) {
        const k = local(el.name);
        if (['recordLookups', 'recordUpdates', 'recordCreates', 'recordDeletes'].includes(k)) kinds.set(text(el, 'name') ?? '', k);
      }
      const out: ReturnType<RuleDef['check']> = [];
      for (const loop of children(root, 'loops')) {
        const name = text(loop, 'name');
        const start = loop.children.find((c) => local(c.name) === 'nextValueConnector');
        const first = start ? text(start, 'targetReference') : undefined;
        if (!name || !first) continue;
        const seen = new Set<string>();
        const stack = [first];
        while (stack.length) {
          const n = stack.pop()!;
          if (n === name || seen.has(n)) continue;
          seen.add(n);
          if (kinds.has(n)) out.push({ message: `"${n}" (${kinds.get(n)!.replace('record', '').toLowerCase()}) runs on every pass of the loop "${name}". Collect records in a collection variable and do one operation after the loop.`, anchor: `${name}>${n}` });
          stack.push(...(g.get(n) ?? []));
        }
      }
      return out;
    },
  },
  {
    id: 'FLW-002',
    types: ['Flow'],
    severity: 'medium',
    category: 'Reliability',
    title: 'Data change without a fault path',
    why: 'When a write fails the user sees a generic error and nothing records why.',
    check(src) {
      const root = parseXml(src);
      const out: ReturnType<RuleDef['check']> = [];
      for (const el of root.children) {
        const k = local(el.name);
        if (!['recordUpdates', 'recordCreates', 'recordDeletes', 'actionCalls'].includes(k)) continue;
        if (el.children.some((c) => local(c.name) === 'faultConnector')) continue;
        const name = text(el, 'name') ?? '?';
        out.push({ message: `Add a fault path to "${name}" that logs the error or shows a clear message.`, anchor: name });
      }
      return out;
    },
  },
  {
    id: 'FLW-003',
    types: ['Flow'],
    severity: 'medium',
    category: 'Reliability',
    title: 'Hard-coded record id in a flow',
    why: 'Record ids differ between production and sandboxes.',
    check(src) {
      const out: ReturnType<RuleDef['check']> = [];
      for (const m of src.matchAll(/<stringValue>((?:00|0[1-9A-Za-z]|a[0-9A-Za-z])[A-Za-z0-9]{13}(?:[A-Za-z0-9]{3})?)<\/stringValue>/g)) {
        if (looksLikeId(m[1])) out.push({ message: `The id ${m[1]} is written into the flow. Look the record up by a stable key instead.`, anchor: m[1] });
      }
      return out;
    },
  },
  {
    id: 'FLW-004',
    types: ['Flow'],
    severity: 'low',
    category: 'Performance',
    title: 'Record-triggered flow with no entry conditions',
    why: 'The flow runs on every save of every record of the object.',
    check(src) {
      const root = parseXml(src);
      const start = children(root, 'start')[0];
      if (!start || !text(start, 'recordTriggerType')) return [];
      if (start.children.some((c) => ['filters', 'filterFormula'].includes(local(c.name)))) return [];
      return [{ message: 'Add entry conditions so the flow runs only when the fields it cares about change.', anchor: 'start' }];
    },
  },
  {
    id: 'VR-001',
    types: ['ValidationRule'],
    severity: 'medium',
    category: 'Reliability',
    title: 'Hard-coded id or profile name in a validation rule',
    why: 'Ids and profile names differ between orgs or change over time; the rule silently stops working.',
    check(src) {
      const root = parseXml(src);
      const f = text(root, 'errorConditionFormula') ?? '';
      const out: ReturnType<RuleDef['check']> = [];
      if (/\$Profile\.Name/i.test(f)) out.push({ message: 'Use a custom permission ($Permission.X) instead of $Profile.Name.', anchor: 'profile' });
      for (const m of f.matchAll(/"((?:00|0[1-9A-Za-z]|a[0-9A-Za-z])[A-Za-z0-9]{13}(?:[A-Za-z0-9]{3})?)"/g)) if (looksLikeId(m[1])) out.push({ message: `The id ${m[1]} is written into the formula.`, anchor: m[1] });
      return out;
    },
  },
  {
    id: 'VR-002',
    types: ['ValidationRule'],
    severity: 'low',
    category: 'Data quality',
    title: 'Validation rule cannot be bypassed for data loads',
    why: 'Integrations and data migrations often need to switch rules off; without a bypass they fail.',
    check(src) {
      const root = parseXml(src);
      if (text(root, 'active') === 'false') return [];
      const f = text(root, 'errorConditionFormula') ?? '';
      if (/\$(Permission|Setup|User)\./i.test(f)) return [];
      return [{ message: 'Consider a bypass, for example NOT($Permission.Bypass_Validation) && (...).', anchor: 'bypass' }];
    },
  },
  {
    id: 'SEC-001',
    types: ['PermissionSet'],
    severity: 'high',
    category: 'Security',
    title: 'Permission set grants Modify All Data or View All Data',
    why: 'These permissions bypass sharing and field security for every object.',
    check(src) {
      const root = parseXml(src);
      const out: ReturnType<RuleDef['check']> = [];
      for (const up of children(root, 'userPermissions')) {
        const name = text(up, 'name');
        if (text(up, 'enabled') === 'true' && (name === 'ModifyAllData' || name === 'ViewAllData')) out.push({ message: `${name} is enabled. Grant object-level access instead, unless this is an administrator set.`, anchor: name });
      }
      return out;
    },
  },
  {
    id: 'SEC-002',
    types: ['PermissionSet'],
    severity: 'medium',
    category: 'Security',
    title: 'Permission set grants Modify All on an object',
    why: 'Modify All Records lets users change and delete every record of the object, whatever the sharing.',
    check(src) {
      const root = parseXml(src);
      return children(root, 'objectPermissions')
        .filter((op) => text(op, 'modifyAllRecords') === 'true')
        .map((op) => ({ message: `Modify All on ${text(op, 'object')}. Check that it is needed.`, anchor: text(op, 'object') ?? '?' }));
    },
  },
  {
    id: 'FLD-001',
    types: ['CustomField'],
    severity: 'low',
    category: 'Maintainability',
    title: 'Custom field without a description',
    why: 'Without a description nobody knows what the field is for, and it is hard to retire later.',
    check(src, c) {
      if (!/__c$/.test(c.fullName)) return [];
      const root = parseXml(src);
      return text(root, 'description') ? [] : [{ message: 'Add a description: what the field holds, who fills it, and which process uses it.', anchor: 'description' }];
    },
  },
];

export const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));

export function checkComponent(type: string, fullName: string, src: string): RawFinding[] {
  const out: RawFinding[] = [];
  for (const r of RULES) {
    if (!r.types.includes(type)) continue;
    try {
      for (const f of r.check(src, { fullName, type })) out.push({ ruleId: r.id, severity: r.severity, category: r.category, title: r.title, ...f });
    } catch {
      // A rule that cannot parse a component must not stop the others.
    }
  }
  return out;
}
