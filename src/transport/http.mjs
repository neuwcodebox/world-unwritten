import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { append, check, digest, Fault, id, publicError, readJson, token, verifyToken, writeJson } from '../core/files.mjs';
import { createToolContract } from '../core/tool-contract.mjs';
import { mcpHttp } from './mcp.mjs';
import { checkReplay, jobReceipts, jobStatus, receiptStatus, report } from './jobs.mjs';

const web = fileURLToPath(new URL('../../web/',import.meta.url));
const staticFiles={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/styles.css':['styles.css','text/css; charset=utf-8']};
function json(res,code,data){res.writeHead(code,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
async function bodyOf(req){
  let total=0;const chunks=[];
  for await(const x of req){total+=x.length;check(total<=250000,'BODY_TOO_LARGE','Request body too large.',413);chunks.push(x);}
  if(!total)return {};
  check(String(req.headers['content-type']).startsWith('application/json'),'BAD_REQUEST','JSON input required.',415);
  try{return JSON.parse(Buffer.concat(chunks).toString());}catch{throw new Fault('BAD_REQUEST','Invalid JSON request.');}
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
export async function launchHttp({library,runner,port=0,owner=token(),onError=()=>{}}){
  const ownerHash=digest(owner), mcp=mcpHttp(library), playerTools=createToolContract(), jobs=new Map;let origin;
  const selectionFile=path.join(library.root,'.last-selection.json');
  async function selection({world,identity,sid}){
    check(id(world)&&id(identity)&&id(sid),'BAD_REQUEST','Invalid workspace selection.');
    const w=await library.get(world);await w.identity(identity);await w.session(sid,identity);
    return {world,identity,sid};
  }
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
  async function runJob(world,sid,identity,input,kind,requestId){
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
    const job={id:jobId,kind,signature,world:world.base,sid,pending:null,controller:new AbortController,result:null,finished:null,startedAt:Date.now()};
    report(job,'starting');
    jobs.set(job.id,job);
    const announce=({phase,...details})=>{if(!job.pending&&!job.finished&&!job.controller.signal.aborted)report(job,phase,details);};
    job.done=(async()=>{
      try{
        await receipts.accept(job);
        job.controller.signal.throwIfAborted();
        if(kind==='chat'){
          check(typeof input==='string'&&input.trim(),'BAD_REQUEST','Enter a message.');
          const player=await world.identity(identity);
          const meta=await world.meta();
          const cwd=world.file(`role-sessions/player/${sid}`);await fs.mkdir(cwd,{recursive:true});
          await fs.copyFile(fileURLToPath(new URL('../../templates/world/assistant-instructions.md',import.meta.url)),path.join(cwd,'AGENTS.md'));
          await world.recordChat(identity,sid,{role:'user',text:input});
          const text=await runner.player({key:`player:${meta.id}:${sid}`,cwd,...meta.agents.player,signal:job.controller.signal,
            announce,
            prompt:`User identity: ${JSON.stringify(player.label)}. The user says:\n${input}`,
            onTool:async (tool,input,signal=job.controller.signal)=>playerTools.invoke(tool,input,async (tool,args)=>{
              if(tool==='interact'){
                check(typeof args?.action==='string'&&args.action.trim(),'BAD_ACTION','Invalid action.');
                const ok=await serveApprove(job,args.action,signal);
                if(!ok)return {status:'declined',message:'The user declined this action. It was not carried out.'};
              }
              return world.invoke(identity,sid,tool,args,{signal,announce});
            },JSON.stringify([meta.id,sid,identity,[...(await world.identity(identity)).roles].sort()]))});
          check(text,'RUNNER_CONTRACT','The assistant returned no reply.',502);
          await world.recordChat(identity,sid,{role:'assistant',text});job.result={text};
        }else job.result=await world.invoke(identity,sid,kind,input,{signal:job.controller.signal,announce});
        report(job,'complete');
      }catch(e){
        report(job,job.controller.signal.aborted?'cancelled':['RUNNER_EXIT','RUNNER_STOPPED'].includes(e.code)?'stopped':'error');
        job.result=job.phase==='cancelled'?{error:'CANCELLED',message:'Stopped by user.'}:publicError(e);
        if(!(e instanceof Fault)&&job.phase!=='cancelled')onError(e);
      }finally{
        job.pending=null;job.decide=null;job.finished=Date.now();
        await receipts.finish(job).catch(onError);
      }
    })();
    return job.id;
  }
  const server=createServer({requestTimeout:240000},async(req,res)=>{
    res.setHeader('x-content-type-options','nosniff');res.setHeader('referrer-policy','no-referrer');res.setHeader('cache-control','no-store');
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try{
      check(req.headers.host===new URL(origin).host,'FORBIDDEN','Invalid local host.',403);
      check(!req.headers.origin||req.headers.origin===origin,'FORBIDDEN','Cross-origin request denied.',403);
      const p=new URL(req.url,origin).pathname;
      if(req.method==='GET'&&Object.hasOwn(staticFiles,p)){
        const [file,type]=staticFiles[p];res.writeHead(200,{'content-type':type});res.end(await fs.readFile(path.join(web,file)));return;
      }
      const parts=p.split('/').filter(Boolean);
      if(parts[0]==='mcp'&&parts.length===2){
        const body=req.method==='POST'?await bodyOf(req):undefined;
        await mcp.handle(req,res,parts[1],body);return;
      }
      check(parts[0]==='api'&&verifyToken(req.headers['x-world-owner'],ownerHash),'FORBIDDEN','Open the private local URL printed by the launcher.',403);
      const method=req.method;
      const data=method==='POST'?await bodyOf(req):{};
      const [,resource,w,verb]=parts;
      if(resource==='selection'&&!w){
        if(method==='POST'){const saved=await selection(data);await writeJson(selectionFile,saved);return json(res,200,saved);}
        if(method==='GET'){
          const saved=await readJson(selectionFile,null).catch(e=>{if(e instanceof SyntaxError)return null;throw e;});
          if(!saved||typeof saved!=='object')return json(res,200,null);
          const current=await selection(saved).catch(e=>{if(e instanceof Fault&&e.status<500)return null;throw e;});
          return json(res,200,current);
        }
      }
      if(resource==='models'&&method==='GET')return json(res,200,await runner.models());
      if(resource==='runner'&&method==='GET')return json(res,200,await runner.inspect());
      if(resource==='jobs'&&w){
        const j=jobs.get(w);check(j,'NOT_FOUND','Task not found.',404);
        if(method==='GET')return json(res,200,jobStatus(j));
        if(method==='POST'&&verb==='cancel'){if(!j.finished){report(j,'cancelling');j.controller.abort();}return json(res,200,{ok:true});}
        if(method==='POST'&&verb==='approve'){check(j.decide&&typeof data.allowed==='boolean','NO_APPROVAL','No action is awaiting a decision.',409);j.decide(data.allowed);return json(res,200,{ok:true});}
      }
      if(resource==='worlds'&&!w){
        if(method==='GET')return json(res,200,await library.list());
        if(method==='POST'){const world=await library.create(data);return json(res,201,await world.meta());}
      }
      if(resource==='worlds'&&w){
        const world=await library.get(w);
        if(!verb&&method==='GET'){const {actorThreads,...meta}=await world.meta();return json(res,200,meta);}
        if(verb==='definition'&&method==='GET')return json(res,200,await world.definition());
        if(verb==='definition'&&method==='POST')return json(res,200,await world.updateDefinition(data));
        if(verb==='agents'&&method==='POST')return json(res,200,await world.setAgents(data));
        if(verb==='model'&&method==='POST')return json(res,200,await world.setModel(data.model??null));
        if(verb==='roles'&&method==='GET')return json(res,200,await world.roles());
        if(verb==='roles'&&method==='POST')return json(res,201,await world.addRole(data));
        if(verb==='identities'&&method==='GET')return json(res,200,await world.identities());
        if(verb==='identities'&&method==='POST')return json(res,201,await world.addIdentity(data));
        if(verb==='identity-roles'&&method==='POST')return json(res,200,await world.setIdentityRoles(data.identity,data.roles));
        if(verb==='credentials'&&method==='GET')return json(res,200,await world.credentials(new URL(req.url,origin).searchParams.get('identity')));
        if(verb==='credential'&&method==='POST')return json(res,201,await world.issue(data.identity,data.label));
        if(verb==='revoke'&&method==='POST')return json(res,200,await world.revoke(data.identity,data.credential));
        if(verb==='sessions'&&method==='GET')return json(res,200,await world.sessions(new URL(req.url,origin).searchParams.get('identity')));
        if(verb==='sessions'&&method==='POST')return json(res,201,{sid:await world.newSession(data.identity)});
        if(verb==='history'&&method==='POST'){
          const [events,chat]=await Promise.all([
            world.eventPage(data.sid,data.identity,'events',data.before?.events===null?0:data.before?.events),
            world.eventPage(data.sid,data.identity,'chat',data.before?.chat===null?0:data.before?.chat),
          ]);
          return json(res,200,{events:events.rows,chat:chat.rows,before:{events:events.before,chat:chat.before}});
        }
        if(verb==='job'&&method==='GET'){
          const params=new URL(req.url,origin).searchParams;
          const sid=params.get('sid'),identity=params.get('identity'),jobId=params.get('id');
          await world.identity(identity);await world.session(sid,identity);
          const active=matchingJob(world,sid,jobId);
          return json(res,200,active?jobStatus(active):receiptStatus(await jobReceipts(world,sid).read(jobId)));
        }
        if(verb==='invoke'&&method==='POST'){
          check(['search','open','interact','chat'].includes(data.tool),'NO_TOOL','Unknown action.');
          await world.identity(data.identity);await world.session(data.sid,data.identity);return json(res,202,{job:await runJob(world,data.sid,data.identity,data.input,data.tool,data.requestId)});
        }
      }
      throw new Fault('NOT_FOUND','Page or endpoint not found.',404);
    }catch(e){
      if(!(e instanceof Fault))onError(e);
      if(!res.headersSent)json(res,e.status??500,publicError(e));else res.end();
    }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  origin='http://127.0.0.1:'+server.address().port;
  return {server,origin,owner,url:origin+'/#'+owner,close:async()=>{
    for(const j of jobs.values())if(!j.finished)j.controller.abort();
    runner?.close?.();await mcp.close();await Promise.allSettled([...jobs.values()].map(job=>job.done));
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});
  }};
}
