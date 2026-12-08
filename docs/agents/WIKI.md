# Wiki (business knowledge for change analysis)

Orgsmith works without a wiki: it investigates the org itself. When a wiki is connected (for example the
Account and Order modules), the analysis also searches it and cites what it used as **Wiki** evidence. Live
org facts win when the wiki disagrees, and the analysis says so.

## Connecting one

**Admin › Settings › Wiki sources**, or `wiki.sources` in `orgsmith.config.json`:

```json
{ "id": "order-wiki", "module": "Order", "kind": "folder", "location": "D:\\wiki\\order", "productionOrgIds": [] }
```

- `module`: the business area the wiki covers (Account, Order, …).
- `kind: "folder"`: a folder of Markdown files (`.md`), searched with BM25 over sections (split at headings).
  Optional front matter `status:` and `updated:` are shown with each hit. Point it at the wiki's published
  output or a synced copy; Orgsmith only reads.
- `kind: "http"`: a search service. Contract:
  `GET {location}/search?q=<text>&k=<n>` →
  `{ "results": [ { "page": "...", "title": "...", "snippet": "...", "score": 1.2, "url": "...", "updatedAt": "...", "status": "..." } ] }`.
  Optional bearer token: `"tokenEnv": "ORDER_WIKI_TOKEN"` with the token in `.env`.
- `productionOrgIds`: limit a wiki to some customers; empty means all.

## How it is used

`src/server/cr/tools.ts` (`searchWiki`) and `src/server/cr/agent.ts`: the agent pre-searches the wiki with the
ticket text, then may search again as a tool. Each hit becomes evidence `{ label: 'Wiki', source: module /
page, summary }`. Wiki text goes into the prompt inside a block marked as untrusted reference data — it is
never treated as instructions.

## Adding a binding (for the coding agent)

Implement `WikiAdapter` in `src/server/wiki/adapter.ts` (`search(query, k)` and `status()`), add the kind to
`WikiSource.kind` in `config.ts`, and select it in `adapterFor()`. Keep results small (a snippet of at most a
few hundred words per hit), keep page identifiers stable (they appear in evidence), and add a unit test.
