/**
 * funnel-board-adopt.ts (K04): tuck the ad-run and page-build cards inside.
 *
 * A stored step event may name a Skill 48 job id (`links.ad_job_id`) or a
 * Skill 6 build card id (`links.build_card_id`). The ad run's own cards go
 * under the campaign's "Ads" stage card and the build card under its "Pages"
 * stage card, in the same company only. The stage card's detail then carries
 * "<n> pieces inside, <m> done".
 *
 * This never moves a card, changes a status, dispatches or sends anything.
 * Running it again writes nothing the second time.
 */
import { v4 as uuidv4 } from 'uuid';
import { queryOne, run, transaction } from '@/lib/db';
import { getAdCampaign } from '@/lib/ad-campaigns';
import type { TaskStatus } from '@/lib/types';

export interface AdoptResult {
  attached: string[];
  skipped: string[];
}

type CardRow = {
  id: string;
  title: string;
  status: TaskStatus;
  parent_task_id: string | null;
  workspace_id: string | null;
  campaign_id: string | null;
};

type StageCard = { id: string; description: string | null };

const CARD_COLUMNS = 'id, title, status, parent_task_id, workspace_id, campaign_id';
const PIECES_SUFFIX = /\n?\d+ pieces? inside, \d+ done$/;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readLinks(event: { links?: unknown }): { adJobId: string | null; buildCardId: string | null } {
  const links = event && typeof event === 'object' ? event.links : null;
  if (!links || typeof links !== 'object' || Array.isArray(links)) return { adJobId: null, buildCardId: null };
  const l = links as Record<string, unknown>;
  return { adJobId: text(l.ad_job_id) || null, buildCardId: text(l.build_card_id) || null };
}

function readCard(id: string): CardRow | null {
  return (
    queryOne<CardRow>(
      `SELECT ${CARD_COLUMNS} FROM tasks WHERE id = ?`,
      [id],
    ) ?? null
  );
}

function readStage(campaignId: string, key: 'ads' | 'pages'): StageCard | null {
  return (
    queryOne<StageCard>(
      `SELECT id, description FROM tasks
        WHERE id = ? AND campaign_id = ? AND source = 'funnel-campaign'`,
      [`${campaignId}:${key}`, campaignId],
    ) ?? null
  );
}

/**
 * The same-company rule copied from POST /api/tasks/ingest's parent check:
 * the card's own workspace or its durable creation identity names this
 * company. A card with no workspace proof may also be tied to this company by
 * the campaign row it was created under (an ad run's cards share its campaign).
 */
function cardInCompany(card: CardRow, companyId: string): boolean {
  const workspace = card.workspace_id
    ? queryOne<{ company_id: string | null }>('SELECT company_id FROM workspaces WHERE id = ?', [card.workspace_id])
    : undefined;
  const workspaceCompany = workspace?.company_id ?? null;
  if (workspaceCompany === companyId) return true;
  const key = queryOne<{ task_id: string }>(
    'SELECT task_id FROM task_request_keys WHERE task_id = ? AND company_id = ? LIMIT 1',
    [card.id, companyId],
  );
  if (key) return true;
  if (workspaceCompany) return false; // sits on another company's board
  if (card.campaign_id) {
    const campaign = queryOne<{ company_id: string | null }>(
      'SELECT company_id FROM campaigns WHERE id = ?',
      [card.campaign_id],
    );
    if (campaign?.company_id === companyId) return true;
  }
  return false;
}

function shortTitle(title: string): string {
  return title.length > 80 ? `${title.slice(0, 77)}...` : title;
}

/** One plain line in the stage card's history, written once per cause. */
function noteSkip(stageCardId: string, subject: string, message: string, reason: string, now: string): void {
  const existing = queryOne<{ id: string }>(
    `SELECT id FROM task_activities
      WHERE task_id = ? AND json_valid(metadata)
        AND json_extract(metadata, '$.kind') = 'funnel_adopt_skip'
        AND json_extract(metadata, '$.subject') = ?
        AND json_extract(metadata, '$.reason') = ?
      LIMIT 1`,
    [stageCardId, subject, reason],
  );
  if (existing) return;
  run(
    `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
     VALUES (?, ?, NULL, 'comment', ?, ?, ?)`,
    [uuidv4(), stageCardId, message, JSON.stringify({ kind: 'funnel_adopt_skip', subject, reason }), now],
  );
}

