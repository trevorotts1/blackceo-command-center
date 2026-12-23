'use server';

/**
 * The two reads the browser asks the server for outside the read route. Neither
 * writes anything. Identity comes from the request's own cookie, never an argument.
 */
import { headers } from 'next/headers';
import type { CampaignFactsAnswer } from '@/components/funnel-runs/records';
import { campaignFactsFor, funnelRunExistsFor } from './_lib/server';

/** Whether this client has a funnel run; the one fact the menu entry waits for. */
export async function funnelRunExists(): Promise<boolean> {
  return funnelRunExistsFor(new Headers(await headers()));
}

export async function readCampaignFacts(runId: string): Promise<CampaignFactsAnswer> {
  return campaignFactsFor(new Headers(await headers()), String(runId));
}
