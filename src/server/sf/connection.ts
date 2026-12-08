import type { Ctx } from '../context';
import { sleep } from '../util/misc';
import { redact } from '../util/redact';
import { checkSalesforceUrl } from './hosts';
import { checkSoql } from './soql';
import { asArray, E, El, esc, parseXml, toEls, toObj, writeEl } from './xml';
import { readZip } from './zip';

/**
 * Salesforce connections.
 *
 * INV-1 (production is read-only) is enforced here by construction:
 *  - ReadConnection can only send GET requests to the REST API and SOAP requests whose operation is on
 *    the READ_OPS list. It has no deploy method, and its transport refuses any other operation.
 *  - SandboxWriteConnection adds deploy. Its constructor needs WRITE_TOKEN, which only writeGateway.ts
 *    imports (a test checks this), and writeGateway only creates one after four sandbox checks.
 *
 * Credentials are passed in by orgs/credentials.ts in the worker. They are never returned, logged or
 * put in an error message: every error text goes through clean(), which removes them.
 */

export interface SfCredentials {
  loginUrl: string;
  clientId?: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  securityToken?: string;
}

export interface OrgIdentity {
  Id: string;
  Name: string;
  IsSandbox: boolean;
  OrganizationType?: string;
  InstanceName?: string;
}

export interface FileProperties {
  type: string;
  fullName: string;
  fileName: string;
  id?: string;
  createdByName?: string;
  createdDate?: string;
  lastModifiedByName?: string;
  lastModifiedDate?: string;
  manageableState?: string;
  namespacePrefix?: string;
}

export interface DeployResult {
  id: string;
  status: string;
  success: boolean;
  checkOnly: boolean;
  numberComponentsDeployed: number;
  numberComponentErrors: number;
  numberTestsRun: number;
  numberTestErrors: number;
  failures: { componentType: string; fullName: string; fileName: string; problem: string; lineNumber?: number }[];
  testFailures: { name: string; methodName: string; message: string }[];
  errorMessage?: string;
}

const READ_OPS = new Set(['listMetadata', 'retrieve', 'checkRetrieveStatus', 'describeMetadata']);
const WRITE_OPS = new Set(['deploy', 'checkDeployStatus']);

/** Replaced in tests. */
export const net = { fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init) };

interface Session {
  token: string;
  instance: string;
  at: number;
  mode: string;
}
const sessions = new Map<string, Session>();
const SESSION_MS = 25 * 60_000;
export const forgetSession = (orgId: string): void => void sessions.delete(orgId);

export class ApiCapError extends Error {}

class Transport {
  private readonly secrets: string[];

  constructor(
    private readonly ctx: Ctx,
    readonly orgId: string,
    private readonly creds: SfCredentials,
    private readonly allowWrite: boolean,
  ) {
    this.secrets = [creds.clientSecret, creds.password, creds.securityToken, creds.password && creds.securityToken ? creds.password + creds.securityToken : undefined].filter((s): s is string => !!s && s.length >= 3);
  }

  get apiVersion(): string {
    return this.ctx.cfg.salesforce.apiVersion;
  }

  clean(s: string): string {
    let out = redact(String(s));
    for (const x of this.secrets) out = out.split(x).join('[REDACTED]');
    return out.slice(0, 1200);
  }

  private async count(): Promise<void> {
    const r = await this.ctx.db.one<{ calls: number }>(
      'INSERT INTO api_usage(org_id, day, calls) VALUES ($1, current_date, 1) ON CONFLICT (org_id, day) DO UPDATE SET calls = api_usage.calls + 1 RETURNING calls',
      [this.orgId],
    );
    if (r && r.calls > this.ctx.cfg.salesforce.dailyApiCallCap) throw new ApiCapError(`The daily cap of ${this.ctx.cfg.salesforce.dailyApiCallCap} Salesforce API calls for this org is used up. It resets at midnight, or an administrator can raise salesforce.dailyApiCallCap.`);
  }

