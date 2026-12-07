import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Library } from '../src/core/world.mjs';
import { writeJson } from '../src/core/files.mjs';
import { launchHttp } from '../src/transport/http.mjs';
import { fullText, hybrid } from '../src/core/search.mjs';

const docs=(id,title,body,access=['public'])=>({id,title,body,access,aliases:[],date:'today',source:'fixture',type:'post',version:id,status:'published'});
const txt=(id,title,body,access=['public'])=>'---\n'+JSON.stringify({id,title,access,date:'today',source:'fixture',type:'record'})+'\n---\n'+body+'\n';
async function harness(t,runner=null,options={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'world-unwritten-test-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const lib=new Library(root,runner,{lexicalOnly:true,...options});
  const w=await lib.create({title:'Test harbour',example:true});
  const sid=await w.newSession('visitor');
  return {root,lib,w,sid};
}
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
  await w.addIdentity({identity:'librarian',label:'Librarian',roles:['archive']});
  const ls=await w.newSession('librarian');
  assert.equal((await w.invoke('librarian',ls,'open',{id:'internal-note'})).id,'internal-note');
  await assert.rejects(w.events(ls,'visitor'),{code:'NOT_FOUND'});
  const credential=await w.issue('librarian');assert.equal((await w.authenticate(credential.token)).id,'librarian');
  await w.revoke('librarian',credential.credential);await assert.rejects(w.authenticate(credential.token),{code:'FORBIDDEN'});
  const reopened=await new Library(root,null,{lexicalOnly:true}).get((await w.meta()).id);
  assert.equal((await reopened.events(sid,'visitor')).length,2);
  assert.equal((await reopened.invoke('visitor',sid,'open',{id:'witness'})).version,(await w.invoke('visitor',sid,'open',{id:'witness'})).version);
});
test('master generates on a miss once; rejects protected-file and ACL mutations before publish',async t=>{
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
  assert.equal(a.results[0].id,'tide');assert.deepEqual(a,b);assert.equal(runs,1);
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
    assert.equal(r.status,'declined');assert.match(r.message,/user declined.*World Unwritten approval dialog/);
    return 'Outcome: '+r.status;
  }};
  const {lib,w,sid}=await harness(t,runner);const meta=await w.meta();const key=await w.issue('visitor');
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
  const {id}=await w.meta();const {token}=await w.issue('visitor');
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
  await w.addIdentity({identity:'librarian',label:'Librarian',roles:['archive']});
  const sid=await w.newSession('librarian');
  await w.newSession('librarian');
  await w.recordChat('librarian',sid,{role:'user',text:'Continue my archive investigation.'});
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

test('semantic candidates trigger one steward review when text has no hits',async t=>{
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
    assert.deepEqual(await w.invoke('visitor',sid,'search',{query}),first);assert.equal(runs,1);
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
  await w.addIdentity({identity:'outsider',label:'Another visitor'});await w.issue('visitor');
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
