import { abortable, Fault } from './files.mjs';
import { norm } from './search.mjs';
import { runSteward } from './steward.mjs';

// Collect parallel tool calls from the same conversation turn without delaying
// published reads or cursor pages.
const collectMs=40;
function searchKey({terms,filters,context}){
  return JSON.stringify([norm(terms),filters.site?norm(filters.site):null,filters.section?norm(filters.section):null,filters.year??null,context??null]);
}
const response=(out,revision,scoped,reviewed=false,absent=false)=>({...out,revision,
  ...(scoped?{availability:out.results.length?'available':absent?'absent':reviewed?'unconfirmed':'not_indexed'}:{}),
});

export class SearchReviews {
  constructor(world){this.world=world;this.pending=new Map();}
  async complete(call){
    const {world}=this;
    const {terms,filters,offset,docs,revision,identity,sid,chatTurn,signal}=call;
    const listing=!terms,scoped=listing||Object.keys(filters).length>0;
    if(offset||typeof world.lib.runner?.master!=='function'){
      const out=await world.search(docs,identity,call.query,{offset,signal});
      return response(out,revision,scoped);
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
      this.pending.get(group).push({query:call.query,context:call.context,terms,filters,signal,announce:call.announce,identity,sid,listing,scoped,resolve,reject});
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
      const unique=new Map();
      for(const call of calls){
        if(call.signal?.aborted)continue;
        const key=searchKey(call);
        if(!unique.has(key))unique.set(key,{id:'q'+(unique.size+1),calls:[]});
        unique.get(key).calls.push(call);
      }
      const ready=(await Promise.all([...unique.values()].map(async row=>{
        const call=row.calls[0];
        try{return {...row,call,out:await world.search(docs,identity,call.query,{signal})};}
        catch(error){for(const waiting of row.calls)waiting.reject(error);return null;}
      }))).filter(row=>row&&row.calls.some(call=>!call.signal?.aborted));
      if(!ready.length)return;
      activeCalls=ready.flatMap(row=>row.calls);active();signal.throwIfAborted();
      const searches=ready.map(({id,call,out})=>({
        id,query:call.query,matches:out.results,...(call.context?{context:call.context}:{}),
        ...(Object.keys(call.filters).length?{scope:{terms:call.terms,...call.filters}}:{}),
        ...(call.listing?{discover:'listing'}:{}),
      }));
      const listeners=new Set(activeCalls.map(call=>call.announce));
      const announce=event=>{for(const listener of listeners)listener(event);};
      // One master turn, one prepared draft, one all-or-nothing publication.
      const turn=await runSteward(world,meta,identity,sid,{tool:'search',searches},signal,announce);
      const absent=new Set(turn.result.status==='done'?turn.result.absent??[]:[]);
      for(const {id,call,calls,out} of ready){
        const result=response(turn.search?.get(id)??out,turn.revision,call.scoped,turn.result.status==='done',absent.has(id));
        for(const waiting of calls)waiting.resolve(result);
      }
    }finally{for(const source of signals)source.removeEventListener('abort',active);}
  }
}
