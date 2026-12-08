import test from 'node:test';
import assert from 'node:assert/strict';
import { projectChat } from '../src/runner/chat-history.mjs';
import { partitionHistory } from '../web/history.js';

const author=label=>({type:'userMessage',content:[{type:'text',text:'User identity: '+JSON.stringify(label)+'. The user says:\nWhat happened?'}]});
test('native Codex history shows only player messages and finished replies, with the tool turn linked',()=>{
  const id='019abcdefa00-aaaa-7aaa-aaaa-aaaaaaaaaaaa';
  const [user,reply,waiting]=projectChat([
    {id,startedAt:1,completedAt:3,status:'completed',items:[
      author('Field "Observer"'),
      {type:'agentMessage',phase:'commentary',text:'Do not show this status as a reply.'},
      {type:'commandExecution',text:'Do not show command output.'},
      {type:'agentMessage',phase:'final_answer',text:'The gauge recorded a new high.'},
    ]},
    {id:'in-progress',startedAt:5,status:'inProgress',items:[author('Field Observer'),{type:'agentMessage',text:'Do not show a partial reply.'}]},
    {id:'non-player',startedAt:6,status:'completed',items:[{type:'userMessage',content:[{type:'text',text:'Do not expose other prompts.'}]}]},
  ]);
  assert.equal(user.text,'What happened?');
  assert.equal(reply.text,'The gauge recorded a new high.');
  assert.equal(waiting.role,'user');
  const model=partitionHistory({chat:[user,reply,waiting],events:[{at:new Date(2000).toISOString(),turn:id,tool:'search',result:{results:[]}}]});
  assert.equal(model.turns[0].events.length,1);
  assert.equal(model.turns[0].reply,reply.text);
  assert.equal(model.turns[1].reply,null);
});
