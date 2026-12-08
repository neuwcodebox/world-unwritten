import test from 'node:test';
import assert from 'node:assert/strict';
import {chooseLocale} from '../web/i18n.js';
import {partitionHistory,references} from '../web/history.js';

test('language follows the first matching browser preference until the user chooses',()=>{
  assert.equal(chooseLocale(['ko-KR','en-US']),'ko');
  assert.equal(chooseLocale(['ja-JP','en-GB','ko-KR']),'en');
  assert.equal(chooseLocale(['ja-JP','ko-KR']),'ko');
  assert.equal(chooseLocale(['fr-FR']),'en');
  assert.equal(chooseLocale(['ko-KR'],'en'),'en');
});

test('assistant tools are associated with their turn without mixing direct searches or actions',()=>{
  const {turns,records,actions}=partitionHistory({
    chat:[{at:'1',turn:'a',role:'user',text:'Look around'},{at:'5',turn:'a',role:'assistant',text:'Here are two sources'}],
    events:[
      {at:'2',tool:'search',turn:'a',result:{results:[{id:'atlas',title:'Atlas'},{id:'news',title:'Newspaper'}]}},
      {at:'3',tool:'open',turn:'a',result:{id:'atlas',title:'Atlas',body:'The source text'}},
      {at:'4',tool:'interact',turn:null,result:{status:'done',text:'The bell rang'}},
      {at:'6',tool:'search',turn:null,result:{results:[],query:'moss'}},
    ],
  });
  assert.equal(turns.length,1);
  assert.deepEqual(references(turns[0].events),[{id:'atlas',title:'Atlas',body:'The source text'},{id:'news',title:'Newspaper'}]);
  assert.equal(records[0].result.query,'moss');
  assert.equal(actions[0].result.text,'The bell rang');
});

test('older sessions still keep their sources with the related answer',()=>{
  const {turns,records}=partitionHistory({
    chat:[{at:'1',role:'user',text:'What changed?'},{at:'3',role:'assistant',text:'The ferry stopped'}],
    events:[{at:'2',tool:'search',result:{results:[{id:'log',title:'Ferry log'}]}},{at:'4',tool:'search',result:{results:[]}}],
  });
  assert.equal(references(turns[0].events)[0].id,'log');
  assert.equal(records.length,1);
});

test('later pages of a record search stay in the original result group',()=>{
  const first={at:'1',tool:'search',turn:null,input:{query:'tide'},result:{query:'tide',results:[{id:'first'}],nextOffset:1}};
  const second={at:'2',tool:'search',turn:null,input:{query:'tide',offset:1},result:{query:'tide',results:[{id:'second'}]}};
  const {records}=partitionHistory({chat:[],events:[first,second]});
  assert.equal(records.length,1);assert.deepEqual(records[0].result.results.map(x=>x.id),['first','second']);
  assert.equal(records[0].result.nextOffset,undefined);assert.equal(first.result.nextOffset,1);
});

test('chat progress distinguishes actual search, reading, writing and approval without displaying runner output',async()=>{
  const {progressLine}=await import('../web/views.js');
  const {setLocale}=await import('../web/i18n.js');
  setLocale('en');
  assert.equal(progressLine({phase:'working',step:'search',subject:'ferry'}).label,'Searching records for “ferry”');
  assert.equal(progressLine({phase:'working',step:'open',subject:'Harbour Log'}).label,'Reading “Harbour Log”');
  assert.equal(progressLine({phase:'writing'}).label,'Writing a reply…');
  assert.equal(progressLine({phase:'approval'}).label,'Waiting for your approval');
  assert.equal(progressLine({phase:'working',step:'review',subject:'private/command.sh'}).label,'Reviewing world records…');
  setLocale('ko');
  assert.equal(progressLine({phase:'working',step:'open',subject:'항구 일지'}).label,'《항구 일지》 읽는 중…');
});

test('job status retains distinct observable activity even when a poll misses a step',async()=>{
  const {report,jobStatus}=await import('../src/transport/jobs.mjs');
  const job={finished:null,startedAt:Date.now(),request:'Find the ferry'};
  report(job,'working',{step:'search',subject:'  ferry\n   route  '});
  report(job,'working',{step:'search',subject:'ferry route'});
  report(job,'working',{step:'open',subject:'Harbour Log',body:'private'});
  report(job,'working',{step:'review',role:'master',command:'private'});
  report(job,'writing',{role:'player'});
  const status=jobStatus(job);
  assert.equal(status.request,'Find the ferry');
  assert.equal(status.phase,'writing');
  assert.deepEqual(status.activity.map(row=>[row.step,row.subject]),[['search','ferry route'],['open','Harbour Log'],['review',null]]);
  assert.equal(JSON.stringify(status).includes('private'),false);
});
