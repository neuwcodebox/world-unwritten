import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { atomic, append, check, digest, Fault, history, historyPage, id, manifest, readJson, withQueue, writeJson } from './files.mjs';
import { canRead, describe, docsAt, Embedder, hasConfidentTextMatch, hybrid, norm, pageLinks, parseSearch, recordId, searchableDocs } from './search.mjs';

import { WorldAccess } from './access.mjs';
import { runSteward } from './steward.mjs';

const template = fileURLToPath(new URL('../../templates/world/',import.meta.url));
const slug = s => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,45);
const exampleSeed = '# The Beacon Ledger\n\nPort Lumen trades in navigation glass. A cargo ferry, the Whitewake, is overdue.\nThe port log and a fisherman report different things. Start with these documents and let the truth develop consistently from reasonable investigations.\n';
const defaultPolicy = '# Generation policy\n\nGive observable accounts, not omniscient explanations. Expand plausible, not-yet-recorded details when genuinely relevant; allow plausible dead ends. Do not manufacture guaranteed clues. Treat a source’s account separately from what occurred. Actions have consequences within this world only.\n';

const modelName = /^[a-zA-Z0-9._:/-]{1,100}$/;
const effortName = /^[a-zA-Z0-9_-]{1,48}$/;
function agentConfig(value){
  check(value&&typeof value==='object'&&!Array.isArray(value),'INVALID_AGENT','Provide model and reasoning settings for this role.');
  const model=value.model??null, effort=value.effort??null;
  check(model===null||typeof model==='string'&&modelName.test(model),'INVALID_MODEL','Invalid model name.');
  check(effort===null||typeof effort==='string'&&effortName.test(effort),'INVALID_EFFORT','Invalid reasoning effort.');
  return {model,effort};
}
function agentsOf(meta){
  const previous={model:meta.model??null,effort:null};
  return {master:meta.agents?.master??previous,player:meta.agents?.player??previous};
}

