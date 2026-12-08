import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { toolServer } from '../src/transport/mcp.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Library } from '../src/core/world.mjs';
import { append, digest, Fault, writeJson } from '../src/core/files.mjs';
import { launchHttp } from '../src/transport/http.mjs';
import { jobReceipts } from '../src/transport/jobs.mjs';
import { fullText, hybrid } from '../src/core/search.mjs';
import { createHarbourWorld } from './fixtures/harbour.mjs';

const docs=(id,title,body,access=['public'])=>({id,title,body,access,aliases:[],date:'today',source:'fixture',type:'post',version:id,status:'published'});
const txt=(id,title,body,access=['public'])=>'---\n'+JSON.stringify({id,title,access,date:'today',source:'fixture',type:'record'})+'\n---\n'+body+'\n';
async function harness(t,runner=null,options={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'world-unwritten-test-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const lib=new Library(root,runner,{lexicalOnly:true,...options});
  const w=await createHarbourWorld(lib);
  const sid=await w.newSession('visitor');
  return {root,lib,w,sid};
}
test('the default example starts on the first morning with its records still unwritten',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'world-unwritten-example-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const library=new Library(root,null,{lexicalOnly:true});
  const app=await launchHttp({library});t.after(()=>app.close());
  const headers={'x-world-owner':app.owner,'content-type':'application/json'};
  const home=await fetch(app.origin).then(r=>r.text());
  assert.match(home,/<small>Second Korean War · First morning<\/small>/);
  const response=await fetch(app.origin+'/api/worlds',{method:'POST',headers,body:JSON.stringify({example:true})});
  assert.equal(response.status,201);
  const {id,title,head}=await response.json();
  assert.equal(title,'Second Korean War');
  const definition=await fetch(app.origin+`/api/worlds/${id}/definition`,{headers}).then(r=>r.json());
  assert.match(definition.seed,/Korean Peninsula before dawn/);
  assert.match(definition.seed,/morning of the first day of the war/);
  const world=await library.get(id);
  assert.deepEqual(await world.load(head),[]);
  assert.deepEqual(await world.access.roles(),[]);
});
test('hybrid search merges deterministic lexical and semantic candidates without embedding secret text',async()=>{
  const seen=[];
  const embedder={key:'fixture',embed:async text=>{seen.push(text);return text.includes('boat')||text.includes('blue glow')?[1,0]:[0,1];}};
  const set=[docs('b','boatyard','repairs'),docs('a','boat','logs'),docs('c','A strange sight','blue glow'),docs('secret','Boat','classified',['role:chief'])];
  const identity={id:'guest',roles:[]};
  const a=await hybrid(set,identity,'boat',{embedder,explain:true});
  const b=await hybrid([...set].reverse(),identity,'boat',{embedder,explain:true});
  assert.deepEqual(a,b);assert.equal(a.results[0].id,'a');assert.ok(a.results.some(x=>x.id==='c'));assert.ok(!seen.some(x=>x.includes('classified')));assert.ok(fullText(set,'boat').length);
});
test('identity is authoritative, credentials can be revoked, and operations survive reopening',async t=>{
  const {root,w,sid}=await harness(t);
  const vis=await w.invoke('visitor',sid,'search',{query:'백야호',roles:['archive']});
  assert.ok(vis.results.length);assert.ok(!vis.results.some(x=>x.id==='internal-note'));
  await assert.rejects(w.invoke('visitor',sid,'open',{id:'internal-note'}),{code:'NOT_FOUND'});
  await w.access.addIdentity({identity:'librarian',label:'Librarian',roles:['archive']});
  const ls=await w.newSession('librarian');
  assert.equal((await w.invoke('librarian',ls,'open',{id:'internal-note'})).id,'internal-note');
  await assert.rejects(w.events(ls,'visitor'),{code:'NOT_FOUND'});
  const credential=await w.access.issue('librarian');assert.equal((await w.access.authenticate(credential.token)).id,'librarian');
  await w.access.revoke('librarian',credential.credential);await assert.rejects(w.access.authenticate(credential.token),{code:'FORBIDDEN'});
  const reopened=await new Library(root,null,{lexicalOnly:true}).get((await w.meta()).id);
  assert.equal((await reopened.events(sid,'visitor')).length,2);
  assert.equal((await reopened.invoke('visitor',sid,'open',{id:'witness'})).version,(await w.invoke('visitor',sid,'open',{id:'witness'})).version);
});
test('master reviews a repeated search; rejects protected-file and ACL mutations before publish',async t=>{
  let runs=0;
  const runner={async master({cwd}){
    runs++;const {request}=JSON.parse(await fs.readFile(path.join(cwd,'exchange/request.json'),'utf8'));
    if(request.tool==='search')await fs.writeFile(path.join(cwd,'content/new.md'),txt('tide','Tide Almanac','Ferry schedule by moon.'));
    else await fs.writeFile(path.join(cwd,'seed.md'),'Tampered seed');
    await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'Recorded.',refs:[]});
  }};
  const {w,sid}=await harness(t,runner);
  const a=await w.invoke('visitor',sid,'search',{query:'Tide Almanac'});
  const b=await w.invoke('visitor',sid,'search',{query:'Tide Almanac'});
  assert.equal(a.results[0].id,'tide');assert.deepEqual(a,b);assert.equal(runs,2);
  await assert.rejects(w.invoke('visitor',sid,'interact',{action:'I update the archive.'}),{code:'MASTER_CONTRACT'});
  assert.equal((await w.meta()).head,a.revision);assert.equal((await w.invoke('visitor',sid,'open',{id:'tide'})).title,'Tide Almanac');
});
test('actors receive separate context, master only publishes returned authorized references',async t=>{
  const calls=[];
  const runner={async master({cwd}){
    const file=path.join(cwd,'exchange/result.json');
    const previous=await fs.readFile(path.join(cwd,'exchange/actor-results.json'),'utf8').catch(()=>null);
    if(!previous)await writeJson(file,{status:'actors',calls:[{actor:'sandglass',stimulus:'A message reaches your inbox.'}]});
    else await writeJson(file,{status:'done',text:'A reply arrives.',refs:['witness','internal-note']});
  },async actor(o){calls.push(o);return 'I saw a light, nothing more.';}};
  const {w,sid}=await harness(t,runner);
  const r=await w.invoke('visitor',sid,'interact',{action:'I ask Sandglass about the light.'});
  assert.deepEqual(r.documents.map(x=>x.id),['witness']);assert.equal(calls.length,1);
  assert.ok(calls[0].key.endsWith(':sandglass'));
  assert.doesNotMatch(calls[0].prompt,/carbon copy|Archive note|seed.md/);
  assert.equal((await fs.readdir(calls[0].cwd)).sort().join(','),'AGENTS.md,perspective.md');
});
test('loopback interface, human-controlled assistant actions, and a real MCP client',async t=>{
  const runner={inspect:async()=>({ready:true,mode:'chatgpt'}),async player({onTool}){
    const r=await onTool('interact',{action:'I send a question to Sandglass.'});
    assert.equal(r.status,'declined');assert.match(r.text,/user declined this action.*not carried out/);
    return 'Outcome: '+r.status;
  }};
  const {lib,w,sid}=await harness(t,runner);const meta=await w.meta();const key=await w.access.issue('visitor');
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const api=async(route,body)=>fetch(app.origin+route,{method:body===undefined?'GET':'POST',headers:{'x-world-owner':app.owner,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal((await fetch(app.origin+'/api/worlds')).status,403);
  assert.equal((await fetch(app.origin+'/api/worlds',{headers:{origin:'http://malicious.invalid','x-world-owner':app.owner}})).status,403);
  assert.match(await(await fetch(app.origin)).text(),/World Unwritten/);
  const client=new Client({name:'test-client',version:'1.0.0'});t.after(()=>client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/'+meta.id,app.origin),{requestInit:{headers:{authorization:'Bearer '+key.token}}}));
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name),['search','open','interact']);
  const a=await client.callTool({name:'open',arguments:{id:'harbour-log'}});
  assert.equal(a.structuredContent.id,'harbour-log');
  const hidden=await client.callTool({name:'open',arguments:{id:'internal-note'}});assert.equal(hidden.isError,true);
  await client.close();
  const {job}=await(await api('/api/worlds/'+meta.id+'/invoke',{sid,identity:'visitor',tool:'chat',input:'Could you ask about the light?'})).json();
  let j;for(let n=0;n<40;n++){j=await(await api('/api/jobs/'+job)).json();if(j.pending)break;await new Promise(r=>setTimeout(r,10));}
  assert.match(j.pending,/Sandglass/);
  await api('/api/jobs/'+job+'/approve',{allowed:false});
  for(let n=0;n<40;n++){j=await(await api('/api/jobs/'+job)).json();if(j.result)break;await new Promise(r=>setTimeout(r,10));}
  assert.equal(j.result.text,'Outcome: declined');
});

test('local stdio bridge works with a standard MCP client',async t=>{
  const {lib,w}=await harness(t);
  const app=await launchHttp({library:lib});t.after(()=>app.close());
  const {id}=await w.meta();const {token}=await w.access.issue('visitor');
  const client=new Client({name:'stdio-client',version:'1.0.0'});
  const transport=new StdioClientTransport({
    command:process.execPath,
    args:[fileURLToPath(new URL('../src/cli.mjs',import.meta.url)),'mcp','--url',app.origin+'/mcp/'+id],
    env:{WU_PLAYER_TOKEN:token},
  });
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools.map(x=>x.name),['search','open','interact']);
    const result=await client.callTool({name:'open',arguments:{id:'harbour-log'}});
    assert.equal(result.structuredContent.id,'harbour-log');
  } finally {await client.close();}
});