  private async http(url: string, init: RequestInit, timeoutMs = 120_000): Promise<{ status: number; text: string }> {
    const t = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await net.fetch(url, { ...init, redirect: 'error', signal: t });
    } catch (e) {
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`Could not reach Salesforce at ${new URL(url).host} (${cause?.code || cause?.message || (e as Error).message}). Check the network path and proxy from this server.`);
    }
    return { status: res.status, text: await res.text() };
  }

  /** Signs in: connected app (client credentials) first, then the user name and password routes. */
  async signIn(): Promise<Session> {
    const c = this.creds;
    const base = checkSalesforceUrl(this.ctx.cfg, c.loginUrl, 'sign-in URL');
    const tried: string[] = [];
    const attempt = async (mode: string, fn: () => Promise<{ token: string; instance: string }>): Promise<Session | undefined> => {
      try {
        await this.count();
        const r = await fn();
        const s: Session = { token: r.token, instance: checkSalesforceUrl(this.ctx.cfg, r.instance, 'instance address returned by Salesforce'), at: Date.now(), mode };
        sessions.set(this.orgId, s);
        return s;
      } catch (e) {
        if (e instanceof ApiCapError) throw e;
        tried.push(`${mode}: ${this.clean((e as Error).message)}`);
        return undefined;
      }
    };
    const oauth = async (form: Record<string, string>): Promise<{ token: string; instance: string }> => {
      const r = await this.http(`${base}/services/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString() }, 60_000);
      let j: any = {};
      try {
        j = JSON.parse(r.text);
      } catch {
        // reported below
      }
      if (r.status !== 200 || !j.access_token || !j.instance_url) throw new Error(j.error_description || j.error || `HTTP ${r.status}`);
      return { token: j.access_token, instance: j.instance_url };
    };
    let s: Session | undefined;
    if (c.clientId && c.clientSecret) {
      s = await attempt('connected app (client credentials)', () => oauth({ grant_type: 'client_credentials', client_id: c.clientId!, client_secret: c.clientSecret! }));
      if (!s && c.username && c.password) {
        s = await attempt('connected app (user name and password)', () =>
          oauth({ grant_type: 'password', client_id: c.clientId!, client_secret: c.clientSecret!, username: c.username!, password: c.password! + (c.securityToken ?? '') }),
        );
      }
    }
    if (!s && c.username && c.password) {
      s = await attempt('user name, password and security token (SOAP)', async () => {
        const body = `<?xml version="1.0" encoding="utf-8"?><env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Body><n1:login xmlns:n1="urn:partner.soap.sforce.com"><n1:username>${esc(c.username!)}</n1:username><n1:password>${esc(c.password! + (c.securityToken ?? ''))}</n1:password></n1:login></env:Body></env:Envelope>`;
        const r = await this.http(`${base}/services/Soap/u/${this.apiVersion}`, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: 'login' }, body }, 60_000);
        const sid = /<sessionId>([^<]+)<\/sessionId>/.exec(r.text)?.[1];
        const server = /<serverUrl>([^<]+)<\/serverUrl>/.exec(r.text)?.[1];
        if (r.status !== 200 || !sid || !server) throw new Error(/<faultstring>([^<]*)<\/faultstring>/.exec(r.text)?.[1] || `HTTP ${r.status}`);
        const u = new URL(server.replace(/&amp;/g, '&'));
        // The SOAP server URL carries the service path; the instance is its origin (or the simulator prefix).
        const sim = /^\/(prod|sandbox)\/[A-Za-z0-9_-]+/.exec(u.pathname);
        return { token: sid.replace(/&amp;/g, '&'), instance: sim ? `${u.origin}${sim[0]}` : u.origin };
      });
    }
    if (!s) {
      if (!tried.length) throw new Error('No usable credentials: give a connected app (client id and secret), or a user name and password.');
      throw new Error(`Salesforce refused every sign-in route. ${tried.join(' | ')}`);
    }
    return s;
  }

  async session(): Promise<Session> {
    const s = sessions.get(this.orgId);
    return s && Date.now() - s.at < SESSION_MS ? s : this.signIn();
  }

  get mode(): string | undefined {
    return sessions.get(this.orgId)?.mode;
  }

  /** GET on the REST API. There is deliberately no other verb. */
  async restGet(resource: string): Promise<any> {
    if (!resource.startsWith('/')) throw new Error('Bad resource.');
    for (let attempt = 0; ; attempt++) {
      const s = await this.session();
      await this.count();
      const url = resource.startsWith('/services/') ? `${s.instance}${resource}` : `${s.instance}/services/data/v${this.apiVersion}${resource}`;
      const r = await this.http(url, { method: 'GET', headers: { Authorization: `Bearer ${s.token}`, Accept: 'application/json' } });
      if (r.status === 401 && attempt === 0) {
        sessions.delete(this.orgId);
        continue;
      }
      let j: any;
      try {
        j = JSON.parse(r.text);
      } catch {
        throw new Error(`Salesforce returned something that is not JSON (HTTP ${r.status}).`);
      }
      if (r.status >= 300) {
        const first = Array.isArray(j) ? j[0] : j;
        throw new Error(this.clean(String(first?.message || first?.errorCode || `HTTP ${r.status}`)));
      }
      return j;
    }
  }

  /** One Metadata API SOAP call. The operation must be on the read list, or on the write list for a sandbox write connection. */
  async soap(operation: string, body: El[]): Promise<El> {
    if (!READ_OPS.has(operation) && !(this.allowWrite && WRITE_OPS.has(operation))) {
      throw new Error(`The Metadata API operation "${operation}" is not allowed on this connection.`);
    }
    for (let attempt = 0; ; attempt++) {
      const s = await this.session();
      await this.count();
      const op = E(operation, body, { xmlns: 'http://soap.sforce.com/2006/04/metadata' });
      const envelope = `<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Header><SessionHeader xmlns="http://soap.sforce.com/2006/04/metadata"><sessionId>${esc(s.token)}</sessionId></SessionHeader></soapenv:Header><soapenv:Body>${writeEl(op)}</soapenv:Body></soapenv:Envelope>`;
      const r = await this.http(`${s.instance}/services/Soap/m/${this.apiVersion}`, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=UTF-8', SOAPAction: '""' }, body: envelope }, 300_000);
      const fault = /<faultstring>([^<]*)<\/faultstring>/.exec(r.text)?.[1];
      if (fault) {
        if (/INVALID_SESSION_ID/i.test(r.text) && attempt === 0) {
          sessions.delete(this.orgId);
          continue;
        }
        throw new Error(this.clean(`Metadata API ${operation}: ${fault}`));
      }
      if (r.status !== 200) throw new Error(`Metadata API ${operation}: HTTP ${r.status}`);
      return parseXml(r.text);
    }
  }
}

function results(env: El): any[] {
  const out: any[] = [];
  const walk = (el: El) => {
    for (const c of el.children) {
      if (c.name.replace(/^.*:/, '') === 'result') out.push(toObj(c));
      else walk(c);
    }
  };
  walk(env);
  return out;
}

const strip = (v: any): any => {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'attributes') o[k] = strip(x);
    return o;
  }
  return v;
};

export class ReadConnection {
  protected readonly t: Transport;

  constructor(
    ctx: Ctx,
    readonly orgId: string,
    readonly kind: 'production' | 'sandbox',
    creds: SfCredentials,
    allowWrite = false,
  ) {
    if (allowWrite && !(this instanceof SandboxWriteConnection)) throw new Error('Only a sandbox write connection may write.');
    this.t = new Transport(ctx, orgId, creds, allowWrite);
    this.maxRows = ctx.cfg.salesforce.queryMaxRows;
  }

  private readonly maxRows: number;

  get mode(): string | undefined {
    return this.t.mode;
  }

  async signIn(): Promise<string> {
    return (await this.t.signIn()).mode;
  }

  async identity(): Promise<OrgIdentity> {
    const r = await this.query('SELECT Id, Name, IsSandbox, OrganizationType, InstanceName FROM Organization LIMIT 1', { trusted: true });
    const o = r.records[0] as any;
    if (!o?.Id) throw new Error('Salesforce returned no Organization row.');
    return { Id: o.Id, Name: o.Name, IsSandbox: o.IsSandbox === true || o.IsSandbox === 'true', OrganizationType: o.OrganizationType, InstanceName: o.InstanceName };
  }

  /**
   * One validated SOQL query. trusted = written by Orgsmith itself (higher row cap, follows pages up to maxRecords).
   * Untrusted queries (the model's) get the configured cap and one page.
   */
  async query(soql: string, opts: { tooling?: boolean; trusted?: boolean; maxRecords?: number } = {}): Promise<{ totalSize: number; records: any[]; done: boolean }> {
    const cap = opts.trusted ? Math.max(opts.maxRecords ?? 50_000, 1) : this.maxRows;
    const q = checkSoql(soql, opts.trusted ? Math.max(cap, 50_000) : cap);
    let page = await this.t.restGet(`${opts.tooling ? '/tooling' : ''}/query?q=${encodeURIComponent(q)}`);
    const records: any[] = [...(page.records ?? [])];
    while (opts.trusted && !page.done && page.nextRecordsUrl && records.length < cap) {
      page = await this.t.restGet(page.nextRecordsUrl);
      records.push(...(page.records ?? []));
    }
    return { totalSize: Number(page.totalSize ?? records.length), records: strip(records.slice(0, cap)), done: !!page.done && records.length <= cap };
  }

  async describe(sobject: string): Promise<any> {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,80}$/.test(sobject)) throw new Error('An object API name is expected.');
    return this.t.restGet(`/sobjects/${sobject}/describe`);
  }

  /** listMetadata, three types per call as the API allows. */
  async listMetadata(types: string[]): Promise<FileProperties[]> {
    const out: FileProperties[] = [];
    for (let i = 0; i < types.length; i += 3) {
      const env = await this.t.soap('listMetadata', [...types.slice(i, i + 3).map((type) => E('queries', [E('type', type)])), E('asOfVersion', this.t.apiVersion)]);
      for (const r of results(env)) if (r && typeof r === 'object') out.push(r as FileProperties);
    }
    return out;
  }

  /** Retrieves the given members as one unpackaged, single-package request. Returns path -> bytes. */
  async retrieve(members: { type: string; names: string[] }[], onPoll?: (state: string) => void): Promise<{ files: Map<string, Buffer>; properties: FileProperties[]; messages: string[] }> {
    const types = members
      .filter((m) => m.names.length)
      .map((m) => ({ members: m.names, name: m.type }));
    const env = await this.t.soap('retrieve', [E('retrieveRequest', [E('apiVersion', this.t.apiVersion), E('singlePackage', 'true'), E('unpackaged', [...toEls({ types }), E('version', this.t.apiVersion)])])]);
    const id = results(env)[0]?.id;
    if (!id) throw new Error('The retrieve request returned no id.');
    for (let i = 0, wait = 1000; ; i++) {
      await sleep(wait);
      wait = Math.min(wait * 1.5, 10_000);
      const st = results(await this.t.soap('checkRetrieveStatus', [E('asyncProcessId', id), E('includeZip', 'true')]))[0] ?? {};
      onPoll?.(String(st.status ?? ''));
      if (String(st.done) === 'true') {
        if (st.status !== 'Succeeded') throw new Error(this.t.clean(`Retrieve ${st.status}: ${st.errorMessage ?? st.errorStatusCode ?? ''}`));
        const files = st.zipFile ? readZip(Buffer.from(String(st.zipFile), 'base64')) : new Map<string, Buffer>();
        const messages = asArray(st.messages).map((m: any) => `${m.fileName}: ${m.problem}`);
        return { files, properties: asArray(st.fileProperties) as FileProperties[], messages };
      }
      if (i > 120) throw new Error('The retrieve did not finish within the time allowed.');
    }
  }
}

/**
 * A connection that may deploy. Created ONLY by writeGateway.openSandboxWrite after its checks.
 * The token is a module-private symbol imported by writeGateway.ts alone.
 */
export class SandboxWriteConnection extends ReadConnection {
  constructor(token: symbol, ctx: Ctx, orgId: string, creds: SfCredentials) {
    if (token !== WRITE_TOKEN) throw new Error('A sandbox write connection can only be opened by the write gateway.');
    super(ctx, orgId, 'sandbox', creds, true);
  }

  async deploy(zip: Buffer, opts: { checkOnly: boolean; testLevel: string; runTests?: string[] }, onPoll?: (r: Partial<DeployResult>) => void): Promise<DeployResult> {
    const options = toEls({
      checkOnly: String(opts.checkOnly),
      ignoreWarnings: 'false',
      rollbackOnError: 'true',
      runTests: opts.testLevel === 'RunSpecifiedTests' ? (opts.runTests ?? []) : undefined,
      singlePackage: 'true',
      testLevel: opts.testLevel,
    });
    const env = await this.t.soap('deploy', [E('ZipFile', zip.toString('base64')), E('DeployOptions', options)]);
    const id = results(env)[0]?.id;
    if (!id) throw new Error('The deploy request returned no id.');
    for (let i = 0, wait = 1500; ; i++) {
      await sleep(wait);
      wait = Math.min(wait * 1.4, 10_000);
      const r = results(await this.t.soap('checkDeployStatus', [E('asyncProcessId', id), E('includeDetails', 'true')]))[0] ?? {};
      const parsed = parseDeploy(r, opts.checkOnly);
      onPoll?.(parsed);
      if (String(r.done) === 'true') return parsed;
      if (i > 360) throw new Error(`The deployment ${id} did not finish within the time allowed. Check it in Setup > Deployment Status.`);
    }
  }
}

/** Only writeGateway.ts may import this. test/invariants.test.ts fails the build otherwise. */
export const WRITE_TOKEN: unique symbol = Symbol('orgsmith-sandbox-write');

function parseDeploy(r: any, checkOnly: boolean): DeployResult {
  const details = r.details ?? {};
  const failures = asArray(details.componentFailures).map((f: any) => ({
    componentType: String(f.componentType ?? ''),
    fullName: String(f.fullName ?? ''),
    fileName: String(f.fileName ?? ''),
    problem: String(f.problem ?? ''),
    lineNumber: f.lineNumber ? Number(f.lineNumber) : undefined,
  }));
  const tests = details.runTestResult ?? {};
  return {
    id: String(r.id ?? ''),
    status: String(r.status ?? 'Pending'),
    success: String(r.success) === 'true',
    checkOnly,
    numberComponentsDeployed: Number(r.numberComponentsDeployed ?? 0),
    numberComponentErrors: Number(r.numberComponentErrors ?? 0),
    numberTestsRun: Number(r.numberTestsCompleted ?? 0),
    numberTestErrors: Number(r.numberTestErrors ?? 0),
    failures,
    testFailures: asArray(tests.failures).map((f: any) => ({ name: String(f.name ?? ''), methodName: String(f.methodName ?? ''), message: String(f.message ?? '') })),
    errorMessage: r.errorMessage ? String(r.errorMessage) : undefined,
  };
}
