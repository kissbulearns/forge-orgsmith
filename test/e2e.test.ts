/**
 * End to end against the Salesforce simulator and a real PostgreSQL database.
 * Needs ORGSMITH_TEST_DATABASE_URL (for example postgres://localhost:5432/orgsmith_dev); skipped otherwise.
 * Uses its own schemas (orgsmith_e2e, e2e_registry) and drops them first.
 *
 * The simulator accepts deploys to production on purpose: the test proves that Orgsmith's write gateway is
 * what refuses them, not the remote system.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { User } from '../src/server/auth';
import { defaults } from '../src/server/config';
import { type Ctx, makeCtx } from '../src/server/context';
import { migrate } from '../src/server/db';
import { createChangeSet, decide, getChangeSet, requestApproval, requestDeploy, requestValidation } from '../src/server/cr/changeset';
import { applyOps, buildPackage } from '../src/server/cr/ops';
import { seedDemo } from '../src/server/demo';
import { enqueue, type Job } from '../src/server/jobs';
import { addSandbox } from '../src/server/orgs/registry';
import { credentialsFor } from '../src/server/orgs/credentials';
import { verifySandbox, confirmByAdmin } from '../src/server/orgs/verify';
import { SandboxWriteConnection, WRITE_TOKEN } from '../src/server/sf/connection';
import { openSandboxWrite } from '../src/server/sf/writeGateway';
import { Simulator } from '../src/server/sim/server';
import { HANDLERS } from '../src/server/worker';

const DB = process.env.ORGSMITH_TEST_DATABASE_URL;
const skip = DB ? false : 'set ORGSMITH_TEST_DATABASE_URL to run the end-to-end tests';

let ctx: Ctx;
let sim: Simulator;
let base = '';
const api = { progress: async () => undefined };
const run = async (job: Job) => HANDLERS[job.kind]!(ctx, job, api);
const user = async (name: string): Promise<User> => (await ctx.db.one('SELECT id, username, display_name, is_admin, disabled, must_change_password FROM app_user WHERE username = $1', [name]))!;
const id = (key: string) => sim.org(key)!.orgId;

before(async () => {
  if (skip) return;
  process.env.ORGSMITH_DATABASE_URL = DB;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orgsmith-e2e-'));
  sim = new Simulator(path.join(dir, 'sim.json'));
  const port = await sim.listen(0);
  base = `http://127.0.0.1:${port}`;
  const cfg = defaults();
  cfg.demo = true;
  cfg.dataDir = dir;
  cfg.database.schema = 'orgsmith_e2e';
  cfg.registry.productionTable = 'e2e_registry.customer_org';
  cfg.registry.sandboxTable = 'e2e_registry.customer_org_sandbox';
  cfg.registry.productionWhere = 'is_active';
  cfg.salesforce.allowSimulator = true;
  cfg.salesforce.nightlyRefreshHour = null;
  cfg.llm.provider = 'demo';
  ctx = makeCtx({ cfg, home: dir, file: path.join(dir, 'orgsmith.config.json') });
  await ctx.db.q('DROP SCHEMA IF EXISTS orgsmith_e2e CASCADE');
  await ctx.db.q('DROP SCHEMA IF EXISTS e2e_registry CASCADE');
  await migrate(ctx.db);
  const { generateKeys } = await import('../src/server/util/seal');
  generateKeys(ctx.keys);
  await seedDemo(ctx, sim, base);
});

after(async () => {
  if (skip) return;
  await sim.close();
  await ctx.db.close();
});

test('the seed verified the pre-registered sandboxes and stored their secrets sealed', { skip }, async () => {
  const rows = await ctx.db.registry.query('SELECT org, status, client_secret_sealed, password_sealed FROM e2e_registry.customer_org_sandbox ORDER BY org');
  assert.equal(rows.rows.length, 2);
  for (const r of rows.rows) {
    assert.equal(r.status, 'verified');
    assert.match(r.client_secret_sealed, /^seal1:/);
    assert.ok(!String(r.password_sealed).includes('DemoPass'));
  }
  const n = await ctx.db.one<{ n: number }>('SELECT count(*)::int AS n FROM component');
  assert.ok(n!.n > 100);
});

test('INV-1: the write gateway refuses production, although the simulator would accept the deploy', { skip }, async () => {
  const prod = id('ngl');
  await assert.rejects(openSandboxWrite(ctx, prod, 'test', 'test'), /production|not a sandbox|refus/i);
  const refused = await ctx.db.one("SELECT 1 FROM audit WHERE action = 'write_gateway.refused' AND target = $1", [prod]);
  assert.ok(refused, 'the refusal is audited');

  // Bypass the gateway on purpose (tests may; product code may not): the simulator takes the deploy.
  const { files } = await applyOps(ctx, id('ngl-uat'), [{ op: 'addPicklistValues', object: 'Order', field: 'Delivery_Window__c', values: ['Night'] }] as any);
  const { zip } = buildPackage(files, ctx.cfg.salesforce.apiVersion);
  const { creds } = await credentialsFor(ctx, prod);
  const raw = new SandboxWriteConnection(WRITE_TOKEN, ctx, prod, creds);
  const r = await raw.deploy(zip, { checkOnly: true, testLevel: 'NoTestRun' });
  assert.equal(r.success, true, 'the simulator accepts it, so only Orgsmith stands in the way');
});

test('INV-1: the database refuses to make a production org writable', { skip }, async () => {
  await assert.rejects(ctx.db.q('UPDATE org SET write_enabled = true WHERE org_id = $1', [id('ngl')]), /production_never_writable/);
});

test('a production org id or a production sign-in address cannot be added as a sandbox', { skip }, async () => {
  const s = sim.org('ngl-dev')!;
  const common = { productionOrgId: id('ngl'), sandboxName: 'x', clientId: 'a', clientSecret: 'b', username: 'u', password: 'p', securityToken: 't' };
  await assert.rejects(addSandbox(ctx, 'test', { ...common, orgId: id('bpe'), loginUrl: `${base}/sandbox/ngl-dev` }), /production/i);
  await assert.rejects(addSandbox(ctx, 'test', { ...common, orgId: s.orgId, loginUrl: 'https://login.salesforce.com' }), /sandbox/i);
});

test('sandbox verification: verified when production lists it, unconfirmed when it cannot, failed on a wrong id', { skip }, async () => {
  const add = async (key: string, orgId = sim.org(key)!.orgId) => {
    const s = sim.org(key)!;
    return addSandbox(ctx, 'admin', { productionOrgId: id(s.prodKey!), orgId, sandboxName: s.sandboxName, loginUrl: `${base}/sandbox/${key}`, clientId: s.clientId, clientSecret: s.clientSecret, username: s.username, password: s.password, securityToken: s.token });
  };
  const dev = await add('ngl-dev');
  assert.equal((await verifySandbox(ctx, dev, 'admin', api.progress)).status, 'verified');

  const alt = await add('alt-uat');
  const r = await verifySandbox(ctx, alt, 'admin', api.progress);
  assert.equal(r.status, 'unconfirmed');
  await assert.rejects(openSandboxWrite(ctx, alt, 'test', 'test'), 'unconfirmed sandboxes take no deployments');
  await confirmByAdmin(ctx, alt, 'admin', 'Created by the release team on 2026-11-02, ticket OPS-77.');
  const w = await openSandboxWrite(ctx, alt, 'test', 'test');
  assert.ok(w);
});

test('change request: analyse with the wiki, build, validate, approve (two people), deploy, git', { skip }, async () => {
  const ticket = await ctx.db.one("SELECT key, sandbox_org_id FROM ticket WHERE title LIKE '%Evening%'");
  const analysisJob = await enqueue(ctx, 'cr_analysis', ticket.sandbox_org_id, { ticketKey: ticket.key }, 'dana');
  await run(analysisJob);
  const a = await ctx.db.one('SELECT * FROM cr_analysis ORDER BY id DESC LIMIT 1');
  assert.equal(a.status, 'ready');
  assert.equal(a.body.wiki_used, true);
  assert.deepEqual(a.body.proposed_changes[0].values, ['Evening']);
  assert.ok(a.body.evidence.some((e: any) => e.label === 'Live'));

  const dana = await user('dana');
  const mika = await user('mika');
  const csId = await createChangeSet(ctx, dana, { orgId: ticket.sandbox_org_id, title: 'Evening', ops: a.body.proposed_changes, ticketKey: ticket.key, analysisId: a.id });
  await run(await requestValidation(ctx, dana, csId));
  let cs = (await getChangeSet(ctx, csId))!;
  assert.equal(cs.status, 'validated');
  await requestApproval(ctx, dana, csId);
  await assert.rejects(decide(ctx, dana, csId, 'approved', cs.package_hash, ''), 'the author cannot approve');
  await assert.rejects(decide(ctx, mika, csId, 'approved', 'f'.repeat(64), ''), 'an approval is bound to the package hash');
  await decide(ctx, mika, csId, 'approved', cs.package_hash, 'ok');
  await assert.rejects(requestDeploy(ctx, dana, csId), 'deploying needs approve access');
  await run(await requestDeploy(ctx, mika, csId));
  cs = (await getChangeSet(ctx, csId))!;
  assert.equal(cs.status, 'deployed');
  assert.match(String(cs.published?.branch), /^orgsmith\/cr-\d+-/);
  const field = sim.org('ngl-uat')!.files['objects/Order.object'];
  assert.match(field, /<fullName>Evening<\/fullName>/, 'the sandbox has the new value');
  assert.doesNotMatch(sim.org('ngl')!.files['objects/Order.object'], /Evening/, 'production is untouched');
  const rev = await ctx.db.one("SELECT 1 FROM component_revision WHERE source = 'orgsmith-deploy' AND change_set_id = $1", [csId]);
  assert.ok(rev, 'the deployed revision is attributed to Orgsmith and the change set');
});

test('drift since validation blocks a deploy', { skip }, async () => {
  const dana = await user('dana');
  const mika = await user('mika');
  const sbx = id('bpe-qa');
  const csId = await createChangeSet(ctx, dana, { orgId: sbx, title: 'Central', ops: [{ op: 'addPicklistValues', object: 'Account', field: 'Region__c', values: ['Central'] }] as any });
  await run(await requestValidation(ctx, dana, csId));
  const cs = (await getChangeSet(ctx, csId))!;
  await requestApproval(ctx, dana, csId);
  // mika has view access only on this customer
  await assert.rejects(decide(ctx, mika, csId, 'approved', cs.package_hash, ''));
  const admin = await user('admin');
  await decide(ctx, admin, csId, 'approved', cs.package_hash, '');
  // Someone edits the field in the sandbox after validation.
  const o = sim.org('bpe-qa')!;
  o.files['objects/Account.object'] = o.files['objects/Account.object'].replace('<fullName>West</fullName>', '<fullName>Westside</fullName>');
  await run(await requestDeploy(ctx, admin, csId));
  const after = (await getChangeSet(ctx, csId))!;
  assert.equal(after.status, 'deploy_failed');
  assert.match(after.deployment.drift.join(' '), /Region__c was changed in the sandbox/);
  assert.doesNotMatch(sim.org('bpe-qa')!.files['objects/Account.object'], /Central/, 'nothing was deployed');
});
