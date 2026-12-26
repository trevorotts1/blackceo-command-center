import {isCurrentOwnerSession} from '@/lib/auth/owner-session-current';
import type {TenantSessionKind} from '@/lib/auth/tenant-context';

export type OwnerAccessIdentity={subject:string;email?:string|null;installationId:string;tenantId:string;companyId:string;sessionKind?:TenantSessionKind|null};
export type OwnerAccessProfile={ownerSubject:string;installationId:string;tenantId:string;companyId:string;ownerChatId:string};

/** Shared Ad to Text owner gate: approved Access-email path + live scoped owner session. */
export function isAdToTextOwner(identity:OwnerAccessIdentity,profile:OwnerAccessProfile,host:string):boolean{
 if(identity.subject==='operator:api')return false;
 if(!profile.ownerChatId||!profile.tenantId)return false; // the signed profile pin is required on the ATS session path
 if(identity.installationId!==profile.installationId||identity.tenantId!==profile.tenantId||identity.companyId!==profile.companyId)return false;
 if(identity.sessionKind!=null){
  // Any signed session kind must be exactly owner; interview/legacy never qualify.
  if(identity.sessionKind!=='owner')return false;
  return isCurrentOwnerSession({subject:identity.subject,sessionKind:identity.sessionKind,installationId:identity.installationId,tenantId:identity.tenantId,companyId:identity.companyId,host},profile.ownerChatId);
 }
 // No session cookie: approved Access-only identity (and legacy ownerSubject-as-subject).
 return identity.subject===profile.ownerSubject||identity.email===profile.ownerSubject;
}