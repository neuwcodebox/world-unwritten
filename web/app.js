const el=id=>document.getElementById(id);
let catalog=null;
const state={owner:location.hash.slice(1)||sessionStorage.getItem('wu-owner'),world:null,identity:null,sid:null,mode:'chat',worlds:[],events:[],job:null,identityNames:[]};
if(location.hash){sessionStorage.setItem('wu-owner',state.owner);history.replaceState(null,'',location.pathname);}
let remembered={}, saveSelection=Promise.resolve();
function remember(){
  const value={world:state.world,identity:state.identity,sid:state.sid};
  remembered=value;
  saveSelection=saveSelection.catch(()=>{}).then(()=>api('/api/selection',value));
  return saveSelection;
}
const endpoint=(suffix='')=>'/api/worlds/'+state.world+suffix;
async function api(url,data) {
  const r=await fetch(url,{method:data===undefined?'GET':'POST',headers:{'x-world-owner':state.owner??'',...(data===undefined?{}:{'content-type':'application/json'})},body:data===undefined?undefined:JSON.stringify(data)});
  const v=await r.json();if(!r.ok)throw Object.assign(new Error(v.message??'Request failed.'),{status:r.status,code:v.error});return v;
}
const pipe=fn=>async e=>{e?.preventDefault();try{await fn(e);}catch(error){message(error.message);}};
function text(tag,value,cls){const x=document.createElement(tag);x.textContent=value;if(cls)x.className=cls;return x;}
function message(msg){if(el('settings-dialog').open){el('settings-status').textContent=msg;return;}if(state.world){el('job-status').textContent=msg;return;}el('setup-error').textContent=msg;}
function option(value,label){const node=text('option',label);node.value=value;return node;}
function button(label,fn,cls='quiet'){const b=text('button',label,cls);b.type='button';b.onclick=pipe(fn);return b;}
function clear(node){node.replaceChildren();}
function oldSelection(){try{return JSON.parse(localStorage.getItem('wu-last')??'null')??{};}catch{return {};}}
function trace(records){
  state.events=records;const parent=el('events');clear(parent);
  for(const r of [...records].reverse()){
    const n=text('div','', 'event');n.append(text('b',r.tool));
    const label=r.input?.query??r.input?.id??r.input?.action??'';
    n.append(text('div',label),text('small',r.error?'Did not complete':r.result?.results?`${r.result.results.length} records`:'Completed'));parent.append(n);
  }
  if(!records.length)parent.append(text('p','No records opened yet.'));
}
function bubble(value,kind='assistant'){
  const box=text('article','', 'bubble '+kind);el('feed').append(box);
  if(typeof value==='string')box.textContent=value;else if(value)box.append(value);
  el('feed').scrollTop=el('feed').scrollHeight;return box;
}
function documentCard(d,summary=false){
  const card=document.createElement('div');card.append(text('h3',d.title),text('small',d.source+' · '+d.date));
  if(d.body){
    const sections=d.body.split(/(\[[^\]\n]{1,180}\]\([a-z0-9_-]{1,72}\))/g);
    const para=document.createElement('p');
    for(const part of sections){const m=part.match(/^\[([^\]]+)\]\(([a-z0-9_-]+)\)$/);if(m)para.append(button(m[1],()=>invoke('open',{id:m[2]})));else para.append(document.createTextNode(part));}
    card.append(para);
  }
  if(d.snippet)card.append(text('p',d.snippet));
  if(summary)card.append(button('Open record ↗',()=>invoke('open',{id:d.id})));
  return card;
}
function renderResult(tool,r) {
  if(r.error){bubble(r.message);return;}
  if(tool==='chat'){bubble(r.text);return;}
  if(tool==='search'){
    if(!r.results.length){bubble('No records found.');return;}
    for(const item of r.results)bubble(documentCard(item,true));
    if(r.nextOffset!==undefined)bubble(button('More records',()=>invoke('search',{query:r.query,offset:r.nextOffset,revision:r.revision,mode:r.mode})));return;
  }
  if(tool==='open'&&r.id){bubble(documentCard(r));return;}
  if(tool==='interact'){bubble(r.text||'No response.');for(const d of r.documents??[])bubble(documentCard(d,true));return;}
}
function historyRows(page){
  return [...page.chat.map(row=>({...row,kind:'chat'})),...page.events.map(row=>({...row,kind:'event'}))].sort((a,b)=>a.at.localeCompare(b.at));
}
function renderHistoryRow(row){
  if(row.kind==='chat')bubble(row.text,row.role);
  else if(row.result)renderResult(row.tool,row.result);
}
function insertOlderButton(before){
  if(before?.events==null&&before?.chat==null)return;
  const feed=el('feed'), selected={world:state.world,sid:state.sid,identity:state.identity};
  const b=button('Load earlier activity',async()=>{
    b.disabled=true;
    try{
      const h=await api('/api/worlds/'+selected.world+'/history',{sid:selected.sid,identity:selected.identity,before});
      if(selected.sid!==state.sid||selected.world!==state.world)return;
      b.remove();const saved=[...feed.childNodes], scroll=feed.scrollTop, height=feed.scrollHeight;
      clear(feed);
      for(const row of historyRows(h))renderHistoryRow(row);
      feed.append(...saved);insertOlderButton(h.before);
      feed.scrollTop=scroll+feed.scrollHeight-height;
    }finally{b.disabled=false;}
  });
  feed.prepend(b);
}
async function readHistory(redraw=false){
  if(!state.sid)return;
  const h=await api(endpoint('/history'),{sid:state.sid,identity:state.identity});
  trace(h.events);
  if(redraw){
    clear(el('feed'));const rows=historyRows(h);
    if(!rows.length)bubble('Look up a record or ask your assistant where to begin.','empty');
    for(const row of rows)renderHistoryRow(row);
    insertOlderButton(h.before);
  }
}
async function loadSessions(preferred){
  const rows=await api(endpoint('/sessions?identity='+encodeURIComponent(state.identity)));clear(el('session'));
  for(const row of rows)el('session').append(option(row.id,new Date(row.created).toLocaleString()));
  if(!rows.length){state.sid=(await api(endpoint('/sessions'),{identity:state.identity})).sid;return loadSessions(state.sid);}
  state.sid=rows.find(r=>r.id===preferred)?.id??rows[0].id;
  el('session').value=state.sid;await remember();await readHistory(true);await restoreJob();
}
async function selectWorld(worldId,saved){
  state.world=worldId;
  const [world,identities]=await Promise.all([api(endpoint()),api(endpoint('/identities'))]);
  state.identityNames=identities;el('world-title').textContent=world.title;
  showAgents(world.agents);
  state.identity=identities.find(i=>i.id===saved?.identity)?.id??identities[0].id;
  clear(el('identity'));for(const i of identities)el('identity').append(option(i.id,i.label));
  el('identity').value=state.identity;
  el('welcome').hidden=true;el('world-list').hidden=true;el('workspace').hidden=false;
  await loadSessions(saved?.sid);
}
async function worlds(){
  state.worlds=await api('/api/worlds');const list=el('world-list');clear(list);
  if(!state.worlds.length)return;
  list.append(text('h2','Your worlds'));
  for(const w of state.worlds)list.append(button(w.title,()=>selectWorld(w.id,remembered.world===w.id?remembered:null)));
  list.hidden=false;
}
async function makeWorld(data){
  const w=await api('/api/worlds',data);await selectWorld(w.id);
}
const waitingDelay=ms=>new Promise(r=>setTimeout(r,ms));
const labels={starting:'Starting',thinking:'Waiting for model output',working:'Working',approval:'Waiting for your decision',retrying:'Codex reported a retry',cancelling:'Stopping',cancelled:'Stopped by you',complete:'Complete',stopped:'Codex stopped before completion',error:'Failed',unavailable:'The previous launcher did not report an outcome'};
const steps={search:'Searching records',open:'Opening a record',prepare:'Preparing the draft',publish:'Validating and publishing',tool:'Running a tool'};
const roles={player:'Player',master:'Master',actor:'Character'};
function showJob(v){
  const label=[roles[v.role],steps[v.step]??labels[v.phase]??'Status unknown'].filter(Boolean).join(' · ');
  const age=Math.max(0,Math.floor((v.activityAgeMs??0)/1000));
  const status=el('job-status');
  if(status.textContent!==label)status.textContent=label;
  el('job-meta').textContent=!v.finished&&v.phase!=='approval'&&age>0?'Last update '+age+'s ago':'';
}
function scopeNow(){return {world:state.world,sid:state.sid,identity:state.identity};}
function scopeKey(scope){return 'wu-request:'+scope.world+':'+scope.sid+':'+scope.identity;}
function sameScope(scope){return scope.world===state.world&&scope.sid===state.sid&&scope.identity===state.identity;}
function jobLink(scope,job){
  const query=new URLSearchParams({sid:scope.sid,identity:scope.identity,...(job?{id:job}:{})});
  return '/api/worlds/'+scope.world+'/job?'+query;
}
function controls(busy){
  for(const id of ['send','identity','session','new-session','switch-world'])el(id).disabled=busy;
  el('stop').hidden=!busy;el('stop').disabled=false;
  if(!busy){el('approval').hidden=true;el('check-job').hidden=true;}
}
function forgetJob(scope){
  sessionStorage.removeItem(scopeKey(scope));state.job=null;controls(false);
}
let polling=false;
async function followJob(scope,job){
  if(polling||state.job!==job||!sameScope(scope))return;
  polling=true;el('check-job').hidden=true;
  try{
    for(;;){
      const current=await api(jobLink(scope,job));
      if(!sameScope(scope)||state.job!==job)return;
      if(!current){
        forgetJob(scope);el('job-meta').textContent='';message('No accepted request was found. Nothing was resent.');
        return;
      }
      showJob(current);el('approval').hidden=!current.pending;
      el('stop').disabled=current.phase==='cancelling';
      if(current.pending)el('approval-text').textContent=current.pending;
      if(current.finished||current.phase==='unavailable'){
        forgetJob(scope);await readHistory(true);
        if(current.result?.error)bubble(current.result.message);
        return;
      }
      await waitingDelay(450);
    }
  }catch(e){
    if(state.job!==job){message(e.message);return;}
    el('approval').hidden=true;
    el('job-status').textContent='Cannot read status. The job may still be running.';
    el('job-meta').textContent='';
    el('check-job').hidden=false;
  }finally{polling=false;}
}
async function restoreJob(){
  const scope=scopeNow();
  const id=sessionStorage.getItem(scopeKey(scope));
  const current=await api(jobLink(scope,id));
  if(!sameScope(scope))return;
  if(!current){
    if(id)forgetJob(scope);
    el('job-status').textContent=id?'No accepted request was found. Nothing was resent.':'';
    el('job-meta').textContent='';return;
  }
  showJob(current);
  if(current.finished||current.phase==='unavailable'){
    forgetJob(scope);
    if(current.result?.error)bubble(current.result.message);
    return;
  }
  state.job=current.id;controls(true);void followJob(scope,current.id);
}
el('check-job').onclick=pipe(()=>state.job&&followJob(scopeNow(),state.job));
async function invoke(tool,input){
  if(state.job||!state.sid)return false;
  const scope=scopeNow(), requestId=crypto.randomUUID();
  sessionStorage.setItem(scopeKey(scope),requestId);
  state.job=requestId;controls(true);
  el('job-status').textContent='Submitting';el('job-meta').textContent='';
  try{
    const {job}=await api(endpoint('/invoke'),{sid:scope.sid,identity:scope.identity,requestId,tool,input});
    state.job=job;sessionStorage.setItem(scopeKey(scope),job);
  }catch(e){
    if(e.status>=400&&e.status<500){
      forgetJob(scope);
      if(e.code==='BUSY')await restoreJob();else message(e.message);
      return false;
    }
    el('job-status').textContent='Submission could not be confirmed. Check status before trying again.';
    el('check-job').hidden=false;
    return false;
  }
  el('feed').querySelector('.empty')?.remove();
  if(tool==='chat')bubble(input,'user');
  else if(tool==='search')bubble('Search · '+input.query,'user');
  else if(tool==='interact')bubble(input.action,'user');
  void followJob(scope,state.job);
  return true;
}
el('create-world').onsubmit=pipe(e=>makeWorld(Object.fromEntries(new FormData(e.currentTarget))));
el('sample').onclick=pipe(()=>makeWorld({title:'The Beacon Ledger',example:true}));
el('new-session').onclick=pipe(async()=>loadSessions((await api(endpoint('/sessions'),{identity:state.identity})).sid));
el('switch-world').onclick=pipe(async()=>{el('workspace').hidden=true;el('welcome').hidden=false;state.world=null;await worlds();});
el('identity').onchange=pipe(async e=>{state.identity=e.target.value;await loadSessions();});
el('session').onchange=pipe(async e=>{state.sid=e.target.value;await remember();await readHistory(true);await restoreJob();});
const tabButtons=[...document.querySelectorAll('[data-mode]')];
for(const b of tabButtons)b.onclick=()=>setMode(b.dataset.mode);
function setMode(mode){state.mode=mode;for(const b of tabButtons)b.setAttribute('aria-pressed',String(b.dataset.mode===mode));el('input').placeholder={chat:'What would you like to investigate?',search:'Search records, a name, or a description…',interact:'I send a message to…'}[mode];el('send').textContent={chat:'Send ↑',search:'Search ↑',interact:'Act ↑'}[mode];}
setMode('chat');
el('composer').onsubmit=pipe(async()=>{const input=el('input');const raw=input.value,v=raw.trim();if(!v||state.job)return;const sent=await invoke(state.mode,state.mode==='chat'?v:state.mode==='search'?{query:v}:{action:v});if(sent&&input.value===raw)input.value='';});
el('input').onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();el('composer').requestSubmit();}};
el('stop').onclick=pipe(()=>state.job&&api('/api/jobs/'+state.job+'/cancel',{}));
for(const [name,allowed] of [['approve',true],['decline',false]])el(name).onclick=pipe(async()=>{
  if(!state.job||el('approve').disabled)return;
  el('approve').disabled=el('decline').disabled=true;
  try{await api('/api/jobs/'+state.job+'/approve',{allowed});el('approval').hidden=true;}
  finally{el('approve').disabled=el('decline').disabled=false;}
});
const roleFields=['master','player'];
const defaultEfforts=['none','minimal','low','medium','high','xhigh'];
function showAgents(agents){
  const fields=el('set-agents').elements;
  for(const role of roleFields){fields[role+'Model'].value=agents?.[role]?.model??'';fields[role+'Effort'].value=agents?.[role]?.effort??'';}
  efforts();
}
function efforts(){
  for(const role of roleFields){
    const model=el('set-agents').elements[role+'Model'].value.trim()||catalog?.defaultModel;
    const row=catalog?.models.find(m=>m.model===model), list=el(role+'-efforts');
    clear(list);
    for(const v of row?.efforts??defaultEfforts)list.append(option(v,v));
  }
}
for(const role of roleFields)el('set-agents').elements[role+'Model'].addEventListener('input',efforts);
el('model-catalog').onclick=pipe(async()=>{
  el('doctor-output').textContent='Loading available models…';
  try{
    catalog=await api('/api/models');const list=el('models');clear(list);
    for(const m of catalog.models)list.append(option(m.model,m.label));
    efforts();
    el('doctor-output').textContent=catalog.defaultModel?'Codex default: '+catalog.defaultModel:'Model list loaded.';
  }catch(e){el('doctor-output').textContent=e.message;}
});
el('set-agents').onsubmit=pipe(async e=>{
  const data=new FormData(e.currentTarget), fields=Object.fromEntries(roleFields.map(role=>[role,{
    model:data.get(role+'Model').trim()||null,effort:data.get(role+'Effort').trim()||null,
  }]));
  const {agents}=await api(endpoint('/agents'),fields);
  showAgents(agents);el('settings-status').textContent='Saved. Applies to the next request.';
});
async function refreshSettings(){
  if(!state.world)return;
  const roles=await api(endpoint('/roles'));el('roles-list').textContent='Available roles: '+roles.map(r=>r.id+' ('+r.label+')').join(', ');
}
el('settings').onclick=pipe(async()=>{if(!state.world){message('Open a world before changing its settings.');return;}el('settings-status').textContent='';el('credential').hidden=true;el('settings-dialog').showModal();await refreshSettings();});
el('close-settings').onclick=()=>el('settings-dialog').close();
el('doctor').onclick=pipe(async()=>{const r=await api('/api/runner');el('doctor-output').textContent=r.ready?'Codex is signed in with ChatGPT.':'Sign in using Codex before using the assistant.';el('runner-status').textContent=el('doctor-output').textContent;});
const settingsForms={
  'new-role':['roles',d=>d],
  'new-identity':['identities',d=>({...d,roles:d.roles.split(',').map(x=>x.trim()).filter(Boolean)})],
  'edit-roles':['identity-roles',d=>({...d,roles:d.roles.split(',').map(x=>x.trim()).filter(Boolean)})],
  revoke:['revoke',d=>({identity:state.identity,credential:d.credential})],
};
for(const [form,[route,serialize]] of Object.entries(settingsForms))el(form).onsubmit=pipe(async e=>{
  await api(endpoint('/'+route),serialize(Object.fromEntries(new FormData(e.currentTarget))));
  if(form==='new-identity')await selectWorld(state.world,{identity:state.identity,sid:state.sid});
  if(form==='revoke'){el('credential').hidden=true;el('credential').textContent='';}
  await refreshSettings();
  el('settings-status').textContent='Saved.';
});
el('issue').onclick=pipe(async()=>{
  const r=await api(endpoint('/credential'),{identity:state.identity});
  el('credential').textContent=JSON.stringify({url:location.origin+'/mcp/'+state.world,authorization:'Bearer '+r.token,credential_id:r.credential},null,2);el('credential').hidden=false;
});
await pipe(async()=>{
  remembered=(await api('/api/selection'))??oldSelection();
  await worlds();if(state.worlds.some(w=>w.id===remembered.world))await selectWorld(remembered.world,remembered);
})();
