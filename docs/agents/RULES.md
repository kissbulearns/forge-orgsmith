# Findings rules

Rules run on every refreshed component (`src/server/findings/rules.ts`) and on the whole org
(`src/server/findings/engine.ts`). Comments and string literals are blanked before matching, so commented-out
code is not reported. Each finding has a **fingerprint** (rule + component + the matched text, not the line
number), so an accepted or dismissed finding keeps its status when code moves.

| Id | Severity | Applies to | Finding |
|---|---|---|---|
| APX-001 | high | ApexClass, ApexTrigger | SOQL query inside a loop |
| APX-002 | high | ApexClass, ApexTrigger | DML statement inside a loop |
| APX-003 | medium | ApexClass, ApexTrigger | Hard-coded record id |
| APX-004 | medium | ApexClass | Class does not declare its sharing |
| APX-005 | medium | ApexClass | Class runs without sharing |
| APX-006 | medium | ApexClass, ApexTrigger | Empty catch block |
| APX-007 | low | ApexClass, ApexTrigger | Debug statements left in code |
| APX-008 | high | ApexClass, ApexTrigger | Dynamic SOQL built by joining text |
| APX-009 | low | ApexClass | Test class without assertions |
| APX-010 | low | ApexClass, ApexTrigger | Hard-coded Salesforce address |
| TRG-001 | medium | ApexTrigger | Logic written directly in the trigger |
| TRG-002 | high | ApexTrigger, ApexClass | Only the first record of the trigger is handled |
| FLW-001 | high | Flow | Get, create, update or delete records inside a loop |
| FLW-002 | medium | Flow | Data change without a fault path |
| FLW-003 | medium | Flow | Hard-coded record id in a flow |
| FLW-004 | low | Flow | Record-triggered flow with no entry conditions |
| VR-001 | medium | ValidationRule | Hard-coded id or profile name in a validation rule |
| VR-002 | low | ValidationRule | Validation rule cannot be bypassed for data loads |
| SEC-001 | high | PermissionSet | Permission set grants Modify All Data or View All Data |
| SEC-002 | medium | PermissionSet | Permission set grants Modify All on an object |
| FLD-001 | low | CustomField | Custom field without a description |
| ORG-001 | medium | CustomObject | Several triggers on one object |
| ORG-002 | medium / high | CustomObject | Object close to the custom field limit |

The model review (Admin-configured Azure OpenAI, or the demo reviewer) confirms or rejects rule findings and
may add its own (`source = model`), plus an optional full rewrite for Apex. A rewrite is only a proposal:
turning it into a change set needs validation and approval like any other change.

## Adding a rule (for the coding agent)

1. Append a `RuleDef` to `RULES` with a new stable id (never reuse or renumber ids — statuses are stored
   against them), `types`, `severity`, `category`, a plain-language `title` and `why`, and a `check(src, { fullName, type })`
   that returns a list of `{ message, anchor, lineStart?, lineEnd? }`.
2. Use `blankComments()` and `loopBodies()` for Apex; use the XML helpers for metadata types.
3. Keep false positives low: a rule people learn to ignore is worse than no rule.
4. Add a case to `test/units.test.ts`, and run a full refresh in the demo to see the counts.
