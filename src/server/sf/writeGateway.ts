import { audit } from '../audit';
import type { Ctx } from '../context';
import { credentialsFor } from '../orgs/credentials';
import { SandboxWriteConnection, WRITE_TOKEN } from './connection';
import { isSandboxLoginUrl } from './hosts';
import { normalizeOrgId } from './ids';

/**
 * THE ONLY WAY TO GET A CONNECTION THAT CAN CHANGE AN ORG.
 *
 * Every check below must pass, every time, right before a validation or deployment:
 *  1. Registry: the org is a sandbox row in Orgsmith's org table, its status is verified (or confirmed
 *     by an administrator), and write_enabled is true (the database refuses that flag on production).
 *  2. Not production: the org id matches no production org in the registry.
 *  3. Sign-in host: the stored sign-in URL is a sandbox host (test.salesforce.com, *.sandbox.my.salesforce.com, ...).
 *  4. Live identity: after sign-in, Salesforce itself reports Organization.IsSandbox = true and the
 *     Organization.Id equals the registered org id.
 * Any failure throws and is written to the audit log. Do not add a bypass, a flag or a "force" option.
 */
export async function openSandboxWrite(ctx: Ctx, orgId: string, actor: string, purpose: string): Promise<SandboxWriteConnection> {
  const id = normalizeOrgId(orgId);
  const fail = async (why: string): Promise<never> => {
    await audit(ctx.db, actor, 'write_gateway.refused', id, { purpose, why });
    throw new Error(`Refused: ${why}`);
  };
  const org = await ctx.db.one<{ kind: string; status: string; write_enabled: boolean; login_url: string }>('SELECT kind, status, write_enabled, login_url FROM org WHERE org_id = $1', [id]);
  if (!org) return fail('the org is not in the registry.');
  if (org.kind !== 'sandbox') return fail('production orgs are read-only. Orgsmith never changes production.');
  if (!['verified', 'confirmed_by_admin'].includes(org.status) || !org.write_enabled) return fail(`the sandbox is "${org.status}", not verified. An administrator must verify it first.`);
  const prod = await ctx.db.one("SELECT 1 FROM org WHERE kind = 'production' AND org_id = $1", [id]);
  if (prod) return fail('the org id matches a production org.');
  const { kind, creds } = await credentialsFor(ctx, id);
  if (kind !== 'sandbox') return fail('the credentials are production credentials.');
  if (!isSandboxLoginUrl(ctx.cfg, creds.loginUrl)) return fail('the stored sign-in URL is not a sandbox host.');
  const conn = new SandboxWriteConnection(WRITE_TOKEN, ctx, id, creds);
  const who = await conn.identity();
  if (!who.IsSandbox) return fail('Salesforce reports that this org is NOT a sandbox.');
  if (normalizeOrgId(who.Id) !== id) return fail(`Salesforce reports org id ${who.Id}, not the registered ${id}. The credentials point at another org.`);
  await audit(ctx.db, actor, 'write_gateway.opened', id, { purpose, organization: who.Name });
  return conn;
}
