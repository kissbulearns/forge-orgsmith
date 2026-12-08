import * as fs from 'node:fs';
import * as path from 'node:path';
import { createUser } from './auth';
import { qualified } from './config';
import type { Ctx } from './context';
import { setSetting } from './db';
import { refreshOrg } from './metadata/refresh';
import { addSandbox, ensureSandboxTable, syncRegistry } from './orgs/registry';
import { verifySandbox } from './orgs/verify';
import type { Simulator } from './sim/server';
import { ticketStore } from './tickets/adapter';
import { log } from './util/misc';

/**
 * Builds the demo: a production-org table filled from the simulator, two registered sandboxes (two more
 * left for you to add in Admin > Orgs and sandboxes), three users, two small wiki folders, a refresh with
 * some history, and one sample change request.
 *
 * Demo sign-in details are written to docs/DEMO.md (and printed). They only work against the demo database.
 */

export const DEMO_USERS = [
  { username: 'admin', displayName: 'Demo Administrator', password: 'Orgsmith-Admin-2026', isAdmin: true, grants: [] as [string, 'view' | 'change' | 'approve'][] },
  { username: 'dana', displayName: 'Dana Ortiz (developer)', password: 'Orgsmith-Dana-2026', isAdmin: false, grants: [['ngl', 'change'], ['bpe', 'change']] as [string, 'view' | 'change' | 'approve'][] },
  { username: 'mika', displayName: 'Mika Laine (release approver)', password: 'Orgsmith-Mika-2026', isAdmin: false, grants: [['ngl', 'approve'], ['alt', 'approve'], ['bpe', 'view']] as [string, 'view' | 'change' | 'approve'][] },
];

const WIKI: Record<string, Record<string, string>> = {
  account: {
    'account-regions.md': `---\nstatus: Stored\nupdated: 2026-11-12\n---\n# Account regions\n\nEvery business customer belongs to exactly one sales **Region** (Account.Region__c): North, South, East or West.\nThe region drives routing of new opportunities to the regional sales team and the regional revenue reports.\n\n## Planned change: Central region\n\nOperations plan a fifth region, **Central**, for customers around the main hub. Until the region exists, these customers are filed under North.\nWhen Central is added, it must also be available on the Business Customer record type, otherwise users of that record type cannot pick it.\n\n## Who changes regions\n\nOnly the sales operations team changes the list of regions. Region values are referenced by name in the AccountRegionService class and in reports.\n`,
    'account-tiers.md': `---\nstatus: Stored\nupdated: 2026-10-30\n---\n# Customer tiers\n\nCustomer Tier (Account.Customer_Tier__c) sets the maximum discount: Gold 30%, Silver 20%, Bronze 10%.\nA Platinum tier was added in late 2026 for strategic customers.\nThe tier is set automatically to Gold when the credit limit exceeds 100,000 (AccountTierTrigger), and reviewed by the Account - Tier Review flow when the credit limit changes.\n`,
  },
  order: {
    'order-delivery.md': `---\nstatus: Stored\nupdated: 2026-11-20\n---\n# Order delivery\n\n## Delivery windows\n\nCustomers choose a **Delivery Window** on the order (Order.Delivery_Window__c). Today the windows are Morning and Afternoon.\nThe warehouse has asked for an **Evening** window for urban customers; it is being tested in the UAT sandbox first.\n\n## Rush orders\n\nA rush order (Order.Rush_Order__c) is delivered within 24 hours and must always have a delivery window; the rule Rush_Needs_Window enforces it.\nOrderService sets Morning when a rush order has no window.\n\n## Requested date\n\nThe Requested Date cannot be in the past (validation rule Requested_Date_In_Future).\n`,
  },
};

