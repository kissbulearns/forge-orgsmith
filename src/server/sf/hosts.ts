import type { Config } from '../config';

/**
 * Which addresses Orgsmith will send Salesforce credentials to, and which count as sandbox sign-in hosts.
 * (Lesson carried over from Forge Agent: normalise what people paste, then check it strictly.)
 */

const DEFAULT_HOSTS = ['.salesforce.com', '.force.com', '.salesforce.mil'];

const isSimulator = (cfg: Config, u: URL): boolean => cfg.salesforce.allowSimulator && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');

/** Turns what people paste (a Lightning address, no scheme, a trailing path) into a sign-in base URL. */
export function normalizeLoginUrl(cfg: Config, input: unknown): string {
  let s = String(input ?? '').trim();
  if (!s) throw new Error('A sign-in (connected app) URL is required.');
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error('The sign-in URL is not a valid address.');
  }
  if (isSimulator(cfg, u)) {
    const m = /^\/(prod|sandbox)\/[A-Za-z0-9_-]+/.exec(u.pathname);
    if (!m) throw new Error('A simulator URL looks like http://127.0.0.1:7781/sandbox/<name>.');
    return `${u.origin}${m[0]}`;
  }
  let host = u.hostname.toLowerCase();
  // Lightning and Visualforce addresses point at the same My Domain.
  host = host.replace(/\.sandbox\.lightning\.force\.com$/, '.sandbox.my.salesforce.com').replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
  const out = new URL(`https://${host}`);
  checkSalesforceUrl(cfg, out.toString(), 'sign-in URL');
  return out.origin;
}

/** Throws unless the URL is HTTPS on a Salesforce host (or the local simulator when allowed). Returns the base. */
export function checkSalesforceUrl(cfg: Config, url: string, what: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`The ${what} is not a URL.`);
  }
  if (isSimulator(cfg, u)) {
    const m = /^\/(prod|sandbox)\/[A-Za-z0-9_-]+/.exec(u.pathname);
    return m ? `${u.origin}${m[0]}` : u.origin;
  }
  const hosts = [...DEFAULT_HOSTS, ...cfg.salesforce.extraHosts].filter((h) => h.startsWith('.'));
  if (u.protocol !== 'https:' || u.username || u.password || !hosts.some((h) => u.hostname.toLowerCase().endsWith(h.toLowerCase()))) {
    throw new Error(`The ${what} must be an https:// address on a Salesforce host (${hosts.join(', ')}).`);
  }
  return u.origin;
}

/** True when the sign-in URL is a sandbox sign-in host. One of the four checks before any write. */
export function isSandboxLoginUrl(cfg: Config, url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (isSimulator(cfg, u)) return u.pathname.startsWith('/sandbox/');
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase();
  if (h === 'test.salesforce.com') return true;
  if (h.endsWith('.sandbox.my.salesforce.com')) return true;
  // Before enhanced domains: mydomain--sandboxname.my.salesforce.com or mydomain--sandboxname.csNN.my.salesforce.com
  if (/^[a-z0-9-]+--[a-z0-9]+\.(cs\d+\.)?my\.salesforce\.com$/.test(h)) return true;
  return cfg.salesforce.extraSandboxHosts.some((x) => x.startsWith('.') && h.endsWith(x.toLowerCase()));
}

/** True when the URL is clearly a production sign-in host. */
export function isProductionLoginUrl(cfg: Config, url: string): boolean {
  return !isSandboxLoginUrl(cfg, url);
}
