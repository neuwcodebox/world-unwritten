import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { atomic, check, digest, Fault, id, manifest, readJson, writeJson } from './files.mjs';
import { docsAt, norm } from './search.mjs';

const template=fileURLToPath(new URL('../../templates/world/',import.meta.url));

export async function runSteward(world,meta,identity,sid,request,signal,announce){
  const runner=world.lib.runner, req=randomUUID();
  announce({phase:'working',role:'master',step:request.tool==='interact'?'action':'expand'});
  const temp=world.file('staging/master'), draft=path.join(temp,'draft'), exchanges=path.join(draft,'exchange');
  const roles=await world.access.roles(), identities=await world.access.identities(), actorTransactions=new Map();
  const answered=new Set();
  try{
    await fs.rm(temp,{recursive:true,force:true});
    await fs.mkdir(temp,{recursive:true});await fs.cp(world.file(`revisions/${meta.head}`),draft,{recursive:true});
    const rulesFile=path.join(draft,'AGENTS.md');
    const originalRules=await fs.readFile(rulesFile), runtimeRules=await fs.readFile(path.join(template,'master-instructions.md'));
    await atomic(rulesFile,runtimeRules);
    const requestFile=path.join(exchanges,'request.json');
    const cli=fileURLToPath(new URL('../cli.mjs',import.meta.url));
    const command=(...args)=>[process.execPath,cli,...args].map(x=>JSON.stringify(x)).join(' ');
    const previewCommand=command('preview',draft,requestFile),validateCommand=command('validate',draft);
    await writeJson(requestFile,{request,identity,roles,identities,previewCommand,validateCommand,lexicalOnly:world.lib.lexicalOnly,modelCache:path.join(world.lib.root,'.cache')});
    for(const [source,target] of [['events.jsonl','session-history.jsonl'],['chat.jsonl','session-chat.jsonl']]){
      await fs.copyFile(world.file(`sessions/${sid}/${source}`),path.join(exchanges,target)).catch(async error=>{
        if(error.code!=='ENOENT')throw error;
        await atomic(path.join(exchanges,target),'');
      });
    }
    let result, prompt=request.tool==='search'
      ?'Review the search entries in exchange/request.json together, using the search contract in AGENTS.md.'
      :'Handle the new request in exchange/request.json.';
    for(;;){
      signal?.throwIfAborted();
      await fs.rm(path.join(exchanges,'result.json'),{force:true});
      await runner.master({key:`master:${meta.id}`,cwd:draft,...meta.agents.master,signal,announce,
        prompt});
      const safeManifest=await manifest(draft);
      check(safeManifest.find(x=>x.path==='AGENTS.md')?.hash===digest(runtimeRules),'MASTER_CONTRACT','The request tried to change runtime instructions.',502);
      check(safeManifest.some(x=>x.path==='exchange/result.json'),'MASTER_CONTRACT','The world did not complete this request.',502);
      result=await readJson(path.join(exchanges,'result.json'),null);
      check(result&&['done','clarify','blocked','actors'].includes(result.status),'MASTER_CONTRACT','The world returned an invalid result.',502);
      if(result.status!=='actors')break;
      check(Array.isArray(result.calls)&&result.calls.length>0,'MASTER_CONTRACT','Invalid actor requests.',502);
      const previous=await readJson(path.join(exchanges,'actor-results.json'),[]);let advanced=false;
      for(const x of result.calls){
        signal?.throwIfAborted();
        check(id(x?.actor)&&typeof x?.stimulus==='string'&&x.stimulus.trim(),'MASTER_CONTRACT','Invalid actor or stimulus.',502);
        const perspective=await manifest(path.join(draft,'actors',x.actor));
        const callHash=digest(JSON.stringify([x.actor,norm(x.stimulus),perspective]));
        if(answered.has(callHash))continue;
        answered.add(callHash);advanced=true;
        const txn=actorTransactions.get(x.actor)??{base:meta.actorThreads?.[x.actor]??null};
        actorTransactions.set(x.actor,txn);
        announce({phase:'working',role:'actor',step:'respond'});
        previous.push(await consultActor(world,draft,meta,x,signal,perspective,txn,announce));
      }
      check(advanced,'MASTER_STALLED','The world repeated the same actor requests without new information.',502);
      await writeJson(path.join(exchanges,'actor-results.json'),previous);
      prompt='Continue the current request using the latest replies in exchange/actor-results.json.';
    }
    signal?.throwIfAborted();
    check(result?.status!=='actors'&&typeof result?.text==='string'&&(result.refs==null||Array.isArray(result.refs)&&result.refs.every(id)),'MASTER_CONTRACT','The world did not finish with a valid response.',502);
    if(request.tool==='search'&&result.absent!==undefined){
      check(Array.isArray(result.absent)&&result.absent.every(id=>request.searches.some(q=>q.id===id)),
        'MASTER_CONTRACT','Search absence must reference a supplied search ID.',502);
    }
    if(result.status!=='done')return {revision:meta.head,result};
    announce({phase:'working',role:'master',step:'publish'});
    await fs.rm(exchanges,{recursive:true,force:true});
    await atomic(rulesFile,originalRules);
    const files=await manifest(draft), previous=await manifest(world.file(`revisions/${meta.head}`));
    for(const name of ['AGENTS.md','seed.md','policy.md'])check(files.find(x=>x.path===name)?.hash===previous.find(x=>x.path===name)?.hash,'MASTER_CONTRACT','The request tried to change a protected world file.',502);
    check(files.every(x=>/^(AGENTS\.md|seed\.md|policy\.md|(?:world|actors|content)\/.+\.md)$/.test(x.path)),'MASTER_CONTRACT','The world produced an unsupported file.',502);
    const nextDocs=await docsAt(draft,files);
    check(await world.access.acceptsVisibility(nextDocs),'MASTER_CONTRACT','The world used an unregistered visibility rule.',502);
    const revision=digest(JSON.stringify(files)).slice(0,24);
    const search=request.tool==='search'&&revision!==meta.head
      ?new Map(await Promise.all(request.searches.map(async ({id,query})=>[id,await world.search(nextDocs,identity,query,{signal})])))
      :undefined;
    if(revision!==meta.head)await world.installRevision(draft,revision,signal);
    const actorThreads=Object.fromEntries([...actorTransactions].filter(([,txn])=>txn.thread).map(([id,txn])=>[id,txn.thread]));
    await world.updateMeta(current=>({...current,head:revision,actorThreads:{...current.actorThreads,...actorThreads}}),async()=>{
      await world.assertSameAccess(identity);
      signal?.throwIfAborted();
    });
    if(revision!==meta.head)await world.recordRevision({revision,parent:meta.head,request:req,tool:request.tool});
    return {revision,result,search};
  }catch(e){
    if(e instanceof SyntaxError)throw new Fault('MASTER_CONTRACT','The world returned malformed data.',502);
    throw e;
  }finally{await fs.rm(temp,{recursive:true,force:true});}
}
async function consultActor(world,draft,meta,x,signal,files,transaction,announce){
  const source=path.join(draft,'actors',x.actor);
  const record=(await Promise.all(files.filter(y=>y.path.endsWith('.md')).map(async y=>[y.path,await fs.readFile(path.join(source,y.path),'utf8')]))).map(([p,v])=>p+'\n'+v).join('\n\n');
  const cwd=world.file(`role-sessions/actors/${x.actor}`);
  await fs.mkdir(cwd,{recursive:true});
  await fs.copyFile(path.join(template,'actor-instructions.md'),path.join(cwd,'AGENTS.md'));
  await atomic(path.join(cwd,'perspective.md'),record);
  const text=await world.lib.runner.actor({key:`actor:${meta.id}:${x.actor}`,cwd,...meta.agents.master,signal,transaction,announce,prompt:`Your current record:\n${record}\n\nAn event that reaches you:\n${x.stimulus}\n\nDecide your own reaction or action. Do not narrate anyone else’s hidden state.`});
  return {actor:x.actor,text};
}
