let pgliteMod, socketMod
try { pgliteMod = await import('@electric-sql/pglite') } catch {}
try { socketMod = await import('@electric-sql/pglite-socket') } catch {}
const {PGlite} = pgliteMod ?? {}; const {PGLiteSocketServer} = socketMod ?? {}
if (!PGlite || !PGLiteSocketServer) throw new Error('PGlite / PGLiteSocketServer unavailable')
import {readFileSync,writeFileSync} from 'node:fs'
const [central, statePath, port, readyFile]=process.argv.slice(2)
const state=JSON.parse(readFileSync(statePath,'utf8')); const sc=state.authorization.scope
const db=new PGlite()
await db.exec("CREATE TABLE installations (id text PRIMARY KEY, scope jsonb NOT NULL, business text NOT NULL, owner_hash text NOT NULL, release_hash text NOT NULL, media_hash text NOT NULL, key_box text NOT NULL, key_hash text UNIQUE NOT NULL, epoch bigint NOT NULL DEFAULT 1, active boolean NOT NULL DEFAULT true, CHECK(id=scope->>'installationId' AND scope ?& ARRAY['installationId','tenantId','companyId','locationId','workspaceId','origin','permissionRevision'])); CREATE UNIQUE INDEX one_cc ON installations ((scope->>'origin')); CREATE UNIQUE INDEX one_tenant ON installations ((scope->>'tenantId')); CREATE UNIQUE INDEX one_location ON installations ((scope->>'locationId'));")
await db.exec(readFileSync(central+'/migration-owner-only-pilot-store.sql','utf8'))
await db.exec(readFileSync(central+'/migration-owner-only-pilot-observation-decision.sql','utf8'))
await db.query("INSERT INTO installations (id,scope,business,owner_hash,release_hash,media_hash,key_box,key_hash,epoch,active) VALUES ($1,$2::jsonb,'Owner-only synthetic',repeat('c',64),$3,repeat('d',64),'key-box',repeat('e',64),$4,true)",[sc.installationId,JSON.stringify({...sc,origin:sc.commandOrigin||sc.centralOrigin||'https://command.example'}),sc.activeReleaseDigest,sc.installationEpoch])
const portn=Number(port); const server=new PGLiteSocketServer({db,port:portn,host:'127.0.0.1'})
await server.start()
writeFileSync(readyFile,'ready')
console.log('READY '+portn)
process.on('SIGTERM',async()=>{await server.stop(); await db.close(); process.exit(0)})
setInterval(()=>{},1000)