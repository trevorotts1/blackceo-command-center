import {signed,check,hash,seal,open,db,headers,refuse} from '@/lib/core'
import {render} from '@/lib/render'
export async function POST(req:Request){
 try{
  const {a,b}=await signed(req,'render')
  check(typeof b.runId==='string'&&/^[0-9a-f-]{36}$/.test(b.runId)&&b.job?.companyName===a.business)
  const digest=hash(JSON.stringify([b.job,b.photoUrl])),label='page/'+a.id+'/'+b.runId+'/'+digest
  const pinned=async()=> (await db().query('SELECT input_hash,fragment FROM pages WHERE installation=$1 AND run=$2',[a.id,b.runId])).rows[0]
  let row=await pinned()
  if(!row){
   const fragment=await render(b.job,b.photoUrl)
   check(fragment&&Buffer.byteLength(fragment)<1048576,413)
   await db().query('INSERT INTO pages (installation,run,input_hash,fragment) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [a.id,b.runId,digest,seal(label,fragment)])
   row=await pinned()
  }
  check(row?.input_hash===digest,409)
  return Response.json({fragment:open(label,row.fragment).toString()},{headers})
 }catch(e){return refuse(e)}
}
