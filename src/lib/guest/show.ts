/**
 * Podcast guest mini app (F24): the show record behind the guest branding.
 *
 * The guest pages carry the host's photo, colors and wording so the move from
 * the survey feels like the same show:
 *   - show name and host name come from the invitation's job row
 *     (podcast_jobs.show_name, podcast_jobs.host_name), falling back to the
 *     invitation's show_name;
 *   - photo and colors come from the box's brand record (the client tenant
 *     record, then company-config.json), the same source the Command Center
 *     itself is themed from (BrandTheme); BLACKCEO_GREEN is the house default;
 *   - wording is the guest copy in the pages, which names the show and host.
 * Every value is validated before it reaches a style or an img src.
 */

import { getClientContext } from '@/lib/clients';
import { loadCompanyConfig } from '@/lib/company-config';
import { getPodcastReadDb } from '@/lib/podcast/db';
import { BLACKCEO_GREEN, normalizeHex } from '@/lib/branding';

export interface GuestShow {
  showName: string;
  hostName: string | null;
  hostPhotoUrl: string | null;
  primaryColor: string;
  secondaryColor: string | null;
}

export interface GuestJobProfile {
  showName: string | null;
  hostName: string | null;
  firstName: string | null;
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safePhotoUrl(value: unknown): string | null {
  const url = cleanText(value);
  if (!url) return null;
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** The invitation's job profile: show name, host name and the guest's first name. Read only. */
export function readGuestJobProfile(jobId: string | null): GuestJobProfile {
  const empty: GuestJobProfile = { showName: null, hostName: null, firstName: null };
  if (!jobId) return empty;
  const db = getPodcastReadDb();
  if (!db) return empty;
  try {
    const row = db
      .prepare('SELECT show_name, host_name, submitter_first_name FROM podcast_jobs WHERE job_id = ?')
      .get(jobId) as
      | { show_name: string | null; host_name: string | null; submitter_first_name: string | null }
      | undefined;
    if (!row) return empty;
    let firstName = cleanText(row.submitter_first_name);
    if (!firstName) {
      // The survey payload keeps first_name even when the job row's mirror is empty.
      try {
        const payload = db
          .prepare('SELECT payload_json FROM podcast_job_payloads WHERE job_id = ?')
          .get(jobId) as { payload_json: string } | undefined;
        if (payload?.payload_json) {
          const parsed = JSON.parse(payload.payload_json) as { first_name?: unknown };
          firstName = cleanText(parsed.first_name);
        }
      } catch {
        /* payload unreadable: leave first name empty */
      }
    }
    return {
      showName: cleanText(row.show_name),
      hostName: cleanText(row.host_name),
      firstName,
    };
  } catch {
    return empty;
  }
}

/** Resolve the guest-facing show record for one invitation's job. */
export async function loadGuestShow(jobId: string | null, fallbackShowName: string | null): Promise<GuestShow> {
  const job = readGuestJobProfile(jobId);
  const company = loadCompanyConfig();
  let client: Awaited<ReturnType<typeof getClientContext>> = null;
  try {
    client = await getClientContext();
  } catch {
    client = null;
  }
  const showName =
    job.showName || cleanText(fallbackShowName) || cleanText(client?.name) || cleanText(company.companyName) || 'This show';
  const hostName = job.hostName;
  const hostPhotoUrl = safePhotoUrl(client?.logo_url || company.logoUrl);
  const primaryColor =
    normalizeHex(client?.brand_color || company.brandPrimaryColor || '') ?? BLACKCEO_GREEN;
  const secondaryColor = normalizeHex(client?.brand_secondary_color || company.brandSecondaryColor || '');
  return { showName, hostName, hostPhotoUrl, primaryColor, secondaryColor };
}
