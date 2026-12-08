import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults } from '../src/server/config';
import { checkComponent } from '../src/server/findings/rules';
import { diffLines, diffStats, hunks } from '../src/server/metadata/diff';
import { isProductionLoginUrl, isSandboxLoginUrl, normalizeLoginUrl } from '../src/server/sf/hosts';
import { normalizeOrgId, sameOrg, to18 } from '../src/server/sf/ids';
import { checkSoql, soqlString } from '../src/server/sf/soql';
import { child, parseXml, text, writeDoc } from '../src/server/sf/xml';
import { readZip, writeZip } from '../src/server/sf/zip';
import { generateKeys, isSealed, seal, unseal } from '../src/server/util/seal';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

test('org ids: 15 to 18 characters, checksum, validation', () => {
  assert.equal(to18('00D000000000001'), '00D000000000001EAA');
  assert.equal(normalizeOrgId('00D000000000001'), '00D000000000001EAA');
  assert.equal(normalizeOrgId(' 00D000000000001EAA '), '00D000000000001EAA');
  assert.ok(sameOrg('00D000000000001', '00D000000000001EAA'));
  assert.throws(() => normalizeOrgId('001000000000001'), /org id/i);
  assert.throws(() => normalizeOrgId('00D000000000001XYZ'), /check/i);
  assert.throws(() => normalizeOrgId('short'));
});

test('SOQL guard: read-only, one statement, bounded', () => {
  assert.match(checkSoql('SELECT Id FROM Account', 200), /LIMIT 200/i);
  assert.equal(checkSoql('SELECT COUNT(Id) n FROM Account GROUP BY Region__c', 200), 'SELECT COUNT(Id) n FROM Account GROUP BY Region__c');
  assert.throws(() => checkSoql('DELETE FROM Account', 200));
  assert.throws(() => checkSoql('SELECT Id FROM Account; SELECT Id FROM Contact', 200));
  assert.equal(soqlString("O'Brien"), "'O\\'Brien'");
});

test('sign-in hosts: sandbox and production addresses are told apart', () => {
  const cfg = defaults();
  assert.ok(isSandboxLoginUrl(cfg, 'https://test.salesforce.com'));
  assert.ok(isSandboxLoginUrl(cfg, 'https://acme--uat.sandbox.my.salesforce.com'));
  assert.ok(!isSandboxLoginUrl(cfg, 'https://login.salesforce.com'));
  assert.ok(!isSandboxLoginUrl(cfg, 'https://acme.my.salesforce.com'));
  assert.ok(isProductionLoginUrl(cfg, 'https://acme.my.salesforce.com'));
  assert.equal(normalizeLoginUrl(cfg, 'https://acme.lightning.force.com/lightning/page/home'), 'https://acme.my.salesforce.com');
  assert.throws(() => normalizeLoginUrl(cfg, 'https://evil.example.com'));
  assert.throws(() => normalizeLoginUrl(cfg, 'http://127.0.0.1:7781/sandbox/x'), 'the simulator is refused unless allowed');
});

test('XML: parse, read and write back in Salesforce layout', () => {
  const src = '<?xml version="1.0" encoding="UTF-8"?>\n<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">\n    <fullName>Region__c</fullName>\n    <label>A &amp; B</label>\n</CustomField>\n';
  const el = parseXml(src);
  assert.equal(text(el, 'fullName'), 'Region__c');
  assert.equal(text(el, 'label'), 'A & B');
  assert.ok(child(el, 'label'));
  assert.equal(writeDoc(el), src);
});

test('zip: round trip and unsafe paths refused', () => {
  const z = writeZip(new Map<string, string | Buffer>([['package.xml', '<Package/>'], ['objects/Account.object', 'x'.repeat(5000)]]));
  const back = readZip(z);
  assert.equal(back.get('package.xml')!.toString(), '<Package/>');
  assert.equal(back.get('objects/Account.object')!.length, 5000);
  const evil = writeZip(new Map([['../evil.txt', 'x']]));
  assert.throws(() => readZip(evil));
});

test('diff: added and removed lines, hunks with context', () => {
  const rows = diffLines('a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nb\nc\nX\ne\nf\ng\nh\n');
  assert.deepEqual(diffStats(rows), { added: 1, removed: 1 });
  const h = hunks(rows, 1);
  assert.ok(h.some((r) => r.op === '…'));
});

test('sealing: only the private key opens a sealed secret', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orgsmith-'));
  const keys = { publicKey: path.join(dir, 'pub.pem'), privateKey: path.join(dir, 'priv.pem') };
  generateKeys(keys);
  const s = seal(keys, 'p@ss-word');
  assert.ok(isSealed(s));
  assert.ok(!s.includes('p@ss-word'));
  assert.equal(unseal(keys, s), 'p@ss-word');
  const other = { publicKey: path.join(dir, 'pub2.pem'), privateKey: path.join(dir, 'priv2.pem') };
  generateKeys(other);
  assert.throws(() => unseal(other, s));
});

test('rules: Apex anti-patterns are found with line numbers, comments ignored', () => {
  const src = [
    'public class Demo {',
    '    // for (Account a : accs) { insert a; }',
    '    public static void run(List<Account> accs) {',
    '        for (Account a : accs) {',
    '            Contact c = [SELECT Id FROM Contact WHERE AccountId = :a.Id LIMIT 1];',
    '            update a;',
    '        }',
    '        System.debug(accs);',
    '    }',
    '}',
  ].join('\n');
  const f = checkComponent('ApexClass', 'Demo', src);
  const ids = (id: string) => f.filter((x) => x.ruleId === id).map((x) => x.lineStart);
  assert.deepEqual(ids('APX-001'), [5]);
  assert.deepEqual(ids('APX-002'), [6]);
  assert.ok(ids('APX-004').length, 'missing sharing declaration');
  assert.ok(ids('APX-007').length, 'debug statement');
  assert.ok(!f.some((x) => x.lineStart === 2), 'nothing reported inside a comment');
});
