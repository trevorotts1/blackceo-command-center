// Imported by middleware and the route. Keep the method list in one place.
export const actions={
 PORTAL:['portal'],
 WRITER:['render','art','page-task','workflow-approval','notices','fence','deployment','claim','progress'],
 EVENT:['receiver-status','events/inbound','events/outcomes','signed-inbound'],
 HISTORY:['history/inbound','history/outcomes','history/sync'],
 VISIT:['visits'], REVIEW:['certify','reconcile'], DISPATCH:['launch','opened'],
 LAUNCH:[]
} satisfies Record<string,string[]>;
export type Role=keyof typeof actions;
export function serviceRole(action:string){
 return (Object.keys(actions) as Role[]).find(role=>(actions[role] as string[]).includes(action));
}

export function serviceCookieAllowed(cookie:string|null){
 if(cookie===null)return true;
 const parts=cookie.split(';').map(part=>part.trim()).filter(Boolean);
 return parts.length>0&&parts.every(part=>part.split('=')[0].trim()==='CF_Authorization');
}
