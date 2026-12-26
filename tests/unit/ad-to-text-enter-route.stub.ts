import {createHash} from 'node:crypto'
const st:any=globalThis;
const s=()=>st.__enterWallTest;
export const cookie='__Host-ats';
export const headers={'Cache-Control':'private, no-store'};
export const origin=()=>s().atsOrigin;
export function check(v:any){if(!v)throw new Error('denied')}
export function hex(v:any){return typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)}
export function hash(v:any){return createHash('sha256').update(v).digest('hex')}
export function random(){s().rand++;return s().rand.toString(16).padStart(64,'f')}
export function db(){return {query:async(sql:string,args:any[])=>{s().queries.push(sql);if(!sql.startsWith('DELETE FROM launches'))return {rows:[]};const id=args[0];const row=s().rows.get(id);if(!row)return {rows:[]};if(row.expires<=Date.now()||!row.active||row.epoch!==row.installationEpoch)return {rows:[]};s().rows.delete(id);return {rows:[row]}}}}
export async function read(req:any){return Buffer.from(await req.text())}
export function open(_p:any){return JSON.stringify(s().openReturn)}
export function seal(){return 'sealed'}