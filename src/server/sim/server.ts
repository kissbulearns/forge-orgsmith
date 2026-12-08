import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { asArray, child, children, E, El, local, parseXml, text, toObj, writeDoc, writeEl } from '../sf/xml';
import { readZip, writeZip } from '../sf/zip';
import { componentsOf, demoOrgs, evolve, SimOrg } from './data';

/**
 * A small Salesforce simulator for demos and tests (spec §28). It speaks the same protocols Orgsmith uses:
 *   OAuth token (client credentials, password), SOAP partner login, REST query / tooling query / describe,
 *   Metadata API SOAP (listMetadata, retrieve, checkRetrieveStatus, deploy, checkDeployStatus).
 * Orgs live under http://127.0.0.1:<port>/prod/<key> and /sandbox/<key>.
 *
 * It accepts deployments to production on purpose: Orgsmith's write gateway, not the simulator, is what
 * must refuse them. The tests rely on that.
 */

export class Simulator {
  orgs: SimOrg[];
  private tokens = new Map<string, string>();
  private asyncResults = new Map<string, { org: string; kind: 'retrieve' | 'deploy'; result: any; polls: number }>();
  private server?: http.Server;

  constructor(private readonly stateFile?: string) {
    this.orgs = this.load();
  }

  private load(): SimOrg[] {
    if (this.stateFile && fs.existsSync(this.stateFile)) {
      try {
        return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      } catch {
        // fall through to fresh data
      }
    }
    return demoOrgs();
  }

