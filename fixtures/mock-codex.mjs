import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const send=o=>console.log(JSON.stringify({jsonrpc:'2.0',...o}));
const observe=process.argv.includes('features.shell_tool=false');
let turnName, dynamicToolPending, threadId, playerTools=false, cwd, streamFixture;
createInterface({input:process.stdin}).on('line',s=>{
  const {id,method,params:p,result}=JSON.parse(s);
  const reply=result=>send({id,result});
  if(method==='initialize'){
    assert.equal(p.capabilities.experimentalApi,true);reply({});
  }else if(method==='account/read'){
    assert.equal(process.env.OPENAI_API_KEY,undefined);reply({account:{type:'chatgpt'}});
  }else if(method==='config/read'){
    reply({config:{mcp_servers:{foreign:{enabled:true}},features:{code_mode:{excluded_tool_namespaces:['custom'],direct_only_tool_namespaces:['clock','another']}}}});
  }else if(method==='model/list'){
    reply({data:[{model:'fixture-default',displayName:'Default fixture',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]},{model:'fixture-alternate',displayName:'Alternate fixture',supportedReasoningEfforts:[{reasoningEffort:'xhigh'}]}]});
  }else if(method==='thread/start'||method==='thread/resume'||method==='thread/fork'){
    assert.equal(p.approvalPolicy,'never');assert.equal(p.config.mcp_servers.foreign.enabled,false);
    assert.equal(p.config.include_environment_context_time,false);
    assert.equal(p.config.features.current_time_reminder,false);
    assert.deepEqual(p.config.features.code_mode.excluded_tool_namespaces,['custom','clock']);
    assert.deepEqual(p.config.features.code_mode.direct_only_tool_namespaces,['another']);
    assert.equal(p.config.web_search,'disabled');assert.equal(p.config.features.apps,false);
    if(observe){
      assert.equal(p.permissions,'world-observer');
      assert.equal(p.config.permissions['world-observer'].filesystem[':root'],'deny');
      assert.equal(p.config.features.shell_tool,false);
      if(method==='thread/start'){assert.deepEqual(p.environments,[]); if(p.dynamicTools)assert.deepEqual(p.dynamicTools.map(x=>x.name),['search','open','interact']);}
    }else{
      assert.equal(p.sandbox,'workspace-write');
      if(method==='thread/start')assert.equal(p.ephemeral,false);
      if(!fs.existsSync(path.join(p.cwd,'exchange','request.json')))fs.writeFileSync(path.join(p.cwd,'result.txt'),'written');
    }
    if(p.threadId==='gone'){send({id,error:{message:'thread not found'}});return;}
    if(method==='thread/fork'){assert.equal(observe,true);assert.equal(p.threadId,'saved-actor');threadId='forked-actor';}
    else threadId=p.threadId??(p.dynamicTools?'player-':'thread-')+randomUUID();
    cwd=p.cwd;
    playerTools=threadId.startsWith('player-');
    reply({thread:{id:threadId}});turnName=method.split('/')[1];
  }else if(method==='turn/start'){
    if(observe){assert.deepEqual(p.environments,[]);assert.equal(p.permissions,'world-observer');}
    const probe=p.input[0].text.match(/^assert settings (\S+) (\S+)$/);
    if(probe){assert.equal(p.model,probe[1]);assert.equal(p.effort,probe[2]);}
    reply({turn:{id:'turn'}});
    streamFixture=p.input[0].text==='Show the answer as it arrives';
    if(p.input[0].text==='retry then stop'){
      send({method:'error',params:{threadId,turnId:'turn',willRetry:true,error:{message:'Network retry'}}});
      setTimeout(()=>send({method:'turn/completed',params:{threadId,turn:{id:'turn',status:'interrupted'}}}),70);
      return;
    }
    if(p.input[0].text==='terminal failure'){
      send({method:'error',params:{threadId,turnId:'turn',willRetry:false,error:{message:'Model unavailable'}}});
      return;
    }
    if(!observe&&fs.existsSync(path.join(cwd,'exchange','request.json'))){
      const exchange=path.join(cwd,'exchange');
      const {request}=JSON.parse(fs.readFileSync(path.join(exchange,'request.json')));
      const isContinuing=p.input[0].text.startsWith('Continue');
      let worldResult={status:'done',text:`${turnName}|${threadId}`};
      if(request.action==='Ask the keeper'&&!isContinuing){
        fs.mkdirSync(path.join(cwd,'actors','keeper'),{recursive:true});
        fs.writeFileSync(path.join(cwd,'actors','keeper','index.md'),'Archivist and keeper');
        worldResult={status:'actors',calls:[{actor:'keeper',stimulus:'What did you see?'}]};
      }
      if(isContinuing){
        assert.ok(fs.existsSync(path.join(exchange,'actor-results.json')));
        assert.equal(turnName,'resume');
      }
      if(request.action==='Try without publishing'){
        fs.writeFileSync(path.join(cwd,'world','uncommitted.md'),'Do not commit this file');
        worldResult={status:'blocked',text:'The door is locked'};
      }
      if(request.action==='Inspect the world'){
        assert.equal(fs.existsSync(path.join(cwd,'world','uncommitted.md')),false);
        assert.equal(fs.existsSync(path.join(exchange,'actor-results.json')),false);
      }
      fs.writeFileSync(path.join(exchange,'result.json'),JSON.stringify(worldResult));
    }
    if(playerTools){
      dynamicToolPending=true;send({method:'item/tool/call',id:'tool',params:{threadId,turnId:'turn',tool:'search',arguments:{query:'harbour'}}});
    }else finish();
  }else if(id==='tool'&&dynamicToolPending){
    assert.equal(result.success,true);assert.deepEqual(JSON.parse(result.contentItems[0].text),{hits:1});finish();
  }
});
function finish(){
  if(streamFixture){
    const note=(method,params)=>send({method,params:{threadId,turnId:'turn',...params}});
    note('item/agentMessage/delta',{itemId:'unclassified',delta:'Not public'});
    note('item/started',{item:{id:'comment',type:'agentMessage',phase:'commentary',text:''}});
    note('item/agentMessage/delta',{itemId:'comment',delta:'Not the answer'});
    note('item/started',{item:{id:'answer',type:'agentMessage',phase:'final_answer',text:''}});
    note('item/agentMessage/delta',{itemId:'answer',delta:'Superseded'});
    note('error',{willRetry:true});
    note('item/agentMessage/delta',{itemId:'answer',delta:'Late from old answer'});
    note('item/started',{item:{id:'retry',type:'agentMessage',phase:'final_answer',text:''}});
    note('item/agentMessage/delta',{itemId:'retry',delta:'First'});
    note('item/agentMessage/delta',{itemId:'comment',delta:'Still not the answer'});
    note('item/agentMessage/delta',{itemId:'retry',delta:' and second'});
    note('item/completed',{item:{id:'retry',type:'agentMessage',phase:'final_answer',text:'First and second'}});
    note('turn/completed',{turn:{id:'turn',status:'completed'}});
    return;
  }
  send({method:'item/completed',params:{threadId,item:{type:'agentMessage',phase:'final_answer',text:turnName}}});
  send({method:'turn/completed',params:{threadId,turn:{id:'turn',status:'completed'}}});
}
