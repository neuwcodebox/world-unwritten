import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';

const send=o=>console.log(JSON.stringify({jsonrpc:'2.0',...o}));
const observe=process.argv.includes('features.shell_tool=false');
let turnName, dynamicToolPending;
createInterface({input:process.stdin}).on('line',s=>{
  const {id,method,params:p,result}=JSON.parse(s);
  const reply=result=>send({id,result});
  if(method==='initialize'){
    assert.equal(p.capabilities.experimentalApi,true);reply({});
  }else if(method==='account/read'){
    assert.equal(process.env.OPENAI_API_KEY,undefined);reply({account:{type:'chatgpt'}});
  }else if(method==='config/read'){
    reply({config:{mcp_servers:{foreign:{enabled:true}}}});
  }else if(method==='thread/start'||method==='thread/resume'){
    assert.equal(p.approvalPolicy,'never');assert.equal(p.config.mcp_servers.foreign.enabled,false);
    assert.equal(p.config.web_search,'disabled');assert.equal(p.config.features.apps,false);
    if(observe){
      assert.equal(p.permissions,'world-observer');
      assert.equal(p.config.permissions['world-observer'].filesystem[':root'],'deny');
      assert.equal(p.config.features.shell_tool,false);
      if(method==='thread/start'){assert.deepEqual(p.environments,[]); assert.deepEqual(p.dynamicTools.map(x=>x.name),['search','open','interact']);}
    }else{
      assert.equal(p.sandbox,'workspace-write');assert.equal(p.ephemeral,true);
      fs.writeFileSync(path.join(p.cwd,'result.txt'),'written');
    }
    reply({thread:{id:'thread'}});turnName=method.split('/')[1];
  }else if(method==='turn/start'){
    if(observe){assert.deepEqual(p.environments,[]);assert.equal(p.permissions,'world-observer');}
    reply({turn:{id:'turn'}});
    if(observe){
      dynamicToolPending=true;send({method:'item/tool/call',id:'tool',params:{threadId:'thread',turnId:'turn',tool:'search',arguments:{query:'harbour'}}});
    }else finish();
  }else if(id==='tool'&&dynamicToolPending){
    assert.equal(result.success,true);assert.deepEqual(JSON.parse(result.contentItems[0].text),{hits:1});finish();
  }
});
function finish(){
  send({method:'item/completed',params:{threadId:'thread',item:{type:'agentMessage',phase:'final_answer',text:turnName}}});
  send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
}
