# Production-org table, sandbox table, and renaming them

Orgsmith never owns the list of production orgs. It **reads** your existing table and mirrors it into its own
`org` table on every sync (the Admin page button, `orgsmith sync`, or the worker's `sync_registry` job).
Sandboxes are added in **Admin › Orgs & sandboxes** and stored in a second table that references the first.

## Pointing at your production table (no code change)

In `orgsmith.config.json`:

```json
"registry": {
  "urlEnv": "",
  "productionTable": "public.customer_org",
  "productionColumns": {
    "orgId": "org",
    "name": "org_name",
    "customer": "customer_name",
    "loginUrl": "connected_app_url",
    "clientId": "client_id",
    "clientSecret": "client_secret",
    "username": "username",
    "password": "password",
    "securityToken": "security_token"
  },
  "productionWhere": "is_active",
  "sandboxTable": "public.customer_org_sandbox",
  "createSandboxTable": true
}
```

- `productionTable` / `sandboxTable`: `schema.table`. Rename them here to your real table names.
- `productionColumns`: map each role to your column name. `customer`, `username`, `password` and
  `securityToken` are optional (`null` or leave out). The org-id column must hold the **18-character** org id
  and be **unique** — the sandbox table's foreign key points at it.
- `productionWhere`: optional SQL condition, written by an administrator (it is pasted into the query).
- `urlEnv`: if the table lives in another database, name the variable in `.env` that holds its URL (for
  example `ORGSMITH_REGISTRY_DATABASE_URL`). Orgsmith only needs `SELECT` there, plus `CREATE`/`INSERT`/
  `UPDATE`/`DELETE` on the sandbox table.

Orgsmith reads the production secrets columns **only in the worker**, at sign-in time, and never copies
them into its own schema.

## The sandbox table

Created on first start when `createSandboxTable` is true (`ensureSandboxTable` in
`src/server/orgs/registry.ts`):

| Column | Meaning |
|---|---|
| `id` | serial |
| `production_org` | the production org id; same type as your org-id column; `REFERENCES productionTable(orgIdColumn) ON UPDATE CASCADE ON DELETE CASCADE` |
| `org` | the sandbox's 18-character id, unique |
| `sandbox_name` | the sandbox name (UAT, DEV, …) |
| `connected_app_url`, `client_id` | connected app sign-in URL and client id |
| `client_secret_sealed`, `password_sealed`, `security_token_sealed` | sealed (`seal1:` prefix, enforced by a CHECK) |
| `username` | sign-in user for the fallback login |
| `status`, `verification` | result of the last verification (`verified`, `unconfirmed`, `confirmed_by_admin`, `failed`) and its checks |
| `added_by`, `added_at`, `verified_at` | who and when |

A 15-character id typed by an administrator is converted to 18 characters (with the checksum) before it is
stored.

### Renaming the sandbox table or its columns

- **Table name:** change `registry.sandboxTable`. If the table already exists under the old name, rename it
  in PostgreSQL (`ALTER TABLE … RENAME TO …`) first; Orgsmith does not move data.
- **Column names:** they are fixed in `ensureSandboxTable` and in the queries of `registry.ts` and
  `credentials.ts` (search for `client_secret_sealed`, `production_org`). Rename in those three places and in
  the database together, then run `npm test` with a database to confirm.

## Verification (what "verified" means)

`src/server/orgs/verify.ts`. Hard checks (any failure → `failed`, no deployments):

1. the sign-in URL is a sandbox host (`test.salesforce.com`, `*.sandbox.my.salesforce.com`, legacy
   `*--name.my.salesforce.com`, or a host in `salesforce.extraSandboxHosts`);
2. Orgsmith can sign in (connected app first, then user name + password + token);
3. Salesforce says `Organization.IsSandbox = true` and the live id equals the id typed;
4. the id is not a production org's id.

Then the link to the chosen production org: signed in to production, Orgsmith queries the Tooling API for the
production org's sandboxes (`SandboxProcess`) and looks for this org id → `verified`. If the production user
may not read that list, Orgsmith checks that the organization names match and that the user name ends with the
sandbox name → `unconfirmed`; an administrator can then **Confirm by hand** with a reason
(`confirmed_by_admin`, audited). Only `verified` and `confirmed_by_admin` sandboxes accept deployments.

To let verification reach `verified`, the production integration user must be able to read the org's sandbox
list (the Sandboxes page in Setup). If your security team prefers not to grant that, administrators confirm
new sandboxes by hand instead.
