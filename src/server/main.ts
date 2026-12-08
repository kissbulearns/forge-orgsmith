import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { adminRoutes } from './api/adminRoutes';
import { crRoutes } from './api/crRoutes';
import { Router } from './api/http';
import { metadataRoutes } from './api/routes';
import { createUser, setPassword } from './auth';
import { defaults, loadConfig, type Loaded } from './config';
import { type Ctx, makeCtx } from './context';
import { migrate } from './db';
import { demoNotes, seedDemo } from './demo';
import { ensureSandboxTable, syncRegistry } from './orgs/registry';
import { Simulator } from './sim/server';
import { generateKeys } from './util/seal';
import { log } from './util/misc';
import { startWorker } from './worker';

/**
 * Command line:
 *   orgsmith init                 write orgsmith.config.json and .env.example, create keys, migrate, create the first admin
 *   orgsmith start                web + worker in one process (the usual way on one Windows server)
 *   orgsmith web | worker         the two halves separately (worker holds the sealing private key)
 *   orgsmith migrate              apply database migrations
 *   orgsmith user add <name> [--admin]   |   orgsmith user reset <name>
 *   orgsmith sync                 read the production and sandbox tables now
 *   orgsmith demo [--port 8080] [--reset]   self-contained demo with the Salesforce simulator
 *   orgsmith simulator [--port 7781]        the simulator alone
 */

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : 'true') : undefined;
};

function webServer(ctx: Ctx): http.Server {
  const webDir = path.join(__dirname, 'web');
  const r = new Router(ctx, webDir);
  metadataRoutes(r, ctx);
  crRoutes(r, ctx);
  adminRoutes(r, ctx);
  const server = http.createServer((req, res) => void r.handle(req, res));
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  return server;
}

async function listen(server: http.Server, ctx: Ctx, port = ctx.cfg.server.port, host = ctx.cfg.server.host): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  log('info', `Forge Orgsmith web on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}${ctx.cfg.server.https ? '' : ' (plain HTTP: use only on an intranet or VPN)'}`);
}

async function prepare(loaded: Loaded): Promise<Ctx> {
  const ctx = makeCtx(loaded);
  const applied = await migrate(ctx.db);
  if (applied.length) log('info', `Database migrated: ${applied.join(', ')}`);
  if (generateKeys(ctx.keys)) log('info', `Created the sealing key pair in ${path.dirname(ctx.keys.publicKey)}. Back up the private key: without it, stored sandbox secrets cannot be read.`);
  return ctx;
}

async function main(): Promise<void> {
  const cmd = args[0] ?? 'start';
  if (cmd === 'demo') return demo();
  if (cmd === 'simulator') {
    const sim = new Simulator(path.resolve('data', 'simulator-state.json'));
    const port = await sim.listen(Number(flag('port') ?? 7781));
    log('info', `Salesforce simulator on http://127.0.0.1:${port}`);
    return;
  }
  if (cmd === 'init') return init();
  const loaded = loadConfig(flag('config'));
  const ctx = await prepare(loaded);
  switch (cmd) {
    case 'migrate':
      await ctx.db.close();
      return;
    case 'sync': {
      await ensureSandboxTable(ctx);
      console.log(await syncRegistry(ctx));
      await ctx.db.close();
      return;
    }
    case 'user': {
      const [sub, name] = [args[1], args[2]];
      const password = crypto.randomBytes(9).toString('base64url') + '7';
      if (sub === 'add' && name) {
        await createUser(ctx, { username: name, password, isAdmin: args.includes('--admin'), mustChange: true });
        console.log(`Created ${name}. One-time password: ${password}  (they must change it at first sign-in)`);
      } else if (sub === 'reset' && name) {
        const u = await ctx.db.one('SELECT id FROM app_user WHERE username = $1', [name]);
        if (!u) throw new Error(`No user ${name}.`);
        await setPassword(ctx, u.id, password, true);
        console.log(`New one-time password for ${name}: ${password}`);
      } else console.log('Usage: orgsmith user add <name> [--admin] | orgsmith user reset <name>');
      await ctx.db.close();
      return;
    }
    case 'web':
      await listen(webServer(ctx), ctx);
      return;
    case 'worker':
      await startWorker(ctx);
      return;
    case 'start':
      await listen(webServer(ctx), ctx);
      await startWorker(ctx);
      return;
    default:
      console.log('Commands: init, start, web, worker, migrate, sync, user add|reset, demo, simulator');
  }
}

