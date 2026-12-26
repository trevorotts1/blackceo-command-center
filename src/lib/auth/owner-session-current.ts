import {ownerLoginPreflight,ownerMappingPreflight} from './owner-mapping';
import {ownerSubjectForChatId} from './owner-login';
import {tenantRegistration,type TenantSessionKind} from './tenant-context';

export type CurrentOwnerSession={subject:string;sessionKind?:TenantSessionKind|null;installationId:string;tenantId:string;companyId:string;host:string};

/** The ONE local owner-session check: signed owner kind + live owner preflight + exact scope. */
export function isCurrentOwnerSession(s:CurrentOwnerSession,pinnedOwnerChatId?:string):boolean{
 if(s.sessionKind!=='owner')return false;
 let reg;try{reg=tenantRegistration(s.host)}catch{return false}
 if(s.installationId!==reg.installationId||s.tenantId!==reg.tenantId||s.companyId!==reg.companyId)return false;
 try{
  const live=ownerLoginPreflight(s.host);
  if(!live.ok)return false;
  if(pinnedOwnerChatId!==undefined&&live.ownerChatId!==pinnedOwnerChatId)return false;
  if(live.source==='owner-mapping'){
   const m=ownerMappingPreflight(s.host);
   if(!m.ok||m.mapping.ownerChatId!==live.ownerChatId||m.mapping.installationId!==s.installationId||m.mapping.tenantId!==s.tenantId||m.mapping.companyId!==reg.companyId)return false;
  }
  return s.subject===ownerSubjectForChatId(pinnedOwnerChatId ?? live.ownerChatId);
 }catch{return false}
}