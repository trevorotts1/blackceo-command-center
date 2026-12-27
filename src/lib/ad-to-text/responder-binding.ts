import {type Profile,digest,permitsNativeResponder,requireThat} from './store';
import {scope} from './service-auth';

type Data=Record<string,unknown>;
const denied='Keep the existing conversation responder. Confirm its installation before activation.';
export function external(value:unknown):value is 'openclaw'|'crm_sender_pro' {
 return value==='openclaw'||value==='crm_sender_pro';
}

// Match crm.journal.digest on the verified operator's ats.responder-binding.v1.
// The signed deployment grants the authority. This digest pins the worker to it.
export function responderBinding(p:Profile) {
 const selected=p.conversationResponder;
 if(!Object.hasOwn(p,'conversationResponder')||!external(selected))return;
 const entries=Object.entries(scope(p)).filter(([key])=>key!=='permissionRevision').sort(([a],[b])=>a<b?-1:a>b?1:0);
 requireThat(entries.every(([,v])=>typeof v==='string'&&!!v&&v===v.trim()),denied,409);
 const record={conversationResponder:selected,schema:'ats.responder-binding.v1',scope:Object.fromEntries(entries)};
 return {conversationResponder:selected,responderDigest:digest(JSON.stringify(record))};
}
export function responderMatches(p:Profile,job:Data){
 const binding=responderBinding(p);
 if(!binding)return permitsNativeResponder(p)&&!Object.hasOwn(job,'conversationResponder')&&!Object.hasOwn(job,'responderDigest');
 return binding.conversationResponder===job.conversationResponder && binding.responderDigest===job.responderDigest;
}
export function requireResponder(p:Profile,job:Data){
 requireThat(responderMatches(p,job),denied,409);
}
export function verifyResponderBindings(job:Data,saved:Data,complete=true){
 if(!external(job.conversationResponder)){
  requireThat(!Object.hasOwn(saved,'conversationResponder'),denied,409);
  return;
 }
 requireThat(['agentId','agentName','translationReceipt'].every(k=>!Object.hasOwn(saved,k)),denied,409);
 for(const k of ['conversationResponder','responderDigest']){
  requireThat(!complete&&!Object.hasOwn(saved,k)||saved[k]===job[k],denied,409);
 }
 if(complete)requireThat(saved.workflowApi==='managed'&&saved.workflowDriver==='skill44-draft',denied,409);
}
