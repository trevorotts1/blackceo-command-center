import type {NextRequest} from 'next/server';
import {resolveTenantContext} from '@/lib/auth/tenant-context';
import {ownerSubjectForChatId} from '@/lib/auth/owner-login';
import {verifyCsrfToken,CSRF_COOKIE_NAME} from '@/lib/csrf-protection';
import {boundOrigin,digest,profile,setup,requireThat,campaign} from './store';
import {launch} from './launch';

import {adToTextHelp,parseAdToTextIntent} from './intent.mjs';

type Intent = NonNullable<ReturnType<typeof parseAdToTextIntent>>;

// Both entry styles use the same private launcher. Never store a one-time ticket in chat.
export async function campaignCommand(req:NextRequest,input:Intent|string,sessionId:string){
 const intent = typeof input === 'string' ? parseAdToTextIntent(input) : input;
 if(!intent || intent.verb==='help')return adToTextHelp;
 const {verb,id}=intent;
 requireThat(verb==='resume'||verb==='export'||(verb==='new'&&!id),'Choose a campaign action.');
 requireThat(process.env.AD_TO_TEXT_ENABLED==='1','This tool is turned off.',404);
 const t=await resolveTenantContext(req),p=profile(t.companyId),base=boundOrigin(p,t);
 requireThat(base?.protocol==='https:'&&base.hostname===t.host&&base.origin===req.headers.get('origin')
   &&t.installationId===p.installationId&&t.subject!=='operator:api'&&(t.subject===p.ownerSubject||t.email===p.ownerSubject||t.subject===ownerSubjectForChatId(p.ownerChatId))
   &&await verifyCsrfToken(req.cookies.get(CSRF_COOKIE_NAME)?.value),'Open your own Command Center.',403);
 const db=setup(),origin=base.origin;
 return db.transaction(()=>{
  requireThat(db.prepare('SELECT 1 FROM workspaces WHERE id=? AND company_id=? AND archived_at IS NULL').get(p.workspaceId,p.companyId),'Workspace unavailable.');
  if(id)campaign(db,p,id);
  if(verb==='export'){
   return id?'Open your campaign and choose Download Other AI Playbook. '+origin+'/ad-to-text?campaignId='+encodeURIComponent(id):
    'Choose a campaign and select Download Other AI Playbook. '+origin+'/ad-to-text';
  }
  if(verb==='resume'&&!id)return 'Open Ad to Text to choose a saved campaign or start a new one. '+origin+'/ad-to-text';
  const eventId=digest(JSON.stringify(['ceo',p.ownerSubject,p.workspaceId,sessionId,verb,id,Math.floor(Date.now()/120000)]));
  const opened=launch(db,p,'ceo',{eventId,campaignId:id},origin);
  requireThat('campaignId' in opened&&opened.campaignId,'Open the campaign list.');
  return 'Open your campaign in Command Center. '+origin+'/ad-to-text?campaignId='+encodeURIComponent(opened.campaignId);
 }).immediate();
}
