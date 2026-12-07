import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Fault, digest, readJson, writeJson } from '../core/files.mjs';

const TOOL_SCHEMAS=[
  ['search','Search available records and reports.',{query:{type:'string'},offset:{type:'integer',minimum:0},revision:{type:'string'},mode:{type:'string',enum:['hybrid','text-only']}},'query'],
  ['open','Open a record using the ID shown in search results.',{id:{type:'string'}},'id'],
  ['interact','Carry out the action the user has directed. State that action in natural language.',{action:{type:'string'}},'action'],
].map(([name,description,properties,arg])=>({type:'function',name,description,inputSchema:{type:'object',properties,required:[arg],additionalProperties:false},deferLoading:false}));

const CLEAN={web_search:'disabled',features:{shell_tool:false,apps:false,plugins:false,unified_exec:false,multi_agent:false}};
function elapsed(method) { return new Fault('RUNNER_RPC_TIMEOUT',`The Codex service did not answer ${method}.`,504); }
class RPC extends EventEmitter {
  pending=new Map; handler; sequence=0; stopped=false;
  constructor(binary,role,prefix=[]) {
    super();const env={...process.env};delete env.OPENAI_API_KEY;delete env.CODEX_API_KEY;delete env.OPENAI_BASE_URL;
    const args=[...prefix,'app-server','--listen','stdio://','-c','model_provider="openai"','-c','web_search="disabled"','-c','features.apps=false','-c','features.plugins=false'];
    if(role!=='master')args.push('-c','features.shell_tool=false','-c','features.unified_exec=false','-c','features.multi_agent=false');
    this.child=spawn(binary,args,{env,stdio:['pipe','pipe','pipe'],windowsHide:true});
    let readOnly=false;
    this.child.stderr.on('data', chunk=>{if(/read-only file system|unable to open database file/i.test(chunk.toString()))readOnly=true;});
    this.child.stdin.on('error',()=>{});
    this.child.on('error',()=>this.fail(new Fault('RUNNER_UNAVAILABLE','Codex could not start. Check the existing Codex installation.',503)));
    this.child.on('close',()=>this.fail(readOnly
      ?new Fault('CODEX_STATE_READ_ONLY','Codex cannot write its own local state directory in this environment. The existing Codex installation must be able to start App Server.',503)
      :new Fault('RUNNER_EXIT','Codex App Server exited before finishing.',503)));
    createInterface({input:this.child.stdout}).on('line',line=>{try{void this.receive(JSON.parse(line));}catch{}});
  }
  fail(error){ if(this.stopped)return;this.stopped=true;for(const p of this.pending.values())p.reject(error);this.pending.clear();this.emit('closed',error); }
  send(value){if(!this.stopped)this.child.stdin.write(JSON.stringify(value)+'\n');}
  async receive(m){
    if(m.method&&m.id!==undefined){
      try{
        let answer;
        if(m.method==='item/tool/call')answer=this.handler?await this.handler(m.params):{success:false,contentItems:[{type:'inputText',text:'This tool is not available.'}]};
        else if(m.method.includes('requestApproval'))answer={decision:'decline'};
        else{this.send({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'This request is not supported by the world runner.'}});return;}
        this.send({jsonrpc:'2.0',id:m.id,result:answer});
      }catch{this.send({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Tool request was not completed.'}});}
    }else if(m.id!==undefined){
      const p=this.pending.get(m.id);if(!p)return;this.pending.delete(m.id);
      if(m.error)p.reject(new Fault('RUNNER_RPC',String(m.error.message??'Codex rejected the request.').slice(0,260),502));else p.resolve(m.result);
    }else if(m.method)this.emit('note',m);
  }
  call(method,params,ms=20000){
    if(this.stopped)return Promise.reject(new Fault('RUNNER_EXIT','Codex process is not running.',503));
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      const t=ms===null?undefined:setTimeout(()=>{this.pending.delete(id);reject(elapsed(method));},ms);
      this.pending.set(id,{resolve:v=>{clearTimeout(t);resolve(v);},reject:e=>{clearTimeout(t);reject(e);}});
      this.send({jsonrpc:'2.0',id,method,params});
    });
  }
  async init(){
    await this.call('initialize',{clientInfo:{name:'world_unwritten',title:'World Unwritten',version:'0.1.0'},capabilities:{experimentalApi:true}});
    this.send({jsonrpc:'2.0',method:'initialized'});
  }
  close(){this.child.kill();this.fail(new Fault('CANCELLED','Codex process stopped.',499));}
}

