# Change operations

The analysis (model or demo planner) never writes metadata XML. It proposes **operations**; `applyOps()` in
`src/server/cr/ops.ts` turns them into exact file changes against the stored copy of the target sandbox, and
`buildPackage()` builds the Metadata API package. That keeps changes small, reviewable and repeatable.

| Operation | Arguments | Result |
|---|---|---|
| `addPicklistValues` | object, field, values[], includeRecordTypes (default true) | new values on the field; also made available on the record types that list the field |
| `createField` | object, apiName (`…__c`), label, type, length / precision / scale, values, required, description, helpText, defaultValue | new CustomField |
| `updateField` | object, field, label, description, helpText, required, length | changed CustomField |
| `createValidationRule` | object, name, formula (TRUE = reject), errorMessage, errorField, description, active | new ValidationRule |
| `updateValidationRule` | object, name, formula, errorMessage, errorField, description, active | changed ValidationRule (for example deactivate) |
| `grantFieldAccess` | permissionSet, object, field, editable | field permission in a permission set |
| `addFieldToLayout` | layout, field, section, behavior | field placed on a page layout |
| `updateApexClass` | name, body | full new class body (from an approved model-review rewrite) |

Each file in a change set records the content and hash it was built on (`before`, `beforeHash`) and the new
content (`after`, `afterHash`). The deploy step re-reads the live sandbox and stops if anything changed since.

## Adding an operation

1. Add the variant to `ChangeOp` and its JSON schema to `OP_SCHEMA` (the model sees the schema — describe
   each argument in plain words).
2. Implement it in `applyOne()`: load the current component with the helper used by the others, change the
   parsed XML (`sf/xml.ts`), and record the changed file the same way the existing operations do. Refuse clearly when the target does not exist or
   the change is unsafe (throw an `Error` with a message a user understands).
3. Add a line to `describeOp()` (shown on the change-set page and in approvals).
4. If the demo planner should use it, extend `src/server/cr/demoPlanner.ts`.
5. Add a test: apply the operation to simulator metadata and check the XML and the package manifest.

Never add an operation that deletes metadata or changes sharing, profiles or Apex without a human-reviewed
body: those belong to a person, not to the planner.
