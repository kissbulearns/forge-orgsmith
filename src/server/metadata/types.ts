import { child, children, E, El, local, parseXml, text, writeDoc, writeEl } from '../sf/xml';

/**
 * Metadata type catalog and the rules that turn retrieved files into components.
 *
 * Big container files are split into one component per element, so history, findings, the graph and
 * deployments work at the level people think in (a field, a validation rule), not the whole object:
 *   objects/Account.object        -> CustomObject Account + CustomField Account.Region__c + ValidationRule Account.X ...
 *   labels/CustomLabels.labels     -> CustomLabel <name> each
 *
 * NOTE FOR CODING AGENTS: to support a new type, add it to TYPES (folder, suffix, meta) and, if it is a
 * container, to CHILDREN. Then add it to salesforce.metadataTypes in the config. See docs/agents/METADATA_TYPES.md.
 */

export interface TypeInfo {
  type: string;
  folder: string;
  suffix: string;
  /** The source file has a separate -meta.xml (code types). */
  meta?: boolean;
  /** XML root element name in metadata format. */
  root: string;
  label: string;
  code?: boolean;
}

export const TYPES: Record<string, TypeInfo> = {
  ApexClass: { type: 'ApexClass', folder: 'classes', suffix: 'cls', meta: true, root: 'ApexClass', label: 'Apex classes', code: true },
  ApexTrigger: { type: 'ApexTrigger', folder: 'triggers', suffix: 'trigger', meta: true, root: 'ApexTrigger', label: 'Apex triggers', code: true },
  Flow: { type: 'Flow', folder: 'flows', suffix: 'flow', root: 'Flow', label: 'Flows' },
  CustomObject: { type: 'CustomObject', folder: 'objects', suffix: 'object', root: 'CustomObject', label: 'Objects' },
  Layout: { type: 'Layout', folder: 'layouts', suffix: 'layout', root: 'Layout', label: 'Page layouts' },
  PermissionSet: { type: 'PermissionSet', folder: 'permissionsets', suffix: 'permissionset', root: 'PermissionSet', label: 'Permission sets' },
  CustomLabels: { type: 'CustomLabels', folder: 'labels', suffix: 'labels', root: 'CustomLabels', label: 'Custom labels' },
  ApexPage: { type: 'ApexPage', folder: 'pages', suffix: 'page', meta: true, root: 'ApexPage', label: 'Visualforce pages', code: true },
  CustomMetadata: { type: 'CustomMetadata', folder: 'customMetadata', suffix: 'md', root: 'CustomMetadata', label: 'Custom metadata records' },
};

/** Child element name in a container file -> component type. */
export const CHILDREN: Record<string, Record<string, string>> = {
  CustomObject: {
    fields: 'CustomField',
    validationRules: 'ValidationRule',
    recordTypes: 'RecordType',
    listViews: 'ListView',
    compactLayouts: 'CompactLayout',
    webLinks: 'WebLink',
    fieldSets: 'FieldSet',
    businessProcesses: 'BusinessProcess',
  },
  CustomLabels: { labels: 'CustomLabel' },
};

/** Child types whose list dates tell us that the container changed. */
export const LISTED_CHILDREN: Record<string, string[]> = {
  CustomObject: ['CustomField', 'ValidationRule', 'RecordType'],
  CustomLabels: ['CustomLabel'],
};

export const CHILD_ELEMENT: Record<string, string> = Object.fromEntries(Object.values(CHILDREN).flatMap((m) => Object.entries(m).map(([el, t]) => [t, el])));
export const CHILD_PARENT_TYPE: Record<string, string> = Object.fromEntries(Object.entries(CHILDREN).flatMap(([p, m]) => Object.values(m).map((t) => [t, p])));

