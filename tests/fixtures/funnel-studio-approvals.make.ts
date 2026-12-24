/**
 * Makes funnel-studio-approvals.json with Funnel Studio's own code: its askApproval and
 * decideApproval build every record and its approvalDisplay the lines it shows. Nothing here
 * is a copy of their shape. Run it again when the app's approval changes:
 *   node --import tsx tests/fixtures/funnel-studio-approvals.make.ts <funnel-studio checkout>
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const FIXTURE = path.join(process.cwd(), 'tests/fixtures/funnel-studio-approvals.json');
const COMPANY = 'company-from-app';
const LOCATION = 'location_f121';
const RUN = 'run_f121';
const EMOJI = String.fromCodePoint(0x1f642);

export function appModule(checkout: string, file: string): Promise<any> {
  return import(pathToFileURL(path.resolve(checkout, 'apps/web/src/lib', file)).href);
}

export interface AppApprovalSample { name: string; approval: Record<string, any>; lines: string[] }

export async function buildAppApprovals(checkout: string): Promise<AppApprovalSample[]> {
  const app = await appModule(checkout, 'approvals.ts');
  const store = new app.MemoryApprovalsStore();
  const pages = new app.MemoryPublishRecordSource();
  const now = new Date('2026-12-23T12:00:00Z');
  const version = (letter: string) => ({
    version: letter,
    version_name: `Version ${letter}`,
    look: letter === 'A' ? 'passed' : 'round 2 of 3',
    look_lines: letter === 'A' ? [] : ['The button is hard to read.', 'x'.repeat(300)],
    narrow_picture_ref: `media_${letter}_phone`,
    wide_picture_ref: letter === 'A' ? `media_${letter}_desktop` : null,
    measured_checks: [
      { check_name: 'Page checks', passed: true, detail: null },
      { check_name: 'Contrast', passed: letter === 'A', detail: 'x'.repeat(300) },
    ],
  });
  pages.seed(COMPANY, LOCATION, RUN, ['solo', 'duo', 'team', 'main'].map((key) => ({
    page_id: `${RUN}:${key}`,
    page_name: `The ${key} page`,
    address: `https://www.example.com/${key}`,
    split: key === 'main' ? null : 'Even split, 50 percent each',
    versions: key === 'main' ? [version('A')] : [version('A'), version('B')],
  })));

  const samples: AppApprovalSample[] = [];
  const keep = (name: string, approval: Record<string, any>) =>
    samples.push({ name, approval, lines: app.approvalDisplay(approval).lines });
  const ask = async (name: string, patch: Record<string, unknown>) => {
    const { approval } = await app.askApproval(
      {
        request_key: name,
        location_id: LOCATION,
        run_id: RUN,
        request: {
          kind: 'plan_build', action: 'campaign.build', object: { kind: 'campaign', id: RUN },
          plan: 'Build the campaign for solo owners.', audience: 'Solo owners', amount: null,
          expires_at: '2099-01-01T00:00:00Z', undo: 'The draft stays as it is.', ...patch,
        },
      },
      { companyId: COMPANY, store, publishRecords: pages, events: null, now },
    );
    keep(name, approval);
    return approval;
  };
  const followUp = { action: 'follow_up.draft', object: { kind: 'workflow', id: `${RUN}:solo` } };
  const once = await ask('follow_up_once', { ...followUp, plan_answers: { publish: 'DRAFT', reentry: 'ONCE' } });
  const many = await ask('follow_up_many', { ...followUp, plan_answers: { publish: 'DRAFT', reentry: 'ALLOW-MULTIPLE' } });
  await ask('longest_words', {
    plan: `${EMOJI.repeat(100)}${'w'.repeat(2392)} the end`, // 2500 characters, an emoji counted as one
    audience: EMOJI.repeat(300),
    undo: 'u'.repeat(300),
  });
  await ask('publish_all_pages', { kind: 'publish', action: 'page.publish', object: { kind: 'funnel', id: RUN, revision: 3 } });
  await ask('paid_asset_budget', { kind: 'paid_asset_budget', action: 'pictures.make', amount: { amount_minor: 2500, currency: 'USD' } });
  await ask('paid_launch', { kind: 'paid_launch', action: 'ads.launch', amount: { amount_minor: 0, currency: 'USD' } });
  await ask('paid_launch_no_amount', { kind: 'paid_launch', action: 'ads.launch' });
  for (const kind of ['automation_write', 'traffic_routing', 'report_delivery']) await ask(kind, { kind });

  for (const [approval, decision] of [[once, 'approved'], [many, 'changes_requested']] as const) {
    const decided = await app.decideApproval({
      store, companyId: COMPANY, approvalId: approval.approval_id, decision, actor: { kind: 'owner', id: 'owner_f121' },
      decidedIn: 'app', now, runApprovedAction: () => {}, events: null,
    });
    keep(`${decision}_in_the_app`, decided.approval);
  }
  return samples;
}

if (process.argv[1]?.endsWith('funnel-studio-approvals.make.ts')) {
  void buildAppApprovals(process.argv[2]).then((samples) => fs.writeFileSync(FIXTURE, `${JSON.stringify(samples, null, 1)}\n`));
}
