import { audit } from '../audit';
import type { Ctx } from '../context';
import { forgetSession } from '../sf/connection';
import { isSandboxLoginUrl } from '../sf/hosts';
import { normalizeOrgId } from '../sf/ids';
import { soqlString } from '../sf/soql';
import { credentialsFor, openRead } from './credentials';
import { setSandboxStatus } from './registry';

/**
 * Proves that a sandbox typed by an administrator really is a sandbox of the selected production org.
 *
 *  1. The sign-in URL is a sandbox host.
 *  2. Sign in to the sandbox with the details given. Salesforce must say IsSandbox = true, and its
 *     Organization.Id must equal the org id that was typed.
 *  3. The id matches no production org in the registry.
 *  4. Sign in to the production org with its stored credentials and read its sandbox list
 *     (Tooling API SandboxProcess, the record Salesforce keeps for each sandbox created or refreshed
 *     from that production org). The sandbox's org id must be in it.        -> status "verified"
 *  5. If the production user may not read that list (it needs the "Manage Sandboxes" or "View Setup"
 *     permission), fall back to weaker signals: the sandbox's organization name equals production's,
 *     and the sandbox user name ends with ".<sandbox name>".               -> status "unconfirmed"
 *     An administrator can then confirm it by hand (audited).               -> status "confirmed_by_admin"
 *  Any hard failure                                                          -> status "failed"
 */

export interface Check {
  name: string;
  ok: boolean | null;
  detail: string;
}

export async function verifySandbox(ctx: Ctx, orgId: string, actor: string, progress: (pct: number, msg: string) => Promise<void>): Promise<{ status: string; checks: Check[] }> {
  const id = normalizeOrgId(orgId);
  const org = await ctx.db.one<{ production_org_id: string; sandbox_name: string | null }>("SELECT production_org_id, sandbox_name FROM org WHERE org_id = $1 AND kind = 'sandbox'", [id]);
  if (!org) throw new Error('This sandbox is not in the registry.');
  const prodId = org.production_org_id.trim();
  const checks: Check[] = [];
  const finish = async (status: string) => {
    const verification = { status, checks, at: new Date().toISOString(), by: actor };
    await setSandboxStatus(ctx, id, status, verification);
    await audit(ctx.db, actor, 'sandbox.verification', id, { status, production: prodId, checks: checks.map((c) => `${c.ok === true ? 'PASS' : c.ok === false ? 'FAIL' : 'N/A'} ${c.name}: ${c.detail}`) });
    return { status, checks };
  };

  await progress(10, 'Checking the sign-in URL');
  const { creds } = await credentialsFor(ctx, id);
  const hostOk = isSandboxLoginUrl(ctx.cfg, creds.loginUrl);
  checks.push({ name: 'Sandbox sign-in host', ok: hostOk, detail: hostOk ? new URL(creds.loginUrl).host : `${new URL(creds.loginUrl).host} is not a sandbox host` });
  if (!hostOk) return finish('failed');

  await progress(25, 'Signing in to the sandbox');
  forgetSession(id);
  const sbx = await openRead(ctx, id);
  let who;
  try {
    const mode = await sbx.signIn();
    who = await sbx.identity();
    checks.push({ name: 'Sandbox sign-in', ok: true, detail: `Signed in with ${mode}` });
  } catch (e) {
    checks.push({ name: 'Sandbox sign-in', ok: false, detail: (e as Error).message });
    return finish('failed');
  }
  await ctx.db.q('UPDATE org SET connection_mode = $2 WHERE org_id = $1', [id, sbx.mode ?? null]);
  checks.push({ name: 'Salesforce says it is a sandbox', ok: who.IsSandbox, detail: `Organization.IsSandbox = ${who.IsSandbox}` });
  const sameId = normalizeOrgId(who.Id) === id;
  checks.push({ name: 'Org id matches what was typed', ok: sameId, detail: sameId ? who.Id : `Salesforce says ${who.Id}; ${id} was typed` });
  if (!who.IsSandbox || !sameId) return finish('failed');

  const clash = await ctx.db.one("SELECT name FROM org WHERE kind = 'production' AND org_id = $1", [id]);
  checks.push({ name: 'Not a production org', ok: !clash, detail: clash ? `Matches production org ${clash.name}` : 'No production org has this id' });
  if (clash) return finish('failed');

  await progress(55, 'Reading the production org’s sandbox list');
  let prodName = '';
  try {
    const prod = await openRead(ctx, prodId);
    const pwho = await prod.identity();
    prodName = pwho.Name;
    const prodOk = normalizeOrgId(pwho.Id) === prodId && !pwho.IsSandbox;
    checks.push({ name: 'Production sign-in', ok: prodOk, detail: prodOk ? `${pwho.Name} (${pwho.Id})` : `The stored production credentials point at ${pwho.Id}${pwho.IsSandbox ? ', a sandbox' : ''}` });
    if (!prodOk) return finish('failed');
    const id15 = id.slice(0, 15);
    let rows = (await prod.query(`SELECT Id, SandboxName, SandboxOrganization, Status, EndDate FROM SandboxProcess WHERE SandboxOrganization = ${soqlString(id15)} LIMIT 20`, { tooling: true, trusted: true })).records;
    if (!rows.length) rows = (await prod.query('SELECT Id, SandboxName, SandboxOrganization, Status, EndDate FROM SandboxProcess ORDER BY CreatedDate DESC LIMIT 500', { tooling: true, trusted: true })).records;
    const hit = rows.find((r: any) => {
      try {
        return normalizeOrgId(r.SandboxOrganization) === id;
      } catch {
        return false;
      }
    });
    if (hit) {
      checks.push({ name: 'Listed in the production org’s sandboxes', ok: true, detail: `Sandbox "${hit.SandboxName}" (status ${hit.Status}${hit.EndDate ? `, last copied ${String(hit.EndDate).slice(0, 10)}` : ''})` });
      if (org.sandbox_name && hit.SandboxName && org.sandbox_name.toLowerCase() !== String(hit.SandboxName).toLowerCase()) {
        checks.push({ name: 'Sandbox name', ok: null, detail: `Salesforce calls it "${hit.SandboxName}"; "${org.sandbox_name}" was typed` });
      }
      return finish('verified');
    }
    checks.push({ name: 'Listed in the production org’s sandboxes', ok: false, detail: 'The production org has no sandbox with this org id. It belongs to another production org, or was deleted.' });
    return finish('failed');
  } catch (e) {
    checks.push({ name: 'Listed in the production org’s sandboxes', ok: null, detail: `Could not read the list: ${(e as Error).message}` });
  }

  await progress(80, 'Checking weaker signals');
  const nameMatch = !!prodName && who.Name.trim().toLowerCase() === prodName.trim().toLowerCase();
  checks.push({ name: 'Same organization name as production', ok: prodName ? nameMatch : null, detail: prodName ? `${who.Name} / ${prodName}` : 'Production could not be read' });
  const suffix = org.sandbox_name && creds.username ? creds.username.toLowerCase().endsWith(`.${org.sandbox_name.toLowerCase()}`) : null;
  checks.push({ name: 'User name ends with the sandbox name', ok: suffix, detail: suffix === null ? 'No user name or sandbox name to compare' : suffix ? 'Yes' : 'No' });
  return finish('unconfirmed');
}

