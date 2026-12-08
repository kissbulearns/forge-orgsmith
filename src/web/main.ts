/*
 * Forge Orgsmith web client. Vanilla TypeScript, no framework, bundled by esbuild into /app.js.
 *
 * Notes for coding agents:
 *  - The Content-Security-Policy forbids inline scripts and inline event handlers (no on-click attributes).
 *    Use data-go="#/route" for navigation, data-act="name" (+ data-* arguments) for actions, and
 *    <form data-form="name"> for forms. Handlers live in the ACT and FORM maps below.
 *  - Every string that comes from the server goes through esc() before it is put into HTML.
 *  - Every state-changing call goes through api(), which sends the CSRF header.
 *  - Views are async functions that return an HTML string; optional after() runs once it is in the DOM.
 */

type Any = any;

interface View {
  html: string;
  after?: () => void;
  org?: string;
}

const S: { me: Any | null; csrf: string; portfolio: Any | null; org: string; flat: Any[]; route: string } = { me: null, csrf: '', portfolio: null, org: localStorage.getItem('orgsmith.org') ?? '', flat: [], route: '' };

// ---------------------------------------------------------------- helpers
const $ = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const when = (d: string | null | undefined) => {
  if (!d) return '—';
  const t = new Date(d);
  const mins = Math.round((Date.now() - t.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)} h ago`;
  return t.toISOString().slice(0, 16).replace('T', ' ');
};
const day = (d: string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : '—');
const num = (n: unknown) => Number(n ?? 0).toLocaleString('en');
const LEVELS = ['view', 'change', 'approve'];
const atLeast = (have: string | undefined, want: string) => !!have && LEVELS.indexOf(have) >= LEVELS.indexOf(want);

class ApiError extends Error {
  constructor(
    readonly status: number,
    msg: string,
  ) {
    super(msg);
  }
}

async function api(method: string, path: string, body?: unknown): Promise<Any> {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json', 'x-csrf': S.csrf }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  let j: Any = null;
  try {
    j = await r.json();
  } catch {
    /* empty */
  }
  if (r.status === 401 && path !== '/api/login') {
    S.me = null;
    renderLogin();
    throw new ApiError(401, 'Please sign in.');
  }
  if (!r.ok) throw new ApiError(r.status, j?.error ?? `HTTP ${r.status}`);
  return j;
}
const get = (p: string) => api('GET', p);
const post = (p: string, b: unknown = {}) => api('POST', p, b);

let toastTimer: number | undefined;
function toast(msg: string, kind: 'ok' | 'err' | 'info' = 'info', ms = 4200): void {
  const t = $('#toast')!;
  t.textContent = msg;
  t.style.background = kind === 'err' ? '#8f1d27' : kind === 'ok' ? '#0e5f43' : '#1b2433';
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.style.display = 'none'), ms);
}
const fail = (e: unknown) => toast((e as Error).message, 'err', 7000);

function modal(html: string): void {
  $('#modalBox')!.innerHTML = html;
  $('#modal')!.classList.add('open');
  ($('#modalBox input, #modalBox textarea, #modalBox select') as HTMLInputElement | null)?.focus();
}
let pendingConfirm: (() => Promise<void>) | null = null;
/** In-page confirmation (native confirm() dialogs are avoided: they block the page and look out of place). */
function ask(title: string, text: string, okLabel: string, fn: () => Promise<void>, danger = false): void {
  pendingConfirm = fn;
  modal(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button type="button" class="btn ${danger ? 'danger' : 'ok'}" data-act="confirmYes">${esc(okLabel)}</button></div>`);
}

function closeModal(): void {
  $('#modal')!.classList.remove('open');
}

function go(hash: string): void {
  if (location.hash === hash) void render();
  else location.hash = hash;
}

function params(): URLSearchParams {
  const q = location.hash.split('?')[1] ?? '';
  return new URLSearchParams(q);
}
function withParams(base: string, p: Record<string, string | number | undefined | null>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? `${base}?${s}` : base;
}

/** Polls a job; drives the progress bar; resolves with the finished job. */
async function watch(job: Any, label: string): Promise<Any> {
  const bar = $('#prog');
  toast(`${label}: queued`, 'info', 60000);
  for (;;) {
    await new Promise((r) => setTimeout(r, 650));
    let j: Any;
    try {
      j = await get(`/api/jobs/${job.id}`);
    } catch (e) {
      fail(e);
      return job;
    }
    if (bar) bar.style.width = `${j.progress ?? 0}%`;
    if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
      if (bar) setTimeout(() => (bar.style.width = '0'), 600);
      if (j.status === 'done') toast(`${label}: done${j.message ? ` — ${j.message}` : ''}`, 'ok');
      else toast(`${label}: ${j.status}${j.error ? ` — ${j.error}` : ''}`, 'err', 9000);
      return j;
    }
    toast(`${label}: ${j.message ?? j.status} (${j.progress ?? 0}%)`, 'info', 60000);
  }
}

// ---------------------------------------------------------------- tiny markdown (analysis documents)
function inline(s: string): string {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,]|$)/g, '$1<i>$2</i>')
    .replace(/\[(E\d+)\]/g, '<span class="evi">[$1]</span>');
}
function markdown(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,4})\s+(.*)$/.exec(l);
    if (h) {
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (/^\|/.test(l)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\|/.test(lines[i])) {
        const cells = lines[i].replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) rows.push(cells);
        else if (!rows.length) rows.push([]);
        i++;
      }
      const [head, ...body] = rows;
      out.push(`<table>${head?.some((c) => c) ? `<tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>` : ''}${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ''));
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`);
      continue;
    }
    if (/^>\s?/.test(l)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
      continue;
    }
    if (!l.trim()) {
      i++;
      continue;
    }
    const buf: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||```|>|\s*([-*]|\d+\.)\s)/.test(lines[i])) buf.push(lines[i++]);
    out.push(`<p>${inline(buf.join(' '))}</p>`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- code + diff rendering
const KW = 'public|private|protected|global|static|final|class|interface|trigger|on|before|after|insert|update|delete|undelete|upsert|if|else|for|while|do|return|new|void|try|catch|finally|throw|with|without|sharing|inherited|virtual|abstract|override|this|super|null|true|false|select|from|where|and|or|not|limit|order|by|in|list|set|map';
// One pass over the escaped line, so markup that was just inserted is never matched again.
const TOKENS = new RegExp(`(&#39;(?:[^&]|&(?!#39;))*?&#39;)|(\\/\\/.*$)|(@\\w+)|\\b(${KW})\\b`, 'gi');
function highlight(line: string, xml: boolean): string {
  const s = esc(line);
  if (xml) return s.replace(/(&lt;\/?)([\w:]+)/g, '$1<span class="ty">$2</span>').replace(/(&gt;)([^&]+)(&lt;)/g, '$1<span class="st">$2</span>$3');
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) return `<span class="cm">${s}</span>`;
  return s.replace(TOKENS, (m, str, cm, an) => `<span class="${str ? 'st' : cm ? 'cm' : an ? 'an' : 'kw'}">${m}</span>`);
}
function codeBlock(src: string, xml: boolean, hits: Map<number, string> = new Map()): string {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return `<div class="code">${lines
    .map((l, i) => {
      const flag = hits.get(i + 1);
      return `<div class="ln${flag ? ' hit' : ''}" id="L${i + 1}"><span class="no">${i + 1}</span><span class="tx">${highlight(l, xml) || ' '}${flag ? `<span class="flag">${esc(flag)}</span>` : ''}</span></div>`;
    })
    .join('')}</div>`;
}
function diffBlock(rows: Any[], xml = true): string {
  if (!rows?.length) return '<div class="empty">No differences.</div>';
  return `<div class="code">${rows
    .map((r) => {
      if (r.op === '…') return `<div class="ln skip"><span class="no">⋯</span><span class="tx">${r.skipped} unchanged line${r.skipped === 1 ? '' : 's'}</span></div>`;
      const cls = r.op === '+' ? 'add' : r.op === '-' ? 'del' : 'ctx';
      return `<div class="ln ${cls}"><span class="no">${r.op === '+' ? r.b ?? '' : r.a ?? ''}</span><span class="tx">${r.op === ' ' ? ' ' : r.op} ${highlight(r.text, xml) || ' '}</span></div>`;
    })
    .join('')}</div>`;
}
const isXml = (type: string) => !['ApexClass', 'ApexTrigger'].includes(type);

// ---------------------------------------------------------------- badges
function kindBadge(o: Any): string {
  return o.kind === 'production' ? '<span class="tag red">PRODUCTION · read-only</span>' : `<span class="tag green">SANDBOX${o.write_enabled ? '' : ' · not writable'}</span>`;
}
function statusTag(s: string): string {
  const map: Record<string, string> = {
    draft: '',
    validating: 'blue',
    validated: 'green',
    validation_failed: 'red',
    awaiting_approval: 'amber',
    approved: 'green',
    rejected: 'red',
    deploying: 'blue',
    deployed: 'green',
    deploy_failed: 'red',
    discarded: '',
    done: 'green',
    failed: 'red',
    running: 'blue',
    queued: 'amber',
    cancelled: '',
    verified: 'green',
    unconfirmed: 'amber',
    confirmed_by_admin: 'green',
    pending: 'amber',
    active: 'green',
    ready: 'green',
    accepted: 'violet',
    Open: 'blue',
    'In analysis': 'violet',
    'Analysis ready': 'violet',
    'In progress': 'amber',
    'Awaiting approval': 'amber',
    'Deployed to sandbox': 'green',
    Done: 'green',
    Rejected: 'red',
    Cancelled: '',
    open: 'red',
    dismissed: '',
  };
  return `<span class="tag ${map[s] ?? ''}">${esc(String(s).replace(/_/g, ' '))}</span>`;
}
const sev = (s: string) => `<span class="tag ${s === 'high' ? 'red' : s === 'medium' ? 'amber' : ''}">${esc(s)}</span>`;

// ---------------------------------------------------------------- layout
function orgById(id: string): Any | undefined {
  return S.flat.find((o) => o.org_id.trim() === id);
}

async function loadPortfolio(): Promise<void> {
  S.portfolio = await get('/api/portfolio');
  S.flat = S.portfolio.customers.flatMap((c: Any) => c.orgs.map((o: Any) => ({ ...o, customer: c.name })));
  if (S.org && !orgById(S.org)) S.org = '';
}

