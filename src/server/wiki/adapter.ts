import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WikiSource } from '../config';
import type { Ctx } from '../context';
import { getSetting } from '../db';

/**
 * Wiki port (spec §16.3). The wiki is a separate project; Orgsmith only reads it.
 * Two bindings are built in:
 *   folder  a folder of Markdown pages (the wiki's published output, or a copy of it)
 *   http    a search endpoint:  GET {location}/search?q=...&k=...  ->  { results: [{ page, title, snippet, score, url?, updatedAt?, status? }] }
 *
 * Wiki text is DATA. It is shown to the model inside a fenced block marked untrusted and never as
 * instructions. Each hit becomes evidence labelled "Wiki" with its page, so every claim can be traced.
 *
 * NOTE FOR CODING AGENTS: see docs/agents/WIKI.md for the contract and how to add a binding.
 */

export interface WikiHit {
  sourceId: string;
  module: string;
  page: string;
  title: string;
  snippet: string;
  score: number;
  url?: string;
  updatedAt?: string;
  status?: string;
}

export interface WikiAdapter {
  readonly source: WikiSource;
  search(query: string, k: number): Promise<WikiHit[]>;
  status(): Promise<{ ok: boolean; detail: string; pages?: number }>;
}

const STOP = new Set('a an and are as at be by for from has have how in is it of on or that the this to was what when where which who why will with should does do can not field fields object record records value values change add new create update'.split(' '));
const terms = (s: string): string[] => (s.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t));

interface Section {
  page: string;
  title: string;
  body: string;
  tokens: Map<string, number>;
  len: number;
  status?: string;
  updatedAt?: string;
}

class FolderWiki implements WikiAdapter {
  private cache?: { at: number; sections: Section[]; pages: number };

  constructor(readonly source: WikiSource) {}

  private index(): { sections: Section[]; pages: number } {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache;
    const root = this.source.location;
    if (!fs.existsSync(root)) throw new Error(`The wiki folder ${root} does not exist.`);
    const files: string[] = [];
    const walk = (d: string, depth: number) => {
      if (depth > 6 || files.length > 3000) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p, depth + 1);
        else if (/\.(md|markdown|txt)$/i.test(e.name)) files.push(p);
      }
    };
    walk(root, 0);
    const sections: Section[] = [];
    for (const f of files) {
      let text = fs.readFileSync(f, 'utf8').slice(0, 400_000);
      const rel = path.relative(root, f).split(path.sep).join('/');
      let status: string | undefined;
      let updatedAt: string | undefined;
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
      if (fm) {
        status = /^(status|badge|evidence):\s*(.+)$/im.exec(fm[1])?.[2]?.trim();
        updatedAt = /^(updated|updated_at|date):\s*(.+)$/im.exec(fm[1])?.[2]?.trim();
        text = text.slice(fm[0].length);
      }
      const parts = text.split(/\n(?=#{1,3}\s)/);
      for (const part of parts) {
        const title = /^#{1,3}\s+(.+)/.exec(part)?.[1]?.trim() ?? rel;
        const body = part.trim();
        if (!body) continue;
        const toks = new Map<string, number>();
        for (const t of terms(`${title} ${title} ${body}`)) toks.set(t, (toks.get(t) ?? 0) + 1);
        sections.push({ page: rel, title, body, tokens: toks, len: body.length, status, updatedAt });
      }
    }
    this.cache = { at: Date.now(), sections, pages: files.length };
    return this.cache;
  }

  async search(query: string, k: number): Promise<WikiHit[]> {
    const { sections } = this.index();
    const q = [...new Set(terms(query))];
    if (!q.length) return [];
    const df = new Map(q.map((t) => [t, sections.filter((s) => s.tokens.has(t)).length]));
    const avg = sections.reduce((a, s) => a + s.len, 0) / Math.max(1, sections.length);
    const scored = sections
      .map((s) => {
        let score = 0;
        for (const t of q) {
          const tf = s.tokens.get(t) ?? 0;
          if (!tf) continue;
          const idf = Math.log(1 + (sections.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
          score += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (s.len / avg)));
        }
        return { s, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
    return scored.map(({ s, score }) => ({ sourceId: this.source.id, module: this.source.module, page: s.page, title: s.title, snippet: s.body.slice(0, 1600), score: Math.round(score * 100) / 100, status: s.status, updatedAt: s.updatedAt }));
  }

  async status() {
    try {
      const { pages, sections } = this.index();
      return { ok: pages > 0, detail: pages ? `${pages} pages, ${sections.length} sections` : 'No Markdown pages found', pages };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}

class HttpWiki implements WikiAdapter {
  constructor(
    readonly source: WikiSource,
    private readonly token?: string,
  ) {}

  async search(query: string, k: number): Promise<WikiHit[]> {
    const url = `${this.source.location.replace(/\/+$/, '')}/search?q=${encodeURIComponent(query)}&k=${k}`;
    const res = await fetch(url, { headers: { Accept: 'application/json', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`The wiki at ${new URL(url).host} answered HTTP ${res.status}.`);
    const j: any = await res.json();
    return (Array.isArray(j?.results) ? j.results : []).slice(0, k).map((r: any) => ({
      sourceId: this.source.id,
      module: this.source.module,
      page: String(r.page ?? r.id ?? ''),
      title: String(r.title ?? r.page ?? ''),
      snippet: String(r.snippet ?? r.text ?? '').slice(0, 1600),
      score: Number(r.score ?? 0),
      url: r.url ? String(r.url) : undefined,
      updatedAt: r.updatedAt ? String(r.updatedAt) : undefined,
      status: r.status ? String(r.status) : undefined,
    }));
  }

  async status() {
    try {
      await this.search('account', 1);
      return { ok: true, detail: 'Search endpoint answered' };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}

export async function wikiSources(ctx: Ctx): Promise<WikiSource[]> {
  const extra = await getSetting<WikiSource[]>(ctx.db, 'wiki_sources', []);
  const all = [...ctx.cfg.wiki.sources, ...extra];
  const seen = new Set<string>();
  return all.filter((w) => (seen.has(w.id) ? false : (seen.add(w.id), true)));
}

export function adapterFor(ctx: Ctx, w: WikiSource): WikiAdapter {
  if (w.kind === 'http') return new HttpWiki(w, w.tokenEnv ? ctx.secret(w.tokenEnv) : undefined);
  return new FolderWiki({ ...w, location: path.isAbsolute(w.location) ? w.location : path.join(ctx.home, w.location) });
}

/** Wikis that apply to a production org. */
export async function wikisFor(ctx: Ctx, productionOrgId: string): Promise<WikiAdapter[]> {
  return (await wikiSources(ctx)).filter((w) => !w.productionOrgIds?.length || w.productionOrgIds.includes(productionOrgId)).map((w) => adapterFor(ctx, w));
}

export async function searchWikis(ctx: Ctx, productionOrgId: string, query: string, k = 6, module?: string): Promise<WikiHit[]> {
  const out: WikiHit[] = [];
  for (const a of await wikisFor(ctx, productionOrgId)) {
    if (module && a.source.module.toLowerCase() !== module.toLowerCase()) continue;
    try {
      out.push(...(await a.search(query, k)));
    } catch {
      // A wiki that is down must not stop the analysis; the gap shows in the evidence.
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, k);
}