export async function confirmByAdmin(ctx: Ctx, orgId: string, actor: string, reason: string): Promise<void> {
  const id = normalizeOrgId(orgId);
  const org = await ctx.db.one<{ status: string; verification: any }>("SELECT status, verification FROM org WHERE org_id = $1 AND kind = 'sandbox'", [id]);
  if (!org) throw new Error('This sandbox is not in the registry.');
  if (org.status !== 'unconfirmed') throw new Error(`Only an "unconfirmed" sandbox can be confirmed by hand. This one is "${org.status}".`);
  const checks: Check[] = org.verification?.checks ?? [];
  // The live checks that prove it is a sandbox at all must have passed; only the production link may be missing.
  for (const must of ['Salesforce says it is a sandbox', 'Org id matches what was typed', 'Not a production org']) {
    if (!checks.find((c) => c.name === must && c.ok === true)) throw new Error(`Cannot confirm: the check "${must}" did not pass.`);
  }
  if (!reason || reason.trim().length < 10) throw new Error('Write a short reason (at least 10 characters), for example who confirmed it in Setup.');
  await setSandboxStatus(ctx, id, 'confirmed_by_admin', { ...org.verification, status: 'confirmed_by_admin', confirmedBy: actor, reason: reason.trim().slice(0, 500), confirmedAt: new Date().toISOString() });
  await audit(ctx.db, actor, 'sandbox.confirmed_by_admin', id, { reason: reason.trim().slice(0, 500) });
}
