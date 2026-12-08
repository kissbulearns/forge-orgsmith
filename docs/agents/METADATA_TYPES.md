# Metadata types

`salesforce.metadataTypes` in the config lists what is retrieved. Default: ApexClass, ApexTrigger, Flow,
CustomObject, Layout, PermissionSet, CustomLabels.

How a type is handled (`src/server/metadata/types.ts`):

- **Stored as is:** every retrieved file is stored (content-addressed, compressed) with its revision history,
  last-modified user and date, and shown in the explorer with diffs.
- **Split into children:** containers are decomposed so each part has its own history, findings and graph node.
  CustomObject → CustomField, ValidationRule, RecordType, ListView, CompactLayout, …; CustomLabels → CustomLabel.
  `LISTED_CHILDREN` are the child types `listMetadata` is asked about, so their individual change dates are known.
- **Parsed for dependencies:** `src/server/graph/build.ts` reads Apex (classes, triggers, SOQL, field and
  class references), flows, formulas in validation rules and fields, layouts, permission sets and lookups.
  The Tooling API `MetadataComponentDependency` query adds what the parsers miss, when the org allows it.

## Adding a type (for the coding agent)

1. Add it to `TYPES` (folder, suffix, whether it has a `-meta.xml`, root element, label).
2. If it is a container, add its children to `CHILDREN` (and `LISTED_CHILDREN` if `listMetadata` supports them).
3. Add it to `DEFAULT_TYPES` in `config.ts` only if every org should retrieve it; otherwise document it.
4. For dependencies, add a parser in `refsOf()` returning `{ type, name, kind }` references.
5. Mirror it in the simulator (`src/server/sim/data.ts`) so the demo and the end-to-end tests cover it.
6. Watch the API budget: each type adds `listMetadata` calls (three types per call) and retrieve volume.