async function init(): Promise<void> {
  const file = path.resolve(flag('config') ?? 'orgsmith.config.json');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${JSON.stringify({ ...defaults(), demo: undefined }, null, 2)}\n`);
    log('info', `Wrote ${file}. Set registry.productionTable and registry.productionColumns to your table before starting.`);
  }
  const envExample = path.join(path.dirname(file), '.env.example');
  if (!fs.existsSync(envExample)) {
    fs.writeFileSync(
      envExample,
      `# Copy to .env and restrict it to the service account (Windows: icacls .env /inheritance:r /grant:r "DOMAIN\\svc-orgsmith:R").
ORGSMITH_DATABASE_URL=postgres://orgsmith:CHANGE_ME@localhost:5432/orgsmith
# Optional: a separate database that holds the production-org table (registry.urlEnv)
# ORGSMITH_REGISTRY_DATABASE_URL=postgres://reader:CHANGE_ME@dbhost:5432/registry
# Optional: keep the sealing private key outside the data folder (readable by the worker account only)
# ORGSMITH_SEALING_PRIVATE_KEY_FILE=D:\\secure\\orgsmith\\sealing-private.pem

# Azure OpenAI (service principal)
AZURE_OPENAI_ENDPOINT=https://your-resource.openai.azure.com
AZURE_OPENAI_CHAT_DEPLOYMENT_NAME=your-deployment
OPENAI_API_VERSION=2024-10-21
AZURE_TENANT_ID=
AZURE_CLIENT_ID=
AZURE_CLIENT_SECRET=

# Jira Data Center personal access token (only when tickets.adapter = "jira-dc")
# JIRA_TOKEN=
`,
    );
  }
  const loaded = loadConfig(file);
  const ctx = await prepare(loaded);
  const admins = await ctx.db.one<{ n: number }>('SELECT count(*)::int AS n FROM app_user WHERE is_admin');
  if (!admins?.n) {
    const password = crypto.randomBytes(9).toString('base64url') + '7';
    await createUser(ctx, { username: 'admin', displayName: 'Administrator', password, isAdmin: true, mustChange: true });
    console.log(`\nFirst administrator: admin / ${password}\nYou will be asked to change it at first sign-in.\n`);
  }
  try {
    await ensureSandboxTable(ctx);
    log('info', `Sandbox table ${ctx.cfg.registry.sandboxTable} is ready.`);
  } catch (e) {
    log('warn', `Sandbox table not created yet: ${(e as Error).message}`);
  }
  await ctx.db.close();
}

async function demo(): Promise<void> {
  const dbUrl = process.env.ORGSMITH_DATABASE_URL ?? 'postgres://localhost:5432/orgsmith_dev';
  process.env.ORGSMITH_DATABASE_URL = dbUrl;
  const home = path.resolve('.');
  const dataDir = path.resolve('data', 'demo');
  const simPort = Number(flag('sim-port') ?? 7781);
  const port = Number(flag('port') ?? 8080);
  const simBase = `http://127.0.0.1:${simPort}`;
  const reset = flag('reset') === 'true';
  if (reset) fs.rmSync(dataDir, { recursive: true, force: true });
  const cfg = defaults();
  cfg.demo = true;
  cfg.dataDir = dataDir;
  cfg.database.schema = 'orgsmith_demo';
  cfg.registry.productionTable = 'demo_registry.customer_org';
  cfg.registry.sandboxTable = 'demo_registry.customer_org_sandbox';
  cfg.registry.productionWhere = 'is_active';
  cfg.salesforce.allowSimulator = true;
  cfg.salesforce.nightlyRefreshHour = null;
  cfg.server.port = port;
  cfg.server.host = flag('host') ?? '127.0.0.1';
  cfg.llm.provider = process.env.AZURE_OPENAI_ENDPOINT ? 'azure' : 'demo';
  cfg.pipeline.git.authorName = 'Forge Orgsmith (demo)';
  const ctx = makeCtx({ cfg, home, file: path.join(home, 'orgsmith.config.json') });
  if (reset) {
    await ctx.db.q('DROP SCHEMA IF EXISTS orgsmith_demo CASCADE');
    await ctx.db.q('DROP SCHEMA IF EXISTS demo_registry CASCADE');
  }
  await migrate(ctx.db);
  generateKeys(ctx.keys);
  const sim = new Simulator(path.join(dataDir, 'simulator-state.json'));
  await sim.listen(simPort);
  log('info', `Salesforce simulator on ${simBase}`);
  const seeded = await ctx.db.one("SELECT 1 FROM app_user WHERE username = 'admin'");
  if (!seeded) {
    log('info', 'Building the demo (first run takes a few seconds)…');
    await seedDemo(ctx, sim, simBase);
  }
  const url = `http://${cfg.server.host}:${port}`;
  fs.mkdirSync(path.join(home, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(home, 'docs', 'DEMO.md'), demoNotes(simBase, sim, url));
  await listen(webServer(ctx), ctx, port, cfg.server.host);
  await startWorker(ctx);
  console.log(`\nDemo ready at ${url}\nSign-in details and the sandboxes to add by hand: docs/DEMO.md\n`);
}

main().catch((e) => {
  console.error(`Error: ${(e as Error).message}`);
  process.exit(1);
});
