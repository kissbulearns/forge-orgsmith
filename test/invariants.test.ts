/**
 * Architecture invariants. These protect the promises Orgsmith makes to its operators; if one fails, do not
 * "fix" the test — fix the code (see AGENTS.md).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const ROOT = process.cwd();
function files(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (/\.(ts|sql|html|css|md|json|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
const SRC = files(path.join(ROOT, 'src'));
const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join('/');
const read = (p: string) => fs.readFileSync(p, 'utf8');

test('INV-1: only the write gateway may use WRITE_TOKEN', () => {
  const users = SRC.filter((f) => f.endsWith('.ts') && /\bWRITE_TOKEN\b/.test(read(f))).map(rel).sort();
  assert.deepEqual(users, ['src/server/sf/connection.ts', 'src/server/sf/writeGateway.ts']);
});

test('INV-1: nothing outside the gateway constructs a SandboxWriteConnection', () => {
  const users = SRC.filter((f) => f.endsWith('.ts') && /new\s+SandboxWriteConnection\b/.test(read(f))).map(rel);
  assert.deepEqual(users, ['src/server/sf/writeGateway.ts']);
});

test('INV-1: the database refuses a writable production org', () => {
  const sql = read(path.join(ROOT, 'src/server/schema.sql'));
  assert.match(sql, /production_never_writable/);
});

test('INV-2: the web client and the API routes never touch Salesforce credentials', () => {
  for (const f of SRC.filter((x) => /src\/(web|server\/api)\//.test(rel(x)) && x.endsWith('.ts'))) {
    const t = read(f);
    assert.doesNotMatch(t, /orgs\/credentials/, `${rel(f)} imports the credential reader`);
    assert.doesNotMatch(t, /\bunseal\b/, `${rel(f)} unseals secrets`);
  }
});

test('INV-2: only the credential reader and the seal module unseal secrets', () => {
  const users = SRC.filter((f) => f.endsWith('.ts') && /\bunseal\(/.test(read(f))).map(rel).sort();
  assert.deepEqual(users, ['src/server/orgs/credentials.ts', 'src/server/util/seal.ts']);
});

test('the web client uses no inline event handlers (the CSP forbids them)', () => {
  for (const f of SRC.filter((x) => rel(x).startsWith('src/web/'))) assert.doesNotMatch(read(f), /\son(click|change|submit|input|load)=/i, rel(f));
});

test('no names of real companies or products in the repository', () => {
  // Stored encoded so this file does not itself contain the words it forbids.
  const banned: [string, string][] = [
    [Buffer.from('SVFWSUE=', 'base64').toString('utf8'), 'i'],
    [Buffer.from('T0NF', 'base64').toString('utf8'), ''],
  ];
  const all = [...SRC, ...files(path.join(ROOT, 'docs')), ...['README.md', 'AGENTS.md', 'package.json'].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f))];
  for (const f of all) {
    const t = read(f);
    for (const [w, flags] of banned) assert.doesNotMatch(t, new RegExp(`\\b${w}\\b`, flags), `${rel(f)} mentions a forbidden name`);
  }
});
