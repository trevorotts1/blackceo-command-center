import { resolveTenantContext } from '../auth/tenant-context';
import { boundOrigin, profile } from './store';

export async function visibleAdToTextWorkspace(request: { headers: Headers }) {
  if (process.env.AD_TO_TEXT_ENABLED !== '1') return null;
  try {
    const identity = await resolveTenantContext(request);
    const owner = profile(identity.companyId);
    boundOrigin(owner,identity);
    if (identity.subject === 'operator:api' || (identity.subject !== owner.ownerSubject && identity.email !== owner.ownerSubject) || identity.installationId !== owner.installationId) return null;
    return { companyId: owner.companyId, workspaceId: owner.workspaceId };
  } catch {
    return null;
  }
}
