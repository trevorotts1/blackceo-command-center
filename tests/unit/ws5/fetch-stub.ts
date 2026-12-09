/**
 * WS5 step 1 — one fetch stub for the three screen renders, answering every
 * URL the screens call from the seeded database (never a restated array).
 */
import { workspacesStats, canonicalIdentities, rosterCount } from './seed-db';

type Payload = { status?: number; body: unknown };

export function makeFetch(dbPath: string) {
  const stats = workspacesStats(dbPath);
  const identities = canonicalIdentities(dbPath);
  const { roster, specialists } = rosterCount();
  const heads = stats
    .filter((w) => w.department_group)
    .map((w) => ({
      department: w.department_group as string,
      headTitle: (w.head_agent_name as string | null) ?? null,
    }));
  const calls: string[] = [];

  // The specialty rows the seats-to-filled workspaces test feeds /api/agents:
  // the exact defect shape (a raw row count the roster must never be read from).
  const specialistAgents = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `specialist-${i}` }));

  const stub = async (input: unknown): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    const p = resolve(url);
    return {
      ok: (p.status ?? 200) < 400,
      status: p.status ?? 200,
      json: async () => p.body,
    } as unknown as Response;
  };

  function resolve(url: string): Payload {
    if (url.startsWith('/api/workspaces')) return { body: stats };
    if (url.startsWith('/api/agents')) return { body: { agents: [{ id: 'main' }, ...specialistAgents(specialists)] } };
    if (url.startsWith('/api/openclaw/sessions')) return { body: [] };
    if (url.startsWith('/api/departments')) return { body: { success: true, departments: heads, roster_agent_count: roster } };
    if (url.startsWith('/api/interview/canonical-departments')) return { body: { mandatory: identities, universal_primary_vertical: [], floor: identities.length } };
    if (url.startsWith('/api/tasks')) return { body: [] };
    if (url.startsWith('/api/company-health')) {
      return { body: { score: null, grade: null, departments: [], worstTrending: [], generatedAt: '', windowDays: 30, windowStart: '', windowEnd: '', windowedTaskCounts: { created: 0, completed: 0 }, windowedCompletionRate: null, activeAgentCount: 0, companyInputBreakdown: {}, allTime: { totalTasks: 0, completedTasks: 0, completionRate: null }, attentionItems: [], attentionCount: 0 } };
    }
    if (url.startsWith('/api/company')) return { body: { name: 'Operator' } };
    if (url.startsWith('/api/clients')) return { body: [] };
    if (url.startsWith('/api/system/status') || url.startsWith('/api/health')) return { body: { status: 'ok' } };
    return { body: [] };
  }

  return { stub, calls, stats, identities, heads, roster, specialists };
}
