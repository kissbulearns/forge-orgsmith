import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Ctx } from '../context';
import type { ChangeFile } from '../cr/ops';
import { CHILD_PARENT_TYPE, NAMESPACE, TYPES } from '../metadata/types';
import { local, parseXml, writeDoc } from '../sf/xml';

/**
 * Writes a deployed change set into a local git repository in Salesforce DX source format
 * (force-app/main/default/...), on a branch named after the ticket. This is the hand-over point to a
 * CI/CD pipeline: sfdx-hardis (or any other) picks the branch up. Orgsmith never pushes on its own;
 * pushing and pull requests belong to the pipeline adapter (docs/agents/SFDX_HARDIS.md).
 */

const run = (cwd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${(stderr || err.message).trim().slice(0, 400)}`)) : resolve(stdout.trim())));
  });

const CHILD_FOLDER: Record<string, [string, string]> = {
  CustomField: ['fields', 'field'],
  ValidationRule: ['validationRules', 'validationRule'],
  RecordType: ['recordTypes', 'recordType'],
  ListView: ['listViews', 'listView'],
  CompactLayout: ['compactLayouts', 'compactLayout'],
  WebLink: ['webLinks', 'webLink'],
  FieldSet: ['fieldSets', 'fieldSet'],
  BusinessProcess: ['businessProcesses', 'businessProcess'],
};

/** Path and content of a component in source format. */
export function sourceFiles(f: ChangeFile): { path: string; content: string }[] {
  const base = 'force-app/main/default';
  if (CHILD_PARENT_TYPE[f.type] === 'CustomObject') {
    const [obj, name] = [f.fullName.slice(0, f.fullName.indexOf('.')), f.fullName.slice(f.fullName.indexOf('.') + 1)];
    const [folder, suffix] = CHILD_FOLDER[f.type];
    const el = parseXml(f.after);
    const root = { name: f.type, attrs: { xmlns: NAMESPACE }, children: el.children, text: '' };
    return [{ path: `${base}/objects/${obj}/${folder}/${name}.${suffix}-meta.xml`, content: writeDoc(root) }];
  }
  if (f.type === 'CustomLabel') {
    const el = parseXml(f.after);
    return [{ path: `${base}/labels/${f.fullName}.label-meta.xml`, content: writeDoc({ name: 'CustomLabel', attrs: { xmlns: NAMESPACE }, children: el.children.filter((c) => local(c.name) !== 'x'), text: '' }) }];
  }
  const info = TYPES[f.type];
  if (!info) return [];
  if (info.meta) {
    return [
      { path: `${base}/${info.folder}/${f.fullName}.${info.suffix}`, content: f.after },
      { path: `${base}/${info.folder}/${f.fullName}.${info.suffix}-meta.xml`, content: f.meta ?? '' },
    ].filter((x) => x.content);
  }
  return [{ path: `${base}/${info.folder}/${f.fullName}.${info.suffix}-meta.xml`, content: f.after }];
}

export async function publishToGit(ctx: Ctx, input: { productionOrgId: string; sandboxOrgId: string; ticketKey: string | null; title: string; changeSetId: number; files: ChangeFile[]; actor: string }): Promise<{ repo: string; branch: string; commit?: string; files: string[]; note?: string }> {
  const repo = path.join(ctx.dataDir, 'repos', input.productionOrgId);
  const branch = `orgsmith/${(input.ticketKey ?? `CS-${input.changeSetId}`).toLowerCase()}-${input.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}`;
  const written: string[] = [];
  fs.mkdirSync(repo, { recursive: true });
  const git = ctx.cfg.pipeline.git;
  let hasGit = git.enabled;
  if (hasGit) {
    try {
      await run(repo, ['--version']);
    } catch {
      hasGit = false;
    }
  }
  if (hasGit && !fs.existsSync(path.join(repo, '.git'))) {
    await run(repo, ['init', '-q']);
    fs.writeFileSync(path.join(repo, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: ctx.cfg.salesforce.apiVersion }, null, 2));
    fs.writeFileSync(path.join(repo, 'README.md'), `# Changes prepared by Forge Orgsmith\n\nOne branch per change request. Production org ${input.productionOrgId}.\nHand-over point for the CI/CD pipeline (see Orgsmith docs/agents/SFDX_HARDIS.md).\n`);
    await run(repo, ['add', '-A']);
    await run(repo, ['-c', `user.name=${git.authorName}`, '-c', `user.email=${git.authorEmail}`, 'commit', '-q', '-m', 'Initial commit']);
  }
  if (hasGit) {
    const branches = await run(repo, ['branch', '--list', branch]);
    const main = (await run(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'master')) || 'master';
    if (branches) await run(repo, ['checkout', '-q', branch]);
    else {
      const base = (await run(repo, ['branch', '--list', 'main'])) ? 'main' : (await run(repo, ['branch', '--list', 'master'])) ? 'master' : main;
      await run(repo, ['checkout', '-q', '-b', branch, base]);
    }
  }
  for (const f of input.files) {
    for (const sf of sourceFiles(f)) {
      const p = path.join(repo, ...sf.path.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, sf.content);
      written.push(sf.path);
    }
  }
  if (!hasGit) return { repo, branch, files: written, note: 'git is not installed or is turned off; files were written without a commit.' };
  await run(repo, ['add', '-A']);
  const status = await run(repo, ['status', '--porcelain']);
  if (!status) return { repo, branch, files: written, note: 'Nothing new to commit.' };
  const msg = `${input.ticketKey ? `${input.ticketKey}: ` : ''}${input.title}\n\nDeployed to sandbox ${input.sandboxOrgId} by Forge Orgsmith (change set ${input.changeSetId}, approved and deployed by ${input.actor}).`;
  await run(repo, ['-c', `user.name=${git.authorName}`, '-c', `user.email=${git.authorEmail}`, 'commit', '-q', '-m', msg]);
  const commit = await run(repo, ['rev-parse', '--short', 'HEAD']);
  // Leave the repository on its main branch so the next change set starts from a clean base.
  await run(repo, ['checkout', '-q', '-']).catch(() => undefined);
  return { repo, branch, commit, files: written };
}
