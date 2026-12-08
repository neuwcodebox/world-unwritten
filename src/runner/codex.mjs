import fs from 'node:fs/promises';
import path from 'node:path';
import { Fault, digest, readJson, writeJson } from '../core/files.mjs';

import { AppServerRpc } from './app-server-rpc.mjs';
import { codexCommand } from './launch.mjs';
import { projectChat } from './chat-history.mjs';
import { dynamicTools, toolError } from '../core/tool-contract.mjs';

const OBSERVER_FEATURES={shell_tool:false,apps:false,plugins:false,unified_exec:false,multi_agent:false};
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
  async connection(role){
    const launch=await codexCommand(this.binary,this.args);
    const rpc=new AppServerRpc(launch.command,role,launch.args);this.active.add(rpc);
    return rpc;
  }
  async inspect(){
    const rpc=await this.connection('player');
    try{
      await rpc.init();
      const a=await rpc.call('account/read',{refreshToken:false});
      return {ready:a?.account?.type==='chatgpt',mode:a?.account?.type??'signed-out'};
    }finally{rpc.close();this.active.delete(rpc);}
  }
  async models(){
    const rpc=await this.connection('player');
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
  async playerHistory(key){
    const saved=await readJson(this.saved(key),null);
    if(!saved?.threadId)return [];
    const rpc=await this.connection('player');
    try{
      await rpc.init();
      const {thread}=await rpc.call('thread/read',{threadId:saved.threadId,includeTurns:true});
      return projectChat(thread.turns??[]);
    }finally{rpc.close();this.active.delete(rpc);}
  }
  async reset(key){await fs.rm(this.saved(key),{force:true});}
  master(o){return this.run({...o,role:'master'});}
  actor(o){return this.run({...o,role:'actor'});}
  player(o){return this.run({...o,role:'player'});}
  close(){for(const p of this.active)p.close();}
  async run({role,key,cwd,model,effort,prompt,signal,transaction,onTool,onTurn,onAnswer,announce=()=>{}}){
    signal?.throwIfAborted();
    announce({phase:'starting',role});
    const rpc=await this.connection(role);
    const work=new AbortController();
    let threadId, turnId, ended=false, didOpen=false, playerToolCalls=0;
    let answerItem;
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
      const configuredCodeMode=view?.config?.features?.code_mode;
      const codeMode=typeof configuredCodeMode==='boolean'?{enabled:configuredCodeMode}:configuredCodeMode??{};
      const features={
        ...(role==='master'?{apps:false,plugins:false}:OBSERVER_FEATURES),
        current_time_reminder:false,
        code_mode:{
          ...codeMode,
          excluded_tool_namespaces:[...new Set([...(codeMode.excluded_tool_namespaces??[]),'clock'])],
          ...(codeMode.direct_only_tool_namespaces?{direct_only_tool_namespaces:codeMode.direct_only_tool_namespaces.filter(name=>name!=='clock')}:{}),
        },
      };
      const profile={
        include_environment_context_time:false,
        web_search:'disabled',features,mcp_servers:disabled,
        ...(role!=='master'?{default_permissions:'world-observer',permissions:{'world-observer':{filesystem:{':root':'deny',':minimal':'read',':workspace_roots':'read'}}}}:{}),
      };
      const roleInstruction={
        master:'Develop this world according to its AGENTS.md. Work inside the task workspace and write the requested result.',
        actor:'Respond from your own record and observations. Give only your own words or intended action.',
        player:'Help the user investigate with the available tools. Ground dates and claims in records. Carry out only actions the user requests.',
      }[role];
      const previous=transaction?(transaction.thread??transaction.base):await readJson(this.saved(key),null);
      const base=view?.config??{};
      // A resumed Codex thread can retain its previous model/effort. Resolve
      // the Codex defaults explicitly when removing a saved override.
      const reset=previous&&(!previous.overrides&&!model||previous.overrides?.model&&!model||previous.overrides?.effort&&!effort);
      const known=reset?await catalog(rpc):[];
      const runModel=model??base.model??known.find(m=>m.isDefault)?.model;
      const baseEffort=(!model||model===base.model)?base.model_reasoning_effort:null;
      const runEffort=effort??baseEffort??known.find(m=>m.model===runModel)?.defaultEffort;
      const settings={cwd:path.resolve(cwd),approvalPolicy:'never',config:profile,developerInstructions:roleInstruction,...(role==='master'?{sandbox:'workspace-write'}:{permissions:'world-observer'}),...(runModel?{model:runModel}:{})};
      // A resumed thread keeps its dynamic tool registrations. Verify identity via the caller's current handler.
      let response;
      if(previous?.threadId){
        const fork=transaction&&!transaction.thread;
        try{response=await rpc.call(fork?'thread/fork':'thread/resume',{...settings,threadId:previous.threadId,excludeTurns:true,...(fork?{ephemeral:false,deferGoalContinuation:true}:{})},null);}
        catch(e){
          if(e.code==='RUNNER_RPC'&&/not found|no rollout|not persisted|unknown thread/i.test(e.message))
            throw new Fault('SESSION_UNAVAILABLE','Codex could not reopen the saved conversation. No replacement conversation was started.',409);
          throw e;
        }
      }
      if(!response)response=await rpc.call('thread/start',{...settings,ephemeral:false,...(role==='master'?{}:{environments:[]}),...(role==='player'?{dynamicTools:dynamicTools}:{} )},null);
      threadId=response.thread.id;didOpen=true;
      const state={threadId,overrides:{model:model??null,effort:effort??null}};
      rpc.handler=async params=>{
        if(params.threadId!==threadId||role!=='player'||!dynamicTools.some(x=>x.name===params.tool)||!onTool)return {success:false,contentItems:[{type:'inputText',text:'Tool is unavailable in this session.'}]};
        playerToolCalls++;
        try{const result=await onTool(params.tool,params.arguments,work.signal,params.turnId);return {success:true,contentItems:[{type:'inputText',text:JSON.stringify(result)}]};}
        catch(e){return {success:false,contentItems:[{type:'inputText',text:toolError(e).message}]};}
        finally{if(--playerToolCalls===0&&!work.signal.aborted)announce({phase:'thinking',role});}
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
        if(role==='player'&&method==='item/started'&&p.item?.type==='agentMessage'&&p.item.phase==='final_answer'){
          answerItem=p.item.id;
          onAnswer?.('');
        }
        if(role==='player'&&method==='item/agentMessage/delta'&&answerItem&&p.itemId===answerItem&&typeof p.delta==='string'&&p.delta&&!playerToolCalls){
          announce({phase:'writing',role});
          onAnswer?.(p.delta);
        }
        else if(!playerToolCalls&&(method==='turn/started'||method.startsWith('item/reasoning/')))
          announce({phase:'thinking',role});
        if(method==='item/commandExecution/outputDelta'||method==='item/started'&&p.item?.type==='commandExecution')
          announce({phase:'working',role,step:'review'});
        if(method==='error'&&!settled){
          if(p.willRetry===true){
            if(answerItem){answerItem=undefined;onAnswer?.('');}
            announce({phase:'retrying',role});
          }
          if(p.willRetry===false){settled=true;rejectTurn(new Fault('RUNNER_TURN',String(p.error?.message??'Codex reported a terminal error.').slice(0,260),502));}
        }
        if(method==='turn/completed'&&!settled){settled=true;ended=true;resolveTurn(p.turn);}
      });
      const started=await rpc.call('turn/start',{threadId,input:[{type:'text',text:prompt,text_elements:[]}],
        ...(runModel?{model:runModel}:{}),...(runEffort?{effort:runEffort}:{}),
        ...(role!=='master'?{environments:[],permissions:'world-observer'}:{})},null);
      turnId=started.turn.id;onTurn?.(turnId);
      if(!transaction)await writeJson(this.saved(key),state);
      const finished=await completion;
      if(finished.status==='interrupted')throw new Fault('RUNNER_STOPPED','Codex reported that the turn stopped.',502);
      if(finished.status!=='completed')throw new Fault('RUNNER_TURN',String(finished.error?.message??'Codex stopped before completing the turn.').slice(0,260),502);
      if(transaction)transaction.thread=state;
      return finalText;
    }catch(e){if(!transaction&&didOpen&&role==='actor'&&!ended)await this.reset(key);throw e;}
    finally{work.abort(new Fault('CANCELLED','The owning Codex turn stopped.',499));signal?.removeEventListener('abort',cancel);rpc.close();this.active.delete(rpc);}
  }
}
