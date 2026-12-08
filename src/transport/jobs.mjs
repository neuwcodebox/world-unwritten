import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createToolContract } from '../core/tool-contract.mjs';
import { Fault, check, digest, id, publicError, readJson, writeJson } from '../core/files.mjs';

export function report(job,phase,details={}){
  job.phase=phase;job.role=details.role??null;job.step=details.step??null;job.updatedAt=Date.now();
  // Keep only observed, public-facing milestones, not command output or reasoning.
  if(!job.step&&phase!=='approval')return;
  const item={phase,role:job.role,step:job.step,subject:details.subject?.replace(/\s+/g,' ').trim().slice(0,160)||null};
  const activity=job.activity??=[];
  if(JSON.stringify(activity.at(-1))!==JSON.stringify(item)){
    activity.push(item);
    if(activity.length>32)activity.shift();
  }
}

export function jobStatus(job){
  const now=job.finished??Date.now();
  return {id:job.id,tool:job.kind,phase:job.phase,pending:job.pending,result:job.result,finished:job.finished!==null,
    role:job.role,step:job.step,activity:job.activity??[],elapsedMs:now-job.startedAt,activityAgeMs:now-job.updatedAt,
    ...(job.turn?{turn:job.turn}:{}),...(!job.finished?{request:job.request}:{})};
}

// Receipts prevent replay after a restart. The tool record/chat remains the
// source of the successful result; receipts need only save the outcome.
export function jobReceipts(world,sid){
  const root=`sessions/${sid}/requests/`;
  const latest=world.file(root+'latest.json');
  function location(jobId){
    check(id(jobId),'BAD_REQUEST','Invalid request ID.');
    return world.file(root+'job-'+jobId+'.json');
  }
  return {
    async read(jobId){
      if(jobId!==null)return readJson(location(jobId),null);
      const found=await readJson(latest,null);
      return found?readJson(location(found.id),null):null;
    },
    async accept(job){
      await writeJson(location(job.id),{id:job.id,tool:job.kind,signature:job.signature,startedAt:job.startedAt});
      await writeJson(latest,{id:job.id});
    },
    async finish(job){
      await writeJson(location(job.id),{id:job.id,tool:job.kind,signature:job.signature,startedAt:job.startedAt,
        phase:job.phase,finished:job.finished,...(job.result?.error?{error:job.result}:{})});
    },
  };
}

export function receiptStatus(receipt){
  if(!receipt)return null;
  const finished=Boolean(receipt.finished),phase=finished?receipt.phase:'unavailable';
  return {id:receipt.id,tool:receipt.tool,phase,finished,pending:null,role:null,step:null,result:receipt.error??null,
    ...(finished?{elapsedMs:receipt.finished-receipt.startedAt}:{})};
}

export function checkReplay(job,signature){
  if(job&&job.signature!==signature)throw new Fault('REQUEST_CONFLICT','That request ID belongs to a different action.',409);
}

