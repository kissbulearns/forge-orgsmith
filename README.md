# Forge Orgsmith

A self-hosted "software factory" for teams that look after many Salesforce Sales Cloud orgs for many customers.
Orgsmith keeps an up-to-date, searchable copy of every org's configuration and code. It shows who changed
what and when, finds risky code and configuration, and draws what depends on what. It also turns a change
request into a reviewed, approved and deployed change — **in a sandbox only**.

- **Production is read-only.** Every production org is enforced read-only in code, in the database, and
  checked again live against Salesforce before any deployment. Changes are only ever deployed to a verified
  sandbox of that production org.
- **Credentials never reach the browser or the model.** Production credentials stay in your existing table.
  Sandbox secrets are sealed with a key only the background worker can open.
- **Grounded change analysis.** For a change request, Orgsmith investigates the sandbox live, reads the
  stored metadata and dependency graph, and uses your Account / Order wiki when one is connected. Every
  statement is tied to evidence (Live, Stored, Wiki or Gap). It then proposes the smallest safe change as
  typed operations that turn into Salesforce metadata deterministically.
- **One model only, under a budget.** Azure OpenAI with a service principal, a monthly token budget per
  customer, cached results. A deterministic demo planner runs the whole flow with no model at all.

The full design is in [docs/SPEC.md](docs/SPEC.md); the original wire-frame is [docs/mockup.html](docs/mockup.html).

## Try the demo (10 minutes)

Needs Node 20+ and a PostgreSQL 14+ database you can create schemas in.

```
npm install
npm run build
set ORGSMITH_DATABASE_URL=postgres://user:password@localhost:5432/orgsmith_dev     (PowerShell: $env:ORGSMITH_DATABASE_URL="...")
node dist/orgsmith.cjs demo
```

Open http://127.0.0.1:8080. Sign-in details, a demo script and the sandboxes to add by hand are in
[docs/DEMO.md](docs/DEMO.md), which the demo rewrites each time it starts. Everything in the demo is invented
and Salesforce is replaced by a built-in simulator. Add `--reset` to start over.

## Install on a Windows server

1. Install Node 20 LTS (or newer) and Git for Windows (Orgsmith keeps a local git history of what it deploys).
2. Copy the folder (with `dist/`, `package.json` and `node_modules/` after `npm install --omit=dev`) to, for
   example, `D:\orgsmith`, and run as a dedicated service account (for example `svc-orgsmith`).
3. `node dist\orgsmith.cjs init` writes `orgsmith.config.json` and `.env.example`, creates the sealing key
   pair under `data\keys`, creates the schema, and prints a one-time password for the first `admin`.
4. Copy `.env.example` to `.env`, fill it in, and restrict it to the service account:
   `icacls .env /inheritance:r /grant:r "DOMAIN\svc-orgsmith:R"`.
5. Point Orgsmith at your production-org table: set `registry.productionTable` and
   `registry.productionColumns` in `orgsmith.config.json` (see [docs/agents/REGISTRY.md](docs/agents/REGISTRY.md)).
   Run `node dist\orgsmith.cjs sync` to check it reads the table.
6. Start it: `node dist\orgsmith.cjs start` (web and worker in one process). To run it as a Windows service,
   wrap that command with NSSM or WinSW; set the working directory to the install folder.
7. Back up the PostgreSQL database **and** `data\keys\sealing-private.pem`. Without the private key the stored
   sandbox secrets cannot be read and have to be entered again.

Users: `node dist\orgsmith.cjs user add <name>` (add `--admin` for an administrator) prints a one-time
password; grant access per production org in **Admin › Users & access**.

## Plain HTTP on an intranet or VPN

Orgsmith runs over plain HTTP when the server has no certificate. What still protects it:

- `server.allowedNetworks` (CIDR list) limits who can reach the site at all — set it to your office and
  VPN ranges.
- The session cookie is `HttpOnly` and `SameSite=Strict`; every change needs a per-session CSRF token and a
  same-origin request. Pages carry a strict Content-Security-Policy and cannot be framed.
- Salesforce and model secrets are never sent to the browser, so a captured page or session cannot leak them.
- Sign-in is rate-limited; sessions expire after `server.sessionMinutes` of inactivity.

What plain HTTP cannot protect: someone who can read your network traffic can read Orgsmith pages and steal
a live session. Keep it on trusted networks only. **Adding HTTPS later** needs no code change: put IIS (with
URL Rewrite + ARR) or nginx in front with a certificate, proxy to `http://127.0.0.1:8080`, then set
`server.host` to `127.0.0.1`, `server.https` to `true` and `server.trustProxy` to `true`, and restart.

## How the pieces fit

| Part | What it does |
|---|---|
| Web (`orgsmith web`) | Pages and API. Holds only the **public** sealing key; cannot read sandbox secrets. |
| Worker (`orgsmith worker`) | Signs in to Salesforce, refreshes metadata, runs analyses, validates and deploys. Holds the private key. |
| PostgreSQL | Orgsmith's own schema (`orgsmith` by default), plus your production-org table and the sandbox table. |
| Write gateway | The only code that can open a deploying connection. Four checks, all audited. |

Sign-in to Salesforce, per org: OAuth client-credentials with the connected app first; if that fails, the
OAuth password flow with the connected app; then the SOAP login with user name, password and security token.

## Commands

```
orgsmith init | start | web | worker | migrate | sync
orgsmith user add <name> [--admin]   |   orgsmith user reset <name>
orgsmith demo [--reset] [--port 8080]   |   orgsmith simulator [--port 7781]
```

## Development

```
npm run typecheck
npm test                         # unit and invariant tests; the end-to-end tests need a database:
ORGSMITH_TEST_DATABASE_URL=postgres://localhost:5432/orgsmith_dev npm test
```

Before changing code, read [AGENTS.md](AGENTS.md) — it lists the invariants the tests enforce and the
guides for the planned integrations (Jira, sfdx-hardis, wiki).

## Status

Working and tested end to end against the built-in simulator and PostgreSQL. Not yet run against a real
Salesforce org. The Jira Data Center adapter is written but untested, and the sfdx-hardis pipeline is a stub
that falls back to the built-in pipeline. See [docs/agents/](docs/agents/).
