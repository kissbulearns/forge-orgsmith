import * as crypto from 'node:crypto';
import type { Ctx } from './context';
import { sha256 } from './util/misc';

/**
 * Users, sessions and per-org grants.
 *
 * - An administrator sees and manages everything (users, orgs, sandboxes, settings).
 * - Everyone else sees only the production orgs they are granted, and those orgs' sandboxes:
 *     view     read metadata, history, graph, findings, drift, tickets
 *     change   also: run refreshes and model reviews, create change requests and change sets, validate
 *     approve  also: approve or reject change sets and deploy them to a sandbox
 * - Nobody, including an administrator, can write to production: there is no code path for it.
 */

export type Level = 'view' | 'change' | 'approve';
const LEVELS: Level[] = ['view', 'change', 'approve'];
export const levelAtLeast = (have: Level | undefined, need: Level): boolean => !!have && LEVELS.indexOf(have) >= LEVELS.indexOf(need);

export interface User {
  id: number;
  username: string;
  display_name: string;
  is_admin: boolean;
  disabled: boolean;
  must_change_password: boolean;
}

const N = 16384;
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(password.normalize('NFKC'), salt, 64, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString('base64')}$${h.toString('base64')}`;
}
export function checkPassword(password: string, stored: string): boolean {
  const [alg, n, salt, hash] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const h = crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'base64'), 64, { N: Number(n), r: 8, p: 1 });
  const want = Buffer.from(hash, 'base64');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}
const DUMMY = hashPassword('not-a-real-password-for-timing');

export function passwordProblem(p: unknown): string | undefined {
  if (typeof p !== 'string' || p.length < 10) return 'A password needs at least 10 characters.';
  if (p.length > 200) return 'The password is too long.';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return 'Use letters and at least one digit.';
  return undefined;
}

const USER_COLS = 'id, username, display_name, is_admin, disabled, must_change_password';

export async function createUser(ctx: Ctx, u: { username: string; displayName?: string; password: string; isAdmin?: boolean; mustChange?: boolean }): Promise<User> {
  if (!/^[A-Za-z0-9._-]{2,40}$/.test(u.username)) throw new Error('A user name is 2-40 letters, digits, dots, dashes or underscores.');
  const problem = passwordProblem(u.password);
  if (problem) throw new Error(problem);
  const exists = await ctx.db.one('SELECT 1 FROM app_user WHERE lower(username) = lower($1)', [u.username]);
  if (exists) throw new Error(`A user named "${u.username}" already exists.`);
  return (await ctx.db.one<User>(
    `INSERT INTO app_user(username, display_name, password_hash, is_admin, must_change_password) VALUES ($1, $2, $3, $4, $5) RETURNING ${USER_COLS}`,
    [u.username, (u.displayName || u.username).slice(0, 80), hashPassword(u.password), !!u.isAdmin, u.mustChange !== false],
  ))!;
}

export async function setPassword(ctx: Ctx, userId: number, password: string, mustChange: boolean): Promise<void> {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  await ctx.db.q('UPDATE app_user SET password_hash = $2, must_change_password = $3 WHERE id = $1', [userId, hashPassword(password), mustChange]);
  // A password change ends every other session of that user.
  await ctx.db.q('DELETE FROM user_session WHERE user_id = $1', [userId]);
}

const failures = new Map<string, { n: number; until: number }>();

export async function login(ctx: Ctx, username: string, password: string, ip: string): Promise<{ token?: string; csrf?: string; user?: User; error?: string; retryAfter?: number }> {
  const keys = [`u:${String(username).toLowerCase()}`, `a:${ip}`];
  const t = Date.now();
  for (const k of keys) {
    const f = failures.get(k);
    if (f && f.until > t) return { error: 'Too many failed attempts. Wait a few minutes and try again.', retryAfter: Math.ceil((f.until - t) / 1000) };
  }
  const row = await ctx.db.one<User & { password_hash: string }>(`SELECT ${USER_COLS}, password_hash FROM app_user WHERE lower(username) = lower($1)`, [String(username)]);
  // Check a hash even for unknown names, so timing does not reveal which names exist.
  const ok = checkPassword(String(password ?? ''), row?.password_hash ?? DUMMY) && !!row && !row.disabled;
  if (!ok) {
    for (const k of keys) {
      const f = failures.get(k) ?? { n: 0, until: 0 };
      f.n++;
      if (f.n >= 5) f.until = t + Math.min(15 * 60_000, 30_000 * 2 ** (f.n - 5));
      failures.set(k, f);
    }
    return { error: 'The user name or password is not right.' };
  }
  for (const k of keys) failures.delete(k);
  const token = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  await ctx.db.q(`INSERT INTO user_session(id_hash, user_id, csrf, ip, expires_at) VALUES ($1, $2, $3, $4, now() + ($5 || ' minutes')::interval)`, [sha256(token), row!.id, csrf, ip, String(ctx.cfg.server.sessionMinutes)]);
  await ctx.db.q('UPDATE app_user SET last_login_at = now() WHERE id = $1', [row!.id]);
  const { password_hash: _drop, ...user } = row!;
  return { token, csrf, user };
}

export async function sessionUser(ctx: Ctx, token: string | undefined): Promise<{ user: User; csrf: string } | undefined> {
  if (!token || token.length > 100) return undefined;
  const r = await ctx.db.one(
    `UPDATE user_session s SET expires_at = now() + ($2 || ' minutes')::interval
     FROM app_user u WHERE s.id_hash = $1 AND s.user_id = u.id AND s.expires_at > now() AND NOT u.disabled
     RETURNING u.id, u.username, u.display_name, u.is_admin, u.disabled, u.must_change_password, s.csrf`,
    [sha256(token), String(ctx.cfg.server.sessionMinutes)],
  );
  if (!r) return undefined;
  const { csrf, ...user } = r;
  return { user, csrf };
}

export async function logout(ctx: Ctx, token: string | undefined): Promise<void> {
  if (token) await ctx.db.q('DELETE FROM user_session WHERE id_hash = $1', [sha256(token)]);
}

/** Production org id a given org belongs to (itself for production). */
export async function productionOf(ctx: Ctx, orgId: string): Promise<string | undefined> {
  const r = await ctx.db.one<{ kind: string; org_id: string; production_org_id: string }>('SELECT kind, org_id, production_org_id FROM org WHERE org_id = $1', [orgId]);
  if (!r) return undefined;
  return r.kind === 'production' ? r.org_id : r.production_org_id;
}

export async function levelFor(ctx: Ctx, user: User, orgId: string): Promise<Level | undefined> {
  const prod = await productionOf(ctx, orgId);
  if (!prod) return undefined;
  if (user.is_admin) return 'approve';
  const g = await ctx.db.one<{ level: Level }>('SELECT level FROM org_grant WHERE user_id = $1 AND production_org_id = $2', [user.id, prod]);
  return g?.level;
}

/** Production org ids visible to the user; undefined means all (administrator). */
export async function visibleProductions(ctx: Ctx, user: User): Promise<Map<string, Level> | undefined> {
  if (user.is_admin) return undefined;
  const rows = await ctx.db.q<{ production_org_id: string; level: Level }>('SELECT production_org_id, level FROM org_grant WHERE user_id = $1', [user.id]);
  return new Map(rows.map((r) => [r.production_org_id, r.level]));
}
