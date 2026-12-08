import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * orgsmith.config.json: everything an operator may change without touching code.
 * Secrets never live here. They live in the secrets file (.env by default) that only the
 * service account can read: the database URL, the Azure service principal, the Jira token.
 *
 * NOTE FOR CODING AGENTS: the names of the customer's existing production-org table and of the
 * sandbox table are configuration (registry.*), never code. Do not hard-code a table name anywhere.
 */

export interface ProductionColumns {
  /** 18-character org id. Must be unique in the production table (the sandbox table references it). */
  orgId: string;
  name: string;
  /** Optional: a customer / account name column. Without it every org is its own customer until an admin groups it. */
  customer?: string;
  /** Connected app (My Domain) URL. */
  loginUrl: string;
  clientId?: string;
  clientSecret?: string;
  username?: string;
  password?: string;
  securityToken?: string;
}

export interface WikiSource {
  id: string;
  /** Business module the wiki covers, for example "Account" or "Order". Used to pick sources for a change request. */
  module: string;
  kind: 'folder' | 'http';
  /** Folder path (kind folder) or base URL (kind http). */
  location: string;
  /** Limit to these production org ids. Empty: every org. */
  productionOrgIds?: string[];
  /** For kind http: name of the variable in the secrets file that holds a bearer token. */
  tokenEnv?: string;
}

export interface Config {
  /** Where keys, git repositories, wiki uploads and logs live. Relative to the config file. */
  dataDir: string;
  /** The secrets file (KEY=value lines). Relative to the config file. */
  secretsFile: string;
  server: {
    host: string;
    port: number;
    /** CIDR ranges allowed to reach the site, for example ["10.0.0.0/8", "192.168.0.0/16"]. Empty: everyone who can route to it. */
    allowedNetworks: string[];
    sessionMinutes: number;
    /** True only behind a reverse proxy that sets X-Forwarded-For. */
    trustProxy: boolean;
    /** Set true once the site is served over HTTPS (directly or by a proxy) so cookies get the Secure flag. */
    https: boolean;
  };
  database: {
    /** Name of the variable in the secrets file that holds the PostgreSQL URL for Orgsmith's own schema. */
    urlEnv: string;
    schema: string;
    poolSize: number;
  };
  registry: {
    /** Variable holding the URL of the database with the production-org table. Empty: same database as Orgsmith. */
    urlEnv: string;
    productionTable: string;
    productionColumns: ProductionColumns;
    /** Optional SQL condition on the production table, for example "is_active". Written by an administrator. */
    productionWhere?: string;
    sandboxTable: string;
    /** Create the sandbox table (with a foreign key to the production table) if it is missing. */
    createSandboxTable: boolean;
  };
  salesforce: {
    apiVersion: string;
    /** Extra host suffixes allowed for sign-in and instance URLs, besides .salesforce.com and .force.com. */
    extraHosts: string[];
    /** Extra host suffixes that count as sandbox sign-in hosts, besides test.salesforce.com and .sandbox.my.salesforce.com. */
    extraSandboxHosts: string[];
    /** Allows http://127.0.0.1 sign-in URLs for the built-in Salesforce simulator. Never true on a real server. */
    allowSimulator: boolean;
    metadataTypes: string[];
    retrieveBatchSize: number;
    /** API calls Orgsmith may make per org per day. */
    dailyApiCallCap: number;
    queryMaxRows: number;
    /** Hour (server local time) for the nightly refresh of every org. null turns it off. */
    nightlyRefreshHour: number | null;
  };
  llm: {
    provider: 'azure' | 'demo' | 'none';
    /** Monthly token budget per customer when no override is set. */
    monthlyTokensPerCustomer: number;
    maxOutputTokens: number;
    maxAgentSteps: number;
    /** For the cost column: price per 1,000 tokens in your currency. */
    pricePer1kInput: number;
    pricePer1kOutput: number;
    /** Send sample record values to the model. Off by default: only metadata and counts go out. */
    allowRecordSamples: boolean;
  };
  tickets: {
    adapter: 'local' | 'jira-dc';
    projectKey: string;
    jira?: { baseUrl: string; projectKey: string; tokenEnv: string; issueType: string };
  };
  wiki: { sources: WikiSource[] };
  pipeline: {
    adapter: 'builtin' | 'sfdx-hardis';
    testLevel: 'NoTestRun' | 'RunLocalTests' | 'RunSpecifiedTests';
    git: { enabled: boolean; authorName: string; authorEmail: string };
    hardis?: { repoUrlTemplate?: string; integrationBranch?: string };
  };
  approvals: { allowSelfApproval: boolean };
  /** Set by "orgsmith demo". */
  demo: boolean;
}

export const DEFAULT_TYPES = ['ApexClass', 'ApexTrigger', 'Flow', 'CustomObject', 'Layout', 'PermissionSet', 'CustomLabels'];

