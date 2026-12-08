# sfdx-hardis pipeline (planned)

## How deployment works today (builtin pipeline)

`src/server/pipeline/adapter.ts`, `BuiltinPipeline`:

1. **Validate:** the write gateway opens a sandbox connection (four checks). Orgsmith compares the live
   sandbox components with what the change set was built on (drift check), then runs a **check-only** Metadata
   API deploy (`checkOnly=true`, test level from `pipeline.testLevel`).
2. **Approve:** someone with "approve" access, other than the author, approves the exact package hash.
3. **Deploy:** same gateway and drift check, then a real deploy to the sandbox.
4. **Publish:** after a successful deploy, Orgsmith refreshes the sandbox, marks the new revisions as
   "deployed by Orgsmith", and commits the changed files in source format to a local git repository
   (`data/repos/<production org id>`) on a branch `orgsmith/<ticket>-<slug>`.

Production is never deployed to. Moving changes from the sandbox to production stays with your existing release
process — which is where sfdx-hardis comes in.

## What the sfdx-hardis adapter should do

sfdx-hardis is a CI/CD toolkit on top of the Salesforce CLI. It works with a git repository per org (or per
customer), branches per environment, and merge requests that deploy on merge. The adapter's job is to
**hand the sandbox change to that flow**, not to deploy to production itself.

`HardisPipeline` (currently a stub that inherits the builtin behaviour) should:

1. `validate` / `deploy`: keep the builtin sandbox steps unchanged (they go through the write gateway).
2. `publish`: instead of (or as well as) the local git commit,
   - clone or fetch the customer's hardis repository (URL from `pipeline.hardis.repoUrlTemplate`, for
     example `https://git.example.internal/sf/{customer}.git`, credentials from `.env`);
   - create a branch from `pipeline.hardis.integrationBranch` named `orgsmith/<ticket>-<slug>`;
   - write the change set's files in source format (reuse `sourceFiles()` from `pipeline/git.ts`) and update
     `manifest/package.xml` if the project keeps one;
   - commit with the ticket key in the message, push, and open a merge/pull request through the git server's
     API, linking the Orgsmith change set and the ticket;
   - return `{ branch, commit, pullRequestUrl }` so the change-set page shows it.
3. Optionally run `sf hardis:project:audit:...` or `sf project deploy validate` against the integration org
   as a check — **only if** that org is a sandbox registered in Orgsmith, and only through the gateway's checks.

## Rules

- Never call `sf project deploy start` against a production alias from Orgsmith. Production deployments
  belong to the merge-request pipeline, with its own approvals.
- Do not store git or CLI credentials in the database; use `.env` and the worker only.
- Shell out with `child_process.spawn` and an argument array (no shell string), with a timeout, and record the
  output on the job.
- Add a test with a local bare git repository (`git init --bare`) to check branch, commit and file layout.