test('relaunch on a different port restores the selected world, non-default identity, and older session',async t=>{
  const {lib,w}=await harness(t);
  const {id:world}=await w.meta();
  await w.access.addIdentity({identity:'librarian',label:'Librarian',roles:['archive']});
  const sid=await w.newSession('librarian');
  await w.newSession('librarian');
  await append(w.file(`sessions/${sid}/chat.jsonl`),{at:new Date().toISOString(),role:'user',text:'Continue my archive investigation.'});
  const first=await launchHttp({library:lib});
  const call=(app,url,body,key=app.owner)=>fetch(app.origin+url,{
    method:body===undefined?'GET':'POST',headers:{'x-world-owner':key,'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const selection={world,identity:'librarian',sid};
  let second;
  try{
    assert.deepEqual(await(await call(first,'/api/selection',selection)).json(),selection);
    assert.equal((await call(first,'/api/selection',{...selection,identity:'visitor'})).status,404);
    const fresh=new Library(lib.root,null,{lexicalOnly:true});
    second=await launchHttp({library:fresh});
    assert.notEqual(first.origin,second.origin);
    await first.close();
    assert.equal((await call(second,'/api/selection',undefined,first.owner)).status,403);
    assert.deepEqual(await(await call(second,'/api/selection')).json(),selection);
    const resumed=await(await call(second,'/api/worlds/'+world+'/history',{identity:selection.identity,sid})).json();
    assert.equal(resumed.chat[0].text,'Continue my archive investigation.');
  }finally{if(first.server.listening)await first.close();await second?.close();}
});

test('semantic candidates are reviewed independently on each new search',async t=>{
  for(const publish of [true,false])await t.test(publish?'publish a related record':'leave existing records unchanged',async t=>{
    let runs=0;
    const query='Glass inspection register';
    const runner={async master({cwd}){
      runs++;
      if(publish)await fs.writeFile(path.join(cwd,'content/glass.md'),txt('glass-inspection',query,'A public inspection account.'));
      await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'',refs:[]});
    }};
    const {w,sid}=await harness(t,runner,{lexicalOnly:false,embedder:{key:'match',embed:async()=>[1,0]}});
    const before=await w.meta();
    const candidates=await w.search(await w.load(before.head),{id:'visitor',roles:[]},query);
    assert.ok(candidates.results.length);
    assert.ok(!candidates.results.some(d=>d.id==='internal-note'));
    const first=await w.invoke('visitor',sid,'search',{query});
    assert.equal(runs,1);
    assert.deepEqual(await w.invoke('visitor',sid,'search',{query}),first);assert.equal(runs,2);
    if(publish){
      assert.ok(first.results.some(d=>d.id==='glass-inspection'));
      assert.notEqual(first.revision,before.head);
      const opened=await w.invoke('visitor',sid,'open',{id:'glass-inspection'});
      assert.equal(opened.version,(await w.invoke('visitor',sid,'open',{id:'glass-inspection'})).version);
    }else assert.equal(first.revision,before.head);
  });
});

test('the owner HTTP interface uses a tool’s owning turn cancellation signal',async t=>{
  const runner={async player({onTool}){
    const owningTurn=new AbortController();owningTurn.abort(new Error('Owning turn ended'));
    await onTool('search',{query:'백야호'},owningTurn.signal);
    return 'Completed';
  }};
  const {lib,w,sid}=await harness(t,runner),meta=await w.meta();
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const api=async(route,data)=>{
    const r=await fetch(app.origin+route,{method:data===undefined?'GET':'POST',headers:{'x-world-owner':app.owner,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
    return r.json();
  };
  const {job}=await api('/api/worlds/'+meta.id+'/invoke',{identity:'visitor',sid,tool:'chat',input:'Search the records'});
  let result;
  for(let i=0;i<40;i++){result=await api('/api/jobs/'+job);if(result.result)break;await new Promise(r=>setTimeout(r,10));}
  assert.equal(result.phase,'error');
  assert.deepEqual(await w.events(sid,'visitor'),[]);
  assert.equal((await w.meta()).head,meta.head);
});

test('private replies use registered player identities, never actor IDs as an ACL',async t=>{
  let invalid=true;
  const runner={async master({cwd}){
    const request=JSON.parse(await fs.readFile(path.join(cwd,'exchange/request.json'),'utf8'));
    assert.deepEqual(request.identities.map(x=>x.id).sort(),['outsider','visitor']);
    assert.ok(request.identities.every(x=>!Object.hasOwn(x,'credentials')));
    assert.ok(!request.identities.some(x=>x.id==='sandglass'));
    await fs.writeFile(path.join(cwd,'content/reply.md'),txt('private-reply','Private reply','An observed answer.',['identity:'+(invalid?'sandglass':request.identity.id)]));
    await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'A private reply arrives.',refs:['private-reply']});
  }};
  const {w,sid}=await harness(t,runner);
  await w.access.addIdentity({identity:'outsider',label:'Another visitor'});await w.access.issue('visitor');
  const before=(await w.meta()).head;
  await assert.rejects(w.invoke('visitor',sid,'interact',{action:'I ask Sandglass about the light.'}),{code:'MASTER_CONTRACT'});
  assert.equal((await w.meta()).head,before);
  invalid=false;
  const result=await w.invoke('visitor',sid,'interact',{action:'I ask Sandglass about the light.'});
  assert.deepEqual(result.documents.map(d=>d.id),['private-reply']);
  assert.equal((await w.invoke('visitor',sid,'open',{id:'private-reply'})).body,'An observed answer.');
  const other=await w.newSession('outsider');
  await assert.rejects(w.invoke('outsider',other,'open',{id:'private-reply'}),{code:'NOT_FOUND'});
});

test('role settings migrate legacy worlds and reach the right AI independently',async t=>{
  const calls=[];
  const runner={async player(o){calls.push(['player',o.model,o.effort]);return 'ready';},
    async master(o){
      calls.push(['master',o.model,o.effort]);const f=path.join(o.cwd,'exchange','actor-results.json');
      const stage=await fs.readFile(f,'utf8').catch(()=>null);
      await writeJson(path.join(o.cwd,'exchange/result.json'),stage?{status:'done',text:'Answer.',refs:[]}:{status:'actors',calls:[{actor:'sandglass',stimulus:'Answer please.'}]});
    },async actor(o){calls.push(['actor',o.model,o.effort]);return 'Answer.';}};
  const {lib,w,sid}=await harness(t,runner);const meta=await w.meta();
  await w.setModel('legacy-model');
  assert.deepEqual((await w.meta()).agents,{master:{model:'legacy-model',effort:null},player:{model:'legacy-model',effort:null}});
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const api=async(route,data)=>{
    const r=await fetch(app.origin+route,{method:data===undefined?'GET':'POST',headers:{'x-world-owner':app.owner,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
    return {status:r.status,data:await r.json()};
  };
  const world='/api/worlds/'+meta.id;
  assert.equal((await api(world+'/agents',{master:{},player:{effort:'bad value'}})).status,400);
  const roles={master:{model:'master-model',effort:'high'},player:{model:'player-model',effort:'low'}};
  assert.deepEqual((await api(world+'/agents',roles)).data.agents,roles);
  assert.deepEqual((await api(world)).data.agents,roles);
  const {data:{job}}=await api(world+'/invoke',{sid,identity:'visitor',tool:'chat',input:'Hello'});
  for(let i=0;i<60;i++){if((await api('/api/jobs/'+job)).data.result)break;await new Promise(r=>setTimeout(r,8));}
  await w.invoke('visitor',sid,'interact',{action:'Ask Sandglass.'});
  assert.deepEqual(calls,[['player','player-model','low'],['master','master-model','high'],['actor','master-model','high'],['master','master-model','high']]);
  await api(world+'/agents',{master:{},player:{}});
  assert.deepEqual((await new Library(lib.root,runner).get(meta.id).then(x=>x.meta())).agents,{master:{model:null,effort:null},player:{model:null,effort:null}});
});

test('actor conversations can have more than four actors and five rounds; repeat without progress stops',async t=>{
  let long=true,round=0,reactions=0;
  const runner={async master({cwd}){
    const f=path.join(cwd,'exchange','result.json');round++;
    if(long&&round===8)return writeJson(f,{status:'done',text:'All replies.',refs:[]});
    if(long&&round===1){
      for(let i=0;i<5;i++){const dir=path.join(cwd,'actors','traveller-'+i);await fs.mkdir(dir);await fs.writeFile(path.join(dir,'index.md'),'A traveller.');}
    }
    const calls=long&&round===1?Array.from({length:5},(_,i)=>({actor:'traveller-'+i,stimulus:'First question.'})):[{actor:'sandglass',stimulus:long?'Follow up '+round:'Repeated request'}];
    await writeJson(f,{status:'actors',calls});
  },async actor(){reactions++;return 'Reply.';}};
  const {w,sid}=await harness(t,runner);
  assert.equal((await w.invoke('visitor',sid,'interact',{action:'Ask around.'})).text,'All replies.');
  assert.equal(round,8);assert.equal(reactions,11);
  long=false;round=0;reactions=0;const before=(await w.meta()).head;
  await assert.rejects(w.invoke('visitor',sid,'interact',{action:'Ask once.'}),{code:'MASTER_STALLED'});
  assert.equal(reactions,1);assert.equal((await w.meta()).head,before);
});

test('failed draft keeps the last committed actor session checkpoint',async t=>{
  let finish='done',sessions=0;const seen=[];
  const runner={async master({cwd}){
    const last=await fs.readFile(path.join(cwd,'exchange/actor-results.json'),'utf8').catch(()=>null);
    await writeJson(path.join(cwd,'exchange/result.json'),last?{status:finish,text:'Reply',refs:[]}:{status:'actors',calls:[{actor:'sandglass',stimulus:'What did you see?'}]});
  },async actor({transaction}){seen.push(transaction.base?.threadId??null);transaction.thread={threadId:'test-'+(++sessions)};return 'A light.';}};
  const {w,sid}=await harness(t,runner);
  await w.invoke('visitor',sid,'interact',{action:'Ask once.'});finish='blocked';
  await w.invoke('visitor',sid,'interact',{action:'Try again.'});finish='done';
  await w.invoke('visitor',sid,'interact',{action:'Follow up.'});
  assert.deepEqual(seen,[null,'test-1','test-1']);assert.equal((await w.meta()).actorThreads.sandglass.threadId,'test-3');
});

test('published reads, settings and permission changes do not wait for a running draft',async t=>{
  let entering,release;const began=new Promise(r=>entering=r),gate=new Promise(r=>release=r);
  const runner={async master({cwd}){entering();await gate;await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'Reply',refs:[]});}};
  const {w,sid}=await harness(t,runner);
  const busy=w.invoke('visitor',sid,'interact',{action:'Ask around.'});
  try{
    await began;assert.equal((await w.invoke('visitor',sid,'open',{id:'harbour-log'})).id,'harbour-log');
    await w.setAgents({master:{model:'new-model'},player:{}});
    await w.access.setIdentityRoles('visitor',['archive']);
  }finally{release();}
  await assert.rejects(busy,{code:'ACCESS_CHANGED'});
  assert.equal((await w.meta()).agents.master.model,'new-model');
});

test('semantic errors are explicit, and requested text-only mode and cancellation still work',async()=>{
  const all=Array.from({length:12},(_,i)=>docs('d-'+i,'Port Record '+i,'Harbour register'));
  const who={id:'visitor',roles:[]};
  const embedder={key:'offline',embed:async()=>{throw Error('offline');}};
  await assert.rejects(hybrid(all,who,'Harbour register',{embedder}),{code:'EMBEDDINGS_UNAVAILABLE'});
  const first=await hybrid(all,who,'Harbour register',{embedder,lexicalOnly:true});
  assert.equal(first.mode,'text-only');assert.equal(first.nextOffset,8);
  const second=await hybrid(all,who,'Harbour register',{embedder,lexicalOnly:true,offset:first.nextOffset});
  assert.equal(new Set([...first.results,...second.results].map(d=>d.id)).size,12);
  const control=new AbortController(), reason=new Error('Cancelled');
  const work=hybrid(all,who,'Harbour register',{embedder:{key:'wait',embed:()=>new Promise(()=>{})},signal:control.signal});
  control.abort(reason);
  await assert.rejects(work,e=>e===reason);
});

test('older Codex chat entries are available instead of being silently clipped',async t=>{
  const rows=Array.from({length:105},(_,n)=>({role:'user',text:'Line '+n,at:new Date(n).toISOString()}));
  const {w,sid}=await harness(t,{playerHistory:async()=>rows});
  const newest=await w.eventPage(sid,'visitor','chat');
  assert.equal(newest.rows.length,100);assert.equal(newest.before,5);
  const oldest=await w.eventPage(sid,'visitor','chat',newest.before);
  assert.equal(oldest.rows[0].text,'Line 0');assert.equal(oldest.before,null);
});

test('active MCP calls keep the client alive past its idle deadline',async()=>{
  const [left,right]=InMemoryTransport.createLinkedPair();
  const server=toolServer(async()=>{await new Promise(r=>setTimeout(r,270));return {status:'done',text:'Done.',records:[]};},{progressIntervalMs:20});
  const client=new Client({name:'slow-progress',version:'1.0.0'});
  try{
    await server.connect(left);await client.connect(right);
    let updates=0;
    const result=await client.callTool({name:'interact',arguments:{action:'Ask around.'}},undefined,{
      timeout:160,resetTimeoutOnProgress:true,onprogress:()=>updates++,
    });
    assert.equal(result.structuredContent.status,'done');assert.ok(updates>=3);
  }finally{await client.close();await server.close();}
});

test('semantic failure after expansion does not publish or quietly use another search mode',async t=>{
  const query='Unlisted glass tax tariff';
  const embedder={key:'explode-after-publish',embed:async text=>{if(text.includes('NEWly staged tariff example'))throw new Error('engine failed');return [1,0];}};
  let runs=0;
  const runner={async master({cwd}){
    runs++;await fs.writeFile(path.join(cwd,'content/tariff.md'),txt('tariff-record',query,'NEWly staged tariff example'));
    await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'',refs:[]});
  }};
  const {w,sid}=await harness(t,runner,{lexicalOnly:false,embedder});const before=(await w.meta()).head;
  await assert.rejects(w.invoke('visitor',sid,'search',{query}),{code:'EMBEDDINGS_UNAVAILABLE'});
  assert.equal(runs,1);assert.equal((await w.meta()).head,before);
  await assert.rejects(w.invoke('visitor',sid,'open',{id:'tariff-record'}),{code:'NOT_FOUND'});
});

test('live job reports observed stages, and a stopped engine is not a slow or user-cancelled turn',async t=>{
  let enter,release;const entered=new Promise(r=>enter=r), wait=new Promise(r=>release=r);
  const runner={async player({announce}){
    announce({phase:'retrying',role:'player'});enter();
    await wait;
    throw new Fault('RUNNER_EXIT','Codex App Server exited before finishing.',503);
  }};
  const {lib,w,sid}=await harness(t,runner);const {id}=await w.meta();
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const api=async(route,data)=>fetch(app.origin+route,{method:data===undefined?'GET':'POST',headers:{'x-world-owner':app.owner,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)}).then(r=>r.json());
  const {job}=await api('/api/worlds/'+id+'/invoke',{sid,identity:'visitor',tool:'chat',input:'Search records.'});
  try{
    await entered;
    const state1=await api('/api/jobs/'+job);
    await new Promise(r=>setTimeout(r,35));
    const state2=await api('/api/jobs/'+job);
    assert.equal(state1.phase,'retrying');assert.equal(state2.phase,'retrying');assert.equal(state2.role,'player');
    assert.ok(state2.activityAgeMs>state1.activityAgeMs);assert.equal(state2.result,null);
  }finally{release();}
  let final;
  for(let i=0;i<50;i++){final=await api('/api/jobs/'+job);if(final.result)break;await new Promise(r=>setTimeout(r,8));}
  assert.equal(final.phase,'stopped');assert.equal(final.result.error,'RUNNER_EXIT');
});

test('session lists keep the first compact title and do not mix explorer identities',async t=>{
  const {w,sid}=await harness(t);
  await w.access.addIdentity({identity:'archivist',label:'Archivist',roles:[]});
  const other=await w.newSession('archivist');
  await assert.rejects(w.titleSession(sid,'archivist','Wrong explorer'),{code:'NOT_FOUND'});
  await w.titleSession(sid,'visitor','  첫 질문 \n'+ '🌊'.repeat(100));
  await w.titleSession(sid,'visitor','A later question');
  const [named]=await w.sessions('visitor');
  assert.equal(named.id,sid);
  assert.ok(named.title.startsWith('첫 질문 🌊')&&named.title.endsWith('…'));
  assert.equal(Array.from(named.title).length,72);
  const [unstarted]=await w.sessions('archivist');
  assert.equal(unstarted.id,other);assert.equal(unstarted.title,undefined);
});

test('active chat lookups show the draft before completion without publishing history or private citations',{timeout:5000},async t=>{
  let start,advance,second,release;
  const first=new Promise(r=>start=r),more=new Promise(r=>advance=r),next=new Promise(r=>second=r),done=new Promise(r=>release=r);
  const runner={async player({onAnswer}){
    onAnswer('First [public](world://records/witness). [restricted](world://records/inte');start();
    await more;
    onAnswer('rnal-note). Second.');second();
    await done;
    return 'Finished.';
  }};
  const {lib,w,sid}=await harness(t,runner);
  const {id}=await w.meta();
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const route='/api/worlds/'+id;
  const api=async(p,body)=>fetch(app.origin+p,{method:body?'POST':'GET',headers:{'x-world-owner':app.owner,'content-type':'application/json'},body:body?JSON.stringify(body):undefined}).then(r=>r.json());
  const {job}=await api(route+'/invoke',{sid,identity:'visitor',tool:'chat',input:'What happened?'});
  const lookup=()=>api(route+'/job?sid='+sid+'&identity=visitor&id='+job);
  try{
    await first;
    const partial=await lookup();assert.equal(partial.finished,false);assert.equal(partial.result,null);
    assert.match(partial.answer,/^First .+\. $/);assert.doesNotMatch(partial.answer,/world:\/\//);
    assert.deepEqual((await api(route+'/history',{sid,identity:'visitor'})).chat,[]);
    advance();await next;
    const longer=await lookup();
    assert.equal(longer.answer,partial.answer+'…. Second.');assert.equal(longer.finished,false);
  }finally{advance();release();}
  for(;;){const v=await lookup();if(v.finished){assert.equal(v.answer,undefined);assert.equal(v.result.text,'Finished.');break;}}
});

test('a new view recovers pending approval and consistent outcome without replaying the action',async t=>{
  let executions=0;
  const chat=[];
  const runner={async player({onTool,signal,onTurn}){
    onTurn('native-turn');
    chat.push({role:'user',text:'Ask after the ferry.',turn:'native-turn',at:new Date().toISOString()});
    const action=await onTool('interact',{action:'I ask after the ferry.'},signal,'native-turn');
    const text=action.status==='declined'?'No action taken.':'A reply arrived.';
    chat.push({role:'assistant',text,turn:'native-turn',at:new Date().toISOString()});
    return text;
  },playerHistory:async()=>chat,async master({cwd}){
    executions++;
    await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'A reply arrived.',refs:[]});
  }};
  const {lib,w,sid}=await harness(t,runner);const {id:world}=await w.meta();
  await w.access.addIdentity({identity:'other',label:'Other'});
  let app=await launchHttp({library:lib,runner});
  const api=async(route,body,key=app.owner)=>{
    const r=await fetch(app.origin+route,{method:body===undefined?'GET':'POST',headers:{'x-world-owner':key,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    return [r.status,await r.json()];
  };
  const waitFor=async(route,predicate)=>{
    for(let i=0;i<80;i++){const [,v]=await api(route);if(v&&predicate(v))return v;await new Promise(r=>setTimeout(r,8));}
    throw new Error('Job never reached expected state');
  };
  const endpoint='/api/worlds/'+world;
  const requestId='job-reload-test';
  const body={sid,identity:'visitor',tool:'chat',input:'Ask after the ferry.',requestId};
  try{
    const [status,{job}]=await api(endpoint+'/invoke',body);assert.equal(status,202);assert.equal(job,requestId);
    assert.deepEqual(await api(endpoint+'/invoke',body),[202,{job}]);
    assert.equal((await api(endpoint+'/invoke',{...body,input:'Different action'}))[0],409);
    const lookup=endpoint+'/job?sid='+sid+'&identity=visitor';
    const ready=await waitFor(lookup,v=>v.phase==='approval');
    assert.equal(ready.id,job);assert.equal(ready.pending,'I ask after the ferry.');
    assert.equal((await api(lookup,undefined,'unrelated key'))[0],403);
    assert.equal((await api(endpoint+'/job?sid='+sid+'&identity=other'))[0],404);
    assert.equal((await api('/api/jobs/'+job+'/approve',{allowed:true}))[0],200);
    assert.equal((await api('/api/jobs/'+job+'/approve',{allowed:true}))[0],409);
    const done=await waitFor(lookup,v=>v.finished);
    assert.equal(done.phase,'complete');assert.equal(executions,1);
    assert.equal((await w.events(sid,'visitor','chat')).at(-1).text,'A reply arrived.');
    assert.equal((await w.events(sid,'visitor')).at(-1).turn,'native-turn');
    await assert.rejects(fs.stat(w.file(`sessions/${sid}/chat.jsonl`)),{code:'ENOENT'});
    await app.close();app=await launchHttp({library:new Library(lib.root,runner,{lexicalOnly:true}),runner});
    const [,archived]=await api(lookup);
    assert.equal(archived.id,job);assert.equal(archived.phase,'complete');assert.equal(archived.finished,true);
    assert.deepEqual(await api(endpoint+'/invoke',body),[202,{job}]);
    assert.equal(executions,1);
  }finally{await app.close();}
});

test('an accepted request without a confirmed outcome is not replayed after launcher restart',async t=>{
  let calls=0;
  const runner={async player(){calls++;return 'Duplicate';}};
  const {lib,w,sid}=await harness(t,runner);const {id:world}=await w.meta();
  const id='job-with-unknown-outcome', body={sid,identity:'visitor',tool:'chat',input:'Perform action.',requestId:id};
  await jobReceipts(w,sid).accept({id,kind:body.tool,signature:digest(JSON.stringify([body.tool,body.input])),startedAt:Date.now()});
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const api=async(route,data)=>fetch(app.origin+route,{method:data===undefined?'GET':'POST',headers:{'x-world-owner':app.owner,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)}).then(r=>r.json());
  const endpoint='/api/worlds/'+world;
  const status=await api(endpoint+'/job?sid='+sid+'&identity=visitor');
  assert.equal(status.id,id);assert.equal(status.phase,'unavailable');assert.equal(status.finished,false);
  assert.deepEqual(await api(endpoint+'/invoke',body),{job:id});
  assert.equal(calls,0);
});

test('opening an existing world concurrently shares one publication and access coordinator',async t=>{
  const {lib,w}=await harness(t);const {id}=await w.meta();const next=new Library(lib.root,null,{lexicalOnly:true});
  const opened=await Promise.all(Array.from({length:20},()=>next.get(id)));
  assert.ok(opened.every(x=>x===opened[0]));
});

test('owner can revise the world definition without rewriting old canon or blocking on unrelated play',async t=>{
  const runner={async master({cwd}){
    await fs.writeFile(path.join(cwd,'content/later.md'),txt('later-record','Later record','After playing.'));
    await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'A record appeared.',refs:[]});
  }};
  const {lib,w,sid}=await harness(t,runner);const {id,head}=await w.meta();
  const app=await launchHttp({library:lib,runner});t.after(()=>app.close());
  const route='/api/worlds/'+id+'/definition';
  const api=async(data,key=app.owner)=>{
    const r=await fetch(app.origin+route,{method:data===undefined?'GET':'POST',headers:{'x-world-owner':key,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
    return [r.status,await r.json()];
  };
  const [,before]=await api();assert.match(before.seed,/Whitewake/);
  assert.equal((await api(undefined,'player-not-owner'))[0],403);
  await w.setAgents({master:{model:'pinned',effort:'high'},player:{}});
  await w.invoke('visitor',sid,'interact',{action:'Record one update.'});
  const [status,newDefinition]=await api({...before,title:'Updated World',seed:'An amended starting point.',policy:'Check the records.'});
  assert.equal(status,200);assert.equal(newDefinition.title,'Updated World');
  assert.equal(newDefinition.seed,'An amended starting point.\n');
  assert.notEqual(newDefinition.revision,before.revision);
  assert.equal((await api({...before,title:'Overwrites update'}))[0],409);
  assert.match(await fs.readFile(w.file('revisions/'+head+'/seed.md'),'utf8'),/Whitewake/);
  assert.equal((await w.invoke('visitor',sid,'open',{id:'later-record'})).id,'later-record');
  assert.deepEqual((await w.meta()).agents.master,{model:'pinned',effort:'high'});
});

test('the owner can list connections by name without exposing any token or digest',async t=>{
  const {lib,w}=await harness(t);const {id}=await w.meta();
  const granted=await w.access.issue('visitor','Research assistant');
  assert.equal((await w.access.authenticate(granted.token)).credential,granted.credential);
  const app=await launchHttp({library:lib});t.after(()=>app.close());
  const path='/api/worlds/'+id+'/credentials?identity=visitor';
  assert.equal((await fetch(app.origin+path,{headers:{authorization:'Bearer '+granted.token}})).status,403);
  const rows=await fetch(app.origin+path,{headers:{'x-world-owner':app.owner}}).then(r=>r.json());
  assert.deepEqual(rows,[{id:granted.credential,label:'Research assistant',createdAt:rows[0].createdAt}]);
  let revoked;const remove=w.access.onCredentialRevoked(id=>revoked=id);
  await w.access.revoke('visitor',granted.credential);remove();
  assert.equal(revoked,granted.credential);assert.deepEqual(await w.access.credentials('visitor'),[]);
});

test('built-in chat sends per-tool purpose but does not copy a transcript to the master',async t=>{
  const samples=[];
  const context='Need the cumulative gauge change between the two dates, not today’s reading.';
  const runner={
    async player({prompt,onTool}){
      if(prompt.includes('How much did it rise?'))await onTool('search',{query:'coastal gauge tables',context});
      return 'I checked the records.';
    },
    async master({cwd,prompt,key}){
      const {request}=JSON.parse(await fs.readFile(path.join(cwd,'exchange/request.json'),'utf8'));
      samples.push({request,prompt,key});
      await fs.readFile(path.join(cwd,'exchange/session-history.jsonl'),'utf8');
      await assert.rejects(fs.readFile(path.join(cwd,'exchange/session-chat.jsonl')), {code:'ENOENT'});
      await writeJson(path.join(cwd,'exchange/result.json'),{status:'done',text:'',refs:[]});
    },
  };
  const {lib,w,sid}=await harness(t,runner);
  const app=await launchHttp({library:lib,runner});
  try{
    const {id:worldId}=await w.meta();
    const request=(url,body)=>fetch(app.origin+url,{
      headers:{'x-world-owner':app.owner,'content-type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify(body)}:{}),
    }).then(async r=>{assert.ok(r.ok);return r.json();});
    const {job}=await request('/api/worlds/'+worldId+'/invoke',{sid,identity:'visitor',tool:'chat',input:'How much did it rise?'});
    for(let i=0;i<100;i++){
      const result=await request('/api/jobs/'+job);
      if(result.finished){assert.equal(result.phase,'complete');break;}
      if(i===99)assert.fail('Chat did not finish');
      await new Promise(r=>setTimeout(r,10));
    }
    assert.equal(samples.length,1);
    assert.equal(samples[0].request.searches[0].context,context);
    assert.equal(samples[0].request.searches[0].query,'coastal gauge tables');
    assert.doesNotMatch(samples[0].prompt,/How much/);
    await assert.rejects(fs.stat(w.file(`sessions/${sid}/chat.jsonl`)),{code:'ENOENT'});
  }finally{await app.close();}
});
