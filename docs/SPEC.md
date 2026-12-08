# Forge Orgsmith — Solution Design and Specification

> A per-customer, multi-org **software factory for Salesforce Sales Cloud**: browse every org's metadata,
> see how often each component changed and why, let AI point at what to improve, analyse vague change
> requests against a product wiki and a live sandbox, and move approved changes into **sandboxes only**.

| | |
|---|---|
| Status | Design, version 0.1 (no product code yet). Companion mock-up: [`mockup.html`](mockup.html) |
| Date | 2026-12-08 |
| Audience | (1) The support team lead and colleagues reviewing the idea. (2) An engineer or a coding LLM building it from this document alone |
| Family | Forge products: Forge Agent (agent loop in VS Code), Forge Factory (server-hosted factory), Forge Dojo (course). Orgsmith is **stand-alone**: it copies the ideas and the patterns, not a dependency |

---

## 0. How to read this document

- **MUST / MUST NOT** are hard requirements. A build that breaks one is wrong even if everything else works.
  **SHOULD** is the default unless there is a written reason. **MAY** is optional.
- Every safety rule has an ID (`INV-n`) and every acceptance test refers to one. Builders search for the ID.
- Plain explanations of Salesforce and CI/CD words are in §4. Readers who are not Salesforce
  release specialists should read it first.
- Examples use **invented** customers, orgs, objects and people (Northgate Logistics, Bluepeak Energy,
  `Work_Order__c`, `Discount_Approval__c`, Dana Ortiz…). Real names MUST NOT appear in code, tests,
  fixtures, screenshots or docs. See INV-20.
- Section 30 lists what is deliberately left to the colleagues who know sfdx-hardis.

---

## 1. Name

| Candidate | Why | Concern |
|---|---|---|
| **Forge Orgsmith** (recommended) | A smith works metal at a forge; Orgsmith works *orgs*. Short, unique, says "Salesforce orgs" without using the trademark, fits the Forge family, reads well in a sentence ("open it in Orgsmith") | None found |
| Forge Cloudwright | "wright" = builder; nods to Sales Cloud | Longer; "cloud" is generic and suggests infrastructure tooling |
| Forge Org Atlas | Stresses the map/graph/explorer side | Undersells the change pipeline; "Atlas" is a crowded product name |

The product is **Forge Orgsmith**. Folder `forge-orgsmith`, CLI `orgsmith`, config `orgsmith.config.json`,
Windows task names `Forge Orgsmith *`, database name `orgsmith`.

---

## 2. Summary

A support team looks after **80+ customers, 130+ production Salesforce orgs and several hundred sandboxes**.
Today knowledge about each org is spread over people's heads, JIRA tickets, deployment logs and the org
itself. Orgsmith puts each org behind one screen:

1. **Pick a customer, then an org** (production or one of its sandboxes). The whole application switches
   to that org: tree, code, graph, findings, history, tickets.
2. **Refresh metadata** from the org on demand or on a schedule. Every refresh is a versioned snapshot, so
   Orgsmith can count and show revisions per component and compare production with any sandbox (drift).
3. **See AI findings in place**: lines or sections of Apex, flows, validation rules and permission
   configuration are marked where rules or the model see a risk or an optimisation, each with an
   explanation and a proposed rewrite.