function topBar(): string {
  const o = S.org ? orgById(S.org) : undefined;
  const pend = S.portfolio?.pendingApprovals ?? 0;
  const ini = (S.me.display_name || S.me.username)
    .split(/\s+/)
    .map((w: string) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return `<div class="top">
    <div class="logo" data-go="#/"><div class="mark">⚒</div><div>Forge Orgsmith<small>Sales Cloud factory</small></div></div>
    <div class="sel"><button class="selbtn" data-act="orgMenu"><span><span class="lbl">Org</span><span class="val">${o ? esc(o.name) : 'Choose an org'}</span></span>▾</button><div class="menu" id="orgMenu"></div></div>
    ${o ? `<span class="envbadge ${o.kind === 'production' ? 'p' : 's'}">${o.kind === 'production' ? 'PRODUCTION · READ-ONLY' : 'SANDBOX'}</span>` : ''}
    <div class="spacer"></div>
    ${S.me.demo ? '<span class="tag amber" title="Salesforce simulator and deterministic planner">DEMO</span>' : ''}
    ${o && atLeast(o.level, 'change') ? `<button class="tbtn" data-act="refresh" data-org="${esc(o.org_id)}">⟳ Refresh metadata <span class="sub">${esc(when(o.last_refresh_at))}</span></button>` : ''}
    <button class="tbtn" data-go="#/approvals">✓ Approvals ${pend ? `<span class="pill">${pend}</span>` : ''}</button>
    <div class="usermenu"><div class="avatar" data-act="userMenu" title="${esc(S.me.display_name || S.me.username)}" style="cursor:pointer">${esc(ini)}</div>
      <div class="menu" id="userMenu"><div class="grp">${esc(S.me.display_name || S.me.username)}${S.me.is_admin ? ' · administrator' : ''}</div>
        <div class="it" data-go="#/password">Change password</div><div class="it" data-act="logout">Sign out</div></div></div>
  </div><div class="progress"><i id="prog"></i></div>`;
}

function sideNav(): string {
  const o = S.org ? orgById(S.org) : undefined;
  const r = S.route;
  const item = (href: string, ic: string, label: string, match: RegExp, cnt?: number | string) =>
    `<div class="navi${match.test(r) ? ' on' : ''}" data-go="${href}"><span class="ic">${ic}</span>${esc(label)}${cnt ? `<span class="cnt">${cnt}</span>` : ''}</div>`;
  let h = item('#/', '▦', 'Portfolio', /^#?\/?$/);
  if (o) {
    const id = o.org_id.trim();
    h += `<div class="sec">${esc(o.customer)}</div>`;
    h += item(`#/org/${id}`, '◎', 'Overview', /^#\/org\/[^/]+$/);
    h += item(`#/org/${id}/explorer`, '☰', 'Explorer', /^#\/(org\/[^/]+\/explorer|c\/)/);
    h += item(`#/org/${id}/findings`, '⚑', 'Findings', /\/findings/, (o.high || 0) + (o.medium || 0) || undefined);
    h += item(`#/org/${id}/history`, '↺', 'History', /\/history/);
    h += item(`#/drift?a=${o.production_org_id?.trim() || id}${o.kind === 'sandbox' ? `&b=${id}` : ''}`, '⇄', 'Drift', /^#\/drift/);
  }
  h += '<div class="sec">Change</div>';
  h += item('#/tickets', '✎', 'Change requests', /^#\/(tickets|t\/)/);
  h += item('#/change-sets', '⧉', 'Change sets', /^#\/(change-sets|cs\/)/);
  h += item('#/approvals', '✓', 'Approvals', /^#\/approvals/, S.portfolio?.pendingApprovals || undefined);
  h += item('#/jobs', '⏱', 'Jobs', /^#\/jobs/);
  if (S.me.is_admin) {
    h += '<div class="sec">Administration</div>';
    h += item('#/admin/orgs', '⚙', 'Orgs & sandboxes', /^#\/admin\/orgs/);
    h += item('#/admin/users', '☺', 'Users & access', /^#\/admin\/users/);
    h += item('#/admin/settings', '⛭', 'Settings', /^#\/admin\/settings/);
    h += item('#/admin/audit', '⛓', 'Audit log', /^#\/admin\/audit/);
  }
  if (o)
    h += `<div class="orgcard"><b>${esc(o.name)}</b><br>${o.kind === 'production' ? '<span style="color:#ff9aa3">Read-only. Changes go through a sandbox.</span>' : o.write_enabled ? '<span style="color:#7ee2b9">Sandbox: change sets allowed</span>' : '<span style="color:#ffc27a">Sandbox not verified: no deploys</span>'}<br><span style="color:#8f9ab0">Your access: ${esc(o.level ?? '—')}</span></div>`;
  return h;
}

function orgMenuHtml(filter = ''): string {
  const f = filter.toLowerCase();
  let h = `<input class="i" id="orgFilter" placeholder="Filter orgs…" value="${esc(filter)}">`;
  for (const c of S.portfolio?.customers ?? []) {
    const orgs = c.orgs.filter((o: Any) => !f || `${c.name} ${o.name} ${o.sandbox_name ?? ''}`.toLowerCase().includes(f));
    if (!orgs.length) continue;
    h += `<div class="grp">${esc(c.name)}</div>`;
    for (const o of orgs) h += `<div class="it${o.org_id.trim() === S.org ? ' cur' : ''}" data-go="#/org/${esc(o.org_id.trim())}"><span>${esc(o.name)}</span><small>${o.kind === 'production' ? 'production' : 'sandbox'}</small></div>`;
  }
  return h;
}

// ---------------------------------------------------------------- views
async function vPortfolio(): Promise<View> {
  await loadPortfolio();
  const cs = S.portfolio.customers;
  if (!cs.length)
    return {
      html: `<h1>Portfolio</h1><div class="card empty">No orgs yet. ${S.me.is_admin ? 'Go to <a data-go="#/admin/orgs">Orgs & sandboxes</a> and read the production-org table.' : 'Ask an administrator to give you access to an org.'}</div>`,
    };
  const colors = ['#2f6fde', '#13805a', '#7a4fd6', '#138a8a', '#e0662a', '#b0466e', '#5a6b8c', '#8a6d1e'];
  let h = `<div class="split"><div><h1>Portfolio</h1><div class="sub">${cs.length} customer${cs.length === 1 ? '' : 's'} · ${S.flat.length} orgs you can see</div></div></div><div class="grid g2" style="margin-top:14px">`;
  cs.forEach((c: Any, i: number) => {
    const high = c.orgs.reduce((a: number, o: Any) => a + o.high, 0);
    const changes = c.orgs.reduce((a: number, o: Any) => a + o.changes30, 0);
    h += `<div class="card"><div class="hd split"><div style="display:flex;gap:10px;align-items:center"><div class="ini" style="background:${colors[i % colors.length]}">${esc(c.name.slice(0, 2).toUpperCase())}</div><div><b>${esc(c.name)}</b><div class="sub small">${c.orgs.length} org${c.orgs.length === 1 ? '' : 's'}</div></div></div>
      <div class="mini"><div><b>${high}</b>high findings</div><div><b>${changes}</b>changes (30 d)</div></div></div>
      <table style="margin-top:10px"><tr><th>Org</th><th>Components</th><th>Findings</th><th>Refreshed</th><th>Access</th></tr>
      ${c.orgs.map((o: Any) => `<tr class="click" data-go="#/org/${esc(o.org_id.trim())}"><td><b>${esc(o.sandbox_name || o.name)}</b><br>${kindBadge(o)} ${o.kind === 'sandbox' ? statusTag(o.status) : ''}</td><td>${num(o.components)}</td><td>${o.high ? `<span class="tag red">${o.high} high</span> ` : ''}${o.medium ? `<span class="tag amber">${o.medium} med</span>` : ''}${!o.high && !o.medium ? '—' : ''}</td><td class="small">${esc(when(o.last_refresh_at))}</td><td>${esc(o.level ?? '')}</td></tr>`).join('')}
      </table></div>`;
  });
  return { html: `${h}</div>` };
}

async function vOrg(id: string): Promise<View> {
  const d = await get(`/api/orgs/${id}`);
  const o = d.org;
  const can = atLeast(d.level, 'change');
  const findings = { high: 0, medium: 0, low: 0 } as Record<string, number>;
  for (const f of d.findings) findings[f.severity] = (findings[f.severity] ?? 0) + f.n;
  const comps = d.types.reduce((a: number, t: Any) => a + t.n, 0);
  const banner =
    o.kind === 'production'
      ? `<div class="banner p">🔒 Production is read-only in Orgsmith. Investigate here; changes are proposed, approved and deployed to a sandbox.</div>`
      : o.write_enabled
        ? `<div class="banner s">✓ Verified sandbox of ${esc(o.production_name)}. Approved change sets can be deployed here.</div>`
        : `<div class="banner p" style="background:var(--warnbg);color:var(--warn);border-color:#f3d9a8">⚠ This sandbox is ${esc(o.status)}. Orgsmith reads it but will not deploy to it until an administrator verifies it.</div>`;
  const h = `${banner}
  <div class="split"><div><h1>${esc(o.name)}</h1><div class="sub">${esc(o.customer ?? '')} · <span class="mono">${esc(o.org_id)}</span> · ${esc(o.instance_url ?? o.login_url ?? '')}</div></div>
    <div class="toolbar">${can ? `<button class="btn" data-act="refresh" data-org="${esc(o.org_id)}">⟳ Refresh</button><button class="btn" data-act="refresh" data-org="${esc(o.org_id)}" data-full="1">Full refresh</button>` : ''}<button class="btn pri" data-go="#/tickets?new=1&org=${esc((o.production_org_id ?? o.org_id).trim())}">New change request</button></div></div>
  <div class="grid g4" style="margin-top:12px">
    <div class="card kpi"><div class="n">${num(comps)}</div><div class="l">components stored</div></div>
    <div class="card kpi"><div class="n" style="color:var(--red)">${findings.high}</div><div class="l">high findings · ${findings.medium} medium · ${findings.low} low</div></div>
    <div class="card kpi"><div class="n">${num(d.apiCallsToday)}</div><div class="l">API calls today (cap ${num(d.apiCap)})</div><div class="bar2"><i style="width:${Math.min(100, (100 * d.apiCallsToday) / Math.max(1, d.apiCap))}%"></i></div></div>
    <div class="card kpi"><div class="n">${num(d.budget.used)}</div><div class="l">model tokens this month (of ${num(d.budget.limit)})</div><div class="bar2"><i style="width:${Math.min(100, (100 * d.budget.used) / Math.max(1, d.budget.limit))}%"></i></div></div>
  </div>
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h2>Metadata</h2><table><tr><th>Type</th><th>Components</th><th>Revisions</th></tr>
      ${d.types.map((t: Any) => `<tr class="click" data-go="#/org/${id}/explorer?type=${esc(t.type)}"><td>${esc(t.label)}</td><td>${num(t.n)}</td><td>${num(t.revisions)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">Not refreshed yet.</td></tr>'}</table></div>
    <div>
      ${o.kind === 'production' ? `<div class="card" style="margin-bottom:14px"><h2>Sandboxes</h2>${d.sandboxes.length ? `<table>${d.sandboxes.map((s: Any) => `<tr class="click" data-go="#/org/${esc(s.org_id.trim())}"><td><b>${esc(s.sandbox_name ?? s.name)}</b></td><td>${statusTag(s.status)}</td><td class="small">${esc(when(s.last_refresh_at))}</td></tr>`).join('')}</table>` : '<div class="sub">No sandbox registered. An administrator adds them in Orgs & sandboxes.</div>'}</div>` : ''}
      <div class="card" style="margin-bottom:14px"><h2>Recent changes</h2>${d.recent.length ? `<table>${d.recent.map((r: Any) => `<tr class="click" data-go="#/c/${r.id}"><td><span class="tag">${esc(r.type)}</span> ${esc(r.full_name)}</td><td class="small">${esc(r.modified_by ?? '')}<br>${esc(when(r.modified_at))}</td><td>${r.ticket_key ? `<span class="tag violet">${esc(r.ticket_key)}</span>` : ''}${r.source === 'orgsmith-deploy' ? ' <span class="tag green">Orgsmith</span>' : ''}</td></tr>`).join('')}</table>` : '<div class="sub">No changes recorded after the first refresh.</div>'}</div>
      <div class="card"><h2>Jobs</h2>${jobsTable(d.jobs)}</div>
    </div>
  </div>`;
  return { html: h, org: id };
}

function jobsTable(jobs: Any[]): string {
  if (!jobs.length) return '<div class="sub">None.</div>';
  return `<table>${jobs
    .map(
      (j) =>
        `<tr><td>${esc(j.kind.replace(/_/g, ' '))}${j.org_name ? `<br><span class="small sub">${esc(j.org_name)}</span>` : ''}</td><td>${statusTag(j.status)}${j.status === 'running' ? ` ${j.progress}%` : ''}</td><td class="small">${esc(j.error ?? j.message ?? '')}</td><td class="small">${esc(j.created_by)}<br>${esc(when(j.created_at))}</td>${['queued', 'running'].includes(j.status) ? `<td><button class="btn small" data-act="cancelJob" data-id="${j.id}">Cancel</button></td>` : '<td></td>'}</tr>`,
    )
    .join('')}</table>`;
}

async function vExplorer(id: string): Promise<View> {
  const p = params();
  const type = p.get('type') ?? '';
  const q = p.get('q') ?? '';
  const sort = p.get('sort') ?? '';
  const [d, org] = await Promise.all([get(withParams(`/api/orgs/${id}/components`, { type, q, sort, limit: 500 })), get(`/api/orgs/${id}`)]);
  const tree = org.types.map((t: Any) => `<div class="tn${t.type === type ? ' on' : ''}" data-go="${withParams(`#/org/${id}/explorer`, { type: t.type, sort })}">${esc(t.label)}<span class="c">${t.n}</span></div>`).join('');
  const rows = d.components
    .map(
      (c: Any) =>
        `<tr class="click" data-go="#/c/${c.id}"><td><span class="tag">${esc(d.typeLabels[c.type] ?? c.type)}</span> <b>${esc(c.full_name)}</b>${c.label && c.label !== c.full_name ? `<div class="small sub">${esc(c.label)}</div>` : ''}</td>
       <td>${c.findings ? `<span class="tag ${c.worst === 3 ? 'red' : c.worst === 2 ? 'amber' : ''}">${c.findings}</span>` : ''}</td>
       <td><span class="rev"><span class="bar" style="width:${Math.min(60, c.revision_count * 8)}px"></span>${c.revision_count}</span></td>
       <td class="small">${esc(c.last_modified_by ?? '')}<br>${esc(day(c.last_modified_at))}</td><td>${c.tickets ? `<span class="tag violet">${c.tickets}</span>` : ''}</td></tr>`,
    )
    .join('');
  return {
    org: id,
    html: `<h1>Explorer</h1><div class="sub">${esc(org.org.name)}</div>
    <div class="explorer" style="margin-top:12px"><div class="tree"><div class="tn${!type ? ' on' : ''}" data-go="#/org/${id}/explorer">All types<span class="c">${org.types.reduce((a: number, t: Any) => a + t.n, 0)}</span></div>${tree}</div>
    <div class="card"><form class="toolbar" data-form="explorerFilter" data-org="${id}" data-type="${esc(type)}"><input class="i" name="q" placeholder="Search by name or label" value="${esc(q)}" style="min-width:260px">
      <select class="i" name="sort"><option value="">Sort by name</option><option value="findings"${sort === 'findings' ? ' selected' : ''}>Most findings</option><option value="revisions"${sort === 'revisions' ? ' selected' : ''}>Most revisions</option><option value="recent"${sort === 'recent' ? ' selected' : ''}>Recently changed</option></select>
      <button class="btn">Search</button><span class="sub small">${d.components.length} shown</span></form>
      <div class="scroll" style="max-height:calc(100vh - 260px)"><table><tr><th>Component</th><th>Findings</th><th>Revisions</th><th>Last change</th><th>Tickets</th></tr>${rows || '<tr><td colspan="5" class="empty">Nothing matches.</td></tr>'}</table></div></div></div>`,
  };
}

async function vComponent(id: string, tab: string): Promise<View> {
  const d = await get(`/api/components/${id}`);
  const c = d.component;
  S.org = c.org_id.trim();
  const o = orgById(S.org);
  const level = o?.level;
  const open = d.findings.filter((f: Any) => f.status === 'open');
  const tabs = [
    ['source', 'Source'],
    ['findings', `Findings (${open.length})`],
    ['history', `History (${d.revisions.length})`],
    ['graph', 'Dependencies'],
    ['review', 'Model review'],
    ['orgs', 'Other orgs'],
  ];
  let body = '';
  if (tab === 'source') {
    const hits = new Map<number, string>();
    for (const f of open) if (f.line_start) for (let l = f.line_start; l <= (f.line_end ?? f.line_start); l++) if (!hits.has(l)) hits.set(l, `${f.rule_id ?? 'model'} ${f.title}`);
    body = `<div class="compgrid"><div>${codeBlock(d.content, isXml(c.type), hits)}</div><div>
      <div class="card" style="margin-bottom:12px"><h2>Open findings</h2>${open.length ? open.slice(0, 12).map(findingCard).join('') : '<div class="sub">None.</div>'}</div>
      ${d.tickets.length ? `<div class="card"><h2>Tickets</h2>${d.tickets.map((t: Any) => `<div>${t.local ? `<a data-go="#/t/${esc(t.ticket_key)}">${esc(t.ticket_key)}</a>` : `<span class="tag violet">${esc(t.ticket_key)}</span>`} <span class="small sub">${esc(t.relation)}</span> ${esc(t.title ?? '')}</div>`).join('')}</div>` : ''}
    </div></div>`;
  } else if (tab === 'findings') {
    body = d.findings.length ? d.findings.map(findingCard).join('') : '<div class="card empty">No findings for this component.</div>';
  } else if (tab === 'history') {
    body = `<div class="grid g2"><div class="card"><h2>Revisions</h2><div class="timeline">${d.revisions
      .map(
        (r: Any) =>
          `<div class="tl ${r.source === 'orgsmith-deploy' ? 'src-dep' : r.source === 'baseline' ? 'src-git' : ''}"><a data-act="showRevision" data-c="${c.id}" data-r="${r.id}"><b>${esc(r.source === 'baseline' ? 'First seen' : r.source === 'orgsmith-deploy' ? 'Deployed by Orgsmith' : r.source === 'deleted' ? 'Deleted' : 'Changed in the org')}</b></a> <span class="small sub">${esc(when(r.modified_at ?? r.recorded_at))}</span><br><span class="small">${esc(r.modified_by ?? 'unknown')}${r.ticket_key ? ` · <span class="tag violet">${esc(r.ticket_key)}</span>` : ''}${r.change_set_id ? ` · <a data-go="#/cs/${r.change_set_id}">change set ${r.change_set_id}</a>` : ''}</span></div>`,
      )
      .join('')}</div>
      ${d.audit.length ? `<h3>Setup Audit Trail</h3><div class="timeline">${d.audit.map((a: Any) => `<div class="tl src-audit"><span class="small">${esc(day(a.created_at))} · ${esc(a.created_by)}</span><br>${esc(a.display)}</div>`).join('')}</div>` : ''}</div>
      <div class="card"><h2>Change</h2><div id="revDiff" class="sub">Pick a revision to see what changed.</div></div></div>`;
  } else if (tab === 'graph') {
    return { ...(await graphView(c, d)), org: S.org };
  } else if (tab === 'review') {
    const rv = d.review;
    const sandboxes = S.flat.filter((x) => x.kind === 'sandbox' && x.write_enabled && (x.production_org_id ?? '').trim() === (o?.production_org_id ?? o?.org_id ?? '').trim());
    body = `<div class="card"><div class="split"><div><h2>Model review</h2><div class="sub">${S.me.llm === 'none' ? 'No model is configured.' : S.me.llm === 'demo' ? 'Demo reviewer (deterministic, no model).' : 'Azure OpenAI. Costs tokens from the customer budget; results are cached by content.'}</div></div>
      ${atLeast(level, 'change') && S.me.llm !== 'none' ? `<button class="btn pri" data-act="review" data-id="${c.id}">${rv ? 'Review again' : 'Ask for a review'}</button>` : ''}</div>
      ${rv ? `<p>${rv.stale ? '<span class="tag amber">older version</span> ' : ''}<b>${esc(rv.result.summary)}</b> <span class="small sub">${esc(rv.model)} · ${esc(rv.created_by)} · ${esc(when(rv.created_at))}</span></p>
        ${(rv.result.findings ?? []).map((f: Any) => `<div class="finding ${f.severity === 'high' ? '' : f.severity === 'medium' ? 'med' : 'low'}"><div class="t">${esc(f.title)} ${sev(f.severity)}${f.lineStart ? ` <span class="small sub">line ${f.lineStart}</span>` : ''}</div><div class="m">${esc(f.explanation)}</div><div class="small"><b>Suggestion:</b> ${esc(f.suggestion)}</div></div>`).join('')}
        ${rv.result.rewrite ? `<h3>Proposed rewrite</h3><p class="sub">${esc(rv.result.rewrite.explanation)}</p><div class="note" style="margin-bottom:8px">A rewrite is only a proposal. To apply it, turn it into a change set for a sandbox; it is validated and needs approval before it is deployed.</div>
          ${c.type === 'ApexClass' && atLeast(level, 'change') ? `<form class="toolbar" data-form="reviewChangeSet" data-review="${rv.id}"><select class="i" name="orgId">${sandboxes.map((s) => `<option value="${esc(s.org_id.trim())}">${esc(s.name)}</option>`).join('')}</select><button class="btn ok"${sandboxes.length ? '' : ' disabled'}>Create change set</button>${sandboxes.length ? '' : '<span class="small sub">No verified sandbox you can change.</span>'}</form>` : ''}
          ${diffBlock(lineDiff(d.content, rv.result.rewrite.content), false)}` : ''}` : '<div class="empty">No review yet.</div>'}</div>`;
  } else if (tab === 'orgs') {
    body = `<div class="card"><h2>The same component in related orgs</h2><table><tr><th>Org</th><th>State</th><th></th></tr>${d.counterparts
      .map(
        (x: Any) =>
          `<tr><td>${esc(x.name)} ${kindBadge(x)}</td><td>${x.component_id ? (x.same ? '<span class="tag green">identical</span>' : '<span class="tag amber">different</span>') : '<span class="tag">missing</span>'}</td><td>${x.component_id ? `<a data-go="#/c/${x.component_id}">open</a> · ` : ''}<a data-go="#/drift?a=${esc(c.org_id.trim())}&b=${esc(x.org_id.trim())}&focus=${encodeURIComponent(`${c.type}|${c.full_name}`)}">compare orgs</a></td></tr>`,
      )
      .join('')}</table></div>`;
  }
  return {
    org: S.org,
    html: `<div class="sub small"><a data-go="#/org/${esc(S.org)}">${esc(c.org_name)}</a> › <a data-go="#/org/${esc(S.org)}/explorer?type=${esc(c.type)}">${esc(c.typeLabel)}</a></div>
    <div class="split"><div><h1>${esc(c.full_name)}</h1><div class="sub">${c.label && c.label !== c.full_name ? `${esc(c.label)} · ` : ''}${c.revision_count} revision${c.revision_count === 1 ? '' : 's'} · last changed ${esc(day(c.last_modified_at))} by ${esc(c.last_modified_by ?? 'unknown')}${c.deleted_at ? ' · <span class="tag red">deleted</span>' : ''}</div></div>
    ${o?.kind === 'production' ? '<span class="lock">🔒 Production: read-only</span>' : ''}</div>
    <div class="tabs">${tabs.map(([k, l]) => `<button class="${k === tab ? 'on' : ''}" data-go="#/c/${id}/${k}">${esc(l)}</button>`).join('')}</div>${body}`,
  };
}

/** Client-side line diff for the rewrite preview (simple LCS, fine for one class). */
function lineDiff(a: string, b: string): Any[] {
  const x = a.replace(/\r\n/g, '\n').split('\n');
  const y = b.replace(/\r\n/g, '\n').split('\n');
  if (x.length * y.length > 4_000_000) return y.map((t, i) => ({ op: '+', b: i + 1, text: t }));
  const n = x.length;
  const m = y.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const rows: Any[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) rows.push({ op: ' ', a: ++i, b: ++j, text: x[i - 1] });
    else if (L[i + 1][j] >= L[i][j + 1]) rows.push({ op: '-', a: ++i, text: x[i - 1] });
    else rows.push({ op: '+', b: ++j, text: y[j - 1] });
  }
  while (i < n) rows.push({ op: '-', a: ++i, text: x[i - 1] });
  while (j < m) rows.push({ op: '+', b: ++j, text: y[j - 1] });
  const keep = rows.map(() => false);
  rows.forEach((r, k) => {
    if (r.op !== ' ') for (let q = Math.max(0, k - 3); q <= Math.min(rows.length - 1, k + 3); q++) keep[q] = true;
  });
  const out: Any[] = [];
  let skipped = 0;
  rows.forEach((r, k) => {
    if (keep[k]) {
      if (skipped) out.push({ op: '…', skipped });
      skipped = 0;
      out.push(r);
    } else skipped++;
  });
  if (skipped) out.push({ op: '…', skipped });
  return out;
}

function findingCard(f: Any): string {
  const cls = f.severity === 'high' ? '' : f.severity === 'medium' ? 'med' : 'low';
  return `<div class="finding ${cls}"><div class="split"><div class="t">${esc(f.title)}</div><div>${sev(f.severity)} ${f.status !== 'open' ? statusTag(f.status) : ''}</div></div>
    <div class="m">${esc(f.rule_id ?? 'model')} · ${esc(f.category)}${f.line_start ? ` · <a data-act="jump" data-line="${f.line_start}">line ${f.line_start}</a>` : ''}</div>
    <div class="small">${esc(f.message)}</div>${f.status_note ? `<div class="small sub">“${esc(f.status_note)}” — ${esc(f.status_by)}</div>` : ''}
    ${f.id ? `<div class="toolbar" style="margin:6px 0 0">${f.status === 'open' ? `<button class="btn small" data-act="findingStatus" data-id="${f.id}" data-status="accepted">Accept risk</button><button class="btn small" data-act="findingStatus" data-id="${f.id}" data-status="dismissed">Dismiss</button>` : `<button class="btn small" data-act="findingStatus" data-id="${f.id}" data-status="open">Reopen</button>`}</div>` : ''}</div>`;
}

// ---------------------------------------------------------------- dependency graph
const TYPE_COLOR: Record<string, string> = {
  ApexClass: '#ff9e64',
  ApexTrigger: '#ff6b7a',
  Flow: '#7fd6ff',
  CustomObject: '#ffd166',
  CustomField: '#b5e48c',
  ValidationRule: '#e0a3ff',
  Layout: '#8fa3c7',
  PermissionSet: '#5ad1c4',
  Profile: '#5ad1c4',
  RecordType: '#f4a6c6',
  ListView: '#a7b4cc',
  CustomLabel: '#c9b38a',
};
async function graphView(c: Any, d: Any): Promise<View> {
  const p = params();
  const direction = p.get('direction') ?? 'both';
  const depth = Number(p.get('depth') ?? 2);
  const types = p.get('types') ?? '';
  const g = await get(withParams(`/api/components/${c.id}/graph`, { direction, depth, types }));
  const allTypes = [...new Set<string>(g.nodes.map((n: Any) => n.type))].sort();
  const chosen = new Set(types.split(',').filter(Boolean));
  const link = (k: string, v: string | number) => withParams(`#/c/${c.id}/graph`, { direction, depth, types, [k]: v });
  const usedBy = g.nodes.filter((n: Any) => n.direction === 'usedBy' && n.id !== g.center.id);
  const html = `<div class="sub small"><a data-go="#/org/${esc(c.org_id.trim())}">${esc(c.org_name)}</a> › <a data-go="#/c/${c.id}">${esc(c.full_name)}</a></div><h1>Dependencies of ${esc(c.full_name)}</h1>
  <div class="tabs">${['source', 'findings', 'history', 'graph', 'review', 'orgs'].map((k) => `<button class="${k === 'graph' ? 'on' : ''}" data-go="#/c/${c.id}/${k}">${esc({ source: 'Source', findings: 'Findings', history: 'History', graph: 'Dependencies', review: 'Model review', orgs: 'Other orgs' }[k]!)}</button>`).join('')}</div>
  <div class="graphwrap"><div class="gcanvas" id="gcanvas"><svg id="gsvg" viewBox="-500 -320 1000 640"></svg>
    <div class="gtools">${['usedBy', 'uses', 'both'].map((k) => `<button class="chip${direction === k ? ' on' : ''}" data-go="${link('direction', k)}">${{ usedBy: 'Used by', uses: 'Uses', both: 'Both' }[k]}</button>`).join('')}
      ${[1, 2, 3].map((k) => `<button class="chip${depth === k ? ' on' : ''}" data-go="${link('depth', k)}">Depth ${k}</button>`).join('')}
      ${allTypes.map((t) => `<button class="chip${chosen.has(t) ? ' on' : ''}" data-go="${link('types', chosen.has(t) ? [...chosen].filter((x) => x !== t).join(',') : [...chosen, t].join(','))}"><span class="sw" style="background:${TYPE_COLOR[t] ?? '#ccc'}"></span>${esc(g.typeLabels[t] ?? t)}</button>`).join('')}</div>
    <div class="glegend">${g.nodes.length} components · ${g.edges.length} links${g.truncated ? ' · truncated' : ''} · click a node to re-centre · arrows point from the user to what it uses</div></div>
    <div class="card"><h2>What a change here could affect</h2><div class="sub small" style="margin-bottom:8px">Components that use ${esc(c.full_name)}, directly or through others.</div>
      ${usedBy.length ? `<ul class="impact">${usedBy.sort((a: Any, b: Any) => a.depth - b.depth).slice(0, 40).map((n: Any) => `<li><a data-go="#/c/${n.id}/graph">${esc(n.name)}</a> <span class="tag">${esc(g.typeLabels[n.type] ?? n.type)}</span> <span class="small sub">${n.depth === 1 ? 'direct' : `${n.depth} steps`}</span>${n.findings ? ` <span class="tag red">${n.findings}</span>` : ''}</li>`).join('')}</ul>` : '<div class="sub">Nothing found that uses it (within the depth chosen).</div>'}
    </div></div>`;
  void d;
  return { html, after: () => drawGraph(g) };
}
function drawGraph(g: Any): void {
  const svg = document.getElementById('gsvg');
  if (!svg) return;
  const pos = new Map<string, { x: number; y: number }>();
  pos.set(g.center.id, { x: 0, y: 0 });
  const rings = new Map<string, Any[]>();
  for (const n of g.nodes) {
    if (n.id === g.center.id) continue;
    const k = `${n.direction}:${n.depth}`;
    if (!rings.has(k)) rings.set(k, []);
    rings.get(k)!.push(n);
  }
  // Layered layout: "used by" columns to the left of the centre, "uses" columns to the right, one column per depth.
  for (const [k, list] of rings) {
    const [dir, dep] = k.split(':');
    const x = (dir === 'usedBy' ? -1 : 1) * 300 * Number(dep);
    list.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    list.forEach((n, i) => pos.set(n.id, { x, y: (i - (list.length - 1) / 2) * 54 }));
  }
  const xs = [...pos.values()].map((p) => p.x);
  const ys = [...pos.values()].map((p) => p.y);
  const pad = 250;
  const minX = Math.min(-300, ...xs) - pad;
  const maxX = Math.max(300, ...xs) + pad;
  const minY = Math.min(-200, ...ys) - 70;
  const maxY = Math.max(200, ...ys) + 70;
  svg.setAttribute('viewBox', `${minX} ${minY} ${maxX - minX} ${maxY - minY}`);
  let h = '<defs><marker id="arr" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#5d6c8c"/></marker></defs>';
  for (const e of g.edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const r = 14;
    h += `<line class="gedge" x1="${a.x + (dx / len) * r}" y1="${a.y + (dy / len) * r}" x2="${b.x - (dx / len) * (r + 2)}" y2="${b.y - (dy / len) * (r + 2)}" stroke="#3b4a68" stroke-width="1.3" marker-end="url(#arr)"><title>${esc(e.kind)}</title></line>`;
  }
  for (const n of g.nodes) {
    const p = pos.get(n.id)!;
    const center = n.id === g.center.id;
    const short = n.name.length > 34 ? `${n.name.slice(0, 32)}…` : n.name;
    h += `<g class="gnode${center ? ' center' : ''}" data-go="#/c/${n.id}/graph" transform="translate(${p.x},${p.y})"><title>${esc(n.type)}: ${esc(n.name)}</title><circle r="${center ? 16 : 11}" fill="${TYPE_COLOR[n.type] ?? '#ccc'}"/>${n.findings ? `<circle r="5" cx="10" cy="-10" fill="#d93a45" stroke="none"/>` : ''}<text y="${center ? 32 : 4}" x="${center ? 0 : p.x < 0 ? -16 : 16}" text-anchor="${center ? 'middle' : p.x < 0 ? 'end' : 'start'}">${esc(short)}</text><text class="sub2" y="${center ? 44 : 16}" x="${center ? 0 : p.x < 0 ? -16 : 16}" text-anchor="${center ? 'middle' : p.x < 0 ? 'end' : 'start'}">${esc(g.typeLabels?.[n.type] ?? n.type)}</text></g>`;
  }
  svg.innerHTML = h;
}

async function vFindings(id: string): Promise<View> {
  const p = params();
  const status = p.get('status') ?? 'open';
  const severity = p.get('severity') ?? '';
  const rule = p.get('rule') ?? '';
  const d = await get(withParams(`/api/orgs/${id}/findings`, { status, severity, rule }));
  const o = orgById(id);
  const link = (k: string, v: string) => withParams(`#/org/${id}/findings`, { status, severity, rule, [k]: v });
  return {
    org: id,
    html: `<h1>Findings</h1><div class="sub">${esc(o?.name ?? '')} · rules run after every refresh; findings keep their status when code moves.</div>
    <div class="grid g2" style="margin-top:12px;grid-template-columns:340px 1fr"><div class="card"><h2>By rule</h2><table>${d.summary.map((s: Any) => `<tr class="click" data-go="${link('rule', rule === s.rule_id ? '' : s.rule_id)}"${rule === s.rule_id ? ' style="background:var(--bluebg)"' : ''}><td><b>${esc(s.rule_id ?? 'model')}</b> ${sev(s.severity)}<br><span class="small">${esc(s.title)}</span></td><td>${s.n}</td></tr>`).join('') || '<tr><td class="empty">No open findings.</td></tr>'}</table></div>
    <div class="card"><div class="toolbar">${['open', 'accepted', 'dismissed'].map((s) => `<button class="btn${status === s ? ' pri' : ''}" data-go="${link('status', s)}">${s}</button>`).join('')} <span style="width:12px"></span>${['', 'high', 'medium', 'low'].map((s) => `<button class="btn${severity === s ? ' pri' : ''}" data-go="${link('severity', s)}">${s || 'all severities'}</button>`).join('')}</div>
      <div class="scroll" style="max-height:calc(100vh - 250px)"><table><tr><th>Finding</th><th>Component</th><th></th></tr>${d.findings
        .map(
          (f: Any) =>
            `<tr><td>${sev(f.severity)} <b>${esc(f.title)}</b><div class="small sub">${esc(f.rule_id ?? 'model')} · ${esc(f.message)}</div></td><td><a data-go="#/c/${f.component_id}">${esc(f.full_name)}</a>${f.line_start ? `<span class="small sub"> :${f.line_start}</span>` : ''}<br><span class="tag">${esc(f.type)}</span></td>
            <td>${atLeast(o?.level, 'change') ? (f.status === 'open' ? `<button class="btn small" data-act="findingStatus" data-id="${f.id}" data-status="accepted">Accept</button> <button class="btn small" data-act="findingStatus" data-id="${f.id}" data-status="dismissed">Dismiss</button>` : `<button class="btn small" data-act="findingStatus" data-id="${f.id}" data-status="open">Reopen</button>`) : ''}</td></tr>`,
        )
        .join('') || '<tr><td colspan="3" class="empty">Nothing here.</td></tr>'}</table></div></div></div>`,
  };
}

async function vHistory(id: string): Promise<View> {
  const days = params().get('days') ?? '90';
  const d = await get(`/api/orgs/${id}/history?days=${days}`);
  const o = orgById(id);
  return {
    org: id,
    html: `<div class="split"><div><h1>History</h1><div class="sub">${esc(o?.name ?? '')} · what changed, who changed it, and which ticket it belonged to</div></div>
      <div class="toolbar">${['30', '90', '365'].map((x) => `<button class="btn${x === days ? ' pri' : ''}" data-go="#/org/${id}/history?days=${x}">${x} days</button>`).join('')}</div></div>
    <div class="grid g3" style="margin-top:12px">
      <div class="card"><h2>Most changed</h2><table>${d.top.map((t: Any) => `<tr class="click" data-go="#/c/${t.id}/history"><td>${esc(t.full_name)}<br><span class="tag">${esc(t.type)}</span></td><td><span class="rev"><span class="bar" style="width:${Math.min(60, t.revision_count * 8)}px"></span>${t.revision_count}</span></td></tr>`).join('')}</table></div>
      <div class="card"><h2>Who changed things</h2><table>${d.people.map((p: Any) => `<tr><td>${esc(p.who)}</td><td>${p.n}</td></tr>`).join('') || '<tr><td class="sub">No changes in this period.</td></tr>'}</table></div>
      <div class="card"><h2>Tickets mentioned</h2><table>${d.tickets.map((t: Any) => `<tr><td>${t.status ? `<a data-go="#/t/${esc(t.ticket_key)}">${esc(t.ticket_key)}</a>` : `<span class="tag violet">${esc(t.ticket_key)}</span>`}<br><span class="small sub">${esc(t.title ?? 'mentioned in code')}</span></td><td>${t.components} comp.</td></tr>`).join('') || '<tr><td class="sub">None.</td></tr>'}</table></div>
    </div>
    <div class="grid g2" style="margin-top:14px">
      <div class="card"><h2>Changes</h2><div class="scroll"><table>${d.changes.map((r: Any) => `<tr class="click" data-go="#/c/${r.id}/history"><td><span class="tag">${esc(r.type)}</span> ${esc(r.full_name)}</td><td class="small">${esc(r.modified_by ?? '')}<br>${esc(when(r.modified_at ?? r.recorded_at))}</td><td>${r.source === 'orgsmith-deploy' ? '<span class="tag green">Orgsmith</span>' : r.source === 'deleted' ? '<span class="tag red">deleted</span>' : ''}${r.ticket_key ? ` <span class="tag violet">${esc(r.ticket_key)}</span>` : ''}</td></tr>`).join('') || '<tr><td class="empty">No changes in this period.</td></tr>'}</table></div></div>
      <div class="card"><h2>Setup Audit Trail</h2><div class="scroll"><table>${d.audit.map((a: Any) => `<tr><td class="small">${esc(when(a.created_at))}<br>${esc(a.created_by)}</td><td class="small">${esc(a.section ?? '')}<br>${esc(a.display)}</td></tr>`).join('') || '<tr><td class="empty">Nothing imported.</td></tr>'}</table></div></div>
    </div>`,
  };
}

async function vDrift(): Promise<View> {
  const p = params();
  const a = p.get('a') ?? '';
  const b = p.get('b') ?? '';
  const focus = p.get('focus') ?? '';
  const opts = (sel: string) => S.flat.map((o) => `<option value="${esc(o.org_id.trim())}"${o.org_id.trim() === sel ? ' selected' : ''}>${esc(o.customer)} · ${esc(o.name)}</option>`).join('');
  let body = '<div class="card empty">Pick two orgs to compare.</div>';
  if (a && b) {
    const d = await get(`/api/drift?a=${a}&b=${b}`);
    const label: Record<string, string> = { only_a: 'only in A', only_b: 'only in B', different: 'different' };
    body = `<div class="sub" style="margin-bottom:8px">${d.rows.length} differences · ${d.same} identical components</div><div class="card"><div class="scroll" style="max-height:calc(100vh - 260px)"><table><tr><th>Component</th><th>State</th><th>A last changed</th><th>B last changed</th></tr>${d.rows
      .map(
        (r: Any) =>
          `<tr class="click" data-act="driftDiff" data-a="${esc(a)}" data-b="${esc(b)}" data-type="${esc(r.type)}" data-name="${esc(r.full_name)}"${focus === `${r.type}|${r.full_name}` ? ' style="background:var(--warnbg)"' : ''}><td><span class="tag">${esc(r.type)}</span> ${esc(r.full_name)}</td><td><span class="tag ${r.state === 'different' ? 'amber' : 'blue'}">${label[r.state]}</span></td><td class="small">${esc(r.a_by ?? '')} ${esc(day(r.a_at))}</td><td class="small">${esc(r.b_by ?? '')} ${esc(day(r.b_at))}</td></tr>`,
      )
      .join('')}</table></div></div>`;
  }
  return {
    org: S.org,
    html: `<h1>Drift</h1><div class="sub">Compares the stored metadata of two orgs (as of their last refresh). Click a row to see the difference.</div>
    <form class="toolbar" data-form="drift" style="margin-top:10px"><label class="small">A</label><select class="i" name="a">${opts(a)}</select><label class="small">B</label><select class="i" name="b"><option value="">—</option>${opts(b)}</select><button class="btn pri">Compare</button></form>${body}`,
  };
}

// ---------------------------------------------------------------- change requests
async function vTickets(): Promise<View> {
  const p = params();
  const status = p.get('status') ?? '';
  const q = p.get('q') ?? '';
  const d = await get(withParams('/api/tickets', { status, q }));
  if (p.get('new')) setTimeout(() => newTicketModal(p.get('org') ?? ''), 0);
  return {
    html: `<div class="split"><div><h1>Change requests</h1><div class="sub">${d.tracker === 'local' ? 'Kept in the Orgsmith database (local tracker). Jira can take over later.' : `Tracker: ${esc(d.tracker)}`}</div></div><button class="btn pri" data-act="newTicket">New change request</button></div>
    <form class="toolbar" data-form="ticketFilter"><input class="i" name="q" placeholder="Search" value="${esc(q)}"><select class="i" name="status"><option value="">Any status</option>${d.statuses.map((s: string) => `<option${s === status ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select><button class="btn">Filter</button></form>
    <div class="card"><table><tr><th>Key</th><th>Title</th><th>Org</th><th>Status</th><th>Priority</th><th>Updated</th></tr>${d.tickets
      .map((t: Any) => `<tr class="click" data-go="#/t/${esc(t.key)}"><td><b>${esc(t.key)}</b></td><td>${esc(t.title)}<div class="small sub">${esc(t.reporter)}${t.assignee ? ` → ${esc(t.assignee)}` : ''}</div></td><td class="small">${esc(t.production_name ?? '')}${t.sandbox_name ? `<br><span class="tag green">${esc(t.sandbox_name)}</span>` : ''}</td><td>${statusTag(t.status)}</td><td>${esc(t.priority)}</td><td class="small">${esc(when(t.updated_at))}</td></tr>`)
      .join('') || '<tr><td colspan="6" class="empty">No change requests yet.</td></tr>'}</table></div>`,
  };
}

function newTicketModal(prod = ''): void {
  const prods = S.flat.filter((o) => o.kind === 'production' && atLeast(o.level, 'change'));
  if (!prods.length) return toast('You need "change" access to an org to raise a change request.', 'err');
  const sel = prod || prods[0].org_id.trim();
  const sbx = (p: string) => S.flat.filter((o) => o.kind === 'sandbox' && (o.production_org_id ?? '').trim() === p);
  modal(`<h2>New change request</h2><form data-form="newTicket">
    <label class="f">Production org</label><select class="i" name="productionOrgId" data-change="ticketProd">${prods.map((o) => `<option value="${esc(o.org_id.trim())}"${o.org_id.trim() === sel ? ' selected' : ''}>${esc(o.customer)} · ${esc(o.name)}</option>`).join('')}</select>
    <label class="f">Sandbox to investigate and change</label><select class="i" name="sandboxOrgId" id="ticketSbx">${sbx(sel).map((o) => `<option value="${esc(o.org_id.trim())}">${esc(o.sandbox_name ?? o.name)} (${esc(o.status)})</option>`).join('')}<option value="">Decide later</option></select>
    <label class="f">Title</label><input class="i" name="title" required maxlength="200" placeholder="For example: Add the Evening delivery window to orders">
    <label class="f">What is needed, in business words</label><textarea class="i" name="description" placeholder="Who needs it, what should happen, any rule or example."></textarea>
    <div class="form2"><div><label class="f">Priority</label><select class="i" name="priority"><option>Low</option><option selected>Medium</option><option>High</option><option>Critical</option></select></div><div><label class="f">Type</label><select class="i" name="type"><option>Change</option><option>Bug</option><option>Question</option></select></div></div>
    <div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Create</button></div></form>`);
  (window as Any).__sbxFor = sbx;
}

async function vTicket(key: string): Promise<View> {
  const d = await get(`/api/tickets/${key}`);
  const t = d.ticket;
  const can = atLeast(d.level, 'change');
  const latest = d.analyses[0];
  let analysis = '';
  if (latest) {
    const a = await get(`/api/analyses/${latest.id}`);
    const ops = a.body?.proposed_changes ?? [];
    const check = a.body?.ops_check;
    analysis = `<div class="card" style="margin-top:14px"><div class="split"><div><h2>Analysis v${a.version} ${statusTag(a.status)}</h2><div class="sub small">${esc(a.model ?? '')} · ${esc(a.created_by)} · ${esc(when(a.created_at))}${a.body?.wiki_used ? ' · <span class="tag violet">wiki used</span>' : ''}</div></div>
      <div class="toolbar">${a.status === 'ready' && ops.length && can && check?.ok !== false ? `<button class="btn ok" data-act="csFromAnalysis" data-id="${a.id}">Create change set (${ops.length} change${ops.length === 1 ? '' : 's'})</button>` : ''}${a.status === 'accepted' ? '<span class="tag violet">turned into a change set</span>' : ''}</div></div>
      ${a.status === 'failed' ? `<div class="err">${esc(a.error ?? 'The analysis failed.')}</div>` : ''}
      ${check && check.ok === false ? `<div class="banner p">The proposed changes could not be built: ${esc(check.error)}</div>` : ''}
      <div class="md doc">${markdown(a.markdown ?? '')}</div>
      ${a.body?.evidence?.length ? `<h3>Evidence</h3><table>${a.body.evidence.map((e: Any) => `<tr><td class="evi">${esc(e.id)}</td><td><span class="tag ${e.label === 'Live' ? 'green' : e.label === 'Wiki' ? 'violet' : e.label === 'Gap' ? 'red' : e.label === 'Stored-stale' ? 'amber' : 'blue'}">${esc(e.label)}</span></td><td class="small">${esc(e.source ?? '')}<br>${esc(e.summary ?? '')}</td></tr>`).join('')}</table>` : ''}</div>`;
  }
  const running = d.jobs.find((j: Any) => ['queued', 'running'].includes(j.status));
  return {
    org: (t.sandbox_org_id ?? t.production_org_id).trim(),
    html: `<div class="sub small"><a data-go="#/tickets">Change requests</a> › ${esc(t.key)}</div>
    <div class="split"><div><h1>${esc(t.key)}: ${esc(t.title)}</h1><div class="sub">${statusTag(t.status)} · ${esc(t.priority)} · ${esc(t.type)} · raised by ${esc(t.reporter)} ${esc(when(t.created_at))}${t.external_key ? ` · Jira ${esc(t.external_key)}` : ''}</div></div>
      <div class="toolbar">${can ? `<button class="btn pri" data-act="analyse" data-key="${esc(t.key)}"${running || !t.sandbox_org_id ? ' disabled' : ''}>${running ? 'Analysing…' : latest ? 'Analyse again' : 'Analyse in the sandbox'}</button>` : ''}</div></div>
    <div class="grid g2" style="margin-top:12px;grid-template-columns:1fr 340px"><div class="card"><h2>Request</h2><div class="wrap">${esc(t.description || '(no description)')}</div></div>
      <div class="card"><div class="kv"><div>Production</div><div>${esc(orgById(t.production_org_id.trim())?.name ?? t.production_org_id)}</div><div>Sandbox</div><div>${can ? `<select class="i" data-change="ticketSandbox" data-key="${esc(t.key)}"><option value="">—</option>${d.sandboxes.map((s: Any) => `<option value="${esc(s.org_id.trim())}"${s.org_id.trim() === (t.sandbox_org_id ?? '').trim() ? ' selected' : ''}>${esc(s.sandbox_name ?? s.name)} (${esc(s.status)})</option>`).join('')}</select>` : esc(t.sandbox_org_id ?? '—')}</div>
        <div>Status</div><div>${can ? `<select class="i" data-change="ticketStatus" data-key="${esc(t.key)}">${d.statuses.map((s: string) => `<option${s === t.status ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select>` : esc(t.status)}</div>
        <div>Change sets</div><div>${d.changeSets.map((c: Any) => `<a data-go="#/cs/${c.id}">#${c.id}</a> ${statusTag(c.status)}`).join('<br>') || '—'}</div>
        <div>Components</div><div class="small">${d.components.map((c: Any) => (c.component_id ? `<a data-go="#/c/${c.component_id}">${esc(c.full_name)}</a>` : esc(c.full_name))).join('<br>') || '—'}</div></div></div></div>
    ${running ? `<div class="card" style="margin-top:14px"><b>Analysis running:</b> ${esc(running.message ?? running.status)} (${running.progress}%)</div>` : ''}
    ${analysis}
    <div class="card" style="margin-top:14px"><h2>Comments</h2>${d.comments.map((c: Any) => `<div class="msg"><b>${esc(c.author)}</b> <span class="small sub">${esc(when(c.created_at))}</span><div class="wrap">${esc(c.body)}</div></div>`).join('') || '<div class="sub">No comments.</div>'}
      <form data-form="comment" data-key="${esc(t.key)}" style="margin-top:10px"><textarea class="i" name="body" placeholder="Add a comment" style="min-height:60px"></textarea><div class="toolbar"><button class="btn">Comment</button></div></form></div>`,
    after: () => {
      if (running) void watch(running, 'Analysis').then(() => go(`#/t/${t.key}`));
    },
  };
}

async function vChangeSets(): Promise<View> {
  const d = await get('/api/change-sets');
  return {
    html: `<h1>Change sets</h1><div class="sub">A change set is a package of metadata changes for one sandbox. It is validated (check-only deploy), approved by a second person, then deployed.</div>
    <div class="card" style="margin-top:12px"><table><tr><th>#</th><th>Title</th><th>Sandbox</th><th>Status</th><th>Files</th><th>By</th><th>Updated</th></tr>${d.changeSets.map((c: Any) => `<tr class="click" data-go="#/cs/${c.id}"><td>${c.id}</td><td>${esc(c.title)}${c.ticket_key ? ` <span class="tag violet">${esc(c.ticket_key)}</span>` : ''}</td><td class="small">${esc(c.org_name)}</td><td>${statusTag(c.status)}</td><td>${c.files}</td><td>${esc(c.created_by)}</td><td class="small">${esc(when(c.updated_at))}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">None yet. Create one from a change-request analysis or a model review.</td></tr>'}</table></div>`,
  };
}

function problems(r: Any): string {
  const list = [...(r.failures ?? []).map((f: Any) => `${f.componentType ?? ''} ${f.fullName ?? ''}${f.lineNumber ? ` line ${f.lineNumber}` : ''}: ${f.problem}`), ...(r.testFailures ?? []).map((t: Any) => `Test ${t.name}.${t.methodName}: ${t.message}`)];
  if (r.errorMessage) list.unshift(r.errorMessage);
  return list.map((x) => `<div class="small" style="color:var(--red);margin-top:4px">${esc(x)}</div>`).join('');
}

const CS_STEPS = [
  ['draft', 'Draft'],
  ['validated', 'Validated'],
  ['awaiting_approval', 'Awaiting approval'],
  ['approved', 'Approved'],
  ['deployed', 'Deployed'],
];
async function vChangeSet(id: string): Promise<View> {
  const d = await get(`/api/change-sets/${id}`);
  const c = d.changeSet;
  const s = c.status;
  const order = ['draft', 'validating', 'validated', 'awaiting_approval', 'approved', 'deploying', 'deployed'];
  const idx = order.indexOf(s);
  const stepIdx = (k: string) => order.indexOf(k);
  const can = atLeast(d.level, 'change');
  const canApprove = atLeast(d.level, 'approve') && (d.selfApproval || c.created_by !== d.me);
  const running = d.jobs.find((j: Any) => ['queued', 'running'].includes(j.status));
  const actions: string[] = [];
  if (can && ['draft', 'validation_failed', 'validated', 'rejected', 'deploy_failed'].includes(s)) actions.push(`<button class="btn" data-act="csValidate" data-id="${c.id}">Validate (check-only)</button>`);
  if (can && s === 'validated') actions.push(`<button class="btn pri" data-act="csRequest" data-id="${c.id}">Ask for approval</button>`);
  if (s === 'awaiting_approval' && canApprove) actions.push(`<button class="btn ok" data-act="csDecide" data-id="${c.id}" data-hash="${esc(c.package_hash)}" data-d="approved">Approve</button><button class="btn danger" data-act="csDecide" data-id="${c.id}" data-hash="${esc(c.package_hash)}" data-d="rejected">Reject</button>`);
  if (s === 'awaiting_approval' && !canApprove) actions.push(`<span class="small sub">${c.created_by === d.me ? 'Someone else must approve your change set.' : 'Needs a user with “approve” access.'}</span>`);
  if (s === 'approved' && atLeast(d.level, 'approve')) actions.push(`<button class="btn ok" data-act="csDeploy" data-id="${c.id}">Deploy to sandbox</button>`);
  if (can && !['deploying', 'deployed', 'validating', 'discarded'].includes(s)) actions.push(`<button class="btn danger" data-act="csDiscard" data-id="${c.id}">Discard</button>`);
  const v = c.validation;
  const dep = c.deployment;
  return {
    org: c.org_id.trim(),
    html: `<div class="sub small"><a data-go="#/change-sets">Change sets</a> › #${c.id}</div>
    <div class="split"><div><h1>${esc(c.title)}</h1><div class="sub">${statusTag(s)} · for <a data-go="#/org/${esc(c.org_id.trim())}">${esc(c.org_name)}</a> · by ${esc(c.created_by)} ${esc(when(c.created_at))}${c.ticket_key ? ` · <a data-go="#/t/${esc(c.ticket_key)}">${esc(c.ticket_key)}</a>` : ''}</div></div><div class="toolbar">${actions.join('')}</div></div>
    <div class="card" style="margin-top:12px"><div class="row">${CS_STEPS.map(([k, l]) => `<div class="step ${idx > stepIdx(k) || s === k ? 'done' : ''} ${(s === 'validating' && k === 'validated') || (s === 'deploying' && k === 'deployed') ? 'cur' : ''}"><span class="n">${stepIdx(k) < idx || s === k ? '✓' : CS_STEPS.findIndex((x) => x[0] === k) + 1}</span>${esc(l)}</div>`).join('')}</div>
      <div class="small sub">Package hash <span class="mono">${esc(String(c.package_hash ?? '').slice(0, 16))}…</span> — an approval is bound to this exact content; any edit needs a new approval.</div></div>
    ${running ? `<div class="card" style="margin-top:12px"><b>${esc(running.kind.replace(/_/g, ' '))}:</b> ${esc(running.message ?? running.status)} (${running.progress}%)</div>` : ''}
    <div class="grid g2" style="margin-top:12px;grid-template-columns:1fr 360px"><div>
      <div class="card" style="margin-bottom:12px"><h2>Changes</h2><ol>${c.described.map((x: string) => `<li>${esc(x)}</li>`).join('')}</ol></div>
      ${d.files.map((f: Any) => `<div class="card" style="margin-bottom:12px"><div class="split"><b>${esc(f.type)}: ${esc(f.fullName)}</b><span>${f.isNew ? '<span class="tag green">new</span> ' : ''}<span class="small"><span style="color:var(--sbx)">+${f.stats.added}</span> <span style="color:var(--red)">−${f.stats.removed}</span></span></span></div><div style="margin-top:8px">${diffBlock(f.diff, isXml(f.type))}</div></div>`).join('')}
    </div><div>
      ${v?.at ? `<div class="card" style="margin-bottom:12px"><h2>Validation</h2>${v.success ? '<span class="tag green">passed</span>' : '<span class="tag red">failed</span>'} <span class="small sub">${esc(when(v.at))}</span>${problems(v)}${v.drift?.length ? `<div class="small" style="margin-top:6px"><b>Changed in the sandbox since the change set was built:</b><br>${v.drift.map((x: Any) => esc(typeof x === 'string' ? x : `${x.type ?? ''} ${x.fullName ?? JSON.stringify(x)}`)).join('<br>')}</div>` : ''}${v.numberComponentsDeployed !== undefined ? `<div class="small sub">${v.numberComponentsDeployed} components checked${v.numberTestsRun ? `, ${v.numberTestsRun} tests` : ''}</div>` : ''}</div>` : ''}
      ${dep ? `<div class="card" style="margin-bottom:12px"><h2>Deployment</h2>${dep.success ? '<span class="tag green">deployed</span>' : '<span class="tag red">failed</span>'} <span class="small sub">${esc(when(dep.at))}</span>${problems(dep)}</div>` : ''}
      ${c.published ? `<div class="card" style="margin-bottom:12px"><h2>Git</h2>${c.published.error ? `<div class="err">${esc(c.published.error)}</div>` : `<div class="kv"><div>Branch</div><div class="mono">${esc(c.published.branch ?? '')}</div><div>Commit</div><div class="mono">${esc(String(c.published.commit ?? '').slice(0, 12))}</div><div>Files</div><div class="small">${(c.published.files ?? []).map(esc).join('<br>')}</div></div>`}</div>` : ''}
      <div class="card" style="margin-bottom:12px"><h2>Approvals</h2>${(c.approvals ?? []).map((a: Any) => `<div class="msg">${statusTag(a.decision)} <b>${esc(a.decided_by)}</b> <span class="small sub">${esc(when(a.created_at))}</span>${a.comment ? `<div class="small">${esc(a.comment)}</div>` : ''}</div>`).join('') || '<div class="sub">None yet.</div>'}</div>
      <div class="card"><h2>Jobs</h2>${jobsTable(d.jobs)}</div>
    </div></div>`,
    after: () => {
      if (running) void watch(running, running.kind === 'deploy_change' ? 'Deployment' : 'Validation').then(() => go(`#/cs/${c.id}`));
    },
  };
}

async function vApprovals(): Promise<View> {
  const d = await get('/api/approvals');
  return {
    html: `<h1>Approvals</h1><div class="sub">Change sets waiting for a decision, and approved ones ready to deploy. The person who built a change set cannot approve it.</div>
    <div class="card" style="margin-top:12px"><table><tr><th>#</th><th>Title</th><th>Sandbox</th><th>Status</th><th>By</th><th></th></tr>${d.changeSets.map((c: Any) => `<tr class="click" data-go="#/cs/${c.id}"><td>${c.id}</td><td>${esc(c.title)}${c.ticket_key ? ` <span class="tag violet">${esc(c.ticket_key)}</span>` : ''}</td><td class="small">${esc(c.org_name)}</td><td>${statusTag(c.status)}</td><td>${esc(c.created_by)}</td><td>${c.canApprove && c.status === 'awaiting_approval' ? '<span class="tag green">you can approve</span>' : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">Nothing waiting.</td></tr>'}</table></div>`,
  };
}

async function vJobs(): Promise<View> {
  const d = await get('/api/jobs');
  return { html: `<h1>Jobs</h1><div class="sub">Background work: refreshes, verifications, analyses, validations and deployments.</div><div class="card" style="margin-top:12px">${jobsTable(d.jobs)}</div>` };
}

async function vPassword(): Promise<View> {
  return {
    html: `<div class="card" style="max-width:440px"><h1>Change your password</h1>${S.me.must_change_password ? '<div class="banner p" style="background:var(--warnbg);color:var(--warn);border-color:#f3d9a8">Please choose your own password before you continue.</div>' : ''}
    <form data-form="password"><label class="f">Current password</label><input class="i" type="password" name="current" autocomplete="current-password" required>
    <label class="f">New password (at least 10 characters, letters and a digit)</label><input class="i" type="password" name="next" autocomplete="new-password" required>
    <label class="f">New password again</label><input class="i" type="password" name="again" autocomplete="new-password" required><div class="err" id="formErr"></div><button class="btn pri">Change password</button></form></div>`,
  };
}

// ---------------------------------------------------------------- admin
async function vAdminOrgs(): Promise<View> {
  const d = await get('/api/admin/registry');
  const sbxOf = (p: string) => d.sandboxes.filter((s: Any) => s.production_org_id.trim() === p.trim());
  const checks = (v: Any) =>
    v?.checks?.length
      ? v.checks.map((c: Any) => `<div class="check"><span class="${c.ok === false ? 'no' : 'ok'}">${c.ok === true ? '✓' : c.ok === false ? '✗' : '–'}</span><div><b>${esc(c.name)}</b><div class="small sub">${esc(c.detail)}</div></div></div>`).join('')
      : '<div class="sub small">Not verified yet.</div>';
  const rows = d.productions
    .map((p: Any) => {
      const sbx = sbxOf(p.org_id);
      return `<div class="card" style="margin-bottom:12px"><div class="split"><div><b>${esc(p.name)}</b> <span class="tag red">PRODUCTION · read-only</span><div class="small sub">${esc(p.customer ?? '')} · <span class="mono">${esc(p.org_id)}</span> · ${esc(p.login_url)} · ${esc(p.connection_mode ?? 'not connected yet')} · refreshed ${esc(when(p.last_refresh_at))}</div></div>
        <div class="toolbar"><button class="btn" data-act="testOrg" data-org="${esc(p.org_id.trim())}">Test connection</button><button class="btn pri" data-act="addSandbox" data-prod="${esc(p.org_id.trim())}">Add sandbox</button></div></div>
        ${sbx.length ? `<table style="margin-top:8px"><tr><th>Sandbox</th><th>Status</th><th>Checks</th><th></th></tr>${sbx
          .map(
            (s: Any) => `<tr><td><b>${esc(s.sandbox_name ?? s.name)}</b><div class="small sub mono">${esc(s.org_id)}</div><div class="small sub">${esc(s.login_url)}</div>${s.write_enabled ? '<span class="tag green">change sets allowed</span>' : '<span class="tag">read only</span>'}</td><td>${statusTag(s.status)}</td><td style="min-width:320px">${checks(s.verification)}</td>
            <td><div class="toolbar" style="flex-direction:column;align-items:stretch"><button class="btn small" data-act="verifySandbox" data-org="${esc(s.org_id.trim())}">Verify again</button>${s.status === 'unconfirmed' ? `<button class="btn small ok" data-act="confirmSandbox" data-org="${esc(s.org_id.trim())}">Confirm by hand</button>` : ''}<button class="btn small" data-act="replaceSandbox" data-org="${esc(s.org_id.trim())}" data-prod="${esc(p.org_id.trim())}" data-name="${esc(s.sandbox_name ?? '')}" data-url="${esc(s.login_url)}">Replace credentials</button><button class="btn small danger" data-act="removeSandbox" data-org="${esc(s.org_id.trim())}">Remove</button></div></td></tr>`,
          )
          .join('')}</table>` : '<div class="sub small" style="margin-top:6px">No sandbox registered.</div>'}</div>`;
    })
    .join('');
  return {
    html: `<div class="split"><div><h1>Orgs & sandboxes</h1><div class="sub">Production orgs come from <span class="mono">${esc(d.tables.production)}</span> (read-only to Orgsmith). Sandboxes are added here and stored in <span class="mono">${esc(d.tables.sandbox)}</span>, their secrets sealed.</div></div>
      <div class="toolbar"><span class="small sub">Last read ${esc(when(d.lastSync?.at))}</span><button class="btn" data-act="syncRegistry">Read production table now</button></div></div>
    <div class="note" style="margin:10px 0 14px">Adding a sandbox runs these checks: the sign-in address is a sandbox address; Orgsmith can sign in; Salesforce says the org is a sandbox and its id is the one typed; the id is not a production org; and, signed in to the chosen production org, the sandbox appears in its sandbox list. If the production user may not read that list, the sandbox stays <b>unconfirmed</b> until an administrator confirms it by hand. Only verified or confirmed sandboxes can receive deployments.</div>
    ${rows || '<div class="card empty">No production orgs read yet. Check registry.productionTable in the config, then “Read production table now”.</div>'}`,
  };
}

function sandboxModal(prod: string, replace?: { org: string; name: string; url: string }): void {
  const p = orgById(prod);
  const prods = S.flat.filter((o) => o.kind === 'production');
  modal(`<h2>${replace ? 'Replace sandbox credentials' : 'Add a sandbox'}</h2><div class="sub small">The web server seals the secrets with the worker’s public key as soon as they arrive. It cannot read them back, and they are never shown again.</div>
  <form data-form="sandbox" data-replace="${esc(replace?.org ?? '')}"><div class="form2">
    <div class="full"><label class="f">Production org</label>${replace ? `<input type="hidden" name="productionOrgId" value="${esc(prod)}">` : ''}<select class="i" name="${replace ? 'productionShown' : 'productionOrgId'}"${replace ? ' disabled' : ''}>${(prods.length ? prods : p ? [p] : []).map((o) => `<option value="${esc(o.org_id.trim())}"${o.org_id.trim() === prod ? ' selected' : ''}>${esc(o.customer ?? '')} · ${esc(o.name)}</option>`).join('')}</select></div>
    <div><label class="f">Sandbox org id (15 or 18 characters)</label><input class="i mono" name="orgId" required pattern="[A-Za-z0-9]{15}([A-Za-z0-9]{3})?" value="${esc(replace?.org ?? '')}"${replace ? ' readonly' : ''}></div>
    <div><label class="f">Sandbox name</label><input class="i" name="sandboxName" placeholder="uat" value="${esc(replace?.name ?? '')}"></div>
    <div class="full"><label class="f">Sign-in URL (connected app URL)</label><input class="i" name="loginUrl" required placeholder="https://yourcompany--uat.sandbox.my.salesforce.com" value="${esc(replace?.url ?? '')}"></div>
    <div><label class="f">Connected app client id</label><input class="i" name="clientId" autocomplete="off"></div>
    <div><label class="f">Connected app client secret</label><input class="i" type="password" name="clientSecret" autocomplete="new-password"></div>
    <div class="full sub small" style="margin-top:8px">Orgsmith signs in with the connected app first (client credentials). If that fails, it uses the user name, password and security token below.</div>
    <div><label class="f">User name</label><input class="i" name="username" autocomplete="off"></div>
    <div><label class="f">Password</label><input class="i" type="password" name="password" autocomplete="new-password"></div>
    <div class="full"><label class="f">Security token</label><input class="i" type="password" name="securityToken" autocomplete="new-password"></div>
  </div><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">${replace ? 'Save and verify' : 'Add and verify'}</button></div></form>`);
}

async function vAdminUsers(): Promise<View> {
  const d = await get('/api/admin/users');
  (window as Any).__users = d;
  return {
    html: `<div class="split"><div><h1>Users & access</h1><div class="sub">Administrators see every org. Everyone else sees only the production orgs (and their sandboxes) granted below: <b>view</b> reads, <b>change</b> also raises change requests, runs analyses and builds change sets, <b>approve</b> also approves and deploys.</div></div><button class="btn pri" data-act="newUser">New user</button></div>
    <div class="card" style="margin-top:12px"><table><tr><th>User</th><th>Role</th><th>Access</th><th>Last sign-in</th><th></th></tr>${d.users
      .map(
        (u: Any) =>
          `<tr><td><b>${esc(u.username)}</b><div class="small sub">${esc(u.display_name ?? '')}</div>${u.disabled ? '<span class="tag red">disabled</span>' : ''}${u.must_change_password ? ' <span class="tag amber">must change password</span>' : ''}</td><td>${u.is_admin ? '<span class="tag violet">administrator</span>' : 'member'}</td>
          <td class="small">${u.is_admin ? 'all orgs' : u.grants.map((g: Any) => `${esc(g.name ?? g.production_org_id)}: <b>${esc(g.level)}</b>`).join('<br>') || '<span class="sub">none</span>'}</td><td class="small">${esc(when(u.last_login_at))}</td>
          <td><div class="toolbar">${u.is_admin ? '' : `<button class="btn small" data-act="grants" data-id="${u.id}">Access</button>`}<button class="btn small" data-act="resetPw" data-id="${u.id}">Reset password</button><button class="btn small" data-act="toggleAdmin" data-id="${u.id}" data-v="${u.is_admin ? '0' : '1'}">${u.is_admin ? 'Remove admin' : 'Make admin'}</button><button class="btn small ${u.disabled ? '' : 'danger'}" data-act="toggleUser" data-id="${u.id}" data-v="${u.disabled ? '0' : '1'}">${u.disabled ? 'Enable' : 'Disable'}</button></div></td></tr>`,
      )
      .join('')}</table></div>`,
  };
}

async function vAdminSettings(): Promise<View> {
  const d = await get('/api/admin/settings');
  return {
    html: `<h1>Settings</h1><div class="sub">Most settings live in <span class="mono">orgsmith.config.json</span> (restart to apply). Budgets and wiki sources can be changed here.</div>
    <div class="grid g2" style="margin-top:12px">
      <div class="card"><h2>Model</h2><div class="kv"><div>Provider</div><div>${esc(d.llm.provider)}</div><div>Default monthly tokens</div><div>${num(d.llm.defaultMonthlyTokens)} per customer</div><div>Record samples to model</div><div>${d.llm.allowRecordSamples ? 'allowed' : 'not allowed (counts only)'}</div></div>
        <h3>Budgets this month</h3><table><tr><th>Customer</th><th>Used</th><th>Monthly tokens</th></tr>${d.customers.map((c: Any) => `<tr><td>${esc(c.name)}</td><td>${num(c.used)}</td><td><form class="toolbar" data-form="budget" data-id="${c.id}" style="margin:0"><input class="i" name="monthlyTokens" type="number" min="0" value="${esc(c.monthly_tokens ?? d.llm.defaultMonthlyTokens)}" style="width:130px"><button class="btn small">Save</button></form></td></tr>`).join('')}</table>
        ${d.usage.length ? `<h3>Usage by purpose</h3><table><tr><th>Purpose</th><th>Model</th><th>Calls</th><th>In</th><th>Out</th></tr>${d.usage.map((u: Any) => `<tr><td>${esc(u.purpose)}</td><td class="small">${esc(u.model)}</td><td>${u.calls}</td><td>${num(u.input)}</td><td>${num(u.output)}</td></tr>`).join('')}</table>` : ''}</div>
      <div class="card"><h2>Wiki sources</h2><div class="sub small">Markdown folders or an HTTP search endpoint, per module (for example Account, Order). The analysis uses them as reference text, cited as Wiki evidence; live org facts win when they disagree.</div>
        <table style="margin-top:8px">${d.wikis.map((w: Any) => `<tr><td><b>${esc(w.module)}</b> <span class="small sub">${esc(w.id)}</span><div class="small mono">${esc(w.kind)}: ${esc(w.location)}</div></td><td>${w.status?.ok ? `<span class="tag green">${esc(w.status.detail ?? 'ok')}</span>` : `<span class="tag red">${esc(w.status?.detail ?? 'unreachable')}</span>`}</td><td>${w.fromConfig ? '<span class="small sub">config file</span>' : `<button class="btn small danger" data-act="removeWiki" data-id="${esc(w.id)}">Remove</button>`}</td></tr>`).join('') || '<tr><td class="sub">None. Analyses then rely on the org alone.</td></tr>'}</table>
        <form data-form="wiki" style="margin-top:10px"><div class="form2"><div><label class="f">Id</label><input class="i" name="id" placeholder="order-wiki" required></div><div><label class="f">Module</label><input class="i" name="module" placeholder="Order" required></div>
          <div><label class="f">Kind</label><select class="i" name="kind"><option value="folder">Folder of Markdown files</option><option value="http">HTTP search endpoint</option></select></div><div><label class="f">Folder path or URL</label><input class="i" name="location" required></div></div><div class="err" id="formErr"></div><button class="btn pri">Save wiki source</button></form></div>
      <div class="card"><h2>Change requests</h2><div class="kv"><div>Tracker</div><div>${esc(d.tickets.kind)}</div><div>Status</div><div>${d.tickets.ok ? '<span class="tag green">ok</span>' : '<span class="tag red">problem</span>'} ${esc(d.tickets.detail)}</div><div>Project key</div><div>${esc(d.tickets.projectKey)}</div></div></div>
      <div class="card"><h2>Pipeline</h2><div class="kv"><div>Adapter</div><div>${esc(d.pipeline.adapter)}</div><div>Test level</div><div>${esc(d.pipeline.testLevel)}</div><div>Local git</div><div>${d.pipeline.git ? 'on' : 'off'}</div></div>
        <h3>Salesforce</h3><div class="kv"><div>API version</div><div>${esc(d.salesforce.apiVersion)}</div><div>Daily API cap per org</div><div>${num(d.salesforce.dailyApiCallCap)}</div><div>Nightly refresh</div><div>${d.salesforce.nightlyRefreshHour === null ? 'off' : `${d.salesforce.nightlyRefreshHour}:00`}</div><div>Metadata types</div><div class="small">${esc(d.salesforce.types.join(', '))}</div></div>
        <h3>Server</h3><div class="kv"><div>HTTPS</div><div>${d.server.https ? 'yes' : '<span class="tag amber">plain HTTP — intranet / VPN only</span>'}</div><div>Allowed networks</div><div>${esc(d.server.allowedNetworks.join(', ') || 'any')}</div><div>Session length</div><div>${d.server.sessionMinutes} min</div><div>Self-approval</div><div>${d.approvals.allowSelfApproval ? 'allowed' : 'not allowed (two-person rule)'}</div></div></div>
    </div>`,
  };
}

async function vAdminAudit(): Promise<View> {
  const d = await get('/api/admin/audit');
  return {
    html: `<h1>Audit log</h1><div class="sub">Every sign-in, sandbox change, verification, approval, deployment and write-gateway decision. Each row is chained to the previous one by hash; ${d.chain.ok ? `<span class="tag green">chain intact (${d.chain.rows} rows)</span>` : `<span class="tag red">chain broken at row ${esc(d.chain.brokenAt)}</span>`}</div>
    <div class="card" style="margin-top:12px"><div class="scroll" style="max-height:calc(100vh - 220px)"><table><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th></tr>${d.rows.map((r: Any) => `<tr><td class="small">${esc(when(r.at))}</td><td>${esc(r.actor)}</td><td><span class="tag ${/refused|failed/.test(r.action) ? 'red' : /deploy|opened/.test(r.action) ? 'green' : ''}">${esc(r.action)}</span></td><td class="small mono">${esc(r.target ?? '')}</td><td class="small wrap">${esc(JSON.stringify(r.detail ?? {})).slice(0, 400)}</td></tr>`).join('')}</table></div></div>`,
  };
}

// ---------------------------------------------------------------- router
async function route(): Promise<View> {
  const h = (location.hash || '#/').split('?')[0];
  S.route = location.hash || '#/';
  if (S.me.must_change_password && h !== '#/password') {
    location.hash = '#/password';
    return { html: '' };
  }
  let m: RegExpExecArray | null;
  if ((m = /^#\/org\/([^/]+)$/.exec(h))) return vOrg(m[1]);
  if ((m = /^#\/org\/([^/]+)\/explorer$/.exec(h))) return vExplorer(m[1]);
  if ((m = /^#\/org\/([^/]+)\/findings$/.exec(h))) return vFindings(m[1]);
  if ((m = /^#\/org\/([^/]+)\/history$/.exec(h))) return vHistory(m[1]);
  if ((m = /^#\/c\/(\d+)(?:\/(\w+))?$/.exec(h))) return vComponent(m[1], m[2] ?? 'source');
  if (h === '#/drift') return vDrift();
  if (h === '#/tickets') return vTickets();
  if ((m = /^#\/t\/([^/]+)$/.exec(h))) return vTicket(decodeURIComponent(m[1]));
  if (h === '#/change-sets') return vChangeSets();
  if ((m = /^#\/cs\/(\d+)$/.exec(h))) return vChangeSet(m[1]);
  if (h === '#/approvals') return vApprovals();
  if (h === '#/jobs') return vJobs();
  if (h === '#/password') return vPassword();
  if (S.me.is_admin) {
    if (h === '#/admin/orgs') return vAdminOrgs();
    if (h === '#/admin/users') return vAdminUsers();
    if (h === '#/admin/settings') return vAdminSettings();
    if (h === '#/admin/audit') return vAdminAudit();
  }
  return vPortfolio();
}

let renderSeq = 0;
async function render(): Promise<void> {
  if (!S.me) return renderLogin();
  const seq = ++renderSeq;
  if (!S.portfolio) await loadPortfolio().catch(fail);
  const app = $('#app')!;
  if (!$('#main')) app.innerHTML = `<div id="topwrap"></div><div class="shell"><nav class="side" id="side"></nav><main class="main" id="main"></main></div>`;
  let v: View;
  try {
    v = await route();
  } catch (e) {
    if ((e as ApiError).status === 401) return;
    v = { html: `<div class="card"><h2>Could not load this page</h2><div class="err">${esc((e as Error).message)}</div><button class="btn" data-go="#/">Back to the portfolio</button></div>` };
  }
  if (seq !== renderSeq) return;
  if (v.org && v.org !== S.org) S.org = v.org;
  if (S.org) localStorage.setItem('orgsmith.org', S.org);
  $('#topwrap')!.innerHTML = topBar();
  $('#side')!.innerHTML = sideNav();
  $('#main')!.innerHTML = v.html;
  $('#main')!.scrollTop = 0;
  v.after?.();
}

function renderLogin(msg = ''): void {
  $('#app')!.innerHTML = `<div class="login"><div class="box"><div class="logo"><div class="mark">⚒</div><div>Forge Orgsmith<small>Sales Cloud factory</small></div></div>
    <form data-form="login"><label class="f">User name</label><input class="i" name="username" autocomplete="username" required autofocus><label class="f">Password</label><input class="i" type="password" name="password" autocomplete="current-password" required>
    <div class="err" id="formErr">${esc(msg)}</div><button class="btn pri" style="width:100%">Sign in</button></form>
    ${location.protocol === 'http:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1' ? '<div class="note" style="margin-top:12px">This site uses plain HTTP. Use it only on the company network or VPN.</div>' : ''}</div></div>`;
}

// ---------------------------------------------------------------- actions
const formData = (f: HTMLFormElement) => Object.fromEntries(new FormData(f).entries()) as Record<string, string>;
const formErr = (msg: string) => {
  const e = $('#formErr');
  if (e) e.textContent = msg;
  else toast(msg, 'err');
};

const ACT: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  orgMenu: () => {
    const m = $('#orgMenu')!;
    m.innerHTML = orgMenuHtml();
    m.classList.toggle('open');
    ($('#orgFilter') as HTMLInputElement)?.focus();
  },
  userMenu: () => void $('#userMenu')!.classList.toggle('open'),
  closeModal,
  logout: async () => {
    await post('/api/logout').catch(() => undefined);
    S.me = null;
    S.portfolio = null;
    renderLogin();
  },
  refresh: async (el) => {
    const job = await post(`/api/orgs/${el.dataset.org}/refresh`, { full: !!el.dataset.full });
    await watch(job, el.dataset.full ? 'Full refresh' : 'Refresh');
    S.portfolio = null;
    void render();
  },
  cancelJob: async (el) => {
    await post(`/api/jobs/${el.dataset.id}/cancel`);
    toast('Cancel requested.');
    void render();
  },
  jump: (el) => {
    const l = document.getElementById(`L${el.dataset.line}`);
    if (l) l.scrollIntoView({ block: 'center', behavior: 'smooth' });
    else go(location.hash.replace(/\/\w+$/, '') + '/source');
  },
  showRevision: async (el) => {
    const d = await get(`/api/components/${el.dataset.c}/revisions/${el.dataset.r}`);
    const t = $('#revDiff')!;
    t.innerHTML = `<div class="small sub" style="margin-bottom:6px">${esc(d.revision.source)} · ${esc(d.revision.modified_by ?? '')} · ${esc(when(d.revision.modified_at ?? d.revision.recorded_at))} · <span style="color:var(--sbx)">+${d.stats.added}</span> <span style="color:var(--red)">−${d.stats.removed}</span>${d.previous ? '' : ' · first version'}</div>${diffBlock(d.diff)}`;
  },
  review: async (el) => {
    const job = await post(`/api/components/${el.dataset.id}/review`);
    await watch(job, 'Review');
    void render();
  },
  findingStatus: (el) => {
    const status = el.dataset.status!;
    if (status === 'open') {
      void api('PATCH', `/api/findings/${el.dataset.id}`, { status }).then(render, fail);
      return;
    }
    modal(`<h2>${status === 'accepted' ? 'Accept the risk' : 'Dismiss the finding'}</h2><form data-form="findingNote" data-id="${el.dataset.id}" data-status="${status}"><label class="f">Why? (kept with the finding)</label><textarea class="i" name="note" required minlength="3"></textarea><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Save</button></div></form>`);
  },
  driftDiff: async (el) => {
    const { a, b, type, name } = el.dataset;
    const d = await get(withParams('/api/drift/diff', { a, b, type, name }));
    modal(`<div class="split"><h2>${esc(type)}: ${esc(name)}</h2><button class="btn" data-act="closeModal">Close</button></div><div class="small sub" style="margin-bottom:6px">− ${esc(orgById(a!)?.name ?? a)} · + ${esc(orgById(b!)?.name ?? b)}</div>${diffBlock(d.diff, isXml(type!))}`);
    $('#modalBox')!.style.maxWidth = '1100px';
  },
  newTicket: () => newTicketModal(S.org ? (orgById(S.org)?.production_org_id ?? S.org).trim() : ''),
  analyse: async (el) => {
    const job = await post(`/api/tickets/${el.dataset.key}/analyse`);
    void render();
    await watch(job, 'Analysis');
    void render();
  },
  csFromAnalysis: async (el) => {
    const r = await post('/api/change-sets', { analysisId: Number(el.dataset.id) });
    toast('Change set created. Validate it next.', 'ok');
    go(`#/cs/${r.id}`);
  },
  csValidate: async (el) => {
    const job = await post(`/api/change-sets/${el.dataset.id}/validate`);
    void render();
    await watch(job, 'Validation');
    void render();
  },
  csRequest: async (el) => {
    await post(`/api/change-sets/${el.dataset.id}/request-approval`);
    toast('Sent for approval.', 'ok');
    S.portfolio = null;
    void render();
  },
  csDecide: (el) => {
    const d = el.dataset.d!;
    modal(`<h2>${d === 'approved' ? 'Approve' : 'Reject'} change set #${esc(el.dataset.id)}</h2><div class="sub small">${d === 'approved' ? 'You approve exactly the content shown (its package hash). It can then be deployed to the sandbox.' : 'Say what should change.'}</div>
      <form data-form="decision" data-id="${esc(el.dataset.id)}" data-hash="${esc(el.dataset.hash)}" data-d="${d}"><label class="f">Comment</label><textarea class="i" name="comment"${d === 'rejected' ? ' required' : ''}></textarea><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn ${d === 'approved' ? 'ok' : 'danger'}">${d === 'approved' ? 'Approve' : 'Reject'}</button></div></form>`);
  },
  confirmYes: async () => {
    const fn = pendingConfirm;
    pendingConfirm = null;
    closeModal();
    await fn?.();
  },
  csDeploy: (el) =>
    ask('Deploy to the sandbox', 'The approved package is deployed to the sandbox now. Orgsmith first checks that the sandbox has not changed since validation.', 'Deploy', async () => {
      const job = await post(`/api/change-sets/${el.dataset.id}/deploy`);
      void render();
      await watch(job, 'Deployment');
      S.portfolio = null;
      void render();
    }),
  csDiscard: (el) =>
    ask('Discard the change set', 'It stays in the list as discarded and can no longer be validated or deployed.', 'Discard', async () => {
      await post(`/api/change-sets/${el.dataset.id}/discard`);
      void render();
    }, true),
  // admin
  syncRegistry: async () => {
    await watch(await post('/api/admin/registry/sync'), 'Reading the production table');
    S.portfolio = null;
    void render();
  },
  testOrg: async (el) => {
    await watch(await post(`/api/admin/orgs/${el.dataset.org}/test`), 'Connection test');
    void render();
  },
  addSandbox: (el) => sandboxModal(el.dataset.prod!),
  replaceSandbox: (el) => sandboxModal(el.dataset.prod!, { org: el.dataset.org!, name: el.dataset.name ?? '', url: el.dataset.url ?? '' }),
  verifySandbox: async (el) => {
    await watch(await post(`/api/admin/sandboxes/${el.dataset.org}/verify`), 'Verification');
    S.portfolio = null;
    void render();
  },
  confirmSandbox: (el) =>
    modal(`<h2>Confirm the sandbox by hand</h2><div class="sub small">Orgsmith could not read the production org’s sandbox list, but every other check passed. Confirm only if you know this sandbox was created from this production org.</div><form data-form="confirm" data-org="${esc(el.dataset.org)}"><label class="f">How do you know? (kept in the audit log)</label><textarea class="i" name="reason" required minlength="10"></textarea><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn ok">Confirm</button></div></form>`),
  removeSandbox: (el) =>
    ask('Remove the sandbox', 'Orgsmith stops using this sandbox and deletes its stored credentials. Its stored metadata and history are kept.', 'Remove', async () => {
      await api('DELETE', `/api/admin/sandboxes/${el.dataset.org}`);
      toast('Sandbox removed.', 'ok');
      S.portfolio = null;
      void render();
    }, true),
  newUser: () =>
    modal(`<h2>New user</h2><form data-form="newUser"><label class="f">User name</label><input class="i" name="username" required pattern="[a-zA-Z0-9._-]{2,40}"><label class="f">Display name</label><input class="i" name="displayName"><label class="f">First password (they change it at first sign-in)</label><input class="i" name="password" required minlength="10"><label class="f"><input type="checkbox" name="isAdmin"> Administrator</label><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Create</button></div></form>`),
  grants: (el) => {
    const d = (window as Any).__users;
    const u = d.users.find((x: Any) => String(x.id) === el.dataset.id);
    const level = (p: string) => u.grants.find((g: Any) => g.production_org_id.trim() === p.trim())?.level ?? '';
    modal(`<h2>Access for ${esc(u.username)}</h2><div class="sub small">Sandboxes follow their production org.</div><form data-form="grants" data-id="${u.id}"><table>${d.productions.map((p: Any) => `<tr><td>${esc(p.customer ?? '')} · ${esc(p.name)}</td><td><select class="i" name="${esc(p.org_id.trim())}">${['', 'view', 'change', 'approve'].map((l) => `<option value="${l}"${level(p.org_id) === l ? ' selected' : ''}>${l || 'no access'}</option>`).join('')}</select></td></tr>`).join('')}</table><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Save</button></div></form>`);
  },
  resetPw: (el) =>
    modal(`<h2>Reset password</h2><form data-form="resetPw" data-id="${esc(el.dataset.id)}"><label class="f">New one-time password (they must change it at next sign-in)</label><input class="i" name="password" required minlength="10"><div class="err" id="formErr"></div><div class="toolbar" style="justify-content:flex-end"><button type="button" class="btn" data-act="closeModal">Cancel</button><button class="btn pri">Reset</button></div></form>`),
  toggleAdmin: async (el) => {
    await api('PATCH', `/api/admin/users/${el.dataset.id}`, { isAdmin: el.dataset.v === '1' });
    void render();
  },
  toggleUser: async (el) => {
    await api('PATCH', `/api/admin/users/${el.dataset.id}`, { disabled: el.dataset.v === '1' });
    void render();
  },
  removeWiki: async (el) => {
    await api('DELETE', `/api/admin/wiki/${el.dataset.id}`);
    void render();
  },
};

const FORM: Record<string, (f: HTMLFormElement, d: Record<string, string>) => Promise<void>> = {
  login: async (_f, d) => {
    try {
      const r = await post('/api/login', { username: d.username, password: d.password });
      S.csrf = r.csrf;
      await boot();
    } catch (e) {
      formErr((e as Error).message);
    }
  },
  password: async (_f, d) => {
    if (d.next !== d.again) return formErr('The two new passwords differ.');
    await post('/api/me/password', { current: d.current, next: d.next });
    S.me = null;
    renderLogin('Password changed. Sign in with the new one.');
  },
  explorerFilter: async (f, d) => go(withParams(`#/org/${f.dataset.org}/explorer`, { type: f.dataset.type, q: d.q, sort: d.sort })),
  ticketFilter: async (_f, d) => go(withParams('#/tickets', { q: d.q, status: d.status })),
  drift: async (_f, d) => go(withParams('#/drift', { a: d.a, b: d.b })),
  newTicket: async (_f, d) => {
    const t = await post('/api/tickets', d);
    closeModal();
    go(`#/t/${t.key}`);
  },
  comment: async (f, d) => {
    await post(`/api/tickets/${f.dataset.key}/comments`, { body: d.body });
    void render();
  },
  findingNote: async (f, d) => {
    await api('PATCH', `/api/findings/${f.dataset.id}`, { status: f.dataset.status, note: d.note });
    closeModal();
    void render();
  },
  decision: async (f, d) => {
    await post(`/api/change-sets/${f.dataset.id}/decision`, { decision: f.dataset.d, packageHash: f.dataset.hash, comment: d.comment });
    closeModal();
    toast(f.dataset.d === 'approved' ? 'Approved. It can be deployed now.' : 'Rejected.', 'ok');
    S.portfolio = null;
    void render();
  },
  reviewChangeSet: async (f, d) => {
    const r = await post('/api/change-sets', { reviewId: Number(f.dataset.review), orgId: d.orgId });
    go(`#/cs/${r.id}`);
  },
  sandbox: async (f, d) => {
    const replace = f.dataset.replace;
    const r = replace ? await api('PUT', `/api/admin/sandboxes/${replace}`, d) : await post('/api/admin/sandboxes', d);
    closeModal();
    S.portfolio = null;
    void render();
    const j = await watch(r.job, 'Verification');
    void render();
    if (j.result?.status) toast(`Verification: ${j.result.status.replace(/_/g, ' ')}`, j.result.status === 'failed' ? 'err' : 'ok', 8000);
  },
  confirm: async (f, d) => {
    await post(`/api/admin/sandboxes/${f.dataset.org}/confirm`, { reason: d.reason });
    closeModal();
    S.portfolio = null;
    void render();
  },
  newUser: async (_f, d) => {
    await post('/api/admin/users', { ...d, isAdmin: d.isAdmin === 'on' });
    closeModal();
    void render();
  },
  grants: async (f, d) => {
    const grants = Object.entries(d)
      .filter(([, v]) => v)
      .map(([productionOrgId, level]) => ({ productionOrgId, level }));
    await api('PUT', `/api/admin/users/${f.dataset.id}/grants`, { grants });
    closeModal();
    void render();
  },
  resetPw: async (f, d) => {
    await api('PATCH', `/api/admin/users/${f.dataset.id}`, { password: d.password });
    closeModal();
    toast('Password reset. Give it to the user by a safe channel.', 'ok');
    void render();
  },
  budget: async (f, d) => {
    await api('PUT', `/api/admin/budgets/${f.dataset.id}`, { monthlyTokens: Number(d.monthlyTokens) });
    toast('Budget saved.', 'ok');
  },
  wiki: async (_f, d) => {
    const r = await post('/api/admin/wiki', d);
    toast(r.status?.ok ? `Wiki source saved: ${r.status.detail ?? 'ok'}` : `Saved, but: ${r.status?.detail ?? 'not reachable'}`, r.status?.ok ? 'ok' : 'err');
    void render();
  },
};

const CHANGE: Record<string, (el: HTMLSelectElement) => Promise<void> | void> = {
  ticketProd: (el) => {
    const sbx = (window as Any).__sbxFor(el.value) as Any[];
    $('#ticketSbx')!.innerHTML = `${sbx.map((o) => `<option value="${esc(o.org_id.trim())}">${esc(o.sandbox_name ?? o.name)} (${esc(o.status)})</option>`).join('')}<option value="">Decide later</option>`;
  },
  ticketSandbox: async (el) => {
    await api('PATCH', `/api/tickets/${el.dataset.key}`, { sandbox_org_id: el.value || null });
    toast('Sandbox set.', 'ok');
    void render();
  },
  ticketStatus: async (el) => {
    await api('PATCH', `/api/tickets/${el.dataset.key}`, { status: el.value });
    toast('Status changed.', 'ok');
  },
};

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (!target.closest('.menu') && !target.closest('[data-act="orgMenu"],[data-act="userMenu"]')) document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  if (target.id === 'modal') return closeModal();
  const el = target.closest('[data-go],[data-act]') as HTMLElement | null;
  if (!el) return;
  if (el.dataset.go) {
    e.preventDefault();
    document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
    return go(el.dataset.go);
  }
  const fn = ACT[el.dataset.act!];
  if (!fn) return;
  e.preventDefault();
  if (el instanceof HTMLButtonElement) el.disabled = true;
  Promise.resolve(fn(el))
    .catch(fail)
    .finally(() => {
      if (el instanceof HTMLButtonElement && el.isConnected) el.disabled = false;
    });
});
document.addEventListener('submit', (e) => {
  const f = e.target as HTMLFormElement;
  const fn = FORM[f.dataset.form ?? ''];
  if (!fn) return;
  e.preventDefault();
  const btn = f.querySelector('button:not([type="button"])') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  fn(f, formData(f))
    .catch((err) => formErr((err as Error).message))
    .finally(() => {
      if (btn?.isConnected) btn.disabled = false;
    });
});
document.addEventListener('change', (e) => {
  const el = e.target as HTMLSelectElement;
  const fn = CHANGE[el.dataset.change ?? ''];
  if (fn) Promise.resolve(fn(el)).catch(fail);
});
document.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  if (el.id === 'orgFilter') {
    const pos = el.selectionStart;
    $('#orgMenu')!.innerHTML = orgMenuHtml(el.value);
    const n = $('#orgFilter') as HTMLInputElement;
    n.focus();
    n.setSelectionRange(pos, pos);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
    document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  }
});
window.addEventListener('hashchange', () => void render());

async function boot(): Promise<void> {
  try {
    const r = await get('/api/me');
    S.me = { ...r.user, demo: r.demo, llm: r.llm };
    S.csrf = r.csrf;
    S.portfolio = null;
    $('#app')!.innerHTML = '';
    await render();
  } catch (e) {
    if ((e as ApiError).status !== 401) renderLogin((e as Error).message);
  }
}
void boot();
