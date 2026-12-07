const el=id=>document.getElementById(id);
let catalog=null;
const fragment=location.hash.slice(1);
const launchKey=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{44}$/i.test(fragment)?fragment:null;
const state={owner:launchKey??sessionStorage.getItem('wu-owner'),world:null,identity:null,sid:null,mode:'chat',worlds:[],events:[],job:null,identityNames:[]};
if(launchKey){sessionStorage.setItem('wu-owner',launchKey);history.replaceState(null,'',location.pathname+location.search);}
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
function settingsMessage(msg='',isError=false){
  const out=el('settings-status');out.textContent=msg;out.classList.toggle('error',isError);
}
function message(msg){
  if(el('settings-dialog').open){settingsMessage(msg,true);return;}
  if(state.world){el('job-status').textContent=msg;return;}
  el('setup-error').textContent=msg;
}
function option(value,label){const node=text('option',label);node.value=value;return node;}
function button(label,fn,cls='quiet'){const b=text('button',label,cls);b.type='button';b.onclick=pipe(fn);return b;}
function clear(node){node.replaceChildren();}
function oldSelection(){try{return JSON.parse(localStorage.getItem('wu-last')??'null')??{};}catch{return {};}}
const toolLabel={search:'Search',open:'Record opened',interact:'Action'};
function trace(records){
  state.events=records;const parent=el('events');clear(parent);
  el('event-count').textContent=String(records.length);
  for(const r of [...records].reverse()){
    const item=text('div','', 'event');item.append(text('b',toolLabel[r.tool]??r.tool));
    const label=r.input?.query??r.input?.id??r.input?.action??'';
    const when=new Date(r.at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
    const outcome=r.error?'Failed':r.result?.results?`${r.result.results.length} records`:r.result?.status??'Complete';
    item.append(text('div',label),text('small',[outcome,when].join(' · ')));parent.append(item);
  }
  if(!records.length)parent.append(text('p','Search for or open a record to begin the log.','helper'));
}
const speakers={assistant:'Assistant',user:'You'};
function bubble(value,kind='assistant',speaker=speakers[kind]){
  const box=text('article','', 'bubble '+kind);el('feed').append(box);
  if(speaker)box.append(text('span',speaker,'speaker'));
  if(typeof value==='string')box.append(text('p',value,'prose'));else if(value)box.append(value);
  el('feed').scrollTop=el('feed').scrollHeight;return box;
}
function appendInline(node,value){
  const parts=String(value).split(/(\[[^\]\n]{1,180}\]\([a-z0-9][a-z0-9_-]{0,71}\))/g);
  for(const part of parts){
    const link=part.match(/^\[([^\]]+)\]\(([a-z0-9][a-z0-9_-]{0,71})\)$/);
    if(link)node.append(button(link[1],()=>invoke('open',{id:link[2]}),'quiet record-link'));
    else node.append(document.createTextNode(part));
  }
}
function recordBody(value){
  const body=text('div','','record-body');
  for(const block of String(value).trim().split(/\n\s*\n/)){
    const lines=block.split('\n');
    if(/^#{1,6}\s/.test(lines[0])){
      const head=text('h4','');appendInline(head,lines.shift().replace(/^#{1,6}\s+/,''));body.append(head);
    }
    if(lines.length&&lines.every(line=>/^[-*]\s+/.test(line))){
      const list=document.createElement('ul');
      for(const line of lines){const li=document.createElement('li');appendInline(li,line.replace(/^[-*]\s+/,''));list.append(li);}
      body.append(list);continue;
    }
    if(lines.join('').trim()){const para=document.createElement('p');appendInline(para,lines.join('\n'));body.append(para);}
  }
  return body;
}
function documentCard(d,summary=false){
  const card=text('div','','record');
  card.append(text('span',d.type||'Record','record-type'),text('h3',d.title));
  const meta=[d.source,d.date,!summary&&d.version?('Version '+String(d.version).slice(0,8)):''].filter(Boolean);
  if(meta.length)card.append(text('span',meta.join(' · '),'record-meta'));
  if(d.body)card.append(recordBody(d.body));
  if(d.snippet)card.append(text('p',d.snippet));
  if(summary)card.append(button('Read record ↗',()=>invoke('open',{id:d.id}),'quiet record-open'));
  return card;
}
function renderResult(tool,r) {
  if(r.error){bubble(r.message,'error','Not completed');return;}
  if(tool==='chat'){const p=text('p','','prose');appendInline(p,r.text);bubble(p);return;}
  if(tool==='search'){
    bubble(r.results.length?`${r.results.length} record${r.results.length===1?'':'s'} for “${r.query}”`:`No matching records for “${r.query}”.`,'event-note');
    for(const item of r.results)bubble(documentCard(item,true),'record-entry');
    if(r.nextOffset!==undefined)bubble(button('More records',()=>invoke('search',{query:r.query,offset:r.nextOffset,revision:r.revision,mode:r.mode})),'event-note');return;
  }
  if(tool==='open'&&r.id){bubble(documentCard(r),'record-entry');return;}
  if(tool==='interact'){
    const p=text('p','','prose');appendInline(p,r.text||'No response.');
    bubble(p,'assistant',r.status==='blocked'?'Action blocked':r.status==='clarify'?'More details needed':'World response');
    for(const d of r.documents??[])bubble(documentCard(d,true),'record-entry');
  }
}
function historyRows(page){
  return [...page.chat.map(row=>({...row,kind:'chat'})),...page.events.map(row=>({...row,kind:'event'}))].sort((a,b)=>a.at.localeCompare(b.at));
}
function renderHistoryRow(row){
  if(row.kind==='chat'){if(row.role==='assistant')renderResult('chat',{text:row.text});else bubble(row.text,row.role);}
  else if(row.result){
    if(row.tool==='interact'&&row.input?.action)bubble(row.input.action,'event-note','Action');
    renderResult(row.tool,row.result);
  }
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
    if(!rows.length)showEmpty();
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
let loadingSession=false;
async function mountSession(work){
  if(loadingSession)return;
  loadingSession=true;state.sid=null;controls(false);
  el('job-status').textContent='Loading session…';el('job-meta').textContent='';
  el('feed').setAttribute('aria-busy','true');clear(el('feed'));trace([]);
  try{await work();}
  catch(error){if(!state.job)state.sid=null;throw error;}
  finally{
    loadingSession=false;el('feed').removeAttribute('aria-busy');
    if(!state.job)controls(false);
    else{el('input').disabled=false;for(const b of tabButtons)b.disabled=false;}
  }
}
async function selectWorld(worldId,saved){
  const route='/api/worlds/'+worldId;
  const [world,identities]=await Promise.all([api(route),api(route+'/identities')]);
  state.world=worldId;
  state.identityNames=identities;showWorld(world);
  showAgents(world.agents);
  state.identity=identities.find(i=>i.id===saved?.identity)?.id??identities[0].id;
  clear(el('identity'));for(const i of identities)el('identity').append(option(i.id,i.label));
  el('identity').value=state.identity;showActiveAccess();
  await mountSession(async()=>{
    el('welcome').hidden=true;el('workspace').hidden=false;el('settings').hidden=false;
    await loadSessions(saved?.sid);
  });el('world-title').focus({preventScroll:true});
}
function showWorld(world){
  el('world-title').textContent=world.title;
  const revision=world.head;
  if(revision)el('world-revision').textContent='Revision '+revision.slice(0,8);
  document.title=world.title+' · World Unwritten';
}
function showActiveAccess(){
  const who=state.identityNames.find(x=>x.id===state.identity);
  el('active-access').textContent=who?.roles?.length?('Roles: '+who.roles.join(', ')):'No assigned roles';
}
function showEmpty(){
  const card=document.createElement('div');
  card.append(text('p','BLANK PAGE','eyebrow'),text('h2','Where does the trail begin?'),text('p','Ask the assistant for a lead, or look up something in the records. This session will keep what you uncover.'));
  const starters=text('div','','starters');
  starters.append(button('Ask for a lead',()=>prime('chat','What lead should I investigate first?')),button('Search the records',()=>prime('search','')),button('Describe an action',()=>prime('interact','')));
  card.append(starters);bubble(card,'empty');
}
function prime(mode,value){
  setMode(mode);if(!el('input').value)el('input').value=value;el('input').focus();
}
async function worlds(){
  state.worlds=await api('/api/worlds');const list=el('world-list');clear(list);
  list.hidden=!state.worlds.length;if(list.hidden)return;
  list.append(text('h2','Continue a world'));
  for(const w of state.worlds){
    const open=button('',()=>selectWorld(w.id,remembered.world===w.id?remembered:null));
    open.append(text('span',w.title),text('span',remembered.world===w.id?'Continue →':'Open →','helper'));
    list.append(open);
  }
}
let creating=false;
async function makeWorld(data){
  if(creating)return;
  creating=true;el('sample').disabled=true;
  const submit=el('create-world').querySelector('button[type="submit"]');submit.disabled=true;
  el('setup-error').textContent='';
  try{const w=await api('/api/worlds',data);await selectWorld(w.id);}
  finally{creating=false;el('sample').disabled=false;submit.disabled=false;}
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
  for(const id of ['identity','session','new-session','switch-world'])el(id).disabled=busy||loadingSession;
  el('send').disabled=busy||loadingSession||!state.sid;
  el('input').disabled=loadingSession||!state.sid;
  for(const b of tabButtons)b.disabled=loadingSession||!state.sid;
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
        if(sameScope(scope)){const world=await api(endpoint());if(sameScope(scope))showWorld(world);}
        if(current.result?.error)bubble(current.result.message,'error','Not completed');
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
    if(current.result?.error)bubble(current.result.message,'error','Not completed');
    return;
  }
  state.job=current.id;controls(true);void followJob(scope,current.id);
}
el('check-job').onclick=pipe(()=>state.job&&followJob(scopeNow(),state.job));
async function invoke(tool,input){
  if(state.job||loadingSession||!state.sid)return false;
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
el('new-session').onclick=pipe(()=>mountSession(async()=>loadSessions((await api(endpoint('/sessions'),{identity:state.identity})).sid)));
el('switch-world').onclick=pipe(async()=>{el('workspace').hidden=true;el('welcome').hidden=false;el('settings').hidden=true;state.world=null;document.title='World Unwritten';await worlds();(el('world-list').querySelector('button')??el('sample')).focus();});
el('identity').onchange=pipe(e=>mountSession(async()=>{state.identity=e.target.value;showActiveAccess();await loadSessions();}));
el('session').onchange=pipe(e=>mountSession(async()=>{state.sid=e.target.value;await remember();await readHistory(true);await restoreJob();}));
const tabButtons=[...document.querySelectorAll('[data-mode]')];
for(const b of tabButtons)b.onclick=()=>setMode(b.dataset.mode);
const modes={
  chat:['What would you like to investigate?','Send ↑','Ask about your leads or findings. The assistant asks before taking action.','Message to the assistant'],
  search:['Search for a record, person, or phrase…','Search ↑','Search for records visible to your current identity.','Search query'],
  interact:['I send a message to…','Act ↑','Describe what you do in the world. Sending this directly starts the action.','Action to take'],
};
function setMode(mode){
  state.mode=mode;for(const b of tabButtons)b.setAttribute('aria-pressed',String(b.dataset.mode===mode));
  const [placeholder,send,hint,label]=modes[mode];
  el('input').placeholder=placeholder;el('send').textContent=send;el('mode-hint').textContent=hint;el('input-label').textContent=label;
}
setMode('chat');
el('composer').onsubmit=pipe(async()=>{const input=el('input');const raw=input.value,v=raw.trim();if(!v||state.job)return;const sent=await invoke(state.mode,state.mode==='chat'?v:state.mode==='search'?{query:v}:{action:v});if(sent&&input.value===raw)input.value='';});
el('input').onkeydown=e=>{if(!e.isComposing&&(e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();el('composer').requestSubmit();}};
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
  showAgents(agents);settingsMessage('Saved. Applies to the next request.');
});
let definition=null, roleIndex=[];
const settingButtons=[...document.querySelectorAll('[data-settings]')];
let activeSettings='world';
function hideCredential(){
  el('credential-box').hidden=true;el('credential').textContent='';
}
async function showSettingsPanel(panel){
  if(activeSettings==='mcp'&&panel!=='mcp')hideCredential();
  activeSettings=panel;settingsMessage();
  for(const b of settingButtons)b.setAttribute('aria-pressed',String(b.dataset.settings===panel));
  for(const section of document.querySelectorAll('[data-panel]'))section.hidden=section.dataset.panel!==panel;
  if(panel==='world'&&!definition)await refreshDefinition();
  if(panel==='access')await refreshAccess();
  if(panel==='mcp')await refreshConnections();
}
async function refreshDefinition(){
  const form=el('edit-definition');
  for(const field of form.elements)field.disabled=true;
  try{
    definition=await api(endpoint('/definition'));
    for(const name of ['title','seed','policy'])form.elements[name].value=definition[name]??'';
    el('definition-revision').textContent='Definition version: '+definition.revision.slice(0,8);
    el('reload-definition').hidden=true;
  }finally{
    // Keep the reload control usable when the definition wasn't opened.
    for(const field of form.elements)field.disabled=!definition&&field.id!=='reload-definition';
    if(!definition)el('reload-definition').hidden=false;
  }
}
el('reload-definition').onclick=pipe(async()=>{await refreshDefinition();settingsMessage('Current definition loaded.');});
el('edit-definition').onsubmit=pipe(async e=>{
  if(!definition)return;
  const form=e.currentTarget, submit=e.submitter??form.querySelector('button:not([type="button"])');
  const values=Object.fromEntries(new FormData(form));submit.disabled=true;
  settingsMessage('Saving definition…');
  try{
    definition=await api(endpoint('/definition'),{...values,revision:definition.revision});
    for(const name of ['title','seed','policy'])form.elements[name].value=definition[name]??values[name]??'';
    showWorld(definition);el('definition-revision').textContent='Definition version: '+definition.revision.slice(0,8);
    el('reload-definition').hidden=true;settingsMessage('Saved. Existing history is unchanged.');
    const worldId=state.world;const world=await api(endpoint());if(state.world===worldId)showWorld(world);
  }catch(error){
    if(error.status===409)el('reload-definition').hidden=false;
    throw error;
  }finally{submit.disabled=false;}
});
function identityOptions(select,preferred){
  const chosen=state.identityNames.some(x=>x.id===preferred)?preferred:state.identity;
  clear(select);
  for(const who of state.identityNames)select.append(option(who.id,who.label+' · '+who.id));
  select.value=chosen;
}
function roleChoices(container,assigned=[]){
  clear(container);
  if(!roleIndex.length){container.append(text('p','No roles defined in this world.','helper'));return;}
  for(const role of roleIndex){
    const label=text('label',''), box=document.createElement('input');
    box.type='checkbox';box.name='roles';box.value=role.id;box.checked=assigned.includes(role.id);
    label.append(box,text('span',role.label));label.title=role.id;container.append(label);
  }
}
function showIdentityRoles(){
  const who=state.identityNames.find(x=>x.id===el('access-identity').value);
  roleChoices(el('edit-role-options'),who?.roles??[]);
}
async function refreshAccess(preferred=el('access-identity').value){
  const [roles, people]=await Promise.all([api(endpoint('/roles')),api(endpoint('/identities'))]);
  roleIndex=roles;state.identityNames=people;
  identityOptions(el('access-identity'),preferred);showIdentityRoles();showActiveAccess();
  const selected=state.identity;clear(el('identity'));
  for(const who of people)el('identity').append(option(who.id,who.label));
  el('identity').value=selected;
  const current=[...el('new-role-options').querySelectorAll(':checked')].map(x=>x.value);
  roleChoices(el('new-role-options'),current);
}
el('access-identity').onchange=()=>{showIdentityRoles();settingsMessage();};
el('edit-roles').onsubmit=pipe(async e=>{
  const f=new FormData(e.currentTarget),identity=f.get('identity');
  await api(endpoint('/identity-roles'),{identity,roles:f.getAll('roles')});
  await refreshAccess(identity);settingsMessage('Access saved.');
});
el('new-identity').onsubmit=pipe(async e=>{
  const form=e.currentTarget,f=new FormData(form),identity=f.get('identity');
  await api(endpoint('/identities'),{identity,label:f.get('label'),roles:f.getAll('roles')});
  form.reset();await refreshAccess(identity);settingsMessage('Identity created.');
});
el('new-role').onsubmit=pipe(async e=>{
  const form=e.currentTarget;
  await api(endpoint('/roles'),Object.fromEntries(new FormData(form)));
  form.reset();await refreshAccess();settingsMessage('Role created.');
});
async function refreshConnections(){
  const select=el('connection-identity');
  identityOptions(select,select.value||state.identity);
  await refreshCredentials();
}
async function refreshCredentials(){
  const selected=el('connection-identity').value,list=el('credential-list'),world=state.world;
  const stillCurrent=()=>world===state.world&&selected===el('connection-identity').value&&el('settings-dialog').open&&activeSettings==='mcp';
  clear(list);list.append(text('p','Loading active credentials…','helper'));
  let rows;
  try{rows=await api(endpoint('/credentials?identity='+encodeURIComponent(selected)));}
  catch(error){
    if(!stillCurrent())return;
    clear(list);list.append(text('p','The credential list could not be loaded.','helper'));throw error;
  }
  if(!stillCurrent())return;
  clear(list);
  if(!rows.length){list.append(text('p','No active credentials for this identity.','helper'));return;}
  for(const c of rows){
    const item=text('div','','credential-row'), detail=text('div','');
    detail.append(text('strong',c.label||'Unnamed connection'),text('small',[c.createdAt?new Date(c.createdAt).toLocaleDateString():'',c.id].filter(Boolean).join(' · ')));
    const revoke=button('Revoke',async()=>{
      revoke.disabled=true;
      try{
        await api(endpoint('/revoke'),{identity:selected,credential:c.id});hideCredential();
        await refreshCredentials();settingsMessage('Credential revoked.');
      }finally{revoke.disabled=false;}
    },'quiet danger');
    revoke.setAttribute('aria-label','Revoke '+(c.label||'credential '+c.id));
    item.append(detail,revoke);list.append(item);
  }
}
el('connection-identity').onchange=pipe(async()=>{hideCredential();settingsMessage();await refreshCredentials();});
el('issue-credential').onsubmit=pipe(async e=>{
  const form=e.currentTarget,identity=el('connection-identity').value;
  const label=String(new FormData(form).get('label')??'').trim();
  const issue=el('issue');issue.disabled=true;el('connection-identity').disabled=true;hideCredential();
  try{
    const r=await api(endpoint('/credential'),{identity,...(label?{label}:{})});
    el('credential').textContent=JSON.stringify({url:location.origin+'/mcp/'+state.world,authorization:'Bearer '+r.token,credential_id:r.credential},null,2);
    el('credential-box').hidden=false;form.reset();await refreshCredentials();
    settingsMessage('Credential issued. Copy the token before closing.');
  }finally{issue.disabled=false;el('connection-identity').disabled=false;}
});
el('copy-credential').onclick=pipe(async()=>{
  if(!navigator.clipboard?.writeText)throw new Error('Clipboard access is unavailable. Select and copy the details directly.');
  await navigator.clipboard.writeText(el('credential').textContent);settingsMessage('Connection details copied.');
});
el('dismiss-credential').onclick=()=>{hideCredential();settingsMessage('Token hidden.');};
for(const b of settingButtons)b.onclick=pipe(()=>showSettingsPanel(b.dataset.settings));
el('settings').onclick=pipe(async()=>{
  if(!state.world)return;
  definition=null;hideCredential();el('connection-identity').value='';
  el('settings-dialog').showModal();await showSettingsPanel('world');
});
for(const id of ['close-settings','done-settings'])el(id).onclick=()=>el('settings-dialog').close();
el('settings-dialog').addEventListener('close',()=>{hideCredential();definition=null;settingsMessage();});
el('doctor').onclick=pipe(async()=>{
  el('doctor-output').textContent='Checking Codex…';
  try{
    const r=await api('/api/runner');
    el('doctor-output').textContent=r.ready?'Codex is signed in with ChatGPT.':'Sign in with Codex before using the assistant.';
    el('runner-status').textContent=el('doctor-output').textContent;
  }catch(error){el('doctor-output').textContent=error.message;throw error;}
});
const singleColumn=matchMedia('(max-width: 860px)');
const sizeLedger=()=>{el('ledger-details').open=!singleColumn.matches;};
sizeLedger();singleColumn.addEventListener('change',sizeLedger);
await pipe(async()=>{
  remembered=(await api('/api/selection'))??oldSelection();
  await worlds();if(state.worlds.some(w=>w.id===remembered.world))await selectWorld(remembered.world,remembered);
})();