async function catalog(rpc){
  const data=[];const seen=new Set();let cursor;
  do{
    const page=await rpc.call('model/list',{includeHidden:false,...(cursor?{cursor}:{})});
    for(const x of page.data??[]){
      const model=x.model??x.id;
      if(typeof model!=='string'||seen.has(model))continue;
      seen.add(model);data.push({model,label:x.displayName??model,isDefault:x.isDefault===true,
        defaultEffort:x.defaultReasoningEffort??null,
        efforts:(x.supportedReasoningEfforts??[]).map(y=>y.reasoningEffort).filter(y=>typeof y==='string')});
    }
    if(cursor&&cursor===page.nextCursor)break;
    cursor=page.nextCursor;
  }while(cursor);
  return data;
}

export class CodexRunner {
  constructor(state,{binary=process.env.WU_CODEX??'codex',args=[]}={}){
    this.state=state;this.binary=binary;this.args=args;this.active=new Set;
  }
  async inspect(){
    const rpc=new RPC(this.binary,'player',this.args);this.active.add(rpc);
    try{
      await rpc.init();
      const a=await rpc.call('account/read',{refreshToken:false});
      return {ready:a?.account?.type==='chatgpt',mode:a?.account?.type??'signed-out'};
    }finally{rpc.close();this.active.delete(rpc);}
  }
  async models(){
    const rpc=new RPC(this.binary,'player',this.args);this.active.add(rpc);
    try{
      await rpc.init();
      const a=await rpc.call('account/read',{refreshToken:false});
      if(a?.account?.type!=='chatgpt')throw new Fault('CODEX_LOGIN','Sign in to Codex with your ChatGPT account to list models.',503);
      const {config}=await rpc.call('config/read',{includeLayers:false});
      const data=await catalog(rpc);
      return {models:data,defaultModel:config?.model??data.find(m=>m.isDefault)?.model??null};
    }finally{rpc.close();this.active.delete(rpc);}
  }
  saved(key){return path.join(this.state,'threads',digest(key)+'.json');}
  async reset(key){await fs.rm(this.saved(key),{force:true});}
  master(o){return this.run({...o,role:'master',persist:false});}
  actor(o){return this.run({...o,role:'actor',persist:true});}
  player(o){return this.run({...o,role:'player',persist:true});}
  close(){for(const p of this.active)p.close();}
  async run({role,key,cwd,model,effort,prompt,signal,persist,transaction,onTool,announce=()=>{}}){
    signal?.throwIfAborted();
    announce({phase:'starting',role});
    const rpc=new RPC(this.binary,role,this.args);this.active.add(rpc);
    const work=new AbortController();
    let threadId, turnId, ended=false, didOpen=false;
    const cancel=()=>{
      work.abort(signal?.aborted?signal.reason:new Fault('CANCELLED','The owning Codex turn stopped.',499));
      if(threadId&&turnId)void rpc.call('turn/interrupt',{threadId,turnId},3000).catch(()=>{});
      if(!ended)rpc.close();
    };
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      await rpc.init();
      const who=await rpc.call('account/read',{refreshToken:false});
      if(who?.account?.type!=='chatgpt')throw new Fault('CODEX_LOGIN','Sign in to Codex with your ChatGPT account before running an AI session.',503);
      const view=await rpc.call('config/read',{cwd,includeLayers:false});
      const disabled=Object.fromEntries(Object.keys(view?.config?.mcp_servers??{}).map(n=>[n,{enabled:false}]));
      const profile={
        ...(role==='master'?{web_search:'disabled',features:{apps:false,plugins:false},mcp_servers:disabled}:{...CLEAN,mcp_servers:disabled}),
        ...(role!=='master'?{default_permissions:'world-observer',permissions:{'world-observer':{filesystem:{':root':'deny',':minimal':'read',':workspace_roots':'read'}}}}:{}),
      };
      const identity=role==='player'?
        'You are the user’s research and communications assistant. Use the available records; distinguish evidence from guesses. Do not perform actions unless directed. Relay a direct action faithfully. Do not claim to have access you do not have.':
        role==='actor'?'Speak and decide from your own standpoint. You receive only your own record and observations. Respond with your intended action or words.':
        'You maintain the current world workspace. Follow its AGENTS.md. Use shell in this workspace and write the response file as requested.';
      const persisted=persist&&!transaction?.thread&&!transaction?.base?await readJson(this.saved(key),null):null;
      const previous=transaction?.thread??transaction?.base??persisted;
      const base=view?.config??{};
      // A resumed Codex thread can retain its previous model/effort. Resolve
      // the Codex defaults explicitly when removing a saved override.
      const reset=previous&&(!previous.overrides&&!model||previous.overrides?.model&&!model||previous.overrides?.effort&&!effort);
      const known=reset?await catalog(rpc):[];
      const runModel=model??base.model??known.find(m=>m.isDefault)?.model;
      const baseEffort=(!model||model===base.model)?base.model_reasoning_effort:null;
      const runEffort=effort??baseEffort??known.find(m=>m.model===runModel)?.defaultEffort;
      const settings={cwd:path.resolve(cwd),approvalPolicy:'never',config:profile,developerInstructions:identity,...(runModel?{model:runModel}:{})};
      // A resumed thread keeps its dynamic tool registrations. Verify identity via the caller's current handler.
      let response;
      if(previous?.threadId){
        const fork=transaction&&!transaction.thread;
        try{response=await rpc.call(fork?'thread/fork':'thread/resume',{...settings,threadId:previous.threadId,excludeTurns:true,...(fork?{ephemeral:false,deferGoalContinuation:true}:{}),...(role!=='master'?{permissions:'world-observer'}:{})},null);}
        catch(e){
          if(e.code==='RUNNER_RPC'&&/not found|no rollout|not persisted|unknown thread/i.test(e.message))
            throw new Fault('SESSION_UNAVAILABLE','Codex could not reopen the saved conversation. No replacement conversation was started.',409);
          throw e;
        }
      }
      if(!response)response=await rpc.call('thread/start',{...settings,ephemeral:!persist,...(role==='master'?{sandbox:'workspace-write'}:{permissions:'world-observer',environments:[]}),...(role==='player'?{dynamicTools:TOOL_SCHEMAS}:{} )},null);
      threadId=response.thread.id;didOpen=true;
      const state={threadId,overrides:{model:model??null,effort:effort??null}};
      if(persist&&!transaction)await writeJson(this.saved(key),state);
      rpc.handler=async params=>{
        if(params.threadId!==threadId||role!=='player'||!TOOL_SCHEMAS.some(x=>x.name===params.tool)||!onTool)return {success:false,contentItems:[{type:'inputText',text:'Tool is unavailable in this session.'}]};
        try{const result=await onTool(params.tool,params.arguments,work.signal);return {success:true,contentItems:[{type:'inputText',text:JSON.stringify(result)}]};}
        catch(e){return {success:false,contentItems:[{type:'inputText',text:e instanceof Fault?e.message:'The requested operation was not completed.'}]};}
        finally{if(!work.signal.aborted)announce({phase:'thinking',role});}
      };
      announce({phase:'thinking',role});
      let finalText='';
      let settled=false;
      let resolveTurn,rejectTurn;
      const completion=new Promise((resolve,reject)=>{resolveTurn=resolve;rejectTurn=reject;});completion.catch(()=>{});
      rpc.once('closed',e=>rejectTurn(signal?.aborted?signal.reason:e));
      rpc.on('note',({method,params:p})=>{
        if(p?.threadId&&p.threadId!==threadId)return;
        if(turnId&&p?.turnId&&p.turnId!==turnId)return;
        if(method==='item/completed'&&p.item?.type==='agentMessage'&&p.item.phase!=='commentary')finalText=p.item.text;
        if(method==='turn/started'||method==='item/agentMessage/delta'||method.startsWith('item/reasoning/'))
          announce({phase:'thinking',role});
        if(method==='item/commandExecution/outputDelta'||method==='item/started'&&p.item?.type==='commandExecution')
          announce({phase:'working',role,step:'tool'});
        if(method==='error'&&!settled){
          if(p.willRetry===true)announce({phase:'retrying',role});
          if(p.willRetry===false){settled=true;rejectTurn(new Fault('RUNNER_TURN',String(p.error?.message??'Codex reported a terminal error.').slice(0,260),502));}
        }
        if(method==='turn/completed'&&!settled){settled=true;ended=true;resolveTurn(p.turn);}
      });
      const started=await rpc.call('turn/start',{threadId,input:[{type:'text',text:prompt,text_elements:[]}],
        ...(runModel?{model:runModel}:{}),...(runEffort?{effort:runEffort}:{}),
        ...(role!=='master'?{environments:[],permissions:'world-observer'}:{})},null);
      turnId=started.turn.id;
      const finished=await completion;
      if(finished.status==='interrupted')throw new Fault('RUNNER_STOPPED','Codex reported that the turn stopped.',502);
      if(finished.status!=='completed')throw new Fault('RUNNER_TURN',String(finished.error?.message??'Codex stopped before completing the turn.').slice(0,260),502);
      if(transaction)transaction.thread=state;
      return finalText;
    }catch(e){if(!transaction&&persist&&didOpen&&role==='actor'&&!ended)await this.reset(key);throw e;}
    finally{work.abort(new Fault('CANCELLED','The owning Codex turn stopped.',499));signal?.removeEventListener('abort',cancel);rpc.close();this.active.delete(rpc);}
  }
}