  save(): void {
    if (!this.stateFile) return;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.orgs));
  }

  evolve(round: number): void {
    evolve(this.orgs, round);
    this.save();
  }

  org(key: string): SimOrg | undefined {
    return this.orgs.find((o) => o.key === key);
  }

  listen(port: number, host = '127.0.0.1'): Promise<number> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    return new Promise((resolve) => this.server!.listen(port, host, () => resolve((this.server!.address() as any).port)));
  }

  close(): Promise<void> {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://x');
    const m = /^\/(prod|sandbox)\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
    const send = (status: number, type: string, data: string) => {
      res.writeHead(status, { 'Content-Type': type });
      res.end(data);
    };
    if (!m) return send(404, 'application/json', JSON.stringify([{ errorCode: 'NOT_FOUND', message: 'Unknown simulator path' }]));
    const org = this.org(m[2]);
    const base = `http://${req.headers.host}/${m[1]}/${m[2]}`;
    if (!org || (m[1] === 'prod') !== (org.kind === 'prod')) return send(404, 'application/json', JSON.stringify([{ errorCode: 'NOT_FOUND', message: 'No such org' }]));
    const rest = m[3];
    try {
      if (rest === '/services/oauth2/token' && req.method === 'POST') {
        const f = new URLSearchParams(body);
        const ok =
          f.get('client_id') === org.clientId &&
          f.get('client_secret') === org.clientSecret &&
          (f.get('grant_type') === 'client_credentials' || (f.get('grant_type') === 'password' && f.get('username') === org.username && f.get('password') === org.password + org.token));
        if (!ok) return send(400, 'application/json', JSON.stringify({ error: 'invalid_client', error_description: 'invalid client credentials' }));
        return send(200, 'application/json', JSON.stringify({ access_token: this.issue(org), instance_url: base, token_type: 'Bearer' }));
      }
      if (rest.startsWith('/services/Soap/u/') && req.method === 'POST') {
        const u = /<n1:username>([^<]*)<\/n1:username>/.exec(body)?.[1];
        const p = /<n1:password>([^<]*)<\/n1:password>/.exec(body)?.[1]?.replace(/&amp;/g, '&');
        if (u !== org.username || p !== org.password + org.token) return send(500, 'text/xml', fault('INVALID_LOGIN: Invalid username, password, security token; or user locked out.'));
        return send(200, 'text/xml', `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><loginResponse><result><serverUrl>${base}/services/Soap/u/60.0/${org.orgId}</serverUrl><sessionId>${this.issue(org)}</sessionId></result></loginResponse></soapenv:Body></soapenv:Envelope>`);
      }
      // Everything else needs a session.
      const auth = String(req.headers.authorization ?? '').replace(/^Bearer\s+/, '') || /<sessionId>([^<]+)<\/sessionId>/.exec(body)?.[1] || '';
      if (this.tokens.get(auth) !== org.key) {
        if (rest.startsWith('/services/Soap/')) return send(500, 'text/xml', fault('INVALID_SESSION_ID: Session expired or invalid'));
        return send(401, 'application/json', JSON.stringify([{ errorCode: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }]));
      }
      const q = /^\/services\/data\/v[\d.]+(\/tooling)?\/query$/.exec(rest);
      if (q && req.method === 'GET') return send(200, 'application/json', JSON.stringify(this.query(org, url.searchParams.get('q') ?? '', !!q[1])));
      const d = /^\/services\/data\/v[\d.]+\/sobjects\/(\w+)\/describe$/.exec(rest);
      if (d && req.method === 'GET') {
        const r = this.describe(org, d[1]);
        return r ? send(200, 'application/json', JSON.stringify(r)) : send(404, 'application/json', JSON.stringify([{ errorCode: 'NOT_FOUND', message: `The requested resource does not exist: ${d[1]}` }]));
      }
      if (rest.startsWith('/services/Soap/m/') && req.method === 'POST') return send(200, 'text/xml', this.metadata(org, body));
      return send(404, 'application/json', JSON.stringify([{ errorCode: 'NOT_FOUND', message: `Not simulated: ${req.method} ${rest}` }]));
    } catch (e) {
      const msg = (e as Error).message;
      if (rest.startsWith('/services/Soap/')) return send(500, 'text/xml', fault(msg));
      return send(400, 'application/json', JSON.stringify([{ errorCode: 'MALFORMED_QUERY', message: msg }]));
    }
  }

  private issue(org: SimOrg): string {
    const t = `${org.orgId.slice(0, 15)}!${crypto.randomBytes(24).toString('base64url')}`;
    this.tokens.set(t, org.key);
    return t;
  }

  // ---------- REST ----------

  private query(org: SimOrg, soql: string, tooling: boolean): any {
    const s = soql.replace(/\s+/g, ' ').trim();
    const from = /\bFROM (\w+)/i.exec(s)?.[1] ?? '';
    const records = (rows: any[]) => ({ totalSize: rows.length, done: true, records: rows.map((r) => ({ attributes: { type: from }, ...r })) });
    if (/^Organization$/i.test(from)) return records([{ Id: org.orgId, Name: org.name, IsSandbox: org.kind === 'sandbox', OrganizationType: 'Enterprise Edition', InstanceName: org.kind === 'sandbox' ? 'CS42' : 'EU12' }]);
    if (/^SandboxProcess$/i.test(from)) {
      if (!tooling) throw new Error("sObject type 'SandboxProcess' is not supported.");
      if (!org.canReadSandboxes || org.kind !== 'prod') throw new Error("sObject type 'SandboxProcess' is not supported. If you are attempting to use a custom object, be sure to append the '__c' after the entity name.");
      const id = /SandboxOrganization = '([A-Za-z0-9]+)'/i.exec(s)?.[1];
      return records((org.sandboxes ?? []).filter((x) => !id || x.SandboxOrganization === id.slice(0, 15)).map((x, i) => ({ Id: `0GR${i}`, ...x })));
    }
    if (/^SetupAuditTrail$/i.test(from)) {
      const since = /CreatedDate >= (\S+)/i.exec(s)?.[1];
      return records(org.audit.filter((a) => !since || Date.parse(a.CreatedDate.replace('+0000', 'Z')) >= Date.parse(since)));
    }
    if (/^MetadataComponentDependency$/i.test(from)) throw new Error('MetadataComponentDependency is not available in this simulated org.');
    // Records: deterministic synthetic counts.
    const obj = this.describe(org, from);
    if (!obj) throw new Error(`sObject type '${from}' is not supported.`);
    const total = 40 + (hash(`${org.key}:${from}`) % 900);
    if (/^SELECT COUNT\(\) FROM/i.test(s)) {
      const blanks = / = null/i.test(s) ? Math.round(total * 0.08) : total;
      return { totalSize: blanks, done: true, records: [] };
    }
    const g = /GROUP BY (\w+)/i.exec(s)?.[1];
    if (g) {
      const f = obj.fields.find((x: any) => x.name.toLowerCase() === g.toLowerCase());
      const vals: (string | null)[] = f?.picklistValues?.length ? [...f.picklistValues.map((p: any) => p.value), null] : ['A', 'B', null];
      let left = total;
      const rows = vals.map((v, i) => {
        const n = i === vals.length - 1 ? left : Math.max(0, Math.round((total / vals.length) * (0.6 + ((hash(`${v}`) % 80) / 100))));
        left = Math.max(0, left - n);
        return { [f?.name ?? g]: v, n, expr0: n };
      });
      return records(rows.filter((r) => r.n > 0));
    }
    throw new Error('The simulator only answers COUNT() and GROUP BY queries on records.');
  }

  describe(org: SimOrg, sobject: string): any {
    const file = org.files[`objects/${sobject}.object`];
    if (!file) return undefined;
    const root = parseXml(file);
    const std = [
      { name: 'Id', label: 'Record ID', type: 'id', nillable: false, createable: false },
      { name: 'Name', label: 'Name', type: 'string', nillable: false, createable: true },
      { name: 'OwnerId', label: 'Owner ID', type: 'reference', referenceTo: ['User'], nillable: false, createable: true, defaultedOnCreate: true },
      { name: 'CreatedDate', label: 'Created Date', type: 'datetime', nillable: false, createable: false },
    ];
    const typeMap: Record<string, string> = { Text: 'string', Picklist: 'picklist', Checkbox: 'boolean', Date: 'date', Currency: 'currency', Percent: 'percent', Number: 'double', Lookup: 'reference', LongTextArea: 'textarea', Email: 'email', Phone: 'phone', Url: 'url' };
    const fields = children(root, 'fields').map((f) => ({
      name: text(f, 'fullName'),
      label: text(f, 'label'),
      type: text(f, 'formula') ? 'string' : (typeMap[text(f, 'type') ?? ''] ?? 'string'),
      custom: true,
      calculated: !!text(f, 'formula'),
      nillable: text(f, 'required') !== 'true',
      createable: !text(f, 'formula'),
      referenceTo: text(f, 'referenceTo') ? [text(f, 'referenceTo')] : [],
      picklistValues: children(child(child(f, 'valueSet'), 'valueSetDefinition'), 'value').map((v) => ({ value: text(v, 'fullName'), label: text(v, 'label'), active: true })),
    }));
    const rts = children(root, 'recordTypes').map((r) => ({ name: text(r, 'label'), developerName: text(r, 'fullName'), active: true, master: false }));
    return { name: sobject, label: text(root, 'label') ?? sobject, custom: sobject.endsWith('__c'), fields: [...std, ...fields], recordTypeInfos: [...rts, { name: 'Master', developerName: 'Master', active: true, master: true }], childRelationships: [] };
  }

  // ---------- Metadata API ----------

  private metadata(org: SimOrg, body: string): string {
    const env = parseXml(body);
    const bodyEl = env.children.find((c) => local(c.name) === 'Body')!;
    const op = bodyEl.children[0];
    const name = local(op.name);
    const wrap = (inner: string) => `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata"><soapenv:Body><${name}Response>${inner}</${name}Response></soapenv:Body></soapenv:Envelope>`;
    const result = (obj: Record<string, unknown>) => writeEl(E('result', objEls(obj)));
    if (name === 'listMetadata') {
      const types = children(op, 'queries').map((q) => text(q, 'type')!);
      const comps = componentsOf(org.files).filter((c) => types.includes(c.type));
      return wrap(
        comps
          .map((c) => {
            const p = org.props[`${c.type}:${c.fullName}`] ?? { createdBy: 'Integration User', createdDate: '2026-01-01T00:00:00.000Z', modifiedBy: 'Integration User', modifiedDate: '2026-01-01T00:00:00.000Z', id: '000000000000000' };
            return result({ createdById: '005000000000001', createdByName: p.createdBy, createdDate: p.createdDate, fileName: c.file, fullName: c.fullName, id: p.id, lastModifiedById: '005000000000002', lastModifiedByName: p.modifiedBy, lastModifiedDate: p.modifiedDate, manageableState: 'unmanaged', type: c.type });
          })
          .join(''),
      );
    }
    if (name === 'retrieve') {
      const req = child(op, 'retrieveRequest');
      const files = new Map<string, Buffer | string>();
      for (const t of children(child(req, 'unpackaged'), 'types')) {
        const type = text(t, 'name')!;
        const members = children(t, 'members').map((m) => m.text.trim());
        for (const c of componentsOf(org.files)) {
          if (c.type !== type || !(members.includes('*') || members.includes(c.fullName))) continue;
          files.set(c.file, org.files[c.file]);
          if (org.files[`${c.file}-meta.xml`]) files.set(`${c.file}-meta.xml`, org.files[`${c.file}-meta.xml`]);
        }
      }
      files.set('package.xml', '<?xml version="1.0" encoding="UTF-8"?><Package xmlns="http://soap.sforce.com/2006/04/metadata"><version>60.0</version></Package>');
      const id = `09S${crypto.randomBytes(6).toString('hex')}`;
      this.asyncResults.set(id, { org: org.key, kind: 'retrieve', polls: 0, result: { done: 'true', id, status: 'Succeeded', success: 'true', zipFile: writeZip(files).toString('base64') } });
      return wrap(result({ done: 'false', id, state: 'Queued' }));
    }
    if (name === 'checkRetrieveStatus' || name === 'checkDeployStatus') {
      const id = text(op, 'asyncProcessId')!;
      const r = this.asyncResults.get(id);
      if (!r || r.org !== org.key) throw new Error(`INVALID_ID_FIELD: ${id}`);
      r.polls++;
      if (r.kind === 'deploy' && r.polls < 2) return wrap(result({ done: 'false', id, status: 'InProgress', success: 'false', numberComponentsDeployed: '0', numberComponentErrors: '0' }));
      return wrap(writeEl(E('result', objEls(r.result))));
    }
    if (name === 'deploy') {
      const zip = readZip(Buffer.from(text(op, 'ZipFile') ?? '', 'base64'));
      const opts = toObj(child(op, 'DeployOptions')!);
      const checkOnly = String(opts.checkOnly) === 'true';
      const id = `0Af${crypto.randomBytes(6).toString('hex')}`;
      const outcome = this.deploy(org, zip, checkOnly);
      this.asyncResults.set(id, { org: org.key, kind: 'deploy', polls: 0, result: { id, done: 'true', checkOnly: String(checkOnly), status: outcome.failures.length ? 'Failed' : 'Succeeded', success: String(!outcome.failures.length), numberComponentsDeployed: String(outcome.ok), numberComponentErrors: String(outcome.failures.length), numberTestsCompleted: '0', numberTestErrors: '0', details: { componentFailures: outcome.failures } } });
      return wrap(result({ done: 'false', id, state: 'Queued' }));
    }
    throw new Error(`UNKNOWN_EXCEPTION: ${name} is not simulated`);
  }

  /** Applies (or only checks) a metadata-format package. */
  private deploy(org: SimOrg, zip: Map<string, Buffer>, checkOnly: boolean): { ok: number; failures: any[] } {
    const failures: any[] = [];
    let ok = 0;
    const next = { ...org.files };
    const touched: string[] = [];
    for (const [p, buf] of zip) {
      if (p === 'package.xml' || p.endsWith('-meta.xml')) continue;
      const content = buf.toString('utf8');
      const [folder, file] = p.split('/');
      try {
        if (folder === 'classes' || folder === 'triggers') {
          const nm = file.replace(/\.(cls|trigger)$/, '');
          if (!new RegExp(`\\b(class|trigger)\\s+${nm}\\b`, 'i').test(content)) throw new Error(`Invalid type: ${nm} is not declared in the file`);
          if ((content.match(/\{/g) ?? []).length !== (content.match(/\}/g) ?? []).length) throw new Error("Unexpected token '}'.");
          next[p] = content;
          if (zip.get(`${p}-meta.xml`)) next[`${p}-meta.xml`] = zip.get(`${p}-meta.xml`)!.toString('utf8');
          touched.push(`${folder === 'classes' ? 'ApexClass' : 'ApexTrigger'}:${nm}`);
          ok++;
        } else if (folder === 'objects') {
          const objName = file.replace(/\.object$/, '');
          const incoming = parseXml(content);
          const current = next[p] ? parseXml(next[p]) : E('CustomObject', [], { xmlns: 'http://soap.sforce.com/2006/04/metadata' });
          const fieldNames = new Set(children(current, 'fields').map((f) => text(f, 'fullName')));
          for (const f of children(incoming, 'fields')) fieldNames.add(text(f, 'fullName'));
          for (const kid of incoming.children) {
            const kind = local(kid.name);
            const nm = text(kid, 'fullName');
            if (kind === 'validationRules') {
              const formula = text(kid, 'errorConditionFormula') ?? '';
              for (const tok of formula.replace(/"[^"]*"/g, '').match(/\b[A-Za-z_]\w*__c\b/g) ?? []) if (!fieldNames.has(tok)) throw Object.assign(new Error(`Field ${tok} does not exist. Check spelling.`), { fullName: `${objName}.${nm}`, componentType: 'ValidationRule' });
              const ef = text(kid, 'errorDisplayField');
              if (ef && ef.endsWith('__c') && !fieldNames.has(ef)) throw Object.assign(new Error(`Error display field ${ef} does not exist.`), { fullName: `${objName}.${nm}`, componentType: 'ValidationRule' });
            }
            if (kind === 'fields') {
              if (!text(kid, 'label') || !text(kid, 'type')) {
                if (!current.children.some((c) => local(c.name) === 'fields' && text(c, 'fullName') === nm)) throw Object.assign(new Error('Must specify a label and a type for a new field.'), { fullName: `${objName}.${nm}`, componentType: 'CustomField' });
              }
              const vals = children(child(child(kid, 'valueSet'), 'valueSetDefinition'), 'value').map((v) => (text(v, 'fullName') ?? '').toLowerCase());
              if (new Set(vals).size !== vals.length) throw Object.assign(new Error('Duplicate picklist value.'), { fullName: `${objName}.${nm}`, componentType: 'CustomField' });
            }
            const idx = current.children.findIndex((c) => local(c.name) === kind && text(c, 'fullName') === nm);
            if (nm && idx >= 0) current.children[idx] = kid;
            else if (nm) current.children.unshift(kid);
            touched.push(`${kind === 'fields' ? 'CustomField' : kind === 'validationRules' ? 'ValidationRule' : kind === 'recordTypes' ? 'RecordType' : 'CustomObject'}:${objName}.${nm}`);
            ok++;
          }
          next[p] = writeDoc(sortObject(current));
        } else if (['layouts', 'permissionsets', 'flows', 'labels'].includes(folder)) {
          parseXml(content);
          next[p] = content;
          const t = { layouts: 'Layout', permissionsets: 'PermissionSet', flows: 'Flow', labels: 'CustomLabels' }[folder]!;
          touched.push(`${t}:${decodeURIComponent(file.replace(/\.[a-z]+$/, ''))}`);
          ok++;
        } else throw new Error(`Unsupported folder ${folder}`);
      } catch (e) {
        failures.push({ componentType: (e as any).componentType ?? folder, fullName: (e as any).fullName ?? file, fileName: p, problem: (e as Error).message, problemType: 'Error', success: 'false' });
      }
    }
    if (!failures.length && !checkOnly) {
      org.files = next;
      const at = new Date().toISOString();
      for (const k of touched) {
        const key = k.replace(/^CustomObject:(\w+)\.(.*)$/, 'CustomObject:$1');
        org.props[key] = { ...(org.props[key] ?? { createdBy: 'Integration User', createdDate: at, id: '0000000000000AA' }), modifiedBy: 'Integration User', modifiedDate: at };
      }
      org.audit.unshift({ Id: `0Ya${crypto.randomBytes(6).toString('hex')}`, CreatedDate: at.replace('Z', '+0000'), CreatedBy: { Name: 'Integration User' }, Action: 'deploy', Section: 'Deployment', Display: `Deployed ${ok} components` });
      this.save();
    }
    return { ok, failures };
  }
}

function sortObject(root: El): El {
  const order = (n: string) => ['fields', 'validationRules', 'recordTypes'].indexOf(n);
  const kids = [...root.children].sort((a, b) => {
    const oa = order(local(a.name));
    const ob = order(local(b.name));
    if (oa < 0 || ob < 0) return oa < 0 && ob < 0 ? 0 : oa < 0 ? 1 : -1;
    return oa - ob || (text(a, 'fullName') ?? '').localeCompare(text(b, 'fullName') ?? '');
  });
  return { ...root, children: kids };
}

function objEls(obj: Record<string, unknown>): El[] {
  const out: El[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    for (const item of asArray(v as any)) out.push(item && typeof item === 'object' ? E(k, objEls(item as Record<string, unknown>)) : E(k, String(item)));
  }
  return out;
}

const fault = (msg: string) => `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>sf:ERROR</faultcode><faultstring>${msg.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;

function hash(s: string): number {
  let h = 0;
  for (const c of s) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  return h;
}