export async function seedDemo(ctx: Ctx, sim: Simulator, simBase: string): Promise<void> {
  const db = ctx.db;
  const t = ctx.cfg.registry.productionTable;
  const [schema] = t.split('.');
  // The demo's stand-in for the existing production-org table.
  await db.registry.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await db.registry.query(`CREATE TABLE IF NOT EXISTS ${qualified(t)} (
    org varchar(18) PRIMARY KEY, org_name text NOT NULL, customer_name text, connected_app_url text NOT NULL,
    client_id text, client_secret text, username text, password text, security_token text, is_active boolean NOT NULL DEFAULT true)`);
  for (const o of sim.orgs.filter((x) => x.kind === 'prod')) {
    await db.registry.query(
      `INSERT INTO ${qualified(t)}(org, org_name, customer_name, connected_app_url, client_id, client_secret, username, password, security_token) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (org) DO NOTHING`,
      [o.orgId, `${o.name} Production`, o.customer, `${simBase}/prod/${o.key}`, o.clientId, o.clientSecret, o.username, o.password, o.token],
    );
  }
  await ensureSandboxTable(ctx);
  const synced = await syncRegistry(ctx);
  await setSetting(db, 'last_registry_sync', { at: new Date().toISOString(), by: 'demo', ...(synced as object) });
  const prodId = (key: string) => sim.org(key)!.orgId;

  for (const u of DEMO_USERS) {
    const exists = await db.one('SELECT id FROM app_user WHERE username = $1', [u.username]);
    const user = exists ?? (await createUser(ctx, { username: u.username, displayName: u.displayName, password: u.password, isAdmin: u.isAdmin, mustChange: false }));
    for (const [k, level] of u.grants) await db.q('INSERT INTO org_grant(user_id, production_org_id, level, granted_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [user.id, prodId(k), level, 'demo']);
  }

  const wikiRoot = path.join(ctx.dataDir, 'demo-wiki');
  for (const [mod, pages] of Object.entries(WIKI)) {
    fs.mkdirSync(path.join(wikiRoot, mod), { recursive: true });
    for (const [f, text] of Object.entries(pages)) fs.writeFileSync(path.join(wikiRoot, mod, f), text);
  }
  await setSetting(db, 'wiki_sources', [
    { id: 'account-wiki', module: 'Account', kind: 'folder', location: path.join(wikiRoot, 'account'), productionOrgIds: [] },
    { id: 'order-wiki', module: 'Order', kind: 'folder', location: path.join(wikiRoot, 'order'), productionOrgIds: [] },
  ]);

  const progress = { progress: async (_p: number, m: string) => log('info', `demo: ${m}`) };
  for (const key of ['ngl-uat', 'bpe-qa']) {
    const s = sim.org(key)!;
    const exists = await db.one('SELECT 1 FROM org WHERE org_id = $1', [s.orgId]);
    if (!exists) await addSandbox(ctx, 'admin', { productionOrgId: prodId(s.prodKey!), orgId: s.orgId, sandboxName: s.sandboxName, loginUrl: `${simBase}/sandbox/${key}`, clientId: s.clientId, clientSecret: s.clientSecret, username: s.username, password: s.password, securityToken: s.token });
    await verifySandbox(ctx, s.orgId, 'admin', progress.progress);
  }

  const orgs = await db.q("SELECT org_id, name FROM org WHERE status IN ('active', 'verified') ORDER BY kind DESC");
  for (const o of orgs) await refreshOrg(ctx, o.org_id, { by: 'admin' }, progress);
  for (const round of [1, 2]) {
    sim.evolve(round);
    for (const o of orgs) await refreshOrg(ctx, o.org_id, { by: 'nightly' }, progress);
  }

  const store = await ticketStore(ctx);
  if (!(await db.one('SELECT 1 FROM ticket LIMIT 1'))) {
    await store.create({
      title: 'Add the Evening delivery window to orders',
      description: 'The warehouse now delivers in the evening for urban customers. Please add "Evening" to the Delivery Window picklist on Order so customer service can select it.',
      productionOrgId: prodId('ngl'),
      sandboxOrgId: sim.org('ngl-uat')!.orgId,
      reporter: 'dana',
      priority: 'High',
    });
    await store.create({
      title: 'Add the Central region for accounts',
      description: 'Sales operations are introducing a fifth region. Add the picklist value "Central" to the Region field on Account.',
      productionOrgId: prodId('bpe'),
      sandboxOrgId: sim.org('bpe-qa')!.orgId,
      reporter: 'dana',
    });
  }
}

export function demoNotes(simBase: string, sim: Simulator, url: string): string {
  const s = (k: string) => sim.org(k)!;
  const sbx = (k: string) => `| ${s(s(k).prodKey!).name} Production | ${s(k).sandboxName} | \`${s(k).orgId}\` | \`${simBase}/sandbox/${k}\` | \`${s(k).clientId}\` | \`${s(k).clientSecret}\` | \`${s(k).username}\` | \`${s(k).password}\` | \`${s(k).token}\` |`;
  return `# Forge Orgsmith — demo

Everything in the demo is invented: customers, orgs, people, tickets. Salesforce is replaced by the built-in
simulator, and the "model" is a deterministic demo planner unless Azure OpenAI is configured.

## Start

\`\`\`
npm run build
node dist/orgsmith.cjs demo
\`\`\`

Then open ${url}

## Sign-in (demo database only)

| User | Password | What they can do |
|---|---|---|
${DEMO_USERS.map((u) => `| \`${u.username}\` | \`${u.password}\` | ${u.isAdmin ? 'Administrator: everything, including Admin pages' : u.grants.map(([k, l]) => `${l} on ${s(k).name}`).join(', ')} |`).join('\n')}

The two-person rule is on: Dana builds a change set, Mika approves it.

## Sandboxes to add by hand (Admin > Orgs & sandboxes > Add sandbox)

Two sandboxes are already registered and verified. These two are not, so you can show the add-and-verify flow:

| Production | Sandbox | Org id | Sign-in URL | Client id | Client secret | User name | Password | Security token |
|---|---|---|---|---|---|---|---|---|
${sbx('ngl-dev')}
${sbx('alt-uat')}

- Northgate DEV verifies fully (Northgate production can read its sandbox list).
- Altamira UAT ends as **unconfirmed**: that production user cannot read the sandbox list, so an
  administrator confirms it by hand (with a reason).
- Try typing a production org id as a sandbox, or a login.salesforce.com address: both are refused.

## A demo script

1. Sign in as \`dana\`. Portfolio → Northgate Logistics → UAT sandbox.
2. Explorer → Apex classes → OpportunityTriggerHandler: red lines are rule findings. Ask for a model review
   (demo reviewer) to get a proposed rewrite. History tab: revisions, who and when, tickets.
3. Graph: open Order.Delivery_Window__c and switch between "used by" and "uses".
4. Change requests → CR-0001 "Add the Evening delivery window": Analyse. The planner investigates the
   sandbox live, uses the Order wiki, and proposes the change. Create the change set, Validate, Ask for approval.
5. Sign in as \`mika\`: Approvals → approve → Deploy. The sandbox changes; production never does.
6. Drift: compare Northgate production with UAT.
`;
}
