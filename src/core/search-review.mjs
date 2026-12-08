import { abortable, digest, Fault, readJson, writeJson } from './files.mjs';
import { norm } from './search.mjs';
import { runSteward } from './steward.mjs';

// Collect parallel tool calls from the same conversation turn without delaying
// published reads, cursor pages, or already reviewed queries.
const collectMs=40;
function lookup(world,{identity,sid,query,terms,filters}){
  const scoped=Object.keys(filters).length>0;
  const key=scoped?JSON.stringify([norm(terms),filters.site?norm(filters.site):null,filters.section?norm(filters.section):null,filters.year??null]):norm(query);
  return revision=>world.file('search-attempts/'+digest(JSON.stringify([revision,sid,identity.id,[...identity.roles].sort(),key]))+'.json');
}
async function reviewed(lookup,out,revision,listing){
  return await readJson(lookup(revision),null)??(listing&&out.results.length?await readJson(lookup('listing'),null):null);
}
const response=(out,revision,attempt,scoped)=>({...out,revision,
  ...(scoped?{availability:out.results.length?'available':attempt?.absence==='confirmed'?'absent':attempt?'unconfirmed':'not_indexed'}:{}),
});

export class SearchReviews {
  constructor(world){this.world=world;this.pending=new Map();}
  async complete(call){
    const {world}=this, lookupFile=lookup(world,call);
    const {terms,filters,offset,docs,revision,identity,sid,chatTurn,signal}=call;
    const listing=!terms,scoped=listing||Object.keys(filters).length>0;
    const attempt=await readJson(lookupFile(revision),null);
    const materialized=listing&&!attempt&&await readJson(lookupFile('listing'),null);
    if(offset||attempt||materialized||typeof world.lib.runner?.master!=='function'){
      const out=await world.search(docs,identity,call.query,{offset,signal});
      const prior=attempt??(out.results.length?materialized:null);
      if(offset||prior||typeof world.lib.runner?.master!=='function')return response(out,revision,prior,scoped);
    }
    const group=JSON.stringify([sid,chatTurn,identity.id,[...identity.roles].sort()]);
    return abortable(()=>new Promise((resolve,reject)=>{
      if(!this.pending.has(group)){
        this.pending.set(group,[]);
        setTimeout(()=>{
          const entries=this.pending.get(group);this.pending.delete(group);
          this.world.queue(()=>this.flush(entries)).catch(error=>entries.forEach(x=>x.reject(error)));
        },collectMs);
      }
      this.pending.get(group).push({query:call.query,terms,filters,signal,announce:call.announce,identity,sid,listing,scoped,lookupFile,resolve,reject});
    }),signal);
  }
  async flush(entries){
    const {world}=this;
    const calls=entries.filter(x=>!x.signal?.aborted);
    if(!calls.length)return;
    const {identity,sid}=calls[0];
    const controller=new AbortController(),{signal}=controller;
    let activeCalls=calls;
    const active=()=>{if(activeCalls.every(x=>x.signal?.aborted))controller.abort(new Fault('CANCELLED','The search was cancelled.',499));};
    const signals=new Set(calls.map(x=>x.signal).filter(Boolean));
    for(const source of signals)source.addEventListener('abort',active,{once:true});
    try{
      active();signal.throwIfAborted();await world.assertSameAccess(identity);
      const meta=await world.meta(),docs=await world.load(meta.head);
      const resolved=await Promise.all(calls.map(async call=>{
        if(call.signal?.aborted)return null;
        try{
          const out=await world.search(docs,identity,call.query,{signal:call.signal});
          const attempt=await reviewed(call.lookupFile,out,meta.head,call.listing);
          if(attempt){call.resolve(response(out,meta.head,attempt,call.scoped));return null;}
          return {call,out,key:call.lookupFile(meta.head)};
        }catch(error){call.reject(error);return null;}
      }));
      const outstanding=resolved.filter(x=>x&&!x.call.signal?.aborted);
      if(!outstanding.length)return;
      activeCalls=outstanding.map(row=>row.call);active();signal.throwIfAborted();
      const distinct=new Map();
      for(const row of outstanding)if(!distinct.has(row.key))distinct.set(row.key,{...row,id:'q'+(distinct.size+1)});
      const searches=[...distinct.values()].map(({id,call,out})=>({
        id,query:call.query,matches:out.results,
        ...(Object.keys(call.filters).length?{scope:{terms:call.terms,...call.filters}}:{}),
        ...(call.listing?{discover:'listing'}:{}),
      }));
      const listeners=new Set(outstanding.map(row=>row.call.announce));
      const announce=event=>{for(const listener of listeners)listener(event);};
      // One master turn, one prepared draft, one all-or-nothing publication.
      const turn=await runSteward(world,meta,identity,sid,{tool:'search',searches},signal,announce);
      const absent=new Set(turn.result.status==='done'?turn.result.absent??[]:[]);
      const outcomes=new Map();
      await Promise.all([...distinct].map(async ([key,{id,call,out}])=>{
        const result=turn.search?.get(id)??out;
        const attempt={at:new Date().toISOString(),absence:absent.has(id)?'confirmed':null};
        await writeJson(call.lookupFile(turn.revision),attempt);
        if(call.listing&&result.results.length)await writeJson(call.lookupFile('listing'),attempt);
        outcomes.set(key,response(result,turn.revision,attempt,call.scoped));
      }));
      for(const {call,key} of outstanding)call.resolve(outcomes.get(key));
    }finally{for(const source of signals)source.removeEventListener('abort',active);}
  }
}
