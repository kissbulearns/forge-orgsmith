# Jira: moving change requests from local tickets to Jira

**Today:** change requests are local tickets (`CR-0001`, …) in Orgsmith's database
(`src/server/tickets/adapter.ts`, `TicketStore`). Everything — analyses, change sets, comments, history links —
hangs off the ticket key.

**Later:** `tickets.adapter = "jira-dc"` mirrors each ticket to Jira Data Center / Server. The local ticket
stays the source of truth for Orgsmith's own links, and the Jira key is stored in `ticket.external_key`.

## What exists

- `src/server/tickets/jira.ts` — `JiraDataCenter implements RemoteTracker` using REST API v2 with a personal
  access token (bearer):
  - `createIssue(ticket)` → `POST /rest/api/2/issue` (project, summary, description, issue type, priority)
  - `addComment(key, body)` → `POST /rest/api/2/issue/{key}/comment`
  - `transition(key, status)` → finds the transition named in `STATUS_TO_TRANSITION` and runs it
  - `status()` → `GET /rest/api/2/myself` (shown in Admin › Settings)
- `TicketStore` calls the remote tracker after each local create, comment and status change. A failed
  create is recorded as a ticket comment; failed comments and transitions are currently ignored silently
  (see checklist item 7). Jira problems never block Orgsmith.

**Status: written against the documented API, not yet run against a real Jira.**

## Turning it on

```json
"tickets": {
  "adapter": "jira-dc",
  "projectKey": "CR",
  "jira": { "baseUrl": "https://jira.example.internal", "projectKey": "SFCR", "tokenEnv": "JIRA_TOKEN", "issueType": "Task" }
}
```

and `JIRA_TOKEN=<personal access token>` in `.env` (a service account with "Browse", "Create issues",
"Add comments" and "Transition issues" in that project).

## Checklist for finishing it (for the coding agent)

1. **Required fields.** Open the project's create screen. If it requires custom fields (component, team,
   customer…), add them to `createIssue` — read their ids from `GET /rest/api/2/issue/createmeta?projectKeys=…&expand=projects.issuetypes.fields`.
   A customer field can come from the production org's customer name (`org.customer_id → customer.name`).
2. **Workflow transitions.** List them with `GET /rest/api/2/issue/{key}/transitions` on a test issue and
   update `STATUS_TO_TRANSITION`. A missing transition must be logged, not thrown.
3. **Description format.** Jira DC uses wiki markup, not Markdown. Keep the description short and link back
   to the Orgsmith ticket page; post the analysis as a comment only if the team wants it in Jira.
4. **Network.** If Jira needs a proxy or a private CA, set `NODE_EXTRA_CA_CERTS` for the service; do not
   disable TLS checks.
5. **Inbound changes (optional, later).** To pick up tickets raised in Jira, add a scheduled job that runs a
   JQL search (`project = SFCR AND labels = orgsmith AND updated >= -1d`) and creates local tickets with
   `external_key` set. Keep Orgsmith's status machine authoritative for analysis/change-set states.
6. **Test.** Add `test/jira.test.ts` with a tiny HTTP stub (like the Salesforce simulator) for the four calls;
   then try it once against a Jira test project.
7. **Errors.** Log failed comments and transitions (`log('warn', …)`) instead of the silent `.catch` in
   `TicketStore.update` / `comment`, and show the last Jira error on the ticket page.

Never put Salesforce secrets, record data or full metadata into Jira.

## Jira Cloud instead?

Write a sibling `JiraCloud implements RemoteTracker` (REST v3, basic auth with an API token, descriptions in
Atlassian Document Format) and select it in `ticketStore()`.
