import type { Ctx } from '../context';
import { buildPackage, ChangeFile } from '../cr/ops';
import type { JobApi } from '../jobs';
import { decompose, CHILD_PARENT_TYPE } from '../metadata/types';
import type { DeployResult } from '../sf/connection';
import { openSandboxWrite } from '../sf/writeGateway';
import { sha256 } from '../util/misc';
import { publishToGit } from './git';

/**
 * Pipeline port (spec §18.3). How an approved change set reaches a sandbox and the release process.
 *
 *  builtin       Metadata API check-only deploy (validate), then the real deploy to the SANDBOX through the
 *                write gateway, then a commit on a ticket branch in a local git repository.
 *  sfdx-hardis   Extension point for colleagues. Not implemented: see docs/agents/SFDX_HARDIS.md for the
 *                intended flow (push the branch, open a pull request to the integration branch, let the
 *                hardis pipeline run "sf hardis:project:deploy:smart" against the sandbox).
 *
 * Both run only against sandboxes: every path goes through openSandboxWrite, which refuses production.
 */

export interface ChangeSetRow {
  id: number;
  ticket_id: number | null;
  org_id: string;
  title: string;
  status: string;
  ops: any[];
  files: ChangeFile[];
  package_hash: string;
  created_by: string;
}

export interface PipelineAdapter {
  readonly name: string;
  validate(ctx: Ctx, cs: ChangeSetRow, actor: string, api: JobApi): Promise<DeployResult & { drift: string[] }>;
  deploy(ctx: Ctx, cs: ChangeSetRow, actor: string, api: JobApi): Promise<DeployResult & { drift: string[] }>;
  publish(ctx: Ctx, cs: ChangeSetRow & { ticket_key: string | null; production_org_id: string }, actor: string): Promise<Record<string, unknown>>;
}

/** Compares what the change set was built on with what is in the sandbox right now. */
async function liveDrift(ctx: Ctx, conn: Awaited<ReturnType<typeof openSandboxWrite>>, files: ChangeFile[]): Promise<string[]> {
  const want = new Map<string, Set<string>>();
  for (const f of files) {
    const parentType = CHILD_PARENT_TYPE[f.type];
    const type = parentType ?? f.type;
    const name = parentType === 'CustomObject' ? f.fullName.split('.')[0] : parentType === 'CustomLabels' ? 'CustomLabels' : f.fullName;
    if (!want.has(type)) want.set(type, new Set());
    want.get(type)!.add(name);
  }
  const { files: got } = await conn.retrieve([...want].map(([type, names]) => ({ type, names: [...names] })));
  const { pieces } = decompose(got);
  const live = new Map(pieces.map((p) => [`${p.type}:${p.fullName}`.toLowerCase(), sha256(p.content)]));
  const drift: string[] = [];
  for (const f of files) {
    const now = live.get(`${f.type}:${f.fullName}`.toLowerCase()) ?? null;
    if (now !== f.beforeHash) {
      if (f.beforeHash === null) drift.push(`${f.type} ${f.fullName} now exists in the sandbox; it did not when this change set was built.`);
      else if (now === null) drift.push(`${f.type} ${f.fullName} is gone from the sandbox.`);
      else if (now !== f.afterHash) drift.push(`${f.type} ${f.fullName} was changed in the sandbox since this change set was built.`);
    }
  }
  return drift;
}

class BuiltinPipeline implements PipelineAdapter {
  readonly name: string = 'builtin (Metadata API + local git)';

  private async run(ctx: Ctx, cs: ChangeSetRow, actor: string, api: JobApi, checkOnly: boolean): Promise<DeployResult & { drift: string[] }> {
    await api.progress(5, 'Opening the sandbox through the write gateway');
    const conn = await openSandboxWrite(ctx, cs.org_id, actor, `${checkOnly ? 'validate' : 'deploy'} change set ${cs.id}`);
    await api.progress(20, 'Comparing with the sandbox as it is now');
    const drift = await liveDrift(ctx, conn, cs.files);
    const blocking = drift.filter((d) => !d.includes('was changed in the sandbox since') || !checkOnly);
    if (blocking.length && !checkOnly) {
      return { id: '', status: 'Refused', success: false, checkOnly, numberComponentsDeployed: 0, numberComponentErrors: 0, numberTestsRun: 0, numberTestErrors: 0, failures: [], testFailures: [], errorMessage: 'The sandbox changed since this change set was built. Rebuild the change set and validate again.', drift };
    }
    const { zip } = buildPackage(cs.files, ctx.cfg.salesforce.apiVersion);
    await api.progress(35, checkOnly ? 'Validating (check-only deploy)' : 'Deploying to the sandbox');
    const r = await conn.deploy(zip, { checkOnly, testLevel: ctx.cfg.pipeline.testLevel }, (p) => void api.progress(checkOnly ? 60 : 70, `${p.status ?? 'In progress'}: ${p.numberComponentsDeployed ?? 0} components`).catch(() => undefined));
    return { ...r, drift };
  }

  validate(ctx: Ctx, cs: ChangeSetRow, actor: string, api: JobApi) {
    return this.run(ctx, cs, actor, api, true);
  }

  deploy(ctx: Ctx, cs: ChangeSetRow, actor: string, api: JobApi) {
    return this.run(ctx, cs, actor, api, false);
  }

  async publish(ctx: Ctx, cs: ChangeSetRow & { ticket_key: string | null; production_org_id: string }, actor: string) {
    return publishToGit(ctx, { productionOrgId: cs.production_org_id, sandboxOrgId: cs.org_id, ticketKey: cs.ticket_key, title: cs.title, changeSetId: cs.id, files: cs.files, actor });
  }
}

class HardisPipeline extends BuiltinPipeline {
  readonly name: string = 'sfdx-hardis (stub: falls back to builtin; see docs/agents/SFDX_HARDIS.md)';
  // NOTE FOR CODING AGENTS: implement push + pull request + hardis check here. See docs/agents/SFDX_HARDIS.md.
}

export function pipeline(ctx: Ctx): PipelineAdapter {
  return ctx.cfg.pipeline.adapter === 'sfdx-hardis' ? new HardisPipeline() : new BuiltinPipeline();
}
