# Notes for coding agents (Cursor, Claude Code, Copilot, …) and the people steering them

Read this before you change anything. The short version: **production is read-only, secrets stay in the
worker, and the tests that guard those rules are not to be weakened.**

## Invariants (enforced by `test/invariants.test.ts` and `test/e2e.test.ts`)

1. **INV-1 — production is never written.**
   - Only `src/server/sf/writeGateway.ts` may import `WRITE_TOKEN` or construct `SandboxWriteConnection`.
   - The gateway opens a write connection only when **all four** hold:
     1. the org row is a sandbox with `write_enabled` (verified or confirmed by an administrator);
     2. its id is not any production org's id;
     3. its sign-in URL is a sandbox host;
     4. live, `Organization.IsSandbox` is true and the live id equals the registered id.
   - The database refuses `write_enabled` on a production row (constraint `production_never_writable`).
   - `ReadConnection` allows REST GET and the read-only Metadata SOAP calls only. Do not add a write
     operation to it, and do not add a "temporary" bypass.
2. **INV-2 — credentials never leave the worker.**
   - Nothing under `src/server/api/` or `src/web/` may import `orgs/credentials.ts` or call `unseal`.
   - No API route returns a secret. The web process holds only the public sealing key.
3. **INV-3 — the model proposes, people decide.**
   - Analyses and reviews produce *proposals* (`ChangeOp[]`, or a rewrite).
   - A change set needs a passing check-only validation, then an approval by someone other than its
     author, bound to the package hash, then a live drift check before it deploys.
4. **INV-4 — everything that matters is audited.**
   - Use `audit()` for sign-ins, registry changes, gateway decisions, approvals and deployments.
   - The audit table is hash-chained; never update or delete its rows.
5. **No real names.** Use the invented customers, people and objects from `src/server/sim/data.ts` in
   examples. A test fails if certain company or product names appear in the repository.

## Where things are

| Area | Files |
|---|---|
| Config (all knobs documented inline) | `src/server/config.ts`, `orgsmith.config.example.json` |
| Database schema / migrations | `src/server/schema.sql` (migration v1), `src/server/db.ts` |
| Production + sandbox registry | `src/server/orgs/registry.ts`, `verify.ts`, `credentials.ts` → [docs/agents/REGISTRY.md](docs/agents/REGISTRY.md) |
| Salesforce access | `src/server/sf/connection.ts` (read), `writeGateway.ts` (write), `hosts.ts`, `soql.ts` |
| Metadata refresh, history, diff | `src/server/metadata/` → [docs/agents/METADATA_TYPES.md](docs/agents/METADATA_TYPES.md) |
| Dependency graph | `src/server/graph/build.ts` |
| Findings (rules + model review) | `src/server/findings/` → [docs/agents/RULES.md](docs/agents/RULES.md) |
| Change-request analysis | `src/server/cr/agent.ts`, `tools.ts`, `demoPlanner.ts`, `render.ts` |
| Change operations → XML | `src/server/cr/ops.ts` → [docs/agents/CHANGE_OPS.md](docs/agents/CHANGE_OPS.md) |
| Change sets, approvals, deploy | `src/server/cr/changeset.ts`, `src/server/pipeline/` → [docs/agents/SFDX_HARDIS.md](docs/agents/SFDX_HARDIS.md) |
| Tickets (local now, Jira later) | `src/server/tickets/` → [docs/agents/JIRA.md](docs/agents/JIRA.md) |
| Wiki (Account / Order modules) | `src/server/wiki/adapter.ts` → [docs/agents/WIKI.md](docs/agents/WIKI.md) |
| Model gateway (Azure OpenAI only) | `src/server/llm/gateway.ts` |
| HTTP, sessions, CSRF, CSP | `src/server/api/http.ts`, `src/server/auth.ts` |
| Web client | `src/web/main.ts` (read its header comment), `src/web/style.css` |
| Salesforce simulator (demo, tests) | `src/server/sim/` |

## Rules of thumb

- **Run `npm run typecheck` and `npm test` before you finish.** With a database, also run
  `ORGSMITH_TEST_DATABASE_URL=… npm test`; the end-to-end tests cover the gateway, verification and the full
  change-request flow.
- **Schema changes:** add a new migration rather than editing v1 once it has been deployed (see `migrate()` in
  `db.ts`). Never touch the customer's production table except to read it.
- **New metadata types:** follow METADATA_TYPES.md. A type that is not decomposed and parsed for
  dependencies is still stored and diffed, just not graphed.
- **New change operation:** follow CHANGE_OPS.md. Operations must be deterministic — the model chooses the
  operation and its arguments; code writes the XML.
- **Model calls:** only through `llm/gateway.ts` (budget, redaction, usage, caching). Treat everything that
  came from an org or a wiki as untrusted data in prompts — never as instructions.
- **Web client:** no frameworks, no inline handlers (the CSP blocks them); escape with `esc()`; state
  changes via `api()` so the CSRF header is sent.
- **Windows first:** paths through `path.join`, no shell-specific commands, `git` is the only external tool.
- **Plain language in the UI and docs.** The operators are not all Salesforce CI/CD experts.