function serveApprove(job,action,signal){
  return new Promise((resolve,reject)=>{
    if(signal.aborted){reject(new Fault('CANCELLED','The request was stopped.',499));return;}
    const onAbort=()=>{job.pending=null;job.decide=null;reject(new Fault('CANCELLED','The request was stopped.',499));};
    signal.addEventListener('abort',onAbort,{once:true});
    report(job,'approval');job.pending=action;
    job.decide=(allowed)=>{
      signal.removeEventListener('abort',onAbort);job.pending=null;job.decide=null;report(job,'working');resolve(allowed);
    };
  });
}
export function createJobManager({runner,onError}){
  const playerTools=createToolContract(), jobs=new Map();
  function prune(){
    for(const [k,j] of jobs)if(j.finished&&Date.now()-j.finished>60*60*1000)jobs.delete(k);
    if(jobs.size>=128){const found=[...jobs].find(([,j])=>j.finished);if(found)jobs.delete(found[0]);}
  }
  function matchingJob(world,sid,jobId){
    if(jobId){
      const job=jobs.get(jobId);
      return job?.world===world.base&&job.sid===sid?job:null;
    }
    return [...jobs.values()].reverse().find(j=>j.world===world.base&&j.sid===sid)??null;
  }
  async function playChat(world,job,{identity,input,announce}){
    check(typeof input==='string'&&input.trim(),'BAD_REQUEST','Enter a message.');
    const {sid,controller}=job;
    const player=await world.access.identity(identity);
    const meta=await world.meta();
    const cwd=world.file(`role-sessions/player/${sid}`);
    await fs.mkdir(cwd,{recursive:true});
    await fs.copyFile(fileURLToPath(new URL('../../templates/world/assistant-instructions.md',import.meta.url)),path.join(cwd,'AGENTS.md'));

    async function onTool(name,input,signal=controller.signal,turn=job.turn??job.id){
      const {roles}=await world.access.identity(identity);
      const scope=JSON.stringify([meta.id,sid,identity,[...roles].sort()]);
      return playerTools.invoke(name,input,async (tool,args)=>{
        if(tool==='interact'){
          check(typeof args?.action==='string'&&args.action.trim(),'BAD_ACTION','Invalid action.');
          if(!await serveApprove(job,args.context?`${args.action}\n\n${args.context}`:args.action,signal))
            return {status:'declined',message:'The user declined this action. It was not carried out.'};
        }
        return world.invoke(identity,sid,tool,args,{signal,announce,turn});
      },scope);
    }

    const draft=await runner.player({
      key:`player:${meta.id}:${sid}`,cwd,...meta.agents.player,signal:controller.signal,announce,onTool,onTurn:turn=>{job.turn=turn;},
      onAnswer:delta=>{if(!controller.signal.aborted)job.answer=delta?(job.answer??'')+delta:'';},
      prompt:`User identity: ${JSON.stringify(player.label)}. The user says:\n${input}`,
    });
    check(draft,'RUNNER_CONTRACT','The assistant returned no reply.',502);
    const text=await world.citePages(identity,draft);
    return {text};
  }

  async function start(world,{sid,identity,input,tool:kind,requestId}){
    const jobId=requestId??randomUUID();
    check(id(jobId),'BAD_REQUEST','Invalid request ID.');
    const signature=digest(JSON.stringify([kind,input]));
    const receipts=jobReceipts(world,sid);
    const previous=await receipts.read(jobId);
    const active=matchingJob(world,sid,jobId);
    if(active||previous){checkReplay(active??previous,signature);return jobId;}
    check(!jobs.has(jobId),'REQUEST_CONFLICT','That request ID belongs to a different session.',409);
    prune();check(jobs.size<128,'BUSY','Too many tasks are running.',429);
    check(![...jobs.values()].some(j=>j.world===world.base&&j.sid===sid&&!j.finished),'BUSY','Wait for or stop the current session task.',409);
    const request=kind==='chat'?input:kind==='search'?input?.query:kind==='interact'?input?.action:null;
    const job={id:jobId,kind,signature,request:typeof request==='string'?request:null,world:world.base,sid,pending:null,controller:new AbortController,result:null,finished:null,startedAt:Date.now()};
    report(job,'starting');
    jobs.set(job.id,job);
    const announce=({phase,...details})=>{if(!job.pending&&!job.finished&&!job.controller.signal.aborted)report(job,phase,details);};
    job.done=(async()=>{
      try{
        await receipts.accept(job);
        job.controller.signal.throwIfAborted();
        if(kind!=='open')await world.titleSession(sid,identity,request).catch(onError);
        job.result=kind==='chat'
          ?await playChat(world,job,{identity,input,announce})
          :await world.invoke(identity,sid,kind,input,{signal:job.controller.signal,announce});
        report(job,'complete');
      }catch(e){
        report(job,job.controller.signal.aborted?'cancelled':['RUNNER_EXIT','RUNNER_STOPPED'].includes(e.code)?'stopped':'error');
        job.result=job.phase==='cancelled'?{error:'CANCELLED',message:'Stopped by user.'}:publicError(e);
        if(!(e instanceof Fault)&&job.phase!=='cancelled')onError(e);
      }finally{
        job.pending=null;job.decide=null;job.answer='';job.finished=Date.now();
        await receipts.finish(job).catch(onError);
      }
    })();
    return job.id;
  }

  function get(jobId){
    const job=jobs.get(jobId);
    check(job,'NOT_FOUND','Task not found.',404);
    return job;
  }
  return {
    start,
    status(jobId){return jobStatus(get(jobId));},
    async find(world,sid,jobId,identity){
      const active=matchingJob(world,sid,jobId);
      if(!active)return receiptStatus(await jobReceipts(world,sid).read(jobId));
      // A citation may arrive across several deltas. Keep its unfinished markup
      // out of the preview until it can be resolved against the reader's access.
      const draft=!active.finished&&!active.controller.signal.aborted
        ?active.answer?.replace(/\[[^\]\n]*(?:\]\([^\)\n]*)?$/u,''):null;
      const answer=draft?.includes('[')?await world.citePages(identity,draft,{plain:true}):draft;
      const snapshot=jobStatus(active);
      return answer&&!snapshot.finished&&!active.controller.signal.aborted?{...snapshot,answer}:snapshot;
    },
    cancel(jobId){
      const job=get(jobId);
      if(!job.finished){report(job,'cancelling');job.controller.abort();}
      return {ok:true};
    },
    approve(jobId,allowed){
      const job=get(jobId);
      check(job.decide&&typeof allowed==='boolean','NO_APPROVAL','No action is awaiting a decision.',409);
      job.decide(allowed);
      return {ok:true};
    },
    async close(){
      for(const job of jobs.values())if(!job.finished)job.controller.abort();
      runner?.close?.();
      await Promise.allSettled([...jobs.values()].map(job=>job.done));
    },
  };
}
