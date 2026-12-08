/**
 * A small XML parser and writer, enough for Salesforce metadata files and SOAP envelopes.
 * No DTDs, no entities beyond the five standard ones and numeric references.
 * Metadata files have no mixed content, so an element holds either children or text.
 */

export interface El {
  name: string;
  attrs: Record<string, string>;
  children: El[];
  text: string;
}

export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const escText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function unesc(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_m, e: string) => {
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'amp') return '&';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : '';
  });
}

export const local = (name: string): string => name.slice(name.indexOf(':') + 1);

export function parseXml(src: string): El {
  let i = 0;
  const s = src.replace(/^﻿/, '');
  const root: El = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: El[] = [root];
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      stack[stack.length - 1].text += unesc(s.slice(i));
      break;
    }
    if (lt > i) stack[stack.length - 1].text += unesc(s.slice(i, lt));
    if (s.startsWith('<?', lt)) {
      i = s.indexOf('?>', lt) + 2;
      if (i < 2) throw new Error('Unclosed XML declaration.');
      continue;
    }
    if (s.startsWith('<!--', lt)) {
      const e = s.indexOf('-->', lt);
      if (e < 0) throw new Error('Unclosed XML comment.');
      i = e + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const e = s.indexOf(']]>', lt);
      if (e < 0) throw new Error('Unclosed CDATA section.');
      stack[stack.length - 1].text += s.slice(lt + 9, e);
      i = e + 3;
      continue;
    }
    if (s.startsWith('<!', lt)) {
      i = s.indexOf('>', lt) + 1;
      continue;
    }
    const gt = findTagEnd(s, lt);
    const raw = s.slice(lt + 1, gt);
    i = gt + 1;
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim();
      const top = stack.pop();
      if (!top || top.name !== name) throw new Error(`XML: </${name}> does not close <${top?.name}>.`);
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const m = /^([^\s/>]+)/.exec(body);
    if (!m) throw new Error('XML: empty tag.');
    const el: El = { name: m[1], attrs: {}, children: [], text: '' };
    const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    const rest = body.slice(m[1].length);
    while ((a = attrRe.exec(rest))) el.attrs[a[1]] = unesc(a[3] ?? a[4] ?? '');
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }
  if (stack.length !== 1) throw new Error(`XML: <${stack[stack.length - 1].name}> is never closed.`);
  const top = root.children[0];
  if (!top) throw new Error('XML: no root element.');
  return top;
}

function findTagEnd(s: string, from: number): number {
  let q: string | undefined;
  for (let j = from + 1; j < s.length; j++) {
    const c = s[j];
    if (q) {
      if (c === q) q = undefined;
    } else if (c === '"' || c === "'") q = c;
    else if (c === '>') return j;
  }
  throw new Error('XML: unclosed tag.');
}

export const child = (el: El | undefined, name: string): El | undefined => el?.children.find((c) => local(c.name) === name);
export const children = (el: El | undefined, name: string): El[] => (el ? el.children.filter((c) => local(c.name) === name) : []);
export const text = (el: El | undefined, name: string): string | undefined => {
  const c = child(el, name);
  return c ? c.text.trim() : undefined;
};
export function descendants(el: El, name: string, out: El[] = []): El[] {
  for (const c of el.children) {
    if (local(c.name) === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

/** Writes an element the way Salesforce does: four-space indent, one element per line. */
export function writeEl(el: El, depth = 0): string {
  const pad = '    '.repeat(depth);
  const attrs = Object.entries(el.attrs)
    .map(([k, v]) => ` ${k}="${esc(v)}"`)
    .join('');
  if (el.children.length) {
    return `${pad}<${el.name}${attrs}>\n${el.children.map((c) => writeEl(c, depth + 1)).join('\n')}\n${pad}</${el.name}>`;
  }
  const t = el.text.trim() === '' && el.text.length < 1 ? '' : escText(el.text);
  return t === '' && !el.text ? `${pad}<${el.name}${attrs}/>` : `${pad}<${el.name}${attrs}>${t}</${el.name}>`;
}

export function writeDoc(el: El): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${writeEl(el)}\n`;
}

/** Builds an element: leaf when given a string, otherwise a parent. */
export function E(name: string, content?: string | El[], attrs: Record<string, string> = {}): El {
  if (Array.isArray(content)) return { name, attrs, children: content, text: '' };
  return { name, attrs, children: [], text: content ?? '' };
}

/** Simple object to XML elements, for SOAP bodies. Arrays repeat the element. */
export function toEls(obj: Record<string, unknown>): El[] {
  const out: El[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v]) {
      if (item && typeof item === 'object') out.push(E(k, toEls(item as Record<string, unknown>)));
      else out.push(E(k, String(item)));
    }
  }
  return out;
}

/** Converts an element to a plain object (repeated names become arrays). Used for SOAP results. */
export function toObj(el: El): any {
  if (!el.children.length) return el.text;
  const o: Record<string, any> = {};
  for (const c of el.children) {
    const k = local(c.name);
    const v = toObj(c);
    if (k in o) o[k] = Array.isArray(o[k]) ? [...o[k], v] : [o[k], v];
    else o[k] = v;
  }
  return o;
}

export const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