export function defaults(): Config {
  return {
    dataDir: 'data',
    secretsFile: '.env',
    server: { host: '0.0.0.0', port: 8080, allowedNetworks: [], sessionMinutes: 480, trustProxy: false, https: false },
    database: { urlEnv: 'ORGSMITH_DATABASE_URL', schema: 'orgsmith', poolSize: 10 },
    registry: {
      urlEnv: '',
      productionTable: 'public.customer_org',
      productionColumns: {
        orgId: 'org',
        name: 'org_name',
        customer: 'customer_name',
        loginUrl: 'connected_app_url',
        clientId: 'client_id',
        clientSecret: 'client_secret',
        username: 'username',
        password: 'password',
        securityToken: 'security_token',
      },
      sandboxTable: 'public.customer_org_sandbox',
      createSandboxTable: true,
    },
    salesforce: {
      apiVersion: '60.0',
      extraHosts: [],
      extraSandboxHosts: [],
      allowSimulator: false,
      metadataTypes: DEFAULT_TYPES,
      retrieveBatchSize: 200,
      dailyApiCallCap: 5000,
      queryMaxRows: 200,
      nightlyRefreshHour: 2,
    },
    llm: { provider: 'none', monthlyTokensPerCustomer: 2_000_000, maxOutputTokens: 6000, maxAgentSteps: 14, pricePer1kInput: 0, pricePer1kOutput: 0, allowRecordSamples: false },
    tickets: { adapter: 'local', projectKey: 'CR' },
    wiki: { sources: [] },
    pipeline: { adapter: 'builtin', testLevel: 'NoTestRun', git: { enabled: true, authorName: 'Forge Orgsmith', authorEmail: 'orgsmith@localhost' } },
    approvals: { allowSelfApproval: false },
    demo: false,
  };
}

const QUALIFIED = /^[A-Za-z_][A-Za-z0-9_]{0,62}(\.[A-Za-z_][A-Za-z0-9_]{0,62})?$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Quotes schema.table for SQL. The name was validated at load time, so this is only defensive. */
export function qualified(name: string): string {
  if (!QUALIFIED.test(name)) throw new Error(`"${name}" is not a valid table name.`);
  return name
    .split('.')
    .map((p) => `"${p}"`)
    .join('.');
}
export function col(name: string): string {
  if (!COLUMN.test(name)) throw new Error(`"${name}" is not a valid column name.`);
  return `"${name}"`;
}

function merge<T>(base: T, over: any): T {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return (over ?? base) as T;
  const out: any = { ...(base as any) };
  for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && (base as any)?.[k] && typeof (base as any)[k] === 'object' ? merge((base as any)[k], v) : v;
  return out;
}

export interface Loaded {
  cfg: Config;
  /** Folder of the config file; relative paths resolve against it. */
  home: string;
  file: string;
}

export function validate(cfg: Config): void {
  const r = cfg.registry;
  for (const t of [r.productionTable, r.sandboxTable]) if (!QUALIFIED.test(t)) throw new Error(`registry: "${t}" is not a valid schema.table name.`);
  for (const [k, v] of Object.entries(r.productionColumns)) if (v !== undefined && v !== null && v !== '' && !COLUMN.test(String(v))) throw new Error(`registry.productionColumns.${k}: "${v}" is not a valid column name.`);
  if (!r.productionColumns.orgId || !r.productionColumns.loginUrl || !r.productionColumns.name) throw new Error('registry.productionColumns needs orgId, name and loginUrl.');
  if (r.productionWhere && /;|--|\/\*/.test(r.productionWhere)) throw new Error('registry.productionWhere must be a single condition with no semicolons or comments.');
  if (!COLUMN.test(cfg.database.schema)) throw new Error('database.schema must be a plain identifier.');
  if (!/^\d{2,3}\.0$/.test(cfg.salesforce.apiVersion)) throw new Error('salesforce.apiVersion must look like 60.0.');
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(cfg.tickets.projectKey)) throw new Error('tickets.projectKey must be 2-10 capital letters or digits, starting with a letter.');
  for (const w of cfg.wiki.sources) if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(w.id)) throw new Error(`wiki source id "${w.id}" must be lower-case letters, digits and dashes.`);
}

export function loadConfig(file?: string): Loaded {
  const f = path.resolve(file || process.env.ORGSMITH_CONFIG || 'orgsmith.config.json');
  const home = path.dirname(f);
  let raw: unknown = {};
  if (fs.existsSync(f)) {
    try {
      raw = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
    } catch (e) {
      throw new Error(`${f} is not valid JSON: ${(e as Error).message}`);
    }
  }
  const cfg = merge(defaults(), raw);
  validate(cfg);
  return { cfg, home, file: f };
}

export const resolveIn = (home: string, p: string): string => (path.isAbsolute(p) ? p : path.join(home, p));