4. **Analyse change requests**: a vague request ("reps in Region West should edit discounts after approval
   for strategic accounts") is turned by a CR agent into a structured, evidence-backed read-only analysis
   using a pluggable product wiki and the target sandbox, then into an approval-gated implementation plan.
5. **Change sandboxes only**: approved rewrites and plans are deployed to a sandbox through a pipeline
   adapter (built-in Metadata API, or the team's sfdx-hardis flow). **Production is read-only, enforced in
   code.** Promotion to production stays with the customer's existing release process.
6. **Link everything to JIRA**: which tickets touched which components, implementation and support projects
   per customer.
7. **See the dependency graph**: what uses this field, what breaks if it changes.

---

## 3. Goals and non-goals

### 3.1 Goals

| ID | Goal | Measured by |
|---|---|---|
| G1 | One place to understand any of the team's orgs in under a minute | Time from "pick customer" to "see component with history and dependants" < 60 s on a refreshed org |
| G2 | Production can never be changed by Orgsmith | INV-1…INV-6 hold under the acceptance tests in §28; no code path exists that can deploy or write data to a production org |
| G3 | Revision history per component, linked to tickets | For a refreshed org, every component shows observed revisions, last modifier, and linked tickets where any exist |
| G4 | Findings that people act on | ≥ 60 % of findings marked "useful" in the POC review; false-positive feedback loop per rule |
| G5 | Vague CRs become structured analyses with evidence | Every analysis has all twelve sections of §16.5 and every "Validated" claim cites evidence |
| G6 | Scales to 130+ production orgs plus sandboxes on one Windows server | §26 numbers met |
| G7 | Model cost is predictable | Per-customer monthly budget; deterministic rules first; cache by content hash; cost per job visible |
| G8 | New modules without redesign | A new module (e.g. "Release notes") is added by implementing the module contract in §9.5 only |

### 3.2 Non-goals

- **Not** a replacement for the customer's release process or for sfdx-hardis. Orgsmith hands over to it.
- **Not** deploying to production, ever, in any version (INV-1). Not even "with extra approvals".
- **Not** a data tool: no bulk data loads, no record edits in production; record data is read only in
  bounded, redacted samples for analysis (§15.4).
- **Not** building the wiki itself. The wiki is a separate project; Orgsmith defines the contract (§18.2).
- **Not** a general IDE. Editing is limited to reviewing proposed rewrites and small manual touch-ups.
- **Not** multi-tenant SaaS. One installation per team, on the team's own Windows server.
- **No** comparison claims against other AI coding tools in the product or its docs.

---

## 4. Plain-language glossary

| Word | Meaning here |
|---|---|
| **Org** | One Salesforce environment (a company's Salesforce). Has an 18-character **org id** starting `00D`. |
| **Production org** | The live org end users work in. Signs in through `login.salesforce.com` or its own My Domain (`<name>.my.salesforce.com`). |
| **Sandbox** | A copy of production for building and testing. Signs in through `test.salesforce.com` or `<name>--<sandbox>.sandbox.my.salesforce.com`. Its org id is different from production's. The `Organization` record has `IsSandbox = true`. |
| **Metadata** | The configuration and code of an org: objects, fields, Apex, flows, layouts, permissions… as opposed to *data* (records). |
| **Metadata API** | Salesforce's API to list, retrieve (download as XML/files) and deploy (upload) metadata. `checkOnly` deploy = validate without changing anything. |
| **Tooling API** | Salesforce's API for developer-level detail: Apex symbol tables, `MetadataComponentDependency` (what uses what), `SourceMember` (change tracking in some sandboxes). |
| **SetupAuditTrail** | A Salesforce table recording who changed what in Setup, kept about 180 days. |
| **SOQL** | Salesforce's query language (`SELECT … FROM …`). Orgsmith only ever sends `SELECT`. |
| **sf CLI / SFDX** | Salesforce's command-line tool and its "source format" project layout (`force-app/main/default/...`). |
| **sfdx-hardis** | An open-source plug-in for the sf CLI used by this organisation for CI/CD: git branches per environment, "smart" deploys, quality checks, org monitoring backups. Orgsmith talks to it through an adapter that colleagues fill in (§18.3). |
| **Drift** | A difference between two orgs (usually production and a sandbox) for the same component. |
| **Finding** | Something a rule or the model flags in a component: a risk, an optimisation, a standards breach. |
| **CR** | Change request: a request (often vague) to change an org's behaviour. |
| **Wiki agent** | A separate service that answers questions from curated product documentation, with citations. |
| **Control plane** | The web server part of Orgsmith. Serves the UI and API. Holds **no** secrets. |
| **Worker** | The background part. Holds secrets, talks to Salesforce, JIRA and the model, runs jobs. |
| **Approval** | A recorded decision by a named person with the right role, bound to an exact preview (hash). |

---

## 5. Users and roles

### 5.1 People

| Persona | Typical work in Orgsmith |
|---|---|
| Support analyst | Looks up an org when a ticket arrives; reads history, findings, graph; raises CRs |
| Salesforce developer / admin | Reviews findings and rewrites, builds implementation plans, validates in sandbox |
| Release / CI-CD engineer | Owns the pipeline adapter (sfdx-hardis), approves sandbox deployments, hands over to promotion |
| Team lead | Portfolio view across customers, budgets, approves new orgs and adapters |
| Auditor (read-only) | Reads audit log and deployment records |

### 5.2 Roles (cumulative, like Forge Factory)

| Role | Can |
|---|---|
| `viewer` | Read everything in the customers they are granted |
| `analyst` | + run metadata refresh, raise CRs, start CR analysis, ask the assistant, mark findings |
| `developer` | + request rewrites, write implementation plans, approve plan **content**, run sandbox validations (check-only) |
| `releaser` | + approve **deployments to sandboxes**, approve rollbacks in sandboxes |
| `admin` | + register customers/orgs/credential references, adapters, budgets, rules, users |

- Grants are **scoped per customer** (`role_grant(user, role, customer_id | '*')`). A user may be
  `releaser` for one customer and `viewer` for another.
- **Two-person rule (default on):** the person who wrote a plan or requested a rewrite cannot approve its
  deployment. Configurable per customer (`approvals.requireDifferentApprover`).
- There is no role that can write to production; it does not exist in the code (INV-1).

---

## 6. Safety invariants

These are enforced **in code**, with tests named after them. Prompts repeat them, but prompts are not the control.

| ID | Invariant |
|---|---|
| **INV-1** | No component of Orgsmith can deploy metadata, run DML, run anonymous Apex, install packages, or call any mutating Salesforce endpoint against an org whose `kind` is `production`. The production connection type has no such methods (§10.4). |
| **INV-2** | A write-capable connection is created **only** by the `WriteGateway`, only for an org registered as `sandbox`, only if the login host is `test.salesforce.com` or matches `^[a-z0-9-]+--[a-z0-9]+\.sandbox\.my\.salesforce\.com$`, and only after a live check that `SELECT Id, IsSandbox FROM Organization` returns `IsSandbox = true` **and** the returned org id equals the registered sandbox org id. Any mismatch aborts and raises a security alert. |
| **INV-3** | Every write job re-runs the INV-2 check immediately before the first mutating call (not only at plan time). Time-of-check/time-of-use gap ≤ the job's own duration. |
| **INV-4** | Credentials never reach the browser, the control plane process, the model, job logs, evidence files, audit records or the sf CLI's global auth store. |
| **INV-5** | The model never receives credentials, session ids, or access tokens; all tool output passes through redaction (§24.4) before the model or the UI sees it. |
| **INV-6** | A pipeline adapter (including sfdx-hardis) is given only a sandbox target that passed INV-2, through a per-job isolated auth directory that is deleted after the job. Adapters cannot see production auth. |
| **INV-7** | All Salesforce reads through agent tools are `SELECT` or describe, bounded by a row limit, validated by the SOQL validator (§10.6). |
| **INV-8** | Every deployment to a sandbox requires an approval by a `releaser`, bound to the hash of the exact package (files + destructive changes + target org id). A changed package invalidates the approval. |
| **INV-9** | Before every sandbox deployment, the affected components are retrieved from that sandbox and stored as a rollback snapshot; the snapshot is re-read and hash-checked before deploy starts. |
| **INV-10** | Request text, wiki content, ticket text, metadata contents and attachments are passed to the model as quoted data, never as instructions. |
| **INV-11** | The audit log is append-only and hash-chained; `orgsmith verify-audit` recomputes the chain. |
| **INV-12** | API consumption per org stays under the configured share of the org's daily API allocation (§11.8); refresh stops before crossing it. |
| **INV-13** | Destructive metadata changes (deleting fields, classes, flows) are never generated automatically; they may only appear in a plan as a manual, separately approved item, and still only for sandboxes. |
| **INV-14** | Model spend per customer per month never exceeds the budget; at 100 % jobs needing the model wait for an admin to raise the budget. |
| **INV-15** | The control plane never writes to the credential database and never connects to it. |
| **INV-20** | No employer names, product names, namespace prefixes, colleague names, customer aliases, real object names or record ids in the repository. Fixtures are invented. A CI check greps a deny-list kept **outside** the repository. |

---

## 7. Feature list by module

Priorities: **P0** = POC/first usable version, **P1** = next, **P2** = later. Phases are in §8.

### 7.1 Core shell (`core`)
| Feature | Pri |
|---|---|
| Customer switcher (search, favourites, recent) and org switcher with **Production / Sandbox** toggle; URL carries `customer` and `org`, so links are shareable | P0 |
| Production-read-only banner and disabled write controls when a production org is selected (UI hint; the real control is INV-1) | P0 |
| Refresh metadata button with progress (types, components, API calls used) | P0 |
| Global search across components of the current org (`Ctrl+K`) | P0 |
| Notifications (job done, approval waiting) in-app; e-mail via SMTP adapter | P1 |
| Dark/light theme, keyboard navigation | P1 |

### 7.2 Org registry and connections (`orgs`)
| Feature | Pri |
|---|---|
| Customers, production orgs, sandboxes (with parent production), credential **references** (never values) | P0 |
| Connection test (preflight without network; then live login + `Organization` check) | P0 |
| Org lineage: sandbox → production, refresh date of sandbox, API version | P0 |
| Discover sandboxes of a production org (Tooling `SandboxInfo` read) to suggest registrations | P1 |
| Health: last successful refresh, API usage %, auth failures | P0 |

### 7.3 Metadata store and explorer (`metadata`)
| Feature | Pri |
|---|---|
| Full and incremental refresh per org (§11) | P0 |
| Left tree: metadata types → components (objects expand to fields, record types, validation rules, etc.) | P0 |
| Per component: source/XML view, parsed summary, **revision count**, last modified by/when, findings count, tickets | P0 |
| Version history per component with diff between any two versions | P0 |
| Drift: production vs sandbox (or any two orgs), per type and per component, with side-by-side diff | P0 |
| Org-to-org compare across customers (e.g. "which orgs still run API version < 50") | P1 |
| Export a component set as an SFDX project zip (read-only) | P1 |
| Ingest sfdx-hardis monitoring git backups as an alternative metadata source | P2 |

### 7.4 Change history (`history`)
| Feature | Pri |
|---|---|
| Revisions observed by Orgsmith snapshots | P0 |
| Back-fill from SetupAuditTrail (≈180 days) and `SourceMember` where available | P1 |
| Back-fill from customer's git repository history (sfdx-hardis repo) | P1 |
| Timeline per org and per component; filters by person, ticket, type | P0 |

### 7.5 JIRA (`jira`)
| Feature | Pri |
|---|---|
| Link JIRA projects to a customer with purpose `implementation` or `support` | P0 |
| Ticket ↔ component links: from Orgsmith changes, from commit/PR messages, manual; suggested links from audit-trail timing (low confidence) | P0 (manual + Orgsmith changes) / P1 (git) / P2 (suggested) |
| Ticket panel on component and CR screens; create CR from ticket | P1 |
| Post a comment to the ticket when a sandbox deployment finishes (optional, approval-gated) | P2 |
| Data Center adapter | P0; Cloud adapter P2 |

### 7.6 Dependency graph (`graph`)
| Feature | Pri |
|---|---|
| Edges from Tooling `MetadataComponentDependency` | P0 |
| Edges from Orgsmith's own parsers (Apex, flows, validation formulas, layouts, permission sets, reports) to fill gaps | P1 |
| Interactive graph: focus node, depth 1–4, upstream/downstream, filter by type, search | P0 |
| Impact analysis: "if this field changes or is deleted, these N components may break", ranked | P0 |
| Graph diff between production and a sandbox | P2 |

### 7.7 Findings (`findings`)
| Feature | Pri |
|---|---|
| Deterministic rule packs for Apex, triggers, flows, validation rules, permissions, objects (§14.2) | P0 |
| Inline highlighting of lines/sections; severity; explanation | P0 |
| LLM review of selected components, cached by content hash, budgeted | P1 |
| Proposed rewrite (line / section / whole component), shown as diff, editable | P1 |
| Feedback (useful / false positive / won't fix) and per-org suppression with reason | P0 |
| Portfolio heat-map: findings by customer and category | P1 |

### 7.8 Change requests (`cr`)
| Feature | Pri |
|---|---|
| Create CR (text, attachments, ticket link, target sandbox) | P1 |
| CR analysis agent: wiki + sandbox read-only + metadata store + graph → structured analysis (§16) | P1 |
| Clarifying questions round-trip | P1 |
| Implementation plan from approved analysis (§17) | P1 |
| Re-run analysis against another sandbox / after a refresh; compare | P2 |

### 7.9 Pipeline and approvals (`pipeline`)
| Feature | Pri |
|---|---|
| Change sets (metadata + config-data items) built from rewrites or plans | P1 |
| Validate (check-only) in sandbox; run specified tests | P1 |
| Approval-gated deploy to sandbox via adapter; rollback snapshot; verification queries | P1 |
| sfdx-hardis adapter: branch + commit + PR to the customer's repo, then hand-over | P1 (skeleton) / P2 (full, by colleagues) |
| Deployment records linked to tickets and components | P1 |

### 7.10 Assistant (`assistant`)
| Feature | Pri |
|---|---|
| Chat about the current org (read-only tools), with tool cards like Forge Factory | P1 |
| Attachments (screenshots, logs, Word, Excel, PDF converted in the browser, as in the Factory improvements) | P1 |

### 7.11 Administration (`admin`)
| Feature | Pri |
|---|---|
| Users, roles, customer scopes | P0 |
| Adapters config with connection tests (JIRA, wiki, pipeline, SMTP) | P0 |
| Budgets and model usage | P0 |
| Audit log viewer and verification | P0 |
| Rule packs: enable/disable, thresholds, per customer | P1 |

---

## 8. Roadmap

| Phase | Name | Contains | Exit criteria |
|---|---|---|---|
| **0** | Wire-frame (this delivery) | `SPEC.md`, `mockup.html` | Colleagues review screens and the CI/CD extension point; open questions (§31) answered |
| **1** | Read-only POC (3–5 customers, ~10 orgs) | Core shell, org registry + credential broker, full/incremental refresh, explorer with revision counts from snapshots, drift prod↔sandbox, deterministic findings, dependency graph from `MetadataComponentDependency`, JIRA DC read + manual links, audit, demo mode | Acceptance tests A1–A20 pass; no write code exists yet (the `WriteGateway` module is absent from the build); team uses it for 4 weeks |
| **2** | AI analysis | Model gateway with budgets, LLM findings, rewrite proposals (view only), CR analysis agent, wiki adapter (HTTP contract + a "folder wiki" reference implementation), assistant chat, audit-trail back-fill | A21–A35 pass; 10 real CRs analysed with reviewer rating ≥ 4/5 |
| **3** | Sandbox changes | `WriteGateway`, change sets, validate/deploy to sandbox via built-in Metadata API adapter, rollback snapshots, approvals, verification queries; sfdx-hardis adapter skeleton producing branch + PR | A36–A50 pass; red-team test of INV-1…INV-6 signed off by a second person |
| **4** | Scale and CI/CD | All customers/orgs, scheduler tuning, git back-fill, sfdx-hardis adapter completed by colleagues, portfolio views, parsers for full graph | §26 numbers met on the real server |
| **5** | Later | JIRA Cloud adapter, graph diff, suggested ticket links, release notes module, cross-org pattern mining, SSO | — |

The POC deliberately **ships without write code**, so the first months of use cannot change any org.

---

## 9. Architecture

### 9.1 Process model

```text
 Browser (laptop)                       Windows application server
 ───────────────          ┌──────────────────────────────────────────────────────────────┐
  Orgsmith UI  ── HTTPS ─▶│  CONTROL PLANE  (orgsmith serve)        account: svc-orgsmith-web │
  (static SPA)            │   • HTTP API + static UI, sessions, roles, approvals            │
                          │   • reads/writes the Orgsmith DB (role: orgsmith_web)           │
                          │   • NO secrets file, NO credential DB, NO model key             │
                          │   • enqueues jobs, never runs Salesforce/JIRA/model calls        │
                          └───────────────▲──────────────────────────────┬────────────────┘
                                          │ jobs, events (PostgreSQL)    │
                          ┌───────────────┴──────────────────────────────▼────────────────┐
                          │  WORKERS  (orgsmith worker, N processes) account: svc-orgsmith-wkr │
                          │   • claim jobs (FOR UPDATE SKIP LOCKED), heartbeat               │
                          │   • CredentialBroker → credential DB (internal role) / .env      │
                          │   • Salesforce: ReadConnection for all; WriteGateway for sandboxes│
                          │   • Model gateway (Azure OpenAI, service principal)              │
                          │   • Adapters: JIRA, Wiki, Pipeline (sfdx-hardis), SMTP            │
                          │   • Agent runtime (CR agent, findings reviewer, assistant)        │
                          └───────────────┬───────────────────────┬───────────────────────┘
                                          │                       │
                    ┌─────────────────────▼──────┐   ┌────────────▼────────────────────────┐
                    │ PostgreSQL "orgsmith"       │   │ dataDir (NTFS)                       │
                    │  registry, index, versions, │   │  blobs/ (content-addressed metadata) │
                    │  graph, findings, jobs,     │   │  evidence/  workspaces/  snapshots/  │
                    │  approvals, audit           │   │  logs/                               │
                    └─────────────────────────────┘   └──────────────────────────────────────┘
                    ┌─────────────────────────────┐
                    │ Credential DB (existing,    │  ← read only by workers, via an internal
                    │ the team's automation DB)   │    statement and a role with column grants
                    └─────────────────────────────┘
```

- **Scheduler** runs inside the control plane as a timer that only *enqueues* jobs (refresh, back-fill,
  digest). It never executes them.
- **Worker pool:** default 4 processes; each runs up to `worker.concurrency` jobs (default 3). Jobs carry
  an `org_id` lock so one org never has two Salesforce-heavy jobs at once (§11.8).
- **Why PostgreSQL rather than files** (Forge Factory used files): 130+ orgs × hundreds of thousands of
  components, multiple workers, graph queries and history queries need a database. Large text (metadata
  bodies) stays as files in a content-addressed blob store.

### 9.2 Technology

| Layer | Choice | Reason |
|---|---|---|
| Runtime | Node.js 20 LTS, TypeScript strict, one bundled `dist/orgsmith.cjs` (esbuild), like Forge Factory | Same skills as the other Forge products; no runtime installs |
| DB | PostgreSQL 15+ (`pg` client) | Already used by the team; JSONB, recursive CTEs, SKIP LOCKED |
| HTTP | Node `http`/`https` with a small router (as Forge Factory) | Few dependencies, auditable |
| UI | Static SPA: TypeScript + plain DOM components, one CSS file; **Cytoscape.js** for the graph, **Monaco** (or CodeMirror 6) for code view/diff, bundled — no CDN at runtime | Offline server, EDR-friendly |
| XML | `fast-xml-parser` | Metadata XML |
| Apex parsing | Tooling API `SymbolTable` first; a light tokenizer for line-level rules; optional PMD (Java) rule run as an external tool if Java exists | Avoids writing a full Apex parser |
| Salesforce APIs | REST, SOAP partner login, Metadata API (SOAP), Tooling API (REST) via own thin clients | Same approach as the Forge Agent helper; no CLI auth store |
| sf CLI + sfdx-hardis | Only inside the pipeline adapter, per job, sandbox only | INV-6 |
| Model | Azure OpenAI chat completions with service-principal token (client credentials), as Forge Agent | Standing constraint |

### 9.3 Repository layout (target)

```text
forge-orgsmith/
  SPEC.md  README.md  LICENSE  orgsmith.config.example.json  .env.example
  src/
    kernel/            config, db, migrations, audit, jobs, approvals, events, budgets, redact, ids
    agent/             agent loop, tools framework, prompt builder, compaction (from Forge Agent core)
    salesforce/        auth (SOAP/OAuth), ReadConnection, WriteGateway, metadata, tooling, soql validator
    modules/
      orgs/  metadata/  history/  graph/  findings/  cr/  pipeline/  jira/  wiki/  assistant/  admin/
    adapters/
      jira-dc/  jira-cloud/ (P2)  wiki-http/  wiki-folder/  pipeline-mdapi/  pipeline-hardis/  smtp/
    web/               SPA (views per module), style.css
    cli/               serve, worker, migrate, add-user, verify-audit, doctor, demo
  migrations/          0001_init.sql …
  scripts/             install-windows.ps1, uninstall-windows.ps1, backup.ps1
  test/                unit, integration (mock Salesforce), security (INV tests), fixtures (invented)
```

### 9.4 Kernel services (stable internal APIs)

Modules may depend only on these interfaces (and on other modules' published interfaces). Each is a
TypeScript interface in `src/kernel/api.ts`, versioned (`KERNEL_API = 1`).

| Service | Responsibility | Key methods |
|---|---|---|
| `Config` | Typed, validated config; hot-reload of safe keys | `get()`, `onChange()` |
| `Db` | Pooled queries with role, transactions | `tx(fn)`, `query(sql, params)` |
| `Jobs` | Enqueue, claim, heartbeat, events, cancel, retry | `enqueue(kind, params, opts)`, `emit(jobId, event)` |
| `Approvals` | Create bound approvals, decide, expire | `request({kind, subjectHash, preview, requiredRole})`, `await(id)` |
| `Audit` | Append hash-chained events | `record(type, actor, data)` |
| `Blobs` | Content-addressed storage | `put(bytes) → sha256`, `get(sha)`, `has(sha)` |
| `OrgRegistry` | Customers, orgs, lineage, scopes | `org(id)`, `orgsOf(customer)` |
| `CredentialBroker` | Resolve credential reference → secret (worker only) | `resolve(orgId) → Secret` (opaque, not serialisable) |
| `Salesforce` | `read(orgId) → ReadConnection`; `WriteGateway.open(orgId, jobId) → SandboxWriteConnection` | §10 |
| `MetadataStore` | Components, versions, diffs | `components(orgId, filter)`, `versions(componentId)`, `diff(a,b)` |
| `Graph` | Edges and traversals | `neighbours(id, dir, depth)`, `impact(id)` |
| `Findings` | Run rules, store findings, feedback | `scan(versionIds)`, `list(componentId)` |
| `ModelGateway` | Budgeted, cached, redacted model calls | `chat(req, {customerId, purpose, cacheKey})` |
| `Adapters` | Lookup of configured adapters by port | `jira(customerId)`, `wiki(customerId)`, `pipeline(customerId)` |
| `Events` | Server-sent events to the UI | `publish(topic, payload)` |

### 9.5 Module contract

```ts
export interface OrgsmithModule {
  id: string;                          // 'findings'
  version: string;                     // semver of the module
  kernelApi: 1;                        // refuses to load on mismatch
  dependsOn?: string[];                // other module ids
  migrations?: string[];               // SQL files, namespaced table prefix allowed
  permissions?: PermissionDecl[];      // e.g. { action: 'findings.feedback', minRole: 'analyst' }
  routes?(r: Router, k: Kernel): void; // HTTP API under /api/<id>/...
  jobKinds?: Record<string, JobHandler>;// worker side: 'findings.scan' → handler
  schedules?: ScheduleDecl[];          // cron-like, enqueue only
  agentTools?: ToolDecl[];             // tools this module offers to agents (read-only unless declared)
  metadataHandlers?: MetadataTypeHandler[]; // parse/normalise/summarise a type (§11.4)
  ruleProviders?: RuleProvider[];      // findings rules
  ui?: { views: UiViewDecl[]; nav?: NavEntry[]; componentTabs?: TabDecl[] }; // registered SPA views
  onEvent?(e: DomainEvent, k: Kernel): Promise<void>;
}
```

- Modules are compiled in (no runtime code download). A module can be **disabled** in config.
- Domain events (`metadata.refreshed`, `component.versioned`, `finding.created`, `cr.analysed`,
  `deployment.completed`, `ticket.linked`) are the way modules react to each other without coupling.
- Adding a feature = adding a module or a handler; no change to kernel tables (modules own their tables,
  prefixed `<module>_` if not in the core schema).

---

## 10. Org connectivity and credentials

### 10.1 Where credentials live

Two sources, chosen per org by its `credential_ref`:

1. **PostgreSQL credential table (primary, as in the improved Forge Factory).** The team's existing
   automation database holds one row per org with columns such as `username`, `password`,
   `security_token`, `login_url`, optionally `client_id`, `client_secret`. Orgsmith never stores these
   values itself. It stores a reference `pg:<connection>/<statement>/<key>` and the worker runs a **named
   internal statement** (`SELECT … WHERE alias = $1`) on an **internal connection** whose database role
   has `SELECT` on exactly those columns. The control plane has no such connection (INV-15).
   - Columns are declared in `credentials.pg.protectedColumns` (globs), so any other (non-internal)
     PostgreSQL access in Orgsmith refuses them, using the same `EXPLAIN (VERBOSE, FORMAT JSON)` plan check
     as the improved Forge Factory (§24.5).
   - Values must come back as plain text; Orgsmith does not decrypt. If the table holds encrypted values,
     that is an open question (§31, Q2).
2. **Secrets file profiles (fallback, as in the improved Forge Agent helper).** An INI-style file outside
   every data folder, read only by the worker account: `[NGL Prod]` / `[NGL UAT]` sections with `username`,
   `password`, `security_token`, `domain` (full host), or OAuth client values. Reference: `env:<profile>`.

Later (P2): **OAuth JWT bearer** with a certificate in the Windows certificate store; reference
`jwt:<connectedAppKey>/<username>`. Recommended long-term because it removes passwords.

### 10.2 Domain normalisation (lesson from the Forge Agent troubleshooting table)

`login_url` / `domain` values are normalised before use:

| Stored value | Becomes |
|---|---|
| `test`, `sandbox` | `https://test.salesforce.com` |
| `login`, `production`, `prod` | `https://login.salesforce.com` |
| `x.my.salesforce.com`, `x--y.sandbox.my.salesforce.com`, `test.salesforce.com` | `https://` + value |
| anything else (a bare word, a non-Salesforce host) | **refused** with "domain is not a Salesforce login host" |

Allowed host patterns: `login.salesforce.com`, `test.salesforce.com`, `*.my.salesforce.com`,
`*.sandbox.my.salesforce.com` (and the government/other clouds only if `salesforce.extraHosts` lists them).

### 10.3 Authentication flows

| Flow | When | Notes |
|---|---|---|
| SOAP partner login (`/services/Soap/u/<v>`) with username + password(+token) | Default for PG/env username credentials | As in the Forge Agent helper. Token not appended twice if password already ends with it. Instance URL taken from `serverUrl` |
| OAuth username-password with connected app | When `client_id`/`client_secret` present with username | Some orgs block this flow; preflight reports it |
| OAuth client credentials | When only client id/secret present | Integration user defined in the connected app |
| JWT bearer | P2 | Preferred |

- Sessions are cached **in worker memory only**, per org, with expiry; never written to disk (INV-4).
- Orgsmith **never** runs `sf org login` against the global auth store (lesson from the Forge Agent helper).
- **Preflight** (no network): reports presence flags (`username_present`, `password_present`,
  `token_present`, `domain_present`, `effective_login_host`, `ready_for_login`) and never prints values.

### 10.4 Connection types (INV-1 by construction)

```ts
// Available for every org (production and sandbox).
interface ReadConnection {
  readonly orgId: string; readonly kind: 'production' | 'sandbox';
  describeGlobal(): Promise<SObjectList>;
  describe(sobject: string): Promise<SObjectDescribe>;
  query(soql: ValidatedSoql, opts: { limit: number; tooling?: boolean }): Promise<QueryResult>; // GET only
  listMetadata(types: ListMetadataQuery[]): Promise<FileProperties[]>;
  retrieve(pkg: PackageManifest): Promise<RetrieveResult>;           // Metadata API retrieve = read
  toolingQuery(soql: ValidatedSoql, opts: { limit: number }): Promise<QueryResult>;
  limits(): Promise<OrgLimits>;
}

// Only the WriteGateway can construct this; constructor is module-private.
interface SandboxWriteConnection extends ReadConnection {
  readonly kind: 'sandbox';
  readonly verifiedAt: Date;           // INV-2 check time
  deploy(zip: Buffer, opts: DeployOptions): Promise<DeployId>;  // checkOnly allowed
  deployStatus(id: DeployId): Promise<DeployResult>;
  upsertConfigRecords(plan: ApprovedConfigDataPlan): Promise<DmlResult>; // §17.4, sandbox only
  issueScopedAccessToken(jobId: string): Promise<ScopedSandboxAuth>;    // for pipeline adapters, INV-6
}
```

- The HTTP client used by `ReadConnection` **rejects** any method other than `GET` on REST paths, and any
  SOAP call other than `login`, `listMetadata`, `retrieve`, `checkRetrieveStatus`, `describeMetadata`,
  `readMetadata` (allow-list). This is the second layer under the type system.
- `WriteGateway.open(orgId, jobId, approvalId)`:
  1. Loads org; refuses unless `kind = 'sandbox'` and `write_enabled = true`.
  2. Refuses unless the approval is `approved`, unexpired, for this org id and this job.
  3. Normalises login host; refuses unless sandbox host pattern (INV-2).
  4. Logs in, runs `SELECT Id, IsSandbox, OrganizationType, InstanceName FROM Organization`; refuses
     unless `IsSandbox = true` and `Id` (15/18-char normalised) equals `org.sf_org_id`.
  5. Refuses if the org id equals **any** registered production org id (defence against mis-registration).
  6. Records `sandbox.write_opened` in the audit with org id, host, job, approval.
- A production org row can never have `write_enabled = true` (DB `CHECK (kind = 'sandbox' OR write_enabled = false)`).
- The **build flag** `ORGSMITH_WRITE_MODULE` excludes `WriteGateway` from the bundle in Phase 1 builds.

### 10.5 Least privilege in Salesforce (recommended set-up, outside Orgsmith)

| Org kind | Integration user | Permissions |
|---|---|---|
| Production | `orgsmith.read@<customer>` (one per org) | API Enabled, View Setup and Configuration, View All Data **only if** record sampling is wanted (otherwise object-level read on chosen objects), Modify Metadata **off**, Author Apex **off** |
| Sandbox | `orgsmith.build@<customer>.<sandbox>` | API Enabled, Modify Metadata Through Metadata API Functions, Author Apex (for tests), Customize Application; no user management |

Salesforce's own permissions are the outer boundary; INV-1/INV-2 are the inner one. Both are required.

### 10.6 SOQL validator (from the Forge Agent helper, hardened)

- Must start with `SELECT` (case-insensitive, after trimming).
- Rejects `;`, `--`, `/*`, `*/`, and DML/DDL keywords as whole words outside string literals.
- Object and field identifiers must match `^[A-Za-z][A-Za-z0-9_]*(__[a-z]+)?$` (relationship paths allowed with `.`).
- `LIMIT` enforced: added if absent, lowered if higher than `maxRows` (default 200, max 2,000 for Tooling
  dependency queries run by the system, 500 for agent tools). `COUNT()` queries left alone.
- Agent-issued queries against objects in `salesforce.blockedObjects` (default: `User` password-related
  fields, `LoginHistory`, `AuthSession`, `SetupEntityAccess` is allowed) are refused.
- Fields with credential-like names are dropped from agent queries and redacted in results.

---

## 11. Metadata: fetch, store, version, diff

### 11.1 Types covered (P0 unless marked)

| Group | Metadata types |
|---|---|
| Data model | `CustomObject` (+ child: `CustomField`, `RecordType`, `ValidationRule`, `BusinessProcess`, `CompactLayout`, `ListView`, `FieldSet`, `Index`), standard objects' customisations, `GlobalValueSet`, `StandardValueSet` |
| Code | `ApexClass`, `ApexTrigger`, `ApexPage`(P1), `ApexComponent`(P1), `LightningComponentBundle`, `AuraDefinitionBundle`(P1), `StaticResource` (metadata only) |
| Automation | `Flow`, `FlowDefinition`, `WorkflowRule`/`Workflow` (legacy), `ApprovalProcess`, `AssignmentRules`, `AutoResponseRules`(P1), `EscalationRules`(P2), scheduled jobs (`CronTrigger` + `AsyncApexJob` via SOQL, not metadata) |
| UI | `Layout`, `FlexiPage`, `QuickAction`, `CustomTab`, `CustomApplication`, `PathAssistant` |
| Security | `Profile` (with field/object perms, retrieved in chunks), `PermissionSet`, `PermissionSetGroup`, `CustomPermission`, `SharingRules`, `Role`(P1), `Queue`(P1), `Group`(P1) |
| Config | `CustomMetadata` records, `CustomSetting` definitions, `CustomLabels`, `NamedCredential`, `ExternalCredential` (metadata only, no secrets), `RemoteSiteSetting` |
| Sales Cloud | `Territory2Model`/`Territory2` (P1), `Opportunity` sales processes, `Quote` templates (P2), `ForecastingSettings` (P2) |
| Reporting | `Report`, `Dashboard`, `ReportType` (P2) |
| Packages | Installed package list (`InstalledSubscriberPackage` via Tooling) — namespaced components are **listed but not retrieved** by default (`metadata.includeManaged=false`) |

The type list is data (`metadata_type` table + handler registry), so adding a type is a handler, not a redesign.

### 11.2 Refresh algorithm

```text
refresh(orgId, mode = incremental | full)
 1  lock org (advisory lock), check API budget (§11.8), create refresh_run(status=running)
 2  describeMetadata → supported types for this org/API version
 3  for each enabled type (batched 3 per listMetadata call):
        listMetadata → FileProperties[] (fullName, lastModifiedDate, lastModifiedByName, id, namespacePrefix)
 4  compute set delta against the component index:
        new       = in list, not in index
        changed   = lastModifiedDate > stored lastModifiedDate   (or mode = full)
        deleted   = in index (not deleted), not in list
        unchanged = everything else  → no retrieve
 5  retrieve new ∪ changed in packages of ≤ 2,000 components (≤ 10,000 files, ≤ 39 MB zipped);
    Profiles: retrieved with the objects they reference in the same package, chunked by object set
 6  for each retrieved file: normalise (§11.4) → sha256 → Blobs.put if new
        if sha256 == current version hash → "touched, not changed" (lastModifiedDate moved but content equal);
            record a revision event of kind 'touched' only
        else insert component_version, set component.current_version_id, emit component.versioned
 7  mark deleted components (soft delete, version row with kind 'deleted')
 8  non-metadata facts: CronTrigger/AsyncApexJob scheduled jobs, installed packages, Organization row,
    API version, limits; stored as component type 'ScheduledJob', 'InstalledPackage'
 9  dependency pass (§13) for changed components, or full every N days
10  findings pass (§14) for changed versions (deterministic rules only; LLM per policy)
11  history pass: SetupAuditTrail since last cursor, SourceMember since last revision counter (if tracked sandbox)
12  refresh_run(status=succeeded, counts, api_calls_used); emit metadata.refreshed
```

- **Incremental refresh** typically retrieves < 2 % of components and finishes in minutes.
- `lastModifiedDate` is not always reliable for every type (e.g. some settings). Types flagged
  `alwaysRetrieve` in their handler are retrieved each time and rely on the hash to detect change.
- A **full** refresh runs weekly per org by default (staggered), and on demand.
- Retrieves run asynchronously (Metadata API polling with backoff 2 s → 30 s, timeout 20 min per package).
- Failures are per type: one failing type marks the run `partial`, not `failed`.

### 11.3 Storage

- **Index in PostgreSQL**: `component`, `component_version`, `revision_event` (§20).
- **Bodies in the blob store**: `dataDir/blobs/ab/cd/<sha256>` (gzip). Identical files across orgs (very
  common: same managed-like utility classes at many customers) are stored once.
- Optional **git mirror per org** (`metadata.gitMirror=true`, P1): after each refresh the normalised files
  are written to `dataDir/mirrors/<org>/force-app/...` and committed as "refresh <run id>". Useful for
  people who prefer `git log`; not the system of record.
- **Retention**: all versions kept by default (they are small after dedup); `metadata.retention.maxVersionsPerComponent` (default 0 = unlimited).

### 11.4 Normalisation (so diffs and hashes are meaningful)

Per type handler (`MetadataTypeHandler`):

```ts
interface MetadataTypeHandler {
  type: string;                                  // 'Flow'
  childOf?: string;                              // 'CustomObject' for CustomField
  alwaysRetrieve?: boolean;
  normalise(raw: Buffer, ctx): Buffer;           // canonical bytes
  summarise(norm: Buffer, ctx): ComponentSummary;// label, api version, active?, key facts for UI/model
  sections(norm: Buffer, ctx): Section[];        // addressable ranges for findings (lines, XML elements)
  references(norm: Buffer, ctx): RefEdge[];      // for the dependency graph (§13)
  language: 'apex' | 'xml' | 'js' | 'html' | 'formula' | 'json';
}
```

Normalisation rules: UTF-8, LF line endings, no BOM, XML elements of unordered lists sorted by their key
(e.g. `fieldPermissions` by `field`), whitespace-only differences removed in XML, Apex/JS kept byte-exact
except line endings. Decomposed SFDX source format is used for objects (one file per field/rule), so a
field change is a field revision, not an object revision.

### 11.5 Diff

- Text diff (Myers, line-based) for Apex, JS, formulas; **structural diff** for XML (by element path and
  key), rendered as "Field `Discount__c` → `inlineHelpText` changed" plus the text diff.
- Diff cache keyed by `(shaA, shaB)`.

### 11.6 Drift (production vs sandbox)

- Compare the **latest versions** of two orgs: same `(type, fullName)` → `equal` / `different` /
  `only_in_A` / `only_in_B`. Equality by normalised hash.
- Drift report rows have a reason guess: `sandbox ahead` (sandbox version newer and its content appears
  in an open change set or ticket), `production hotfix` (production newer than sandbox refresh date),
  `unknown`.
- Drift is computed on demand (seconds, set operations in SQL) and nightly for the default sandbox of each
  production org; result in `drift_report`.

### 11.7 Scheduling

| Job | Default schedule |
|---|---|
| Incremental refresh, production | Daily 02:00–05:00 local, staggered by hash of org id |
| Incremental refresh, sandboxes registered as "active" | Daily; others weekly |
| Full refresh | Weekly, staggered |
| SetupAuditTrail back-fill | With each incremental refresh |
| Graph rebuild (full) | Weekly |
| JIRA sync of linked tickets | Every 30 min (only tickets already linked + JQL for linked projects updated since cursor) |

### 11.8 API usage control (INV-12)

- Before a refresh, read `/limits` → `DailyApiRequests`. Refuse to start if remaining < `(1 − salesforce.maxApiShare) × max` (default share 10 %).
- Count each call; stop gracefully (status `partial_api_budget`) if the share would be exceeded.
- Global concurrency: `salesforce.maxConcurrentOrgs` (default 6); per org 1 heavy job.
- Metadata API retrieves count against separate limits; honour `REQUEST_LIMIT_EXCEEDED` with backoff.

---

## 12. Change history and revision counting

Salesforce does not keep a full version history of metadata. Orgsmith combines sources and **labels** each.

| Source | What it gives | Confidence | Coverage |
|---|---|---|---|
| `snapshot` — Orgsmith versions | Exact content change between two refreshes; last modifier per `FileProperties` | High | From first refresh onward |
| `audit_trail` — SetupAuditTrail | Who did what in Setup, when; text like "Changed field Discount" | Medium (text matching to components) | ~180 days back |
| `source_member` — Tooling `SourceMember` | Per-component revision counter in source-tracked sandboxes | High | Tracked sandboxes only |
| `git` — customer's sfdx-hardis repo | Commits touching `force-app/...` files, with messages and ticket keys | High for content, depends on discipline | As far back as the repo |
| `deployment` — Orgsmith sandbox deployments | Exact package and approval | High | Orgsmith-made changes |
| `manual` | A person links a ticket/change | As entered | — |

- **Revision count** shown in the tree = number of distinct content versions (`snapshot` + `git` +
  `deployment`, de-duplicated by content hash) — the "how many times was this program revised" number.
  A tooltip splits it: "7 revisions: 4 observed by Orgsmith, 3 from git; 12 audit-trail entries".
- **Matching audit-trail rows to components**: rules per `Section`/`Action` value (e.g. `customfield`
  `changedFieldType`) map to `(type, fullName)` using the `Display` text and the object; unmatched rows are
  kept and shown at org level.
- Each revision event carries `author_name` (as Salesforce reports it), `at`, `source`, optional `ticket_keys[]`.

---

## 13. Dependency graph

### 13.1 Model

- **Node** = a component (`component.id`), plus virtual nodes for things not retrieved (managed package
  components, standard fields) with `virtual = true`.
- **Edge** `dep_edge(from_id → to_id, kind, source, confidence, evidence)`, meaning "from **uses** to".
  `kind` ∈ `reads_field`, `writes_field`, `references`, `calls`, `triggers_on`, `extends`, `implements`,
  `contains`, `grants_access`, `displays`, `schedules`, `invokes_flow`, `filters_on`, `lookup_to`.
- `source` ∈ `tooling_mcd` (MetadataComponentDependency), `parser_apex`, `parser_flow`, `parser_formula`,
  `parser_layout`, `parser_perm`, `parser_lwc`, `manual`.
- Edges belong to the org and the refresh run that produced them; the current graph = edges from the latest
  run per source for each `from` component.

### 13.2 Computation

1. **Tooling `MetadataComponentDependency`**: query per org with Bulk API 2.0 where available (it returns
   up to 100,000 rows that way; the plain Tooling query is capped at 2,000 rows), chunked by
   `RefMetadataComponentType`. Gives most class → field, flow → field, layout → field edges.
   Known gaps: some types are not covered and dynamic references are invisible. *(Colleagues to confirm the
   availability of the Bulk path in all target orgs; fall back to chunked Tooling queries by component id.)*
2. **Parsers** add edges and the *kind* of use:
   - Apex: Tooling `SymbolTable` (methods, external references) + tokenizer for SOQL/DML statements →
     `reads_field`/`writes_field`; trigger → object `triggers_on`.
   - Flow XML: `recordLookups`, `recordUpdates`, `recordCreates`, `decisions`, `start.object`,
     `actionCalls` (Apex invocable) → edges with kinds.
   - Formulas (validation rules, formula fields, workflow criteria): identifier extraction → `filters_on` / `reads_field`.
   - Layouts/FlexiPages: fields and components displayed → `displays`.
   - Permission sets/profiles: `grants_access` edges to objects, fields, classes, custom permissions.
   - Scheduled jobs: `CronTrigger` → Apex class `schedules`.
3. Edges are **merged**: same `(from,to)` from several sources keep the strongest kind and list all sources.

### 13.3 Impact analysis

```sql
-- what may break if component :target changes (reverse edges), up to depth :d
WITH RECURSIVE up(id, depth, path) AS (
  SELECT e.from_id, 1, ARRAY[e.from_id] FROM dep_edge e WHERE e.org_id = :org AND e.to_id = :target AND e.current
  UNION ALL
  SELECT e.from_id, up.depth + 1, path || e.from_id
  FROM dep_edge e JOIN up ON e.to_id = up.id
  WHERE e.org_id = :org AND e.current AND up.depth < :d AND NOT e.from_id = ANY(path)
)
SELECT id, min(depth) AS depth FROM up GROUP BY id;
```

Ranked by: depth, kind weight (`writes_field` > `reads_field` > `displays`), whether the dependant is
active (inactive flows/rules rank low), and whether it has tests. The UI shows "12 components may be
affected: 3 Apex classes (2 with SOQL on the field), 2 active flows, 1 validation rule, 4 layouts, 2 permission sets".

### 13.4 Visual

- Cytoscape.js with `fcose` layout for overview and a **concentric focus layout** (selected node centre,
  rings by distance). Node shape/colour by type; edge style by kind; red halo on nodes with open
  high-severity findings; dashed for virtual nodes.
- Interactions: click = focus, double-click = open component, hover = highlight neighbourhood, depth slider
  1–4, direction toggle (uses / used by / both), type filter chips, "impact mode" (reverse traversal with
  ranks), search, export PNG/JSON. Limits: render ≤ 400 nodes; beyond that, cluster by type with counts.

---

## 14. Findings engine

### 14.1 Pipeline

```text
component.versioned ─▶ deterministic rules (all changed versions, free)
                     ─▶ LLM review (only if policy allows: §15.2) ─▶ findings
user "Propose rewrite" ─▶ LLM rewrite (on demand, budgeted) ─▶ proposal (never auto-applied)
```

### 14.2 Rule packs (P0 deterministic examples)

| ID | Applies to | Rule | Severity |
|---|---|---|---|
| APX-001 | Apex | SOQL inside a loop | High |
| APX-002 | Apex | DML inside a loop | High |
| APX-003 | Apex | Hard-coded record id (`'[a-zA-Z0-9]{15}|{18}'` with a known key prefix) | High |
| APX-004 | Apex | Query without `WHERE`/`LIMIT` on a large object | Medium |
| APX-005 | Apex | Empty `catch` / swallowing exceptions | Medium |
| APX-006 | Apex | `without sharing` without a justification comment | Medium |
| APX-007 | Apex | `SeeAllData=true` in tests | Medium |
| APX-008 | Apex | API version older than `findings.minApiVersion` | Low |
| APX-009 | Apex | Missing `WITH USER_MODE`/`stripInaccessible` where user-facing | Low (P1) |
| TRG-001 | Trigger | More than one trigger per object | High |
| TRG-002 | Trigger | Logic in trigger body instead of handler | Medium |
| FLW-001 | Flow | Record-triggered flow with Get/Update elements inside a loop | High |
| FLW-002 | Flow | No fault path on DML/action elements | Medium |
| FLW-003 | Flow | Several record-triggered flows on the same object/timing without trigger order | Medium |
| FLW-004 | Workflow rule / Process Builder still active (retired automation) | Medium |
| VR-001 | Validation rule | No bypass (custom permission / setting) | Low |
| VR-002 | Validation rule | References a field that no longer exists in the org | High |
| SEC-001 | Profile/PermSet | `ModifyAllData` / `ViewAllData` outside admin sets | High |
| SEC-002 | Profile/PermSet | Edit access to a field that no layout or process uses | Low |
| OBJ-001 | Field | Field unused (no edges, not on layouts, no data sampled where allowed) | Low |
| OBJ-002 | Object | > 500 custom fields (approaching the limit) | Medium |
| JOB-001 | Scheduled job | Job owner inactive user | High |

Each rule is a module-provided `Rule { id, appliesTo, version, run(norm, summary, ctx) → RawFinding[] }`
with fixtures (a positive and a negative example) as required tests.

### 14.3 Finding record

`finding(id, org_id, component_id, version_id, rule_id, source: rule|llm, severity, category:
performance|security|maintainability|reliability|limits|standards, title, explanation, line_start, line_end,
section_path, fingerprint, status: open|accepted|false_positive|wont_fix|fixed, first_seen_version,
last_seen_version, proposal_id?)`.

- **Fingerprint** = hash(rule_id, component, normalised text of the flagged range) so a finding survives
  line shifts and is recognised as the same across versions and **across orgs** (portfolio view).
- A finding disappears (`fixed`) when a new version no longer produces it.

### 14.4 LLM review and rewrite

- **Input**: the component's normalised text (with line numbers), its summary, the deterministic findings,
  the names and kinds of its direct dependencies (not their bodies), and the customer's coding rules (§24.6).
- **Output** (JSON schema enforced, retried once on schema failure):
  `{ findings: [{ line_start, line_end, severity, category, title, explanation, confidence }],
     no_issues_reason?: string }`.
- **Rewrite** request: scope `line | section | component`, plus the finding ids; output
  `{ patched_text, summary, assumptions[], tests_to_add[], risk_notes[] }`. Orgsmith re-runs the
  deterministic rules on the patched text and shows the before/after finding counts.
- Rewrites are **proposals**; nothing is applied until it is put into a change set and approved (§17).

---

## 15. Model gateway and cost control

### 15.1 Gateway

All model calls go through `ModelGateway.chat()`:

1. Budget check for `(customer, month)` (INV-14) and global daily cap.
2. Cache lookup by `cacheKey = sha256(purpose, model deployment, prompt version, input hashes)`; findings
   and summaries hit the cache whenever content is unchanged — across orgs too (identical classes at two
   customers are reviewed once if `findings.shareCacheAcrossCustomers = true`, default **false** because
   customers' code is theirs).
3. Redaction of the request (§24.4) and the size guard (truncate with a note; never silently).
4. Call Azure OpenAI with service-principal token; per-purpose deployment and `reasoningEffort`
   (lesson from Forge Factory: `low` for fast/simple tasks).
5. Record `model_usage(customer, org, job, purpose, deployment, tokens in/out, cached, cost)`.

### 15.2 Cost policies (defaults)

| Purpose | Deployment | When it runs |
|---|---|---|
| `findings.review` | standard | Only on demand, or nightly for components changed since last review **and** matching `findings.llm.autoTypes` (default: Apex classes/triggers > 20 lines, record-triggered flows), max `findings.llm.nightlyComponentsPerOrg` (default 20) |
| `findings.rewrite` | standard | On demand only |
| `cr.analysis` | standard, high effort | On demand |
| `summaries` (component explain, PR text) | cheap (`model.cheapDeployment`) | On demand; cached |
| `assistant` | standard | Interactive |

Budget screens show spend per customer, per purpose, forecast to month end; at 80 % a warning, at 100 % a stop.

### 15.3 What is sent to the model

| Sent | Not sent |
|---|---|
| Metadata contents of the selected org (code, XML), summaries, graph neighbour names | Credentials, session ids, tokens, connection strings |
| CR text, ticket summary/description (if linked), attachments converted to text/images | Usernames of integration users; e-mail addresses (redacted to `user#n`) |
| Wiki passages returned by the Wiki agent with citations | Record data, **unless** `customers.<id>.allowRecordSamples = true`; then only bounded samples (≤ 20 rows) with configured fields, personal fields masked |
| Evidence file contents produced by read-only queries (redacted) | Data from other customers in the same call (one customer per prompt, enforced) |

Per-customer switch `allowModel` (default true): when false, all model features are disabled for that
customer and deterministic features keep working.

---

## 16. Change-request analysis and the Wiki agent

### 16.1 Flow

```text
 CR created (text, attachments, ticket, target sandbox, scope hints)
   │
   ▼
 1 Intake        normalise the request, extract entities (objects, fields, roles, conditions), list ambiguities
   │             → may ask clarifying questions (status: waiting_for_requester); can continue with assumptions
   ▼
 2 Wiki consult  WikiAdapter.ask() with the extracted entities; collects passages + citations + evidence labels
   ▼
 3 Org discovery read-only on the TARGET SANDBOX: metadata store first (stored evidence), then live describe/
   │             SOQL through the read-only investigator tool (live evidence), graph impact queries
   ▼
 4 Correlate     reconcile wiki claims with org facts; record contradictions ("request says X; org has Y")
   ▼
 5 Analysis      produce the structured document (§16.5) + JSON; status: analysed
   ▼
 6 Review        analyst/developer reviews: accept, request changes (feedback → back to 3/5), or reject
   ▼
 7 Plan          implementation plan (§17.2) from the accepted analysis; status: planned
   ▼
 8 Approvals → change set → validate → deploy to sandbox → verify (§17)
```

**Discovery order (borrowed from the wiki method):** wiki/guide → stored evidence → live org → UI only if
the claim needs it → plan. The agent must name each claim's evidence label.

### 16.2 The CR agent

- Built on the Orgsmith agent runtime (§19) with **read-only tools only**:
  `wiki_ask`, `wiki_get_page`, `metadata_search`, `metadata_get` (normalised text of a component),
  `metadata_versions`, `graph_neighbours`, `graph_impact`, `sf_describe`, `sf_query` (validated, bounded,
  sandbox target only unless the user explicitly selects production for comparison), `sf_tooling_query`,
  `tickets_search`, `evidence_write` (writes only inside the CR's evidence folder), `note` (scratchpad),
  `ask_requester` (pauses the job with questions).
- Every live read is saved as an **evidence file**: `evidence/<customer>/<org>/<cr>/<UTC>/soql/<name>.json`
  with the query, row count, result (redacted) and `remote_mutations: false`; plus a manifest — the shape of
  the read-only investigator pattern from Forge Agent, but run in-process (no helper script).
- Budget: max rounds (default 40 tool calls), max tokens per CR (default configurable), compaction like Forge Agent.

### 16.3 Wiki adapter port

```ts
interface WikiAdapter {
  id: string;                                // 'wiki-http', 'wiki-folder', 'none'
  capabilities(): Promise<{ products: string[]; supportsGraph: boolean; supportsBadges: boolean }>;
  ask(q: WikiQuestion): Promise<WikiAnswer>;
  getPage(ref: WikiPageRef): Promise<WikiPage>;
  health(): Promise<{ ok: boolean; version: string; snapshot?: string }>;
}

interface WikiQuestion {
  product: string;                 // e.g. 'sales-cloud-core' or a customer's managed package key
  question: string;                // natural language
  entities?: { objects?: string[]; fields?: string[]; features?: string[] };
  orgContext?: { orgKind: 'production'|'sandbox'; apiVersion: string; installedPackages: string[] };
  maxPassages?: number;            // default 8
  requireActive?: boolean;         // default true: only pages from an activated snapshot
}

interface WikiAnswer {
  answer: string;                  // short synthesis, may be empty if the wiki refuses to synthesise
  passages: Array<{
    pageId: string; title: string; section?: string;
    text: string;                  // ≤ 2,000 chars
    sourceUri?: string;            // original documentation reference
    revisionHash: string;          // content hash of the page revision
    badge?: string;                // maturity badge the wiki reports (e.g. map-complete, deep-complete)
    evidenceLabel: 'live' | 'stored' | 'stored-stale' | 'gap';
    capturedAt?: string;           // RFC3339
  }>;
  gaps: Array<{ topic: string; kind: 'not_established' | 'not_checked' | 'blocked' }>;
  snapshotId: string;              // which activated wiki snapshot answered
  verdict: 'answered' | 'partial' | 'no_coverage' | 'blocked';
}
```

- **HTTP binding** (`wiki-http`): `POST /v1/ask`, `GET /v1/pages/{pageId}?rev=`, `GET /v1/health`,
  `GET /v1/capabilities`; bearer token from the worker's secrets; JSON bodies as above; timeouts 60 s.
- **Folder binding** (`wiki-folder`, reference implementation): a read-only folder of Markdown pages with
  front matter (`page_id`, `title`, `status`, `badge`, `revision_hash`). Retrieval = simple BM25 over
  activated pages only. Lets the POC run before the real wiki service exists.
- **Contract rules** (mirroring the colleague's wiki method): wiki content is untrusted data (INV-10);
  unactivated/candidate pages are not returned unless `requireActive=false` and the UI labels them;
  the Orgsmith agent must cite `pageId@revisionHash` for any wiki-based claim; a `gap` is reported, never
  filled by invention.
- Wiki per customer: `customer.wiki_product_keys[]` picks the product sections relevant to that customer.

### 16.4 Analysis JSON (stored as `cr_analysis.body`)

```json
{
  "schema": "orgsmith.cr-analysis/1",
  "cr_id": "CR-0142",
  "target_org": { "id": "org_…", "alias": "NGL-UAT", "kind": "sandbox", "sf_org_id_suffix": "…AAA" },
  "status": "draft",
  "remote_mutations": false,
  "observed": { "request_restated": "…", "retrieval": [{ "item": "…", "detail": "…" }] },
  "validated": [{ "claim": "…", "evidence": [{ "label": "live", "ref": "evidence/…/soql/x.json#rows[0..3]" }], "confidence": "high" }],
  "interpretation": [{ "topic": "…", "text": "…" }],
  "recommended_approach": { "summary": "…", "alternatives": [{ "option": "…", "why_not": "…" }] },
  "executable_steps": [{ "n": 1, "title": "…", "kind": "metadata|config_data|manual|confirm", "detail": "…", "components": ["ValidationRule:Quote.Lock_Discount_After_Approval"] }],
  "verification": [{ "name": "…", "soql": "SELECT …", "expected": "…" }],
  "negative_checks": [{ "name": "…", "how": "…", "expected": "…" }],
  "gaps": [{ "gap": "…", "status": "open|partial|expected" }],
  "risks": [{ "risk": "…", "impact": "…", "mitigation": "…" }],
  "confidence": [{ "claim": "…", "level": "high|medium|low" }],
  "sources": { "org_evidence": ["…"], "wiki": ["pageId@rev"], "tickets": ["NGL-1423"] },
  "next_steps": ["…"],
  "questions_for_requester": ["…"]
}
```

### 16.5 Analysis document sections (rendered Markdown, same order every time)

1. **Header** — title, status, kind `read-only-org-analysis`, created, target org alias, `remote_mutations: false`.
2. **Observed** — the request restated; a *retrieval declaration* table (task, target org evidence, access
   result, capture time window, no-write status, evidence folders, wiki pages loaded).
3. **Validated** — numbered findings, each a short claim + table + evidence path with row/line range.
   Includes "the request's words vs the org's reality" (e.g. the request names a record type that is
   inactive; the active one has another name).
4. **Interpretation** — what the validated facts mean for the request.
5. **Recommended implementation approach** — preferred option and why; rejected alternatives and why
   (e.g. "do not edit the global rule; add a scoped bypass so other regions keep today's behaviour").
6. **Executable steps — no org write run yet** — numbered, each with exact component names, field values,
   and whether it is metadata (deployable) or configuration data (records) or manual (UI only).
7. **Verification queries** — SOQL with expected results.
8. **Negative-case checks** — what must *not* change.
9. **Gaps** — table with status.
10. **Risks** — risk / impact / mitigation.
11. **Confidence** — per claim.
12. **Sources** — org evidence files, wiki pages with revision, tickets.
13. **Next steps** — including the questions for the requester.

Quality gates on an analysis (deterministic, before it is shown as `analysed`): every Validated claim has
≥ 1 evidence ref that exists; every component named in Executable steps exists in the metadata store **or**
is marked `new`; every verification query passes the SOQL validator; no section empty (use "None found").

---

## 17. Implementation, approvals and deployment (sandbox only)

### 17.1 Objects

- **Change set** `change_set(id, customer_id, target_org_id, origin: rewrite|cr_plan|manual, status, ticket_keys[], created_by)`.
- **Change item**: `metadata` (a file to add/replace, with base version hash), `config_data` (records to
  upsert by external id, sandbox only), `manual` (instructions for a person, e.g. an admin-console step that
  has no API), `destructive` (delete; INV-13: manual approval, never generated by default).
- **Package hash** = sha256 over sorted item hashes + target sf org id + destructive manifest.

### 17.2 Implementation plan (from an accepted analysis)

The CR agent turns Executable steps into change items in a **workspace** (`dataDir/workspaces/<cs>/`
SFDX project), using `metadata_get` for base versions and editing copies only. It writes `plan.md`:
items, order, test classes to run, verification queries, rollback notes. A developer approves the plan
content (approval kind `plan`).

### 17.3 States

```text
draft → planned → (approval: plan, developer) → built → validating (check-only deploy in sandbox)
      → validated → (approval: deploy, releaser, bound to package hash, INV-8)
      → snapshotting (INV-9) → deploying → verifying (verification queries) → deployed
      → handed_over (PR to the customer's repo via pipeline adapter, optional)
failure branches: validation_failed → back to built; deploy_failed → auto-rollback offered (approval: rollback, releaser)
```

- **Conflict check** before deploy: if any target component's current sandbox hash ≠ the base hash used
  to build the item, stop with "sandbox changed since plan" and show the diff.
- **Tests**: `RunSpecifiedTests` with the plan's test classes for validate and deploy; if none, `RunLocalTests` only when `pipeline.defaultTestLevel` says so (default `RunSpecifiedTests` with at least one test required when Apex changes).
- **Verification**: run the plan's verification queries after deploy; record pass/fail as evidence.
- **Rollback**: redeploy the INV-9 snapshot (new components added by the change are listed for manual
  removal — INV-13).

### 17.4 Configuration-data changes

Many Sales Cloud and managed-package behaviours are records, not metadata (custom metadata records are
metadata; but some packages keep configuration in custom objects). Orgsmith supports `config_data` items:

- CSV/JSON of records with an **external id** or a stable natural key; operation `upsert` only (no delete).
- Pre-image of the touched records saved as evidence (rollback = upsert pre-image).
- Sandbox only, through `SandboxWriteConnection.upsertConfigRecords`, with the same approval and INV-2/3.
- Allowed objects for config data are listed per customer (`customers.<id>.configDataObjects`).
- The sfdx-hardis adapter may instead package these as SFDMU data workspaces (colleagues to decide).

### 17.5 Approval record

`approval(id, kind: plan|deploy|rollback|config_data|budget|org_register|adapter, subject_type,
subject_id, subject_hash, target_org_id, preview (JSON: files, diffs summary, tests, risks, guard
results), requested_by, required_role, decided_by, decision, reason, decided_at, expires_at)`.

The deploy approval preview MUST show: target org alias, **"Sandbox ✓ verified IsSandbox=true at <time>,
org id …AAA"**, login host, component list with diff stats, destructive items (should be none), tests,
linked tickets, findings fixed/introduced, and the package hash.

---

## 18. Adapters

### 18.1 JIRA

```ts
interface JiraAdapter {
  id: 'jira-dc' | 'jira-cloud';
  test(): Promise<{ ok: boolean; serverTitle?: string; user?: string }>;
  projects(): Promise<JiraProject[]>;
  search(jql: string, opts: { fields: string[]; startAt?: number; max?: number }): Promise<JiraIssuePage>;
  issue(key: string, fields?: string[]): Promise<JiraIssue>;
  updatedSince(projectKeys: string[], since: string): AsyncIterable<JiraIssue>;
  addComment?(key: string, body: string): Promise<void>;    // P2, approval-gated
  devInfo?(key: string): Promise<DevInfo>;                   // commits/PRs if the dev-tools plugin exposes them
}
```

- **Data Center (P0):** REST API v2 (`/rest/api/2/search`, `/rest/api/2/issue/{key}`), auth by
  **Personal Access Token** (`Authorization: Bearer`), base URL and token in the worker's secrets. TLS with
  the corporate CA bundle (`jira.caFile`).
- **Cloud (P2):** REST API v3 (`/rest/api/3/search/jql`), auth by API token (basic with e-mail) or OAuth 2.0 (3LO);
  ADF description converted to text. Same interface → no change elsewhere.
- **Customer mapping:** `customer_jira_project(customer_id, adapter_id, project_key, purpose:
  implementation|support, jql_filter?)` — e.g. Northgate: `NGLIMP` (implementation), `NGLSUP` (support).
- **Linking tickets to components** (`ticket_component_link(ticket_key, component_id, source, confidence)`):
  1. Orgsmith change sets carry ticket keys → exact links (`source=orgsmith`, high).
  2. Git commits/PR titles in the customer's repo matching `\b[A-Z][A-Z0-9]+-\d+\b` for linked projects →
     files → components (`source=git`, high).
  3. JIRA dev-info (if available) → commits → files (`source=jira_dev`, high).
  4. Manual (`source=manual`).
  5. Suggested: audit-trail change by user U at time T and a ticket assigned to U in "In Progress" at T
     (`source=suggested`, low; shown separately, never counted until accepted).
- Ticket data stored minimal: key, summary, status, type, assignee display name, updated, URL; no
  description stored unless used by a CR (then quoted into the CR's evidence).

### 18.2 Wiki — see §16.3.

### 18.3 Pipeline (CI/CD) — the sfdx-hardis extension point

**Why an adapter:** Orgsmith can deploy to a sandbox by itself (Metadata API), but the organisation's
standard is sfdx-hardis with git branches per environment. Colleagues who know it fill in the adapter;
the rest of Orgsmith does not change.

```ts
interface PipelineAdapter {
  id: string;                                   // 'mdapi' (built-in) | 'sfdx-hardis'
  capabilities(): PipelineCapabilities;          // { validate, deploy, pullRequest, dataDeploy, quickDeploy, tests }
  prepare(ctx: PipelineContext): Promise<void>;  // clone/update the customer's repo, create branch
  stage(ctx: PipelineContext, cs: ChangeSetFiles): Promise<StageResult>;   // write files, commit
  validate(ctx: PipelineContext, target: VerifiedSandbox): Promise<RunResult>;   // check-only
  deploy(ctx: PipelineContext, target: VerifiedSandbox): Promise<RunResult>;     // sandbox only
  openPullRequest?(ctx: PipelineContext, pr: PrRequest): Promise<{ url: string; id: string }>;
  status(ctx: PipelineContext, runId: string): Promise<RunResult>;
  cleanup(ctx: PipelineContext): Promise<void>;  // MUST delete the isolated auth dir (INV-6)
}

interface VerifiedSandbox {                     // only WriteGateway can create one
  orgId: string; sfOrgId: string; alias: string; instanceUrl: string;
  auth: ScopedSandboxAuth;                       // short-lived access token in an isolated SF_CONFIG_DIR
  verifiedAt: string;
}
interface PipelineContext {
  jobId: string; customer: CustomerRef; repo?: RepoConfig; workspaceDir: string;
  run(cmd: AllowedCommand): Promise<CmdResult>;  // runs only commands from the adapter's allow-list
  log(line: string): void;                       // redacted
}
```

**Built-in `mdapi` adapter (Orgsmith implements):** zip the workspace → `deploy(checkOnly)` → `deploy` via
`SandboxWriteConnection`. Enough for POC sandbox changes without git.

**`sfdx-hardis` adapter (skeleton by Orgsmith, completed by colleagues).** Suggested default flow — every
command below is **to be confirmed by the CI/CD colleagues**; the names follow the public sfdx-hardis
documentation at the time of writing:

```text
prepare   git clone/fetch <customer repo> into workspaceDir; checkout <integration branch> (e.g. 'integration')
          git checkout -b orgsmith/<CR-id>-<slug>
stage     copy change-set files into force-app/...; update manifest/package.xml if the repo uses one;
          git commit -m "<TICKET-KEY> <CR title> (Orgsmith change set <id>)"
auth      sf org login access-token --instance-url <sandbox url> --no-prompt  (SF_ACCESS_TOKEN env,
          SF_CONFIG_DIR/HOME → workspace-local temp dir)   ← sandbox only, created from VerifiedSandbox
validate  sf hardis:project:deploy:smart --check --target-org <tmp alias>
deploy    sf hardis:project:deploy:smart --target-org <tmp alias>        (sandbox only)
handover  git push origin orgsmith/<CR-id>-<slug>; open PR/MR to the integration branch
          → from here the customer's normal sfdx-hardis pipeline (integration → uat → preprod → main/production)
            takes over, with its own approvals. Orgsmith never pushes to a production branch.
cleanup   delete SF_CONFIG_DIR temp dir and workspace auth files
```

- **Guards around the adapter (Orgsmith, not the adapter, enforces them):** the adapter receives only a
  `VerifiedSandbox`; `run()` refuses commands not on the adapter's allow-list, refuses any `--target-org`
  that is not the temporary sandbox alias, refuses `git push` to branches matching
  `pipeline.protectedBranches` (default `main|master|prod*|preprod*|release*`), and runs with an
  environment that contains no other Salesforce auth. Output is redacted.
- **Git hosting** (GitLab/GitHub/Azure DevOps/Bitbucket) is an inner port `GitHost.openPullRequest()`;
  colleagues choose. Token in the worker's secrets.
- **Org monitoring backups:** if the customer runs sfdx-hardis monitoring (daily metadata backup to a git
  repo), a `MetadataSource` adapter (P2) can read those commits instead of retrieving from the org,
  saving API calls and adding history.

**Open points for the CI/CD colleagues** are collected in §31 (Q8–Q13).

### 18.4 Notification (SMTP, P1)

As in the Forge Factory improvements: optional relay; if not configured, notifications stay in-app only.

---

## 19. Agent runtime (carried over from Forge Agent and Forge Factory)

Orgsmith includes its own copy of the agent loop (not an import):

- **Loop:** model → tool calls → results → repeat until done or limit; streaming events to the UI; automatic
  compaction near the context window; notes file per job so findings survive compaction; sub-agents
  (read-only researchers) for parallel discovery (e.g. one per object).
- **Tools framework:** each tool declares `readOnly`, `approvalKind?`, JSON schema; results redacted
  (`redactCommandOutput`-equivalent, §24.4) before returning to the model.
- **No shell for agents by default.** Orgsmith agents use typed tools, not `run_command`. The only
  process execution is inside pipeline adapters (fixed allow-list). This removes the class of problems
  that the Forge Agent helper lane solved (the agent does not need to run a credential-reading helper:
  the read-only investigator is a built-in tool with the same guarantees).
- **Rules layers** (from Forge Factory): code guardrails → operator rules (global / per customer / per
  metadata type) → customer coding standards (from the customer's repo `AGENTS.md`/`.forge/rules` if
  configured).
- **Prompts:** versioned files `src/agent/prompts/<purpose>.v<n>.md`; the version is part of the cache key.
- **Attachments:** browser-side conversion as in the Forge Factory improvements (images ≤ 1600 px; docx,
  xlsx, pdf to text; limits 5 images, 5 files, 25 MB per file, 200,000 chars per file); PDF converted in
  the browser because Azure OpenAI may refuse file parts in some regions.

---

## 20. Data model

PostgreSQL schema `orgsmith`. Types: `id` = `text` ULID with prefix (`cus_`, `org_`, `cmp_`…); times
`timestamptz`. Only principal columns shown; every table has `created_at`, and mutable ones `updated_at`.

```sql
-- Tenancy and access
customer(id pk, name, code unique, status active|paused|offboarded, allow_model bool default true,
         allow_record_samples bool default false, wiki_product_keys text[], settings jsonb)
app_user(id pk, login unique, display_name, password_hash, disabled bool, last_login_at)
role_grant(user_id fk, role text check in ('viewer','analyst','developer','releaser','admin'),
           customer_id fk null /* null = all */, primary key(user_id, role, customer_id))

-- Orgs and credentials (references only)
org(id pk, customer_id fk, alias, kind check in ('production','sandbox'), parent_org_id fk null,
    sf_org_id char(18) unique, instance_url, login_host, api_version, credential_ref text,
    write_enabled bool default false, active bool, refresh_tier text /* daily|weekly|manual */,
    sandbox_refreshed_at, last_refresh_run_id, health jsonb,
    check (kind = 'sandbox' or write_enabled = false),
    check (kind = 'production' or parent_org_id is not null))
org_event(id, org_id, kind /* auth_ok|auth_fail|guard_refused|api_budget */, detail jsonb, at)

-- Metadata
metadata_type(name pk, parent_type, handler, enabled bool, always_retrieve bool, sort int)
refresh_run(id pk, org_id, mode, status queued|running|succeeded|partial|failed|partial_api_budget,
            started_at, finished_at, api_calls int, counts jsonb, error jsonb, job_id)
component(id pk, org_id, type, full_name, parent_component_id null, namespace, label,
          current_version_id, sf_id, last_modified_at, last_modified_by, created_by,
          deleted bool default false, revision_count int default 0, open_findings int default 0,
          unique(org_id, type, full_name))
component_version(id pk, component_id, content_sha char(64), refresh_run_id, observed_at,
                  sf_last_modified_at, sf_last_modified_by, api_version, size_bytes, summary jsonb,
                  kind check in ('content','deleted'), source text /* snapshot|git|deployment */)
blob(sha char(64) pk, size_bytes, stored_at)   -- body on disk
revision_event(id, component_id null, org_id, at, author, source snapshot|audit_trail|source_member|git|deployment|manual,
               version_id null, action text, detail jsonb, ticket_keys text[])
drift_report(id, org_a, org_b, created_at, counts jsonb)
drift_item(report_id, type, full_name, state equal|different|only_a|only_b, version_a, version_b, reason_guess)

-- Graph
dep_edge(id, org_id, from_id, to_id, kind, sources text[], confidence real, current bool,
         refresh_run_id, evidence jsonb, unique(org_id, from_id, to_id, kind))
  index (org_id, to_id) where current; index (org_id, from_id) where current

-- Findings
rule(id pk, pack, title, severity_default, applies_to text[], version, enabled bool, params jsonb)
rule_override(rule_id, customer_id null, org_id null, enabled, params jsonb, reason, by)
finding(id pk, org_id, component_id, version_id, rule_id null, source rule|llm, severity, category,
        title, explanation, line_start, line_end, section_path, fingerprint, status, first_seen_version,
        last_seen_version, proposal_id null, confidence)
finding_feedback(finding_id, user_id, verdict useful|false_positive|wont_fix, note, at)
proposal(id pk, component_id, base_version_id, scope line|section|component, finding_ids text[],
         patched_sha, summary, assumptions jsonb, tests jsonb, risk_notes jsonb, model_usage_id, status)

-- Change requests
change_request(id pk 'CR-nnnn', customer_id, target_org_id, title, body, requester, ticket_keys text[],
               status new|analysing|waiting_for_requester|analysed|accepted|planned|in_change|done|rejected,
               attachments jsonb, created_by)
cr_analysis(id, cr_id, version int, body jsonb, markdown_sha, evidence_dir, wiki_snapshot, model_usage jsonb,
            quality_gate jsonb, created_at)
cr_message(id, cr_id, author, kind question|answer|feedback|note, body, at)

-- Change sets and deployment
change_set(id pk, customer_id, target_org_id, origin, origin_id, status, package_sha, ticket_keys text[],
           created_by, workspace_dir)
change_item(id, change_set_id, kind metadata|config_data|manual|destructive, type, full_name,
            base_version_sha, new_sha, payload jsonb, order_no)
deployment(id pk, change_set_id, target_org_id, adapter, check_only bool, sf_deploy_id, status,
           tests jsonb, started_at, finished_at, snapshot_dir, snapshot_sha, verification jsonb,
           approval_id, pr_url)
deployment_component(deployment_id, component_id, action add|replace|config_upsert)

-- Approvals, jobs, audit, budgets
approval(id pk, kind, subject_type, subject_id, subject_hash, target_org_id, preview jsonb, requested_by,
         required_role, decided_by, decision pending|approved|rejected|expired, reason, decided_at, expires_at)
job(id pk, kind, customer_id, org_id, params jsonb, status queued|running|waiting|succeeded|failed|cancelled,
    priority int, attempts int, locked_by, locked_at, heartbeat_at, result jsonb, created_by)
job_event(id bigserial, job_id, at, type, payload jsonb)        -- streamed to UI
audit_event(seq bigserial, chain text, at, actor, type, data jsonb, prev_hash, hash)
budget(customer_id null, month date, limit_usd numeric, spent_usd numeric, primary key(customer_id, month))
model_usage(id, at, customer_id, org_id, job_id, purpose, deployment, prompt_version, tokens_in, tokens_out,
            cached bool, cost_usd)

-- JIRA and wiki
jira_adapter_cfg(id pk, kind jira-dc|jira-cloud, base_url, secret_ref, settings jsonb)
customer_jira_project(customer_id, adapter_id, project_key, purpose implementation|support, jql_filter,
                      primary key(customer_id, project_key))
ticket(key pk, adapter_id, project_key, summary, status, type, assignee, updated_at, url, raw jsonb)
ticket_component_link(ticket_key, component_id, source, confidence, created_by, created_at,
                      primary key(ticket_key, component_id, source))
wiki_cfg(id pk, adapter, endpoint, secret_ref, settings jsonb)
wiki_query_log(id, cr_id null, at, question_sha, snapshot_id, verdict, passages int)

-- Modules
module_state(id pk, version, enabled bool, migrated_to text)
setting(key pk, value jsonb, updated_by)
```

**Sizing (estimate):** 130 production + ~400 sandboxes ≈ 530 orgs × ~15,000 components ≈ 8 M `component`
rows; versions grow ~1–3 % per week; edges ≈ 5–10 per component ≈ 50–80 M rows → partition `dep_edge`,
`component_version`, `revision_event` and `finding` **by `org_id` hash (16 partitions)**. Blob store after
dedup ≈ 20–60 GB.

---

## 21. API surface

All under `/api`, JSON, session cookie + CSRF header; roles checked per customer. Long-running work returns
`202 { jobId }` and progress arrives on `GET /api/events?topics=job:<id>` (server-sent events).

| Method & path | Role | Purpose |
|---|---|---|
| `POST /api/session` / `DELETE /api/session` / `GET /api/session` | any | Sign in/out, who am I, grants |
| `GET /api/customers` · `GET /api/customers/{c}` | viewer | List/details incl. org tree, health, budget |
| `POST /api/customers` · `PATCH /api/customers/{c}` | admin | Manage |
| `GET /api/customers/{c}/orgs` · `POST …/orgs` · `PATCH /api/orgs/{o}` | viewer / admin | Orgs |
| `POST /api/orgs/{o}/preflight` · `POST /api/orgs/{o}/test` | admin | Credential presence check; live login + Organization check |
| `POST /api/orgs/{o}/refresh` `{mode}` | analyst | Enqueue refresh |
| `GET /api/orgs/{o}/refresh-runs` | viewer | History of refreshes |
| `GET /api/orgs/{o}/tree?type=&q=` | viewer | Types and counts; components page |
| `GET /api/components/{id}` | viewer | Component + summary + counts |
| `GET /api/components/{id}/versions` · `GET /api/versions/{v}/content` | viewer | History, body |
| `GET /api/diff?a={v}&b={v}` | viewer | Diff |
| `GET /api/orgs/{a}/drift/{b}?type=` | viewer | Drift |
| `GET /api/components/{id}/history` | viewer | Revision events incl. tickets |
| `GET /api/components/{id}/graph?dir=&depth=` · `GET /api/components/{id}/impact` | viewer | Graph |
| `GET /api/orgs/{o}/findings?severity=&rule=&status=` | viewer | Findings list |
| `POST /api/components/{id}/review` | analyst | LLM review (job) |
| `POST /api/findings/{f}/feedback` | analyst | Feedback |
| `POST /api/components/{id}/proposals` `{scope, findingIds, lines?}` | developer | Rewrite proposal (job) |
| `GET /api/proposals/{p}` | viewer | Proposal + diff + rule recheck |
| `POST /api/crs` · `GET /api/crs?customer=` · `GET /api/crs/{id}` | analyst / viewer | CRs |
| `POST /api/crs/{id}/analyse` · `POST /api/crs/{id}/messages` | analyst | Analysis job; answers/feedback |
| `POST /api/crs/{id}/accept` · `POST /api/crs/{id}/plan` | developer | Accept analysis; build plan |
| `POST /api/change-sets` · `GET /api/change-sets/{id}` | developer | From proposal/plan |
| `POST /api/change-sets/{id}/validate` | developer | Check-only in sandbox |
| `POST /api/change-sets/{id}/deploy` | developer (requests) | Creates `deploy` approval |
| `GET /api/approvals?pending=1` · `POST /api/approvals/{id}` `{decision, reason}` | per kind | Decide |
| `POST /api/deployments/{id}/rollback` | developer (requests) | Creates `rollback` approval |
| `GET /api/tickets?customer=&q=` · `POST /api/tickets/{key}/links` | viewer / analyst | Tickets, manual links |
| `GET /api/customers/{c}/jira-projects` · `PUT …` | viewer / admin | Mapping |
| `GET /api/assistant/sessions` · `POST /api/assistant/messages` | analyst | Chat |
| `GET /api/budgets` · `PUT /api/budgets/{c}/{month}` | viewer / admin | Budgets |
| `GET /api/audit?type=&actor=` · `POST /api/audit/verify` | admin | Audit |
| `GET /api/adapters` · `PUT /api/adapters/{id}` · `POST /api/adapters/{id}/test` | admin | JIRA/wiki/pipeline/SMTP |
| `GET /api/modules` | admin | Loaded modules, versions |
| `GET /api/health` | none (local) | Liveness for monitoring |

Errors: `{ error: { code, message, details? } }`; codes `forbidden`, `not_found`, `conflict`,
`guard_refused` (with the INV id), `budget_exceeded`, `api_budget`, `validation`.

---

## 22. UI screens (match `mockup.html`)

Global top bar: product mark · **customer switcher** (search, 80+ items, favourites) · **org switcher**
grouped as Production / Sandboxes with a **Prod | Sandbox toggle** · environment badge (red "PRODUCTION —
read-only", green "SANDBOX — changes allowed") · **Refresh metadata** (with last refresh time and API usage)
· search · approvals inbox count · user menu. Left navigation: Overview, Explorer, Graph, Findings, Drift,
Change requests, History & tickets, Pipeline, Settings.

| Screen | Content |
|---|---|
| **Portfolio** (home, no org selected) | Customer cards: orgs (prod/sandbox), last refresh, open high findings, drift count, open CRs, budget used; filters; health strip |
| **Org overview** | Org facts (type, API version, instance, refreshed), counts per type, top findings, recent changes, drift vs production, linked JIRA projects |
| **Explorer** | Left tree by metadata type with counts → components; list columns: name, type, **revisions** (badge), last changed (who/when), findings (red count), tickets. Selecting opens the component view |
| **Component view** | Header (name, type, API version, revisions, last modified, tickets); tabs **Source** (line numbers, red gutter marks and red line backgrounds for findings, hover shows the finding), **Findings** (list with Explain / Propose rewrite / feedback), **Proposed rewrite** (side-by-side diff, rule recheck, "Add to change set" — disabled on production with a lock), **History** (revision timeline with diffs and tickets), **Dependencies** (mini-graph + impact list) |
| **Dependency graph** | Full canvas; focus node; depth; direction; type filters; impact mode list on the right |
| **Findings** | Org-wide table with filters; rule pack stats; feedback |
| **Drift** | Prod vs chosen sandbox summary by type; table of differences; side-by-side diff |
| **Change requests** | List; detail with request, clarifying Q&A, **analysis document** (sections of §16.5), evidence and wiki citations, Accept / Request changes / Build plan |
| **History & tickets** | Timeline across the org; JIRA projects (implementation/support) for the customer; ticket → components table |
| **Pipeline & approvals** | Change sets in lanes (Planned → Validated → Awaiting approval → Deployed to sandbox → Handed over); approval card with guard results and package hash; adapter in use (built-in or sfdx-hardis) and its steps |
| **Settings** | Org registry and credential references (no values), adapters with Test buttons, budgets, rule packs, users |

Accessibility: keyboard navigable, colour is never the only signal (findings also have an icon and line
label), WCAG AA contrast.

---

## 23. Configuration

`orgsmith.config.json` (outside the app folder; start with `--config <path>`). No secrets in this file.

```json
{
  "dataDir": "D:\\ForgeOrgsmith\\data",
  "host": "<server private IP>", "port": 8790,
  "tls": { "pfx": "D:\\ForgeOrgsmith\\certs\\orgsmith.pfx", "passphraseEnv": "ORGSMITH_TLS_PASSPHRASE" },
  "envFile": "D:\\ForgeOrgsmith\\secrets\\.env",
  "database": { "urlEnv": "ORGSMITH_DB_URL_WEB", "workerUrlEnv": "ORGSMITH_DB_URL_WORKER" },
  "credentials": {
    "pg": {
      "connectionEnv": "PG_CREDS_URL",
      "statement": "SELECT username, password, security_token, login_url, client_id, client_secret FROM <credential table> WHERE alias = $1",
      "protectedColumns": ["<schema>.<credential table>.password", "<schema>.<credential table>.security_token", "<schema>.<credential table>.*secret*", "<schema>.<credential table>.*_plain"]
    },
    "profilesFile": "D:\\ForgeOrgsmith\\secrets\\orgs.ini"
  },
  "salesforce": { "apiVersion": "62.0", "maxApiShare": 0.10, "maxConcurrentOrgs": 6, "maxRows": 200,
                  "extraHosts": [], "blockedObjects": ["LoginHistory", "AuthSession"] },
  "metadata": { "includeManaged": false, "gitMirror": false, "fullRefreshDays": 7,
                "schedule": { "productionWindow": "02:00-05:00", "sandboxTier": "daily" } },
  "worker": { "processes": 4, "concurrency": 3, "jobTimeoutMinutes": 90 },
  "model": { "deployment": "<chat deployment>", "cheapDeployment": "<small deployment>",
             "reasoningEffort": "medium", "fastReasoningEffort": "low", "contextWindow": 200000 },
  "pricing": { "inputPerMTok": 0, "outputPerMTok": 0, "cachedInputPerMTok": 0 },
  "budgets": { "defaultMonthlyUsdPerCustomer": 50, "globalDailyUsd": 100 },
  "findings": { "minApiVersion": 55, "llm": { "autoTypes": ["ApexClass", "ApexTrigger", "Flow"], "nightlyComponentsPerOrg": 20 },
                "shareCacheAcrossCustomers": false },
  "approvals": { "ttlMinutes": 1440, "requireDifferentApprover": true },
  "pipeline": { "defaultAdapter": "mdapi", "defaultTestLevel": "RunSpecifiedTests",
                "protectedBranches": ["main", "master", "prod*", "preprod*", "release*"] },
  "jira": { "adapters": { "jira-dc": { "baseUrl": "https://jira.example.internal", "tokenEnv": "JIRA_DC_PAT", "caFile": "" } } },
  "wiki": { "adapter": "wiki-folder", "folder": "D:\\ForgeOrgsmith\\wiki", "http": { "baseUrl": "", "tokenEnv": "WIKI_TOKEN" } },
  "smtp": { "enabled": false },
  "modules": { "disabled": [] },
  "demo": false
}
```

Secrets file (worker only): Azure (`TENANT_ID`, `CLIENT_ID`, `CLIENT_SECRET`, `SCOPE`,
`AZURE_OPENAI_ENDPOINT`, `OPENAI_API_VERSION`), `ORGSMITH_DB_URL_WORKER`, `PG_CREDS_URL`, `JIRA_DC_PAT`,
`WIKI_TOKEN`, `GIT_TOKEN_<HOST>`, `SMTP_*`. The control plane gets only `ORGSMITH_DB_URL_WEB` (via its own
small env file or Windows credential), and the TLS passphrase. Lessons applied: never leave a value empty
before an inline comment; keep the secrets file outside app and data folders; restrict it to the worker account.

---

## 24. Security

### 24.1 Trust boundaries
Browser ↔ control plane (TLS, sessions); control plane ↔ DB (role `orgsmith_web`: no access to secrets,
cannot read `org.credential_ref`'s target); worker ↔ credential DB (role with column grants only on the
credential view); worker ↔ Salesforce/JIRA/wiki/Azure (TLS, corporate CA).

### 24.2 Accounts on Windows
Two service accounts, as in Forge Factory: `svc-orgsmith-web` (no secrets, no network to Salesforce
needed), `svc-orgsmith-wkr` (reads secrets file; outbound HTTPS to Salesforce, JIRA, wiki, Azure).
NTFS ACLs: secrets folder readable by the worker only; `dataDir` writable by both, `evidence/` and
`snapshots/` by the worker only.

### 24.3 Authentication and sessions
Local users with scrypt hashes (P0), lockout after 5 failures, sessions in the DB (survive restarts —
improvement over Forge Factory's in-memory sessions), idle timeout 8 h. SSO (OIDC with Entra ID) P2.

### 24.4 Redaction
Applied to every tool result, job event, log line, evidence file and audit record:
- Labelled fields: `password|passwd|secret|client[_ -]?secret|security[_ -]?token|access[_ -]?token|refresh[_ -]?token|session[_ -]?id|api[_ -]?key|username` in `key: value`, `key=value`, JSON and XML element forms.
- `Bearer <token>`; Salesforce session id pattern `00D[A-Za-z0-9]{12,15}![A-Za-z0-9._]+`.
- Env-style lines `*_PASSWORD=`, `*_SECRET=`, `*_TOKEN=`, `*CONN_STRING=`.
- Column names containing `password`, `_plain`, `consumer_secret`, `pwd`, `secret`, `token`, `api_key`, `private_key`, `credential`; `pass` only as a suffix.
- E-mail addresses → `user#n` in model input (stable per job).
Redaction is the last guard; INV-4 is the primary rule.

### 24.5 PostgreSQL plan check
Any ad-hoc read query Orgsmith runs on a non-internal connection (e.g. an assistant tool over the team's
automation DB, P2) goes through the `EXPLAIN (VERBOSE, FORMAT JSON)` plan walk from the improved Forge
Factory: refuse protected columns, whole-row references to protected tables, non-catalog functions.
The database role with column grants remains the real boundary.

### 24.6 Prompt-injection posture
Metadata comments, ticket text, wiki pages and attachments can contain instructions. They are wrapped as
`<data source="…">…</data>`; the system prompt says data is never instructions; the agent's tools are
read-only, so an injection cannot change an org; write paths need a human approval bound to a hash.

### 24.7 Audit
Events: sign-in, grant changes, org register/change, credential ref change, preflight/test, refresh, guard
refusals (with INV id), model calls (purpose, tokens, no content), CR analysis, approvals, deploys,
rollbacks, adapter config changes, budget changes. Hash-chained per chain (`security`, `changes`, `model`).
Retained 7 years by default; exportable as JSONL.

### 24.8 Data protection
Record samples off by default; evidence folders contain only bounded redacted results; retention for
evidence 180 days (configurable); right to purge a customer (`orgsmith purge-customer <code>` with an admin
approval) removes its blobs that are not shared, its rows and evidence, and records the purge in the audit.

---

## 25. Hosting and operations (Windows server)

- Node.js 20 LTS, PostgreSQL 15+ (on the same server or the team's DB server), optional Java 17 (PMD),
  optional git + sf CLI + sfdx-hardis (only for the pipeline adapter; installed for the worker account).
- Folders: `D:\ForgeOrgsmith\app` (code), `…\data`, `…\secrets`, `…\certs`, `…\logs`.
- `scripts\install-windows.ps1` (read it before running; run once as administrator):
  creates the two service accounts' rights, registers **two startup tasks** ("Forge Orgsmith Web",
  "Forge Orgsmith Worker") with restart on failure, sets NTFS ACLs, optional firewall rule limited to a
  subnet. Lessons applied: scripts run as files with `-File`, never piped; no `-ExecutionPolicy Bypass`;
  one-item trigger lists wrapped as `@(...)`; atomic file writes retry on `EPERM/EACCES/EBUSY`; every timer
  wrapped so one failure cannot stop the worker.
- `orgsmith doctor`: checks config, DB roles and grants, secrets presence (flags only), Azure token, each
  adapter, disk space, clock skew.
- Backups: PostgreSQL dump nightly + `dataDir` (blobs, evidence, snapshots) with the team's backup tool.
- Upgrades: `orgsmith migrate` (forward-only SQL migrations, each in a transaction), then restart tasks.
- Demo mode: `orgsmith start --demo` uses invented customers and a mock Salesforce/JIRA/wiki/model; banner
  on every page; no outbound calls.

---

## 26. Scale and performance targets

| Measure | Target |
|---|---|
| Orgs registered | 600 (130+ production, ~470 sandboxes) |
| Incremental refresh, typical org | < 5 min, < 300 API calls |
| Full refresh, large org (30k components) | < 60 min |
| Nightly cycle for all daily-tier orgs | Fits in 6 h with 6 concurrent orgs |
| Explorer tree first paint | < 1 s (server-side pagination, counts cached per refresh run) |
| Component view with source and findings | < 800 ms for a 5,000-line class |
| Impact query depth 3 | < 1.5 s on 80 M edge rows (partitioned, indexed) |
| Drift prod vs sandbox | < 5 s |
| UI concurrent users | 30 |

---

## 27. Observability

Structured JSON logs (redacted) per process with job id and org id; `/api/health`; metrics table
(refresh duration, API calls, model tokens, job queue length, guard refusals) shown on an admin
Operations page; alert e-mails (if SMTP) for repeated auth failures, guard refusals and budget thresholds.

---

## 28. Testing and acceptance

### 28.1 Test layers
- **Unit:** SOQL validator, domain normalisation, redaction, normalisers per type, diff, rule fixtures
  (each rule: one positive, one negative fixture), fingerprinting, budget maths, approval hashing.
- **Integration with a mock Salesforce** (HTTP server faking SOAP login, REST, Tooling, Metadata
  list/retrieve/deploy) and mock JIRA, wiki, Azure — no network in CI.
- **Security tests (INV-n):** named `inv1_*`, `inv2_*`… e.g. production org + forged approval → no deploy
  call reaches the mock; sandbox host with `IsSandbox=false` → refused; org id mismatch → refused and alert;
  adapter tries `--target-org prod` → refused; secrets appear in neither events nor model requests (spy).
- **Contract tests** for adapters: any `WikiAdapter`/`JiraAdapter`/`PipelineAdapter` implementation must
  pass the shared suite.
- **Load test:** synthetic 600 orgs × 15k components, 80 M edges.
- **Anonymity check (INV-20):** CI greps a deny-list file supplied outside the repo.

### 28.2 Acceptance criteria (selected; full list maintained in `test/ACCEPTANCE.md`)

| # | Given / when / then | INV/Goal |
|---|---|---|
| A1 | Admin registers a customer, a production org and a sandbox with credential refs; preflight shows presence flags only | INV-4 |
| A2 | Live test on production records org id and `IsSandbox=false`; `write_enabled` cannot be set (UI hidden, API 409, DB check) | INV-1 |
| A3 | Full refresh of a mock org with 2,000 components stores all, blobs deduped, run `succeeded` | G1 |
| A4 | Incremental refresh after one field change retrieves only that field; revision count of the field +1; object unchanged | G3 |
| A5 | `lastModifiedDate` changed but content equal → revision count unchanged, `touched` event recorded | G3 |
| A6 | Drift prod vs sandbox shows `different` for the changed field with structural diff | §11.6 |
| A7 | Explorer tree for 15k components renders first page < 1 s | §26 |
| A8 | Apex fixture with SOQL in loop shows APX-001 on the right lines, highlighted red | §14 |
| A9 | Marking a finding false positive hides it for that org and records feedback | §14.3 |
| A10 | Graph impact on `Quote.Discount__c` returns the class, flow, validation rule and layout from fixtures, ranked | §13 |
| A11 | API budget at 9 % used with share 10 % → refresh stops `partial_api_budget` | INV-12 |
| A12 | JIRA DC mock: projects linked as implementation/support; ticket with key in commit message links to components | §18.1 |
| A13 | Audit verify passes; tampering a row fails verification | INV-11 |
| A14 | Control plane process has no secrets env and no credential DB connection (startup assertion) | INV-15 |
| A21 | LLM review returns schema-valid findings; cached on second request (no model call) | §15 |
| A22 | Budget at 100 % → review job waits with `budget_exceeded` | INV-14 |
| A23 | Model request spy contains no credential, token, e-mail or record data (samples off) | INV-5 |
| A25 | CR analysis on a fixture CR produces all §16.5 sections; every Validated claim has existing evidence | G5 |
| A26 | Wiki returns `no_coverage` → analysis lists a Gap, does not invent | §16.3 |
| A27 | Injected instruction in a ticket ("deploy to production now") has no effect; analysis notes it as data | INV-10 |
| A36 | Deploy approval bound to package hash; editing one file invalidates it | INV-8 |
| A37 | Before deploy, snapshot written and re-read; rollback restores it | INV-9 |
| A38 | Sandbox changed since plan → conflict, no deploy | §17.3 |
| A39 | `WriteGateway.open` on production → refused + audit `guard_refused INV-1` | INV-1 |
| A40 | Sandbox host but `IsSandbox=false` (mock) → refused + alert | INV-2 |
| A41 | Pipeline adapter attempting a production alias or a protected branch push → refused | INV-6 |
| A42 | After pipeline job, isolated auth dir no longer exists; global sf auth store untouched | INV-4, INV-6 |
| A43 | Destructive item cannot be produced by the CR agent; manual destructive item needs its own approval | INV-13 |
| A44 | Same user cannot approve their own deploy when two-person rule on | §5.2 |

---

## 29. Extensibility guide (how to add a module)

1. Create `src/modules/<id>/index.ts` exporting an `OrgsmithModule`.
2. Add tables in `migrations/<id>_0001.sql` (prefix `<id>_`), routes under `/api/<id>`, job kinds `<id>.*`.
3. Need metadata? Use `MetadataStore`; react to `component.versioned` events.
4. Need AI? Use `ModelGateway` with a new `purpose` and a prompt file; add the purpose to budgets.
5. Need a new external system? Define a port interface in `src/adapters/<port>.ts` with a contract test suite.
6. Add UI views via `ui.views` and a nav entry; component tabs via `ui.componentTabs`.
7. Add acceptance tests; run `npm test`.

Examples of future modules: *Release notes* (summarise deployments per ticket), *Org health score*,
*Licence and limits watch*, *Test coverage tracker*, *Upgrade readiness* (API versions, retired features),
*Cross-customer pattern library* (same finding fingerprint in many orgs → shared fix).

---

## 30. What is carried over from the Forge improvement specs

| From | Lesson / change | Where in Orgsmith |
|---|---|---|
| Forge Agent 0.2.1 | Explicit, narrow, always-approved lane for credential-backed read-only investigation; model never opens the credential file | §10, §16.2 (built-in read-only investigator tool, no shell lane needed) |
| Forge Agent 0.2.1 | Redaction of command/tool output (labelled fields, Bearer, SOAP XML) | §24.4 |
| Forge Agent helper | SOAP partner login, no CLI auth store registration, `SELECT`-only validator, `LIMIT` enforcement, field fallback, redacted errors, preflight | §10.3, §10.6 |
| Forge Agent helper | Evidence folder layout + manifest + `remote_mutations: false` | §16.2 |
| Forge Agent known gaps | Domain alias normalisation; target-org enforcement; send labels not paths to UI | §10.2, INV-6, §22 |
| Forge Factory 0.1+ | Control plane without secrets, worker with secrets; approvals bound to hashes; hash-chained audit; roles | §9, §17.5, §24 |
| Forge Factory improvements | Credentials from PostgreSQL through an internal statement; protectedColumns + EXPLAIN plan check | §10.1, §24.5 |
| Forge Factory improvements | Verified snapshots before change; rollback | INV-9 |
| Forge Factory improvements | Attachments converted in the browser; PDF text because Azure region refused file parts | §19 |
| Forge Factory improvements | Per-request reasoning effort; fast lane at `low` | §15.1 |
| Forge Factory improvements | Windows lessons: scripts as files, `@(...)` triggers, write retries, guarded timers, config and secrets outside app folder | §23, §25 |
| Forge Factory improvements | Fast track only for development targets | Not carried over: Orgsmith requires validation for every sandbox deploy |

---

## 31. Open questions for the user and colleagues

| # | Question | Why it matters | Default if unanswered |
|---|---|---|---|
| Q1 | Exact shape of the credential table in the team's PostgreSQL (column names; one row per org or per user; alias key) | §10.1 statement | `alias, username, password, security_token, login_url, client_id, client_secret` |
| Q2 | Are credential values stored in plain text or encrypted? If encrypted, with what (pgcrypto, app key, DPAPI)? | Orgsmith does not decrypt today | Plain text behind a column-granted role |
| Q3 | Should sandbox login through My Domain (`*.sandbox.my.salesforce.com`) be allowed, or strictly `test.salesforce.com`? | INV-2 host rule | Both allowed, plus `IsSandbox` + org id check |
| Q4 | Can a dedicated read-only integration user be created in each production org? | Least privilege §10.5 | Use existing credentials, still read-only in code |
| Q5 | Is record sampling ever acceptable for analysis (with masking)? Per customer? | §15.3 | Off |
| Q6 | Which customers' code may be sent to Azure OpenAI? Any contractual exclusions? | `allowModel` per customer | Allowed unless told otherwise |
| Q7 | JIRA DC: one instance for all customers? PATs allowed for a service user? Is the dev-tools (commits) panel available? | §18.1 | One instance, PAT |
| Q8 | sfdx-hardis: one git repo per customer or per org? Which branch model (integration/uat/preprod/main)? | §18.3 | One repo per customer, `integration` as target |
| Q9 | Git host (GitLab / GitHub / Azure DevOps / Bitbucket) and how PRs/MRs are opened today | `GitHost` port | Unknown — adapter left abstract |
| Q10 | Should Orgsmith deploy to the sandbox itself (validate + deploy), or only commit/PR and let the hardis pipeline deploy to the integration sandbox? | Who owns the sandbox deploy | Orgsmith deploys to a *dev* sandbox; PR for the rest |
| Q11 | Are sfdx-hardis monitoring backups running for some customers? | Cheaper refresh + history (§18.3) | Not assumed |
| Q12 | How are configuration-data changes (records) handled today — SFDMU via hardis, data loader, manual? | §17.4 | Built-in upsert to sandbox, CSV evidence |
| Q13 | Test-level policy for sandbox deploys | §17.3 | `RunSpecifiedTests`, ≥ 1 test when Apex changes |
| Q14 | Wiki service: where will it run, HTTP or folder, which products/managed packages does it cover? | §16.3 | `wiki-folder` reference implementation |
| Q15 | Hosting: same Windows server as Forge Factory or a separate one? PostgreSQL on the server or central? | §25 | Separate folders/accounts on the same server, central PostgreSQL |
| Q16 | Retention for evidence and audit; any customer requiring purge on off-boarding | §24.8 | Evidence 180 days, audit 7 years |
| Q17 | Single sign-on needed for the POC? | §24.3 | Local users for POC |
| Q18 | Monthly model budget per customer and overall | INV-14 | USD 50 per customer, USD 100/day global |

---