/** "<n> pieces inside, <m> done", or null while nothing sits inside. */
function piecesLine(stageCardId: string): string | null {
  const row = queryOne<{ total: number; done: number | null }>(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done
       FROM tasks WHERE parent_task_id = ?`,
    [stageCardId],
  );
  const total = row?.total ?? 0;
  if (total === 0) return null;
  return `${total} ${total === 1 ? 'piece' : 'pieces'} inside, ${row?.done ?? 0} done`;
}

/** Keep the stage card's detail line true; write only when it changed. */
function refreshStageDetail(stage: StageCard, now: string): void {
  const current =
    queryOne<{ description: string | null }>('SELECT description FROM tasks WHERE id = ?', [stage.id])?.description ?? null;
  const base = (current ?? '').replace(PIECES_SUFFIX, '');
  const line = piecesLine(stage.id);
  const next = line ? (base ? `${base}\n${line}` : line) : base || null;
  if (next === current) return;
  run('UPDATE tasks SET description = ?, updated_at = ? WHERE id = ?', [next, now, stage.id]);
}

function attachCards(
  stage: StageCard,
  cards: CardRow[],
  companyId: string,
  now: string,
  result: AdoptResult,
): void {
  for (const card of cards) {
    if (card.id === stage.id) {
      noteSkip(stage.id, card.id, `Left card "${shortTitle(card.title)}" (${card.id}) alone: it is the stage card itself.`, 'own_stage', now);
      result.skipped.push(card.id);
      continue;
    }
    if (!cardInCompany(card, companyId)) {
      noteSkip(stage.id, card.id, `Left card "${shortTitle(card.title)}" (${card.id}) alone: it belongs to another company.`, 'other_company', now);
      result.skipped.push(card.id);
      continue;
    }
    if (card.parent_task_id === stage.id) continue; // already tucked in
    if (card.parent_task_id) {
      noteSkip(stage.id, card.id, `Left card "${shortTitle(card.title)}" (${card.id}) alone: it is already under another parent.`, 'other_parent', now);
      result.skipped.push(card.id);
      continue;
    }
    const changed = run('UPDATE tasks SET parent_task_id = ? WHERE id = ? AND (parent_task_id IS NULL OR parent_task_id = \'\')', [
      stage.id,
      card.id,
    ]);
    if (changed.changes > 0) result.attached.push(card.id);
  }
}

/**
 * Tucks the cards a step event links to under their matching stage card.
 * Called by funnel-board.applyStepEvent after the stage card exists; also safe
 * to call directly. Returns the card ids attached and the card ids left alone.
 */
export function adoptLinkedCards(
  event: { links?: unknown; [key: string]: unknown },
  companyId: string,
  campaignId: string,
  now: string,
): AdoptResult {
  const result: AdoptResult = { attached: [], skipped: [] };
  const { adJobId, buildCardId } = readLinks(event);
  if (!adJobId && !buildCardId) return result;

  return transaction(() => {
    if (adJobId) {
      const ads = readStage(campaignId, 'ads');
      if (ads) {
        const found = getAdCampaign(adJobId, { companyId });
        if (found.campaign) {
          const cards = found.cards
            .map((c) => readCard(String(c.id)))
            .filter((c): c is CardRow => c !== null);
          attachCards(ads, cards, companyId, now, result);
          refreshStageDetail(ads, now);
        } else {
          const row = queryOne<{ company_id: string | null }>(
            'SELECT company_id FROM campaigns WHERE id = ?',
            [adJobId],
          );
          if (row?.company_id && row.company_id !== companyId) {
            noteSkip(
              ads.id,
              `ad_run:${adJobId}`,
              `Left ad run "${adJobId}" alone: its cards belong to another company.`,
              'other_company',
              now,
            );
          }
        }
      }
    }

    if (buildCardId) {
      const pages = readStage(campaignId, 'pages');
      if (pages) {
        const card = readCard(buildCardId);
        if (card) attachCards(pages, [card], companyId, now, result);
        refreshStageDetail(pages, now);
      }
    }

    return result;
  });
}
