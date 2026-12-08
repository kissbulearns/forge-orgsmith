import { RULE_BY_ID } from '../findings/rules';
import type { ReviewResult } from '../findings/review';
import { OPP_HANDLER_FIXED } from './data';

/**
 * Canned "model" review for demo mode (llm.provider = "demo"). It explains the rule findings in prose and,
 * for the demo's known problem class, returns a corrected version. It is labelled as canned in the UI.
 */
export function demoReview(type: string, fullName: string, src: string, rules: { rule_id: string; severity: string; title: string; message: string; line_start: number | null }[]): ReviewResult {
  const findings: ReviewResult['findings'] = rules.map((r) => ({
    title: `Confirmed: ${r.title}`,
    severity: (r.severity as 'high' | 'medium' | 'low') ?? 'medium',
    category: RULE_BY_ID.get(r.rule_id)?.category ?? 'Maintainability',
    lineStart: r.line_start ?? undefined,
    lineEnd: r.line_start ?? undefined,
    explanation: RULE_BY_ID.get(r.rule_id)?.why ?? r.message,
    suggestion: r.message,
  }));
  let rewrite: ReviewResult['rewrite'];
  if (type === 'ApexClass' && fullName === 'OpportunityTriggerHandler' && /\[SELECT Id, Customer_Tier__c/.test(src)) {
    const prefix = /\/\/ ([A-Z]+SUP)-1042/.exec(src)?.[1] ?? 'NGLSUP';
    rewrite = {
      content: OPP_HANDLER_FIXED.replace(/NGLSUP-/g, `${prefix}-`),
      explanation: 'Queries the accounts once before the loop, collects the approvals in a list and inserts them once, looks the approver up by queue name instead of a hard-coded user id, declares "with sharing", removes the debug statement and handles the error in maxDiscount explicitly. Behaviour for each opportunity is unchanged.',
    };
    findings.push({ title: 'Approver chosen by a fixed user id', severity: 'medium', category: 'Reliability', explanation: 'When that user leaves or the code runs in a sandbox, approvals point at a user that does not exist.', suggestion: 'Route approvals to a queue looked up by DeveloperName.', lineStart: 10, lineEnd: 10 });
  } else if (type === 'ApexClass' && rules.some((r) => r.rule_id === 'APX-004')) {
    rewrite = { content: src.replace(/\b(public|global)\s+class\b/, '$1 with sharing class'), explanation: 'Adds "with sharing" so the class respects the running user’s record access.' };
  }
  return {
    summary: rules.length ? `${rules.length} issue${rules.length === 1 ? '' : 's'} confirmed in ${fullName}${rewrite ? '; a corrected version is proposed' : ''}. (Demo reviewer: canned answer, no model was called.)` : `No significant issues found in ${fullName}. (Demo reviewer: canned answer, no model was called.)`,
    findings,
    rewrite,
  };
}
