import './_isolated-db';
import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {campaign,create,setup,type Profile} from '../../src/lib/ad-to-text/store';
import {draft,submit} from '../../src/lib/ad-to-text/jobs';

const p:Profile={conversationResponder:'native_ghl',enabled:true,permissionRevision:'first',pilotOnly:false,tenantId:'sample-tenant',commandOrigin:'https://private.example',companyId:'example',ownerSubject:'owner',ownerChatId:'private',workspaceId:'sales',
 locationId:'demo',installationId:'local',domain:'page.example',lines:['+12025550123'],calendars:[],
 companyName:'Example',locationName:'Demo',guideBase:'',publicBase:'https://visits.example/api/ad-to-text'};

// Save the typed path, then press Build.
function saveThenBuild(path:string){
 const db=setup(new Database(':memory:'));
 try{
  const c=create(db,p,{offer:'Consultation',audience:'Local owners',goal:'guide',price:'100',facts:'One session',
   nextStep:'Read the details',destination:'https://offer.example/',owner:'Sales',backupOwner:'Support',
   draft:'Can I learn more?',voice:'Warm',reply:'How can I help?',objection:'Listen',style:'2',founder:'Sample',timeZone:'UTC'});
  draft(db,c,{revision:c.revision,step:1,answers:{...JSON.parse(c.answers),path}});
  const saved=campaign(db,p,c.id);
  const stored:string=JSON.parse(saved.answers).path;
  const build=()=>submit(db,saved,p,{revision:saved.revision,capCents:0,
   approvals:{plan:true,nativeTranslation:true,crmWrites:true,publish:true,paidGeneration:false}});
  return {stored,build:()=>{build();}};
 }finally{process.nextTick(()=>db.close());}
}

describe('Ad to Text page path',()=>{
 it('adds the one missing leading slash at save, so Build accepts it',()=>{
  for(const [typed,want] of [['guide-pilot','/guide-pilot'],['Guide_2','/Guide_2'],['/guide-pilot','/guide-pilot']]){
   const {stored,build}=saveThenBuild(typed);
   assert.equal(stored,want);
   assert.doesNotThrow(build);
  }
 });
 it('leaves every other shape as typed and Build still refuses it',()=>{
  for(const typed of ['guide pilot',' guide-pilot','guide-pilot ','/guide pilot','//guide-pilot','guide//pilot','guide/pilot',
   '.','..','./guide','../guide','guide.html','page.example/guide-pilot','https://page.example/guide-pilot','guide?a=1','']){
   const {stored,build}=saveThenBuild(typed);
   assert.equal(stored,typed);
   assert.throws(build,/valid page address|fill in all the details/,typed);
  }
 });
});