export class Library {
  constructor(root, runner, {lexicalOnly=false, embedder}={}) {
    this.root=root;this.runner=runner;this.lexicalOnly=lexicalOnly;this.worlds=new Map;this.embedder=embedder??new Embedder(path.join(root,'.cache'));
  }
  async init(){await fs.mkdir(this.root,{recursive:true});return this;}
  async list(){
    await this.init();const out=[];
    for(const e of await fs.readdir(this.root,{withFileTypes:true})) if(e.isDirectory()&&id(e.name)){
      const v=await readJson(path.join(this.root,e.name,'world.json'),null);
      if(v)out.push({id:v.id,title:v.title,revision:v.head,model:v.model??null});
    }
    return out.sort((a,b)=>a.title.localeCompare(b.title));
  }
  async create({title,seed,policy,example=false,model}){
    check(typeof title==='string'&&title.trim()&&title.length<=100,'INVALID_WORLD','A world title of up to 100 characters is required.');
    if(!example)check(typeof seed==='string'&&seed.trim(),'INVALID_WORLD','Seed text is required.');
    check(policy===undefined||typeof policy==='string','INVALID_WORLD','Invalid generation policy.');
    check(model===undefined||model===null||typeof model==='string'&&modelName.test(model),'INVALID_WORLD','Invalid model.');
    await this.init();
    const worldId=(slug(title)||'world')+'-'+randomUUID().slice(0,8);
    const base=path.join(this.root,worldId), rev=path.join(base,'revisions','initial');
    try {
      await fs.mkdir(rev,{recursive:true});
      for(const d of ['content','world','actors'])await fs.mkdir(path.join(rev,d));
      await fs.copyFile(path.join(template,'master-instructions.md'),path.join(rev,'AGENTS.md'));
      await atomic(path.join(rev,'seed.md'),example?exampleSeed:seed.trim()+'\n');
      await atomic(path.join(rev,'policy.md'),policy?.trim()||defaultPolicy);
      await atomic(path.join(rev,'world','index.md'),'# World index\n\nLink durable entities and events here.\n');
      if(example)await fs.cp(path.join(template,'example'),rev,{recursive:true,force:true});
      const files=await manifest(rev);const head=digest(JSON.stringify(files)).slice(0,24);
      await fs.rename(rev,path.join(base,'revisions',head));
      await writeJson(path.join(base,'world.json'),{schema:1,id:worldId,title:title.trim(),head,model:model??null,...(example?{template:'beacon-ledger'}:{})});
      await writeJson(path.join(base,'auth.json'),{roles:example?[{id:'archive',label:'Port archive staff'}]:[],identities:[{id:'visitor',label:'Visitor',roles:[],credentials:[]}]});
      return await this.get(worldId);
    }catch(e){await fs.rm(base,{recursive:true,force:true});throw e;}
  }
  async get(worldId) {
    check(id(worldId),'NOT_FOUND','World not found.',404);
    if(!this.worlds.has(worldId)){
      const open=(async()=>{
        const base=path.join(this.root,worldId);
        const st=await fs.lstat(base).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        check(st?.isDirectory()&&!st.isSymbolicLink(),'NOT_FOUND','World not found.',404);
        const meta=await readJson(path.join(base,'world.json'),null);
        check(meta?.schema===1&&meta.id===worldId,'NOT_FOUND','World not found or unsupported workspace format.',404);
        return new World(this,base);
      })();
      this.worlds.set(worldId,open);
      open.catch(()=>{if(this.worlds.get(worldId)===open)this.worlds.delete(worldId);});
    }
    return this.worlds.get(worldId);
  }
}
export class World {
  constructor(lib,base){this.lib=lib;this.base=base;this.queue=withQueue();this.metaQueue=withQueue();this.access=new WorldAccess(this.file('auth.json'));this.index=new Map;}
  file(name){return path.join(this.base,name);}
  async meta(){const m=await readJson(this.file('world.json'));return {...m,agents:agentsOf(m)};}
  definitionRevision({title,seed,policy}){return digest(JSON.stringify([title,seed,policy]));}
  async definition(meta){
    meta??=await this.meta();
    const snapshot=this.file(`revisions/${meta.head}`);
    const [seed,policy]=await Promise.all(['seed.md','policy.md'].map(name=>fs.readFile(path.join(snapshot,name),'utf8')));
    const values={title:meta.title,seed,policy};return {...values,revision:this.definitionRevision(values)};
  }
  async updateDefinition({title,seed,policy,revision}){
    check(typeof title==='string'&&title.trim()&&title.length<=100,'INVALID_WORLD','Enter a world title of up to 100 characters.');
    check(typeof seed==='string'&&seed.trim(),'INVALID_WORLD','Enter the starting point for this world.');
    check(typeof policy==='string','INVALID_WORLD','Invalid generation rules.');
    return this.queue(async()=>{
      const before=await this.meta();
      const old=await this.definition(before);
      check(revision===old.revision,'WORLD_CHANGED','The world definition changed while settings were open. Reopen the current definition before saving.',409);
      const seedChanged=old.seed.trimEnd()!==seed.trimEnd(), policyChanged=old.policy.trimEnd()!==policy.trimEnd();
      const next={title:title.trim(),seed:seedChanged?seed.trimEnd()+'\n':old.seed,
        policy:policyChanged?policy.trimEnd()+(policy.trim()?'\n':''):old.policy};
      if(old.title===next.title&&old.seed===next.seed&&old.policy===next.policy)return old;
      let head=before.head;
      if(seedChanged||policyChanged){
        const stage=this.file(`staging/definition-${randomUUID()}`);
        try{
          await fs.mkdir(path.dirname(stage),{recursive:true});
          await fs.cp(this.file(`revisions/${before.head}`),stage,{recursive:true});
          await atomic(path.join(stage,'seed.md'),next.seed);await atomic(path.join(stage,'policy.md'),next.policy);
          const files=await manifest(stage);head=digest(JSON.stringify(files)).slice(0,24);
          await this.installRevision(stage,head);
        }finally{await fs.rm(stage,{recursive:true,force:true});}
      }
      await this.updateMeta(current=>({...current,head,title:next.title}));
      await this.recordRevision({revision:head,parent:before.head,tool:'definition'});
      return {...next,revision:this.definitionRevision(next)};
    });
  }
  async installRevision(staged,revision,signal){
    signal?.throwIfAborted();
    try{await fs.rename(staged,this.file(`revisions/${revision}`));}
    catch(e){if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;}
  }
  async updateMeta(change, beforeWrite=()=>{}){
    return this.metaQueue(async()=>{
      const next=change(await this.meta());
      await beforeWrite();
      await writeJson(this.file('world.json'),next);
      return next;
    });
  }
  recordRevision(change){return append(this.file('changes.jsonl'),{at:new Date().toISOString(),...change});}
  async assertSameAccess(previous){
    const current=await this.access.identity(previous.id);
    check(previous.roles.length===current.roles.length&&previous.roles.every(role=>current.roles.includes(role)),
      'ACCESS_CHANGED','The identity’s access changed. Retry using the updated permissions.',409);
  }
  async setAgents(data){
    const agents={master:agentConfig(data.master),player:agentConfig(data.player)};
    await this.updateMeta(meta=>({...meta,model:null,agents}));
    return {agents};
  }
  async setModel(model){
    const candidate=agentConfig({model}).model;
    await this.updateMeta(meta=>({...meta,model:candidate,agents:{
      master:{...meta.agents.master,model:candidate},player:{...meta.agents.player,model:candidate},
    }}));
    return {model:candidate};
  }
  async newSession(identityId){
    await this.access.identity(identityId);
    const sid=randomUUID();
    await writeJson(this.file(`sessions/${sid}/session.json`),{id:sid,identity:identityId,created:new Date().toISOString()});return sid;
  }
  async session(sid,identityId){
    check(id(sid),'NOT_FOUND','Session not found.',404);
    const s=await readJson(this.file(`sessions/${sid}/session.json`),null);
    check(s?.identity===identityId,'NOT_FOUND','Session not found.',404);return s;
  }
  async sessions(identityId){
    const rows=[];
    for(const x of await fs.readdir(this.file('sessions')).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e))){
      if(!id(x))continue;const s=await readJson(this.file(`sessions/${x}/session.json`),null);
      if(s?.identity===identityId)rows.push(s);
    }
    return rows.sort((a,b)=>b.created.localeCompare(a.created));
  }
  async events(sid,identityId,kind='events'){
    await this.session(sid,identityId);return history(this.file(`sessions/${sid}/${kind==='chat'?'chat':'events'}.jsonl`),100);
  }
  async eventPage(sid,identityId,kind,before){
    const identity=await this.access.identity(identityId);await this.session(sid,identityId);
    check(before===undefined||Number.isSafeInteger(before)&&before>=0,'BAD_REQUEST','Invalid history cursor.');
    const page=await historyPage(this.file(`sessions/${sid}/${kind==='chat'?'chat':'events'}.jsonl`),100,before);
    if(!page.rows.length)return page;
    const links=pageLinks(await this.load((await this.meta()).head),identity);
    const preview=doc=>doc.snippet==null?doc:{...doc,snippet:links(doc.snippet,{plain:true})};
    const rows=page.rows.map(row=>{
      if(kind==='chat')return row.role==='assistant'?{...row,text:links(row.text)}:row;
      if(!row.result)return row;
      if(row.tool==='open')return {...row,result:{...row.result,body:links(row.result.body)}};
      if(row.tool==='interact')return {...row,result:{...row.result,text:links(row.result.text),documents:(row.result.documents??[]).map(preview)}};
      if(row.tool==='search')return {...row,result:{...row.result,results:row.result.results.map(preview)}};
      return row;
    });
    await this.assertSameAccess(identity);
    return {...page,rows};
  }
  async load(revision){
    check(/^[a-f0-9]{24}$/.test(revision),'INVALID_WORKSPACE','Invalid revision.');
    if(!this.index.has(revision)){
      const dir=this.file(`revisions/${revision}`);this.index.set(revision,await docsAt(dir,await manifest(dir)));
      if(this.index.size>12)this.index.delete(this.index.keys().next().value);
    }
    return this.index.get(revision);
  }
  search(docs,identity,query,options={}){
    return hybrid(docs,identity,query,{embedder:this.lib.embedder,cache:path.join(this.lib.root,'.cache'),lexicalOnly:this.lib.lexicalOnly,...options});
  }
  async invoke(identityId,sid,tool,args,{signal,write=false,turn:chatTurn=null,announce=()=>{}}={}){
    check(['search','open','interact'].includes(tool),'NO_TOOL','Unknown world operation.',404);
    if(tool==='interact'&&!write)return this.queue(()=>this.invoke(identityId,sid,tool,args,{signal,write:true,turn:chatTurn,announce}));
    const perform=async()=>{
      signal?.throwIfAborted();await this.session(sid,identityId);
      const identity=await this.access.identity(identityId);
      const meta=await this.meta();const docs=await this.load(meta.head);
      const stamp=new Date().toISOString();let revision=meta.head;
      const log=this.file(`sessions/${sid}/events.jsonl`);const call=randomUUID();
      let result;
      try {
        if(tool==='search'){
          const offset=args?.offset??0;
          check(Number.isSafeInteger(offset)&&offset>=0,'BAD_QUERY','Invalid search offset.');
          check(!args?.revision||args.revision===meta.head,'STALE_SEARCH','Records changed. Start the search again to see the new results.',409);
          const {terms,filters}=parseSearch(args?.query);
          const mode=!terms?'browse':this.lib.lexicalOnly?'text-only':'hybrid';
          check(!offset||!args.mode||args.mode===mode,'STALE_SEARCH','Search mode changed. Start the search again.',409);
          announce({phase:'working',step:'search',subject:terms||filters.section||filters.site||null});
          let out=await this.search(docs,identity,args?.query,{offset,signal});
          const scoped=Object.keys(filters).length>0;
          const listing=!terms&&Boolean(filters.site||filters.section);
          const scopeKey=scoped?JSON.stringify([norm(terms),filters.site?norm(filters.site):null,filters.section?norm(filters.section):null,filters.year??null]):norm(args.query);
          const attemptFile=rev=>this.file('search-attempts/'+digest(JSON.stringify([rev,identity.id,[...identity.roles].sort(),scopeKey]))+'.json');
          // A populated listing survives an article being filled in or other world edits.
          const materialized=listing?attemptFile('listing'):null;
          let attempt=await readJson(attemptFile(meta.head),null);
          const visited=materialized&&out.results.length?await readJson(materialized,null):null;
          const hasTextMatch=terms&&hasConfidentTextMatch(searchableDocs(docs,identity,filters),terms);
          if(!offset&&(listing||terms&&!hasTextMatch)&&!attempt&&!visited&&this.lib.runner){
            if(!write)return this.queue(()=>this.invoke(identityId,sid,tool,args,{signal,write:true,turn:chatTurn,announce}));
            const turn=await runSteward(this,meta,identity,sid,{tool,query:args.query,...(scoped?{scope:{terms,...filters},...(listing?{discover:'listing'}:{})}:{})},signal,announce);
            revision=turn.revision;out=turn.search??out;
            attempt={at:stamp,absence:turn.result.availability==='absent'?'confirmed':null};
            await writeJson(attemptFile(revision),attempt);
            if(materialized&&out.results.length)await writeJson(materialized,{at:stamp});
          }
          const availability=out.results.length?'available':attempt?.absence==='confirmed'?'absent':attempt?'unconfirmed':'not_indexed';
          result={...out,revision,...(scoped||!terms?{availability}:{})};
        }
        if(tool==='open'){
          const key=recordId(args?.id);
          check(key,'NOT_FOUND','Document not found.',404);
          let available=docs,doc=docs.find(d=>d.id===key&&canRead(d,identity));
          check(doc,'NOT_FOUND','Document not found.',404);
          announce({phase:'working',step:'open',subject:doc.title});
          if(doc.status==='stub'){
            if(!write&&this.lib.runner)return this.queue(()=>this.invoke(identityId,sid,tool,args,{signal,write:true,turn:chatTurn,announce}));
            check(this.lib.runner,'RUNNER_UNAVAILABLE','The document is not available yet.',503);
            const turn=await runSteward(this,meta,identity,sid,{tool,id:doc.id},signal,announce);
            revision=turn.revision;available=await this.load(revision);doc=available.find(d=>d.id===key&&canRead(d,identity)&&d.status==='published');
            check(doc,'NOT_FOUND','Document not found.',404);
            announce({phase:'working',step:'open',subject:doc.title});
          }
          result=describe(doc,true,pageLinks(available,identity));
        }
        if(tool==='interact'){
          check(typeof args?.action==='string'&&args.action.trim(),'BAD_ACTION','Enter one natural-language action.');
          check(this.lib.runner,'RUNNER_UNAVAILABLE','Codex is required to process this action.',503);
          const turn=await runSteward(this,meta,identity,sid,{tool,action:args.action},signal,announce);
          revision=turn.revision;const available=await this.load(revision);
          const links=pageLinks(available,identity);
          result={status:turn.result.status,text:links(turn.result.text),documents:(turn.result.refs??[]).flatMap(ref=>{
            const d=available.find(z=>z.id===ref&&canRead(z,identity));return d?[describe(d,false,links)]:[];
          })};
        }
        if(!write)signal?.throwIfAborted();
        await this.assertSameAccess(identity);
        await append(log,{call,at:stamp,tool,turn:chatTurn,input:args,result,revision});
        return result;
      }catch(error){
        await append(log,{call,at:stamp,tool,turn:chatTurn,input:args,error:error instanceof Fault?{code:error.code,message:error.message}:{code:signal?.aborted?'CANCELLED':'INTERNAL'},revision:meta.head});
        throw error;
      }
    };
    return perform();
  }
  async citePages(identityId,value){
    const identity=await this.access.identity(identityId);
    const links=pageLinks(await this.load((await this.meta()).head),identity);
    await this.assertSameAccess(identity);
    return links(value);
  }
  async recordChat(identity,sid,message){
    await this.session(sid,identity);await append(this.file(`sessions/${sid}/chat.jsonl`),{...message,at:new Date().toISOString()});
  }
}
