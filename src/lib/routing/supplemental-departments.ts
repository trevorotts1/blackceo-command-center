import type { DepartmentConfig } from './departments.config';

/**
 * Hint seeds for departments that are routable but are NOT part of the
 * 26-department floor: they enrich a client workspace of that name (same as
 * DEFAULT_DEPARTMENTS) and never join the fallback floor, so no department
 * count, canonical set or doc figure changes. They live in their own file
 * because qc-cc.sh check 2.5 counts the department ids in departments.config.ts
 * and that file must define exactly the 26. Matching is substring-based
 * (keywordScore), so keep entries to phrases that cannot occur by accident:
 * no bare 'ap', 'ar' or 'je'.
 */
export const SUPPLEMENTAL_DEPARTMENT_HINTS: DepartmentConfig[] = [
  {
    id: 'accounting',
    name: 'Accounting',
    purpose:
      'Bookkeeping and the books: bank feed entries, journal entries, reconciliations, chart of accounts, payroll journal entries, QuickBooks Online cleanup, Bill.com bills, accounts payable entries, financial statements, audits of the books and Form 990 prep.',
    keywords: [
      'accounting',
      'bookkeep',
      'quickbooks',
      'qbo',
      'bank feed',
      'bank-feed',
      'bank transaction',
      'journal entry',
      'journal entries',
      'reconcil',
      'chart of accounts',
      'general ledger',
      'trial balance',
      'payroll je',
      'payroll journal',
      'bill.com',
      'accounts payable',
      'duplicate transaction',
      'duplicate cleanup',
      'financial statement',
      'audit of the books',
      'form 990',
      '990s',
    ],
    agentRoles: ['Accountant', 'Bookkeeper', 'Accounts Payable', 'Controller'],
    priority: 8,
  },
  {
    // I-37 / F-23: an EXISTING 'security' workspace was created back when
    // Security was a floor row (removed in 0022bc69, "engineering in, security
    // out"). That workspace must keep routing security work to itself instead
    // of falling to General Task — but Security must NOT rejoin the floor.
    // A supplemental hint is exactly that: it enriches a workspace of this
    // name (buildDefaultMap) and never appears in DEFAULT_DEPARTMENTS, so the
    // 26-row floor and every canonical count stay unchanged.
    id: 'security',
    name: 'Security',
    purpose:
      'Security monitoring, incident response, credential auditing, access control, threat detection, vulnerability management, and compliance audits. Hint-only: enriches an existing Security workspace; it is not part of the 26-department floor.',
    keywords: [
      'security',
      'incident',
      'breach',
      'access',
      'credentials',
      'credential',
      'anomaly',
      'monitor',
      'monitoring',
      'hygiene',
      '2fa',
      'mfa',
      'threat',
      'vulnerability',
      'patch',
      'firewall',
      'audit',
      'compliance audit',
      'intrusion',
      'phishing',
      'malware',
      'ransomware',
      'zero-day',
      'pen test',
      'penetration test',
      'soc',
      'siem',
      'alert',
      'revoke',
      'rotate key',
      'api key',
      'secret',
      'token rotation',
      'ip block',
      'acl',
      'permission scope',
      'least privilege',
      'access control',
    ],
    agentRoles: [
      'Security Monitor',
      'Incident Responder',
      'Credential Auditor',
      'Security Agent',
      'Security Analyst',
      'Threat Analyst',
      'Compliance Auditor',
      'Access Control Specialist',
    ],
    priority: 9,
  },
];
