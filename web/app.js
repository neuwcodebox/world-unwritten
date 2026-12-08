import { clear, el, option, text } from './dom.js';
import { mountSettings, settingsMessage } from './settings.js';
import {t,lang,setLocale,localize,localDate,localError} from './i18n.js';
import {mountViews,icon} from './views.js';
const fragment=location.hash.slice(1);
const launchKey=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{44}$/i.test(fragment)?fragment:null;
const state={owner:launchKey??sessionStorage.getItem('wu-owner'),world:null,identity:null,sid:null,mode:'chat',worlds:[],history:{chat:[],events:[],before:null},jobView:null,job:null,identityNames:[]};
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
  const v=await r.json();if(!r.ok)throw Object.assign(new Error(localError(v.error,v.message)),{status:r.status,code:v.error});return v;
}
const pipe=fn=>async e=>{e?.preventDefault();try{await fn(e);}catch(error){message(error.message);}};
function message(msg){
  if(el('settings-dialog').open){settingsMessage(msg,true);return;}
  if(state.world){el('job-status').textContent=msg;return;}
  el(el('create-dialog').open?'create-error':'setup-error').textContent=msg;
}
function button(label,fn,cls='quiet'){const b=text('button',label,cls);b.type='button';b.onclick=pipe(fn);return b;}
function oldSelection(){try{return JSON.parse(localStorage.getItem('wu-last')??'null')??{};}catch{return {};}}
const views=mountViews({button,invoke,prime});
const feed=el('feed');
let paging=false;
function renderHistory({scroll='preserve',keepExpanded=true}={}){
  const position=feed.scrollTop;
  const expanded=keepExpanded?[...feed.querySelectorAll('.sources')].map(node=>node.open):[];
  const workExpanded=feed.querySelector('.work-steps')?.open;
  parkApproval();views.render(state.history,state.mode);
  feed.querySelectorAll('.sources').forEach((node,i)=>{node.open=Boolean(expanded[i]);});
  renderJob();
  const workSteps=feed.querySelector('.work-steps');
  if(workSteps&&workExpanded)workSteps.open=true;
  const before=state.history.before;
  if(before?.events!=null||before?.chat!=null){
    feed.prepend(button(t('Earlier entries'),async()=>{
      if(paging)return;
      paging=true;
      try{
        const scope=scopeNow(), oldHeight=feed.scrollHeight, pos=feed.scrollTop;
        const h=await api(endpoint('/history'),{sid:scope.sid,identity:scope.identity,before});
        if(!sameScope(scope))return;
        state.history={before:h.before,chat:[...h.chat,...state.history.chat],events:[...h.events,...state.history.events]};
        renderHistory();feed.scrollTop=pos+feed.scrollHeight-oldHeight;
      }finally{paging=false;}
    },'quiet earlier'));
  }
  feed.scrollTop=scroll==='end'?feed.scrollHeight:scroll==='top'?0:position;
}
async function readHistory({scroll='end',retain=false,redraw=true}={}){
  if(!state.sid)return;
  const scope=scopeNow();
  const h=await api(endpoint('/history'),{sid:scope.sid,identity:scope.identity});
  if(!sameScope(scope))return;
  if(retain&&state.history.chat.length+state.history.events.length){
    const combine=(older,newer,key)=>[...new Map([...older,...newer].map(item=>[key(item),item])).values()].sort((a,b)=>a.at.localeCompare(b.at));
    const prior=state.history;
    state.history={before:{
      events:prior.events.length?prior.before?.events:h.before?.events,
      chat:prior.chat.length?prior.before?.chat:h.before?.chat,
    },chat:combine(prior.chat,h.chat,r=>(r.turn??r.at)+':'+r.role+':'+r.text),events:combine(prior.events,h.events,r=>r.call??r.at)};
  }else state.history=h;
  if(redraw)renderHistory({scroll});
}
function errorEntry(error){
  const item=text('p',localError(error.error,error.message),'error-entry');
  feed.append(item);feed.scrollTop=feed.scrollHeight;
}
async function loadSessions(preferred){
  const rows=await api(endpoint('/sessions?identity='+encodeURIComponent(state.identity)));clear(el('session'));
  for(const row of rows){const item=option(row.id,localDate(row.created,{dateStyle:'medium',timeStyle:'short'}));item.dataset.created=row.created;el('session').append(item);}
  if(!rows.length){state.sid=(await api(endpoint('/sessions'),{identity:state.identity})).sid;return loadSessions(state.sid);}
  state.sid=rows.find(r=>r.id===preferred)?.id??rows[0].id;
  el('session').value=state.sid;await remember();await readHistory();await restoreJob();
}
let loadingSession=false;
async function mountSession(work){
  if(loadingSession)return;
  loadingSession=true;state.sid=null;controls(false);
  el('job-status').textContent=t('Loading session…');state.jobView=null;parkApproval();
  el('feed').setAttribute('aria-busy','true');clear(feed);state.history={chat:[],events:[],before:null};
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
  settings.showAgents(world.agents);
  state.identity=identities.find(i=>i.id===saved?.identity)?.id??identities[0].id;
  clear(el('identity'));for(const i of identities)el('identity').append(option(i.id,i.label));
  el('identity').value=state.identity;
  await mountSession(async()=>{
    el('welcome').hidden=true;el('workspace').hidden=false;for(const id of ['settings','switch-world','open-log'])el(id).hidden=false;
    await loadSessions(saved?.sid);
  });el('world-title').focus({preventScroll:true});
}
function showWorld(world){
  el('world-title').textContent=world.title;
  document.title=world.title+' · World Unwritten';
}
function prime(mode,value){
  setMode(mode);if(!el('input').value)el('input').value=value;el('input').focus();
}
async function worlds(){
  state.worlds=await api('/api/worlds');showWorlds();
}
function showWorlds(){
  const list=el('world-list');clear(list);
  for(const w of state.worlds){
    const open=button('',()=>selectWorld(w.id,remembered.world===w.id?remembered:null));
    open.className='world-row';open.append(icon('paper'),text('span',w.title),icon('arrow'));
    list.append(open);
  }
}
let creating=false;
async function makeWorld(data){
  if(creating)return;
  creating=true;el('sample').disabled=true;
  const submit=el('create-world').querySelector('button[type="submit"]');submit.disabled=true;
  el('setup-error').textContent='';el('create-error').textContent='';
  try{const w=await api('/api/worlds',data);if(el('create-dialog').open)el('create-dialog').close();el('create-world').reset();await selectWorld(w.id);}
  finally{creating=false;el('sample').disabled=false;submit.disabled=false;}
}
const waitingDelay=ms=>new Promise(r=>setTimeout(r,ms));
function parkApproval(){
  const approval=el('approval'), zone=el('input-zone');
  if(approval.parentElement!==zone)zone.prepend(approval);
}
function renderJob(){
  const view=state.jobView, approval=el('approval');
  const visible=view&&!view.finished&&view.phase!=='unavailable'&&view.phase!=='complete'&&(view.tool===state.mode||view.tool==='open');
  const nearEnd=feed.scrollHeight-feed.clientHeight-feed.scrollTop<100;
  for(const tab of tabButtons)tab.classList.toggle('has-work',Boolean(view&&!view.finished&&view.phase!=='unavailable'&&view.tool===tab.dataset.mode&&!visible));
  if(!visible)parkApproval();
  const anchor=views.progress(visible?view:null,{
    requestVisible:visible&&state.history.chat.some(row=>row.turn===(view.turn??view.id)&&row.role==='user'),
  });
  if(view?.pending&&!view.finished){
    if(anchor&&approval.parentElement!==anchor)anchor.append(approval);
    if(el('approval-text').textContent!==view.pending)el('approval-text').textContent=view.pending;
    approval.hidden=false;
  }else{approval.hidden=true;parkApproval();}
  if(visible&&nearEnd&&state.mode!=='search')feed.scrollTop=feed.scrollHeight;
}
function showJob(v){
  state.jobView=v;
  el('job-status').textContent=v.phase==='unavailable'?t('The previous request has no confirmed result.'):'';
  renderJob();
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
  sessionStorage.removeItem(scopeKey(scope));state.job=null;state.jobView=null;controls(false);renderJob();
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
        forgetJob(scope);renderHistory();if(!views.recordError(t('No submitted request was found.')))message(t('No submitted request was found.'));
        return;
      }
      if(current.finished||current.phase==='unavailable'){
        const nearEnd=feed.scrollHeight-feed.clientHeight-feed.scrollTop<100;
        await readHistory({retain:true,redraw:false});
        if(!sameScope(scope))return;
        forgetJob(scope);
        if(current.tool!=='open')renderHistory({scroll:state.mode==='search'?'top':nearEnd?'end':'preserve'});
        if(current.phase==='unavailable'){
          const messageText=t('The previous request has no confirmed result.');
          if(current.tool!=='open'||!views.recordError(messageText))message(messageText);
        }
        if(sameScope(scope)){const world=await api(endpoint());if(sameScope(scope))showWorld(world);}
        if(current.result?.error&&(current.tool!=='open'||!views.recordError(localError(current.result.error,current.result.message))))errorEntry(current.result);
        if(current.tool==='open'&&current.result?.id)views.read(current.result);
        return;
      }
      showJob(current);el('stop').disabled=current.phase==='cancelling';
      await waitingDelay(450);
    }
  }catch(e){
    if(state.job!==job){message(e.message);return;}
    showJob({...state.jobView,phase:'disconnected',pending:null});
    if(state.jobView.tool!==state.mode&&state.jobView.tool!=='open')el('job-status').textContent=t('Status unavailable. The request may still be running.');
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
    el('job-status').textContent=id?t('No submitted request was found.'):'';return;
  }
  showJob(current);
  if(current.finished||current.phase==='unavailable'){
    forgetJob(scope);
    if(current.phase==='unavailable')message(t('The previous request has no confirmed result.'));
    if(current.result?.error)errorEntry(current.result);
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
  const request=tool==='chat'?input:tool==='search'?input.query:tool==='interact'?input.action:null;
  showJob({id:requestId,tool,request,phase:'starting'});
  if(state.mode===tool&&tool!=='search')feed.scrollTop=feed.scrollHeight;
  try{
    const {job}=await api(endpoint('/invoke'),{sid:scope.sid,identity:scope.identity,requestId,tool,input});
    state.job=job;sessionStorage.setItem(scopeKey(scope),job);
  }catch(e){
    if(e.status>=400&&e.status<500){
      forgetJob(scope);renderHistory();
      if(e.code==='BUSY')await restoreJob();else message(e.message);
      return false;
    }
    showJob({...state.jobView,phase:'unconfirmed'});
    el('check-job').hidden=false;
    return false;
  }
  void followJob(scope,state.job);
  return true;
}
el('create-world').onsubmit=pipe(e=>makeWorld(Object.fromEntries(new FormData(e.currentTarget))));
el('sample').onclick=pipe(()=>makeWorld({title:'The Beacon Ledger',example:true}));
el('new-session').onclick=pipe(()=>mountSession(async()=>loadSessions((await api(endpoint('/sessions'),{identity:state.identity})).sid)));
el('switch-world').onclick=pipe(async()=>{el('workspace').hidden=true;el('welcome').hidden=false;for(const id of ['settings','switch-world','open-log'])el(id).hidden=true;state.world=null;document.title='World Unwritten';await worlds();(el('world-list').querySelector('button')??el('open-create')).focus();});
for(const b of document.querySelectorAll('[data-close]'))b.onclick=()=>b.closest('dialog').close();
el('open-create').onclick=()=>{el('create-error').textContent='';el('create-dialog').showModal();};
el('open-log').onclick=pipe(async()=>{
  views.log(state.history.events);el('log-dialog').showModal();
  if(state.job){const scope=scopeNow();const h=await api(endpoint('/history'),{sid:scope.sid,identity:scope.identity});if(sameScope(scope)&&el('log-dialog').open)views.log(h.events);}
});
el('toggle-context').onclick=()=>{
  const b=el('toggle-context'),show=b.getAttribute('aria-expanded')==='false';
  b.setAttribute('aria-expanded',String(show));el('world-context').classList.toggle('expanded',show);
};
el('identity').onchange=pipe(e=>mountSession(async()=>{state.identity=e.target.value;await loadSessions();}));
el('session').onchange=pipe(e=>mountSession(async()=>{state.sid=e.target.value;await remember();await readHistory();await restoreJob();}));
const tabButtons=[...document.querySelectorAll('[data-mode]')];
for(const b of tabButtons)b.onclick=()=>setMode(b.dataset.mode);
const modes={
  chat:['Chat','Ask about this world…','Send message','up'],
  search:['Records','Search the archive…','Search','search'],
  interact:['Actions','Describe an action…','Carry out action','arrow'],
};
const drafts={chat:'',search:'',interact:''};
function paintMode(){
  const [title,placeholder,label,glyph]=modes[state.mode];
  el('workspace').dataset.view=state.mode;
  for(const b of tabButtons)b.setAttribute('aria-pressed',String(b.dataset.mode===state.mode));
  el('view-title').textContent=t(title);el('input').placeholder=t(placeholder);
  el('input-label').textContent=t(label);el('send').setAttribute('aria-label',t(label));
  el('send').title=t(label);el('send').replaceChildren(icon(glyph));
  renderHistory({scroll:state.mode==='search'?'top':'end',keepExpanded:false});
}
function setMode(mode){
  if(mode===state.mode)return;
  drafts[state.mode]=el('input').value;state.mode=mode;el('input').value=drafts[mode];paintMode();
}
localize();el('language').value=lang();
el('language').onchange=pipe(async e=>{
  setLocale(e.target.value);localize();showWorlds();paintMode();
  if(state.jobView)showJob(state.jobView);
  const session=el('session');
  for(const option of session.options)if(option.dataset.created)option.textContent=localDate(option.dataset.created,{dateStyle:'medium',timeStyle:'short'});
});
paintMode();
el('composer').onsubmit=pipe(async()=>{const input=el('input');const raw=input.value,v=raw.trim(),mode=state.mode;if(!v||state.job)return;const sent=await invoke(mode,mode==='chat'?v:mode==='search'?{query:v}:{action:v});if(sent){if(state.mode===mode&&input.value===raw)input.value='';if(drafts[mode]===raw)drafts[mode]='';}});
el('input').onkeydown=e=>{if(!e.isComposing&&(e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();el('composer').requestSubmit();}};
el('stop').onclick=pipe(()=>state.job&&api('/api/jobs/'+state.job+'/cancel',{}));
for(const [name,allowed] of [['approve',true],['decline',false]])el(name).onclick=pipe(async()=>{
  if(!state.job||el('approve').disabled)return;
  el('approve').disabled=el('decline').disabled=true;
  try{await api('/api/jobs/'+state.job+'/approve',{allowed});showJob({...state.jobView,pending:null,phase:allowed?'working':'thinking',step:allowed?'action':null});}
  finally{el('approve').disabled=el('decline').disabled=false;}
});
const settings=mountSettings({
  api,endpoint,showWorld,pipe,button,
  selection:()=>({world:state.world,identity:state.identity,identityNames:state.identityNames}),
  setIdentities(people){
    state.identityNames=people;
    clear(el('identity'));
    for(const who of people)el('identity').append(option(who.id,who.label));
    el('identity').value=state.identity;
  },
});
await pipe(async()=>{
  remembered=(await api('/api/selection'))??oldSelection();
  await worlds();if(state.worlds.some(w=>w.id===remembered.world))await selectWorld(remembered.world,remembered);
})();
