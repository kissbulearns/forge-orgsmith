/**
 * Salesforce record ids. An org id starts with 00D. The 18-character form adds a 3-character
 * checksum that encodes the upper-case letters of the 15-character form, so ids compare safely
 * in case-insensitive systems. Orgsmith stores and compares org ids in the 18-character form only.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';

export function to18(id: string): string {
  if (!/^[A-Za-z0-9]{15}$/.test(id)) throw new Error('A 15-character id is expected.');
  let suffix = '';
  for (let block = 0; block < 3; block++) {
    let n = 0;
    for (let i = 0; i < 5; i++) {
      const c = id.charAt(block * 5 + i);
      if (c >= 'A' && c <= 'Z') n += 1 << i;
    }
    suffix += ALPHABET.charAt(n);
  }
  return id + suffix;
}

/** Accepts a 15- or 18-character org id and returns the 18-character form, or throws a plain-language error. */
export function normalizeOrgId(input: unknown): string {
  const id = String(input ?? '').trim();
  if (!/^00D[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/.test(id)) throw new Error('An org id is 15 or 18 letters and digits and starts with 00D.');
  if (id.length === 15) return to18(id);
  const expected = to18(id.slice(0, 15));
  if (expected.toUpperCase() !== id.toUpperCase()) throw new Error('This 18-character org id has a wrong checksum (last three characters). Copy it again from Setup > Company Information.');
  return expected;
}

export const sameOrg = (a: string, b: string): boolean => {
  try {
    return normalizeOrgId(a) === normalizeOrgId(b);
  } catch {
    return false;
  }
};