export const TYPE_LABEL: Record<string, string> = {
  ...Object.fromEntries(Object.values(TYPES).map((t) => [t.type, t.label])),
  CustomField: 'Fields',
  ValidationRule: 'Validation rules',
  RecordType: 'Record types',
  ListView: 'List views',
  CompactLayout: 'Compact layouts',
  WebLink: 'Buttons and links',
  FieldSet: 'Field sets',
  BusinessProcess: 'Business processes',
  CustomLabel: 'Custom labels',
};

export interface Piece {
  type: string;
  fullName: string;
  parent?: string;
  label?: string;
  content: string;
  meta?: string;
  /** Path in the metadata-format package, for traceability. */
  path: string;
}

const NS = 'http://soap.sforce.com/2006/04/metadata';

/** Decodes a metadata file name back to a full name (Salesforce percent-encodes some characters). */
export function nameFromFile(file: string, suffix: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1).replace(new RegExp(`\\.${suffix}$`), '');
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/** Encodes a full name for a metadata file name. */
export function fileFromName(fullName: string): string {
  return fullName.replace(/[%()'"\\/:*?<>|]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

/** Splits the files of one retrieve into components. */
export function decompose(files: Map<string, Buffer>): { pieces: Piece[]; problems: string[] } {
  const pieces: Piece[] = [];
  const problems: string[] = [];
  const byFolder = new Map<string, TypeInfo>(Object.values(TYPES).map((t) => [t.folder, t]));
  for (const [path, buf] of files) {
    if (path === 'package.xml' || path.endsWith('-meta.xml')) continue;
    const folder = path.split('/')[0];
    const info = byFolder.get(folder);
    if (!info || !path.endsWith(`.${info.suffix}`)) continue;
    const content = buf.toString('utf8');
    const fullName = nameFromFile(path, info.suffix);
    try {
      if (info.meta) {
        const meta = files.get(`${path}-meta.xml`)?.toString('utf8');
        pieces.push({ type: info.type, fullName, content, meta, path });
        continue;
      }
      const kids = CHILDREN[info.type];
      if (!kids) {
        const root = parseXml(content);
        pieces.push({ type: info.type, fullName, content: normalizeXml(content), label: text(root, 'label') ?? text(root, 'masterLabel'), path });
        continue;
      }
      const root = parseXml(content);
      const keep: El[] = [];
      for (const el of root.children) {
        const t = kids[local(el.name)];
        if (!t) {
          keep.push(el);
          continue;
        }
        const name = text(el, 'fullName');
        if (!name) continue;
        const isLabel = info.type === 'CustomLabels';
        pieces.push({
          type: t,
          fullName: isLabel ? name : `${fullName}.${name}`,
          parent: isLabel ? undefined : fullName,
          label: text(el, 'label') ?? text(el, 'shortDescription') ?? undefined,
          content: `${writeEl(el)}\n`,
          path,
        });
      }
      if (info.type === 'CustomObject') {
        const rest: El = { ...root, children: keep };
        pieces.push({ type: 'CustomObject', fullName, label: text(root, 'label'), content: writeDoc(rest), path });
      }
    } catch (e) {
      problems.push(`${path}: ${(e as Error).message}`);
    }
  }
  return { pieces, problems };
}

/** Re-writes XML in Salesforce layout so formatting differences never look like changes. */
export function normalizeXml(content: string): string {
  try {
    return writeDoc(parseXml(content));
  } catch {
    return content;
  }
}

/** Builds a container file (metadata format) from a parent's content and child blocks, for deployment. */
export function composeContainer(type: 'CustomObject' | 'CustomLabels', parentContent: string | undefined, childBlocks: string[]): string {
  const root: El = parentContent ? parseXml(parentContent) : E(type, [], { xmlns: NS });
  root.attrs.xmlns ??= NS;
  const kids = childBlocks.map((b) => parseXml(b));
  // Salesforce does not care about element order between kinds, but keep children before the object's own settings for readability.
  return writeDoc({ ...root, children: [...kids, ...root.children.filter((c) => !Object.keys(CHILDREN[type]).includes(local(c.name)))] });
}

export const NAMESPACE = NS;
export { child, children, text };
