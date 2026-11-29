import { createConnection } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir=path.dirname(fileURLToPath(import.meta.url));
const dataDir='/tmp/bmqa1129';
const db=new DatabaseSync(path.join(dataDir,'bridge.db'));
const socket=createConnection(path.join(dataDir,'bridged.sock'));
await new Promise((r,j)=>{socket.once('connect',r);socket.once('error',j)});
let next=0,buffer='';const waiting=new Map(),results=[];
socket.on('data',chunk=>{buffer+=chunk;while(buffer.includes('\n')){const at=buffer.indexOf('\n');const message=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);const pending=waiting.get(message.id);if(pending){waiting.delete(message.id);message.error?pending.reject(Object.assign(new Error(message.error.message),message.error)):pending.resolve(message.result)}}});
const rpc=(method,params)=>new Promise((resolve,reject)=>{const id=++next;const timer=setTimeout(()=>{waiting.delete(id);reject(new Error('QA timeout: '+method))},10000);waiting.set(id,{resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});socket.write(JSON.stringify({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})})+'\n')});
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value!==null&&typeof value==='object'?'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':JSON.stringify(value);
const hash=value=>'sha256:'+createHash('sha256').update(canonical(value)).digest('hex');
const record=(name,data)=>{results.push({name,...data});console.log(JSON.stringify({name,...data}))};
const expectError=async(fn)=>{try{return {unexpected:await fn()}}catch(e){return {code:e.code,error:e.message}}};
const now=()=>new Date().toISOString();
const manifest=(name,extra={})=>({name,intent:'QA fixture, no external messages',harness:'opencode',server:'qa-fixture',reads:['search_people'],writes:['send_note'],viewHtml:'<p>QA fixture</p>',...extra});
const draft=(id,appId,m)=>{db.prepare('INSERT OR REPLACE INTO personal_app_drafts(id,app_id,manifest,content_hash,created_at) VALUES(?,?,?,?,?)').run(id,appId,JSON.stringify(m),hash(m),now());return {draftId:id,contentHash:hash(m),allowWider:false}};
const bench=async(n=40)=>{for(let i=0;i<5;i++)await rpc('apps/list_apps');const ms=[];let bytes;for(let i=0;i<n;i++){const start=performance.now();const v=await rpc('apps/list_apps');ms.push(performance.now()-start);bytes=Buffer.byteLength(JSON.stringify(v));}const sorted=ms.toSorted((a,b)=>a-b);return {n,p50:sorted[Math.ceil(n*.5)-1],p95:sorted[Math.ceil(n*.95)-1],max:sorted.at(-1),responseBytes:bytes,ms}};
try{
  await rpc('protocol/handshake',{protocolVersion:{major:1,minor:64},client:{name:'mcp-app-qa',version:'1'},authToken:(await readFile(path.join(dataDir,'daemon.token'),'utf8')).trim()});
  const apps=await rpc('apps/list_apps');record('fresh-apps',{builtins:apps.apps.length,personal:apps.personal.length});
  record('latency-empty-catalogue',await bench());
  const a=manifest('QA messaging',{account:'personal',cwd:'/tmp/qa-personal'});const locked=await rpc('apps/lock_personal_app',draft('qa-draft','qa-messaging',a));record('native-lock',{kind:locked.kind,summary:locked.app});
  const b=manifest('QA messaging',{account:'work',cwd:'/tmp/qa-work'});const input=draft('qa-revision','qa-messaging',b);const widening=await rpc('apps/lock_personal_app',input);record('account-widening',{widening});
  const updated=await rpc('apps/lock_personal_app',{...input,allowWider:true});record('wider-lock-summary',{app:updated.app,exposesAccount:'account' in updated.app,exposesProject:'cwd' in updated.app});
  await rpc('apps/set_app_pinned',{id:'qa-messaging',pinned:true});await rpc('apps/set_app_enabled',{id:'qa-messaging',enabled:false});const off=await rpc('apps/list_apps');record('off-unpins',{entry:off.personal.find(p=>p.app.id==='qa-messaging')});await rpc('apps/set_app_enabled',{id:'qa-messaging',enabled:true});
  const generation=db.prepare('SELECT generation FROM personal_app_generations WHERE app_id=?').get('qa-messaging').generation;
  const openId='qa-open';const contentHash=hash(b);
  db.prepare("INSERT INTO personal_app_opens(open_id,owner,session_id,app_id,generation,version,content_hash,prefill,created_at) VALUES(?,'surface',NULL,?,?,?,?,NULL,?)").run(openId,'qa-messaging',generation,2,contentHash,now());
  const get={openId,contentHash};const opened=await rpc('apps/get_personal_app_open',get);record('open-identity',{keys:Object.keys(opened),name:opened.name,server:opened.server,exposesAccount:'account' in opened,exposesProject:'cwd' in opened});
  const call={...get,tool:'send_note',arguments:{text:'QA A',meta:{z:1,a:2}}};
  const offerA=await rpc('apps/call_personal_app_tool',call);const offerB=await rpc('apps/call_personal_app_tool',{...call,arguments:{text:'QA B'}});
  record('approval-replacement',{a:{kind:offerA.kind,argumentsJson:offerA.argumentsJson},b:{kind:offerB.kind,argumentsJson:offerB.argumentsJson},oldToken:await expectError(()=>rpc('apps/call_personal_app_tool',{...call,approvalToken:offerA.token})),pendingCount:db.prepare('SELECT count(*) n FROM personal_app_write_approvals WHERE open_id=?').get(openId).n});
  const prior=db.prepare("SELECT count(*) n FROM events WHERE source='personal_app'").get().n;
  db.prepare('UPDATE personal_app_write_approvals SET created_at=? WHERE token=?').run('2020-01-01T00:00:00.000Z',offerB.token);
  const expired=await expectError(()=>rpc('apps/call_personal_app_tool',{...call,approvalToken:offerB.token}));
  const after=db.prepare("SELECT count(*) n FROM events WHERE source='personal_app'").get().n;record('expired-approval-observability',{expired,eventRowsAdded:after-prior});
  record('owner-binding',{error:await expectError(()=>rpc('apps/get_personal_app_open',{...get,sessionId:'some-chat'}))});
  record('hash-binding',{error:await expectError(()=>rpc('apps/get_personal_app_open',{...get,contentHash:'sha256:'+('f'.repeat(64))}))});
  record('allowlist',{error:await expectError(()=>rpc('apps/call_personal_app_tool',{...call,tool:'send_unlisted'}))});
  record('argument-limit',{error:await expectError(()=>rpc('apps/call_personal_app_tool',{...call,arguments:{text:'x'.repeat(65536)}}))});
  const offer=await rpc('apps/call_personal_app_tool',call);await rpc('apps/set_app_enabled',{id:'qa-messaging',enabled:false});record('off-revokes-approval',{remainingApprovals:db.prepare('SELECT count(*) n FROM personal_app_write_approvals WHERE open_id=?').get(openId).n,result:await expectError(()=>rpc('apps/call_personal_app_tool',{...call,approvalToken:offer.token}))});
  await rpc('apps/delete_personal_app',{id:'qa-messaging'});record('delete-cleanup',{versions:db.prepare('SELECT count(*) n FROM personal_app_versions WHERE app_id=?').get('qa-messaging').n,opens:db.prepare('SELECT count(*) n FROM personal_app_opens WHERE app_id=?').get('qa-messaging').n});
  const times=[];
  for(const total of [10,50,100]){
    const current=db.prepare('SELECT count(distinct app_id) n FROM personal_app_versions').get().n;
    for(let i=current;i<total;i++){
      const appId='qa-bench-'+i;const m=manifest('QA app '+i,{viewHtml:'<p>'+('x'.repeat(128*1024))+'</p>'});
      db.prepare('INSERT INTO personal_app_versions(app_id,version,manifest,content_hash,locked_at) VALUES(?,1,?,?,?)').run(appId,JSON.stringify(m),hash(m),now());
      db.prepare('INSERT INTO personal_app_generations(app_id,generation,created_at) VALUES(?,?,?)').run(appId,randomUUID(),now());
    }
    const measured=await bench(30);record('latency-'+total+'-apps',{apps:total,htmlBytesEach:128*1024,...measured});times.push({apps:total,...measured});
  }
  // A single unreadable saved manifest must not silently become an empty catalogue in the UI.
  db.prepare("INSERT INTO personal_app_versions(app_id,version,manifest,content_hash,locked_at) VALUES('qa-broken',1,'{','sha256:invalid',?)").run(now());
  record('one-corrupt-app',{result:await expectError(()=>rpc('apps/list_apps'))});
  db.prepare("DELETE FROM personal_app_versions WHERE app_id='qa-broken'").run();
  await writeFile(path.join(dir,'logs','backend-results.json'),JSON.stringify(results,null,2));
}finally{socket.end();db.close();}
