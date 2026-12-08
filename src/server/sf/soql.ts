/**
 * SOQL validator used for every query Orgsmith sends, including the model's investigation queries.
 * Accepts one SELECT, no comments, no FOR UPDATE / VIEW / REFERENCE, and makes sure an outer LIMIT
 * within the cap is present (COUNT() queries excepted).
 */
export function checkSoql(soql: unknown, maxRows: number): string {
  if (typeof soql !== 'string' || !soql.trim()) throw new Error('A SOQL query is required.');
  const q = soql.trim().replace(/;+\s*$/, '');
  if (q.length > 8000) throw new Error('The query is too long.');
  if (!/^select\s/i.test(q)) throw new Error('Only SELECT queries are allowed.');
  const bare = q.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  if (/[;]|--|\/\*/.test(bare)) throw new Error('The query must be a single statement with no comments.');
  if (/\b(insert|update|delete|upsert|merge|undelete)\s/i.test(bare.replace(/\bfor\s+update\b/gi, '').replace(/\b(lastmodified|systemmodstamp|created)\w*/gi, ''))) throw new Error('Only SELECT queries are allowed.');
  if (/\bfor\s+(update|view|reference)\b/i.test(bare)) throw new Error('FOR UPDATE, FOR VIEW and FOR REFERENCE are not allowed.');
  let depth = 0;
  let outer = '';
  for (const c of bare) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0) outer += c;
  }
  const m = /\blimit\s+(\d+)/i.exec(outer);
  const aggregate = /^select\s+count\s*\(\s*\)\s+from/i.test(bare) || /\bgroup\s+by\b/i.test(outer);
  if (!m) return aggregate ? q : `${q} LIMIT ${maxRows}`;
  if (Number(m[1]) > maxRows) throw new Error(`LIMIT ${m[1]} is above the cap of ${maxRows} rows. Narrow the query.`);
  return q;
}

/** Quotes a value for a SOQL string literal. */
export const soqlString = (v: string): string => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
