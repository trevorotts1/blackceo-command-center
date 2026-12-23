/**
 * funnel-card-link.ts (K02): what a funnel-campaign card shows to open its campaign.
 *
 * The card carries its run in `campaign_id`: K01 stores `ufa-<run id>`, or
 * `ufa-<company id>:<run id>` when another company already holds the plain id.
 * The address comes only from funnel-surfaces.ts (`funnelOpenPath`); nothing
 * here writes a route. The "Run from" line is K01's and the tucked-pieces
 * line is K04's, both already in the card's description.
 */
import { funnelOpenPath } from './funnel-surfaces';

export const FUNNEL_CAMPAIGN_SOURCE = 'funnel-campaign';

/** The card fields this module reads. Kept local so a client component never imports the server board. */
export interface FunnelCardTask {
  source?: string | null;
  campaign_id?: string | null;
  description?: string | null;
}

export interface FunnelCardLinkInfo {
  href: string;
  runFrom: string | null;
  pieces: string | null;
}

const RUN_FROM_LINE = /^Run from: [^\n]+$/m;
const PIECES_LINE = /^\d+ pieces? inside, \d+ done$/m;

export function isFunnelCampaignCard(task: Pick<FunnelCardTask, 'source'> | null | undefined): boolean {
  return !!task && task.source === FUNNEL_CAMPAIGN_SOURCE;
}

/** The run id inside a funnel card's campaign id, or null for any other id. */
export function runIdFromCampaignId(campaignId: string | null | undefined): string | null {
  const id = typeof campaignId === 'string' ? campaignId.trim() : '';
  if (!id.startsWith('ufa-')) return null;
  const tail = id.slice('ufa-'.length);
  if (!tail) return null;
  // `ufa-<company id>:` names no run; the run id may hold colons, so only a trailing one is refused.
  return tail.endsWith(':') ? null : tail;
}

/** Where "Open campaign" leads, straight from funnel-surfaces.ts. */
export function funnelCardHref(campaignId: string | null | undefined): string | null {
  const runId = runIdFromCampaignId(campaignId);
  return runId ? funnelOpenPath(encodeURIComponent(runId)) : null;
}

/** The "Run from: <door>" line K01 writes in the card's description. */
export function funnelRunFromLine(description: string | null | undefined): string | null {
  const line = typeof description === 'string' ? description.match(RUN_FROM_LINE) : null;
  return line ? line[0] : null;
}

/** The "<n> pieces inside, <m> done" line K04 adds to a stage card's description. */
export function funnelPiecesLine(description: string | null | undefined): string | null {
  const line = typeof description === 'string' ? description.match(PIECES_LINE) : null;
  return line ? line[0] : null;
}

/** What the link shows for this card, or null when it is not a funnel card or has no run id. */
export function funnelCardLinkInfo(task: FunnelCardTask | null | undefined): FunnelCardLinkInfo | null {
  if (!task || !isFunnelCampaignCard(task)) return null;
  const href = funnelCardHref(task.campaign_id);
  if (!href) return null;
  return {
    href,
    runFrom: funnelRunFromLine(task.description),
    pieces: funnelPiecesLine(task.description),
  };
}
