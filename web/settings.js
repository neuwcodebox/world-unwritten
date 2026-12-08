import { clear, el, option, text } from './dom.js';
import {t,localDate} from './i18n.js';

export function settingsMessage(msg='',isError=false){
  const out=el('settings-status');out.textContent=t(msg);out.classList.toggle('error',isError);
}
export function mountSettings({api,endpoint,selection,setIdentities,showWorld,pipe,button}){
  let catalog=null;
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
    el('doctor-output').textContent=t('Loading available models…');
    try{
      catalog=await api('/api/models');const list=el('models');clear(list);
      for(const m of catalog.models)list.append(option(m.model,m.label));
      efforts();
      el('doctor-output').textContent=catalog.defaultModel?t('Codex default: {model}',{model:catalog.defaultModel}):t('Model list loaded.');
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
  let activeSettings='world',credentialView=0;
  function hideCredential(){
    credentialView++;
    el('credential-box').hidden=true;el('credential-url').value='';el('credential-token').value='';
  }
  async function showSettingsPanel(panel,explorer){
    if(activeSettings==='mcp'&&panel!=='mcp')hideCredential();
    activeSettings=panel;settingsMessage();
    el('settings-dialog').querySelector('.settings-body').scrollTop=0;
    for(const b of settingButtons)b.setAttribute('aria-pressed',String(b.dataset.settings===panel));
    for(const section of document.querySelectorAll('[data-panel]'))section.hidden=section.dataset.panel!==panel;
    if(panel==='world'&&!definition)await refreshDefinition();
    if(panel==='access')await refreshAccess();
    if(panel==='mcp')await refreshConnections(explorer);
  }
  async function refreshDefinition(){
    const form=el('edit-definition');
    for(const field of form.elements)field.disabled=true;
    try{
      definition=await api(endpoint('/definition'));
      for(const name of ['title','seed','policy'])form.elements[name].value=definition[name]??'';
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
      showWorld(definition);
      el('reload-definition').hidden=true;settingsMessage('Saved. Existing history is unchanged.');
      const worldId=selection().world;const world=await api(endpoint());if(selection().world===worldId)showWorld(world);
    }catch(error){
      if(error.status===409)el('reload-definition').hidden=false;
      throw error;
    }finally{submit.disabled=false;}
  });
  function identityOptions(select,preferred){
    const chosen=selection().identityNames.some(x=>x.id===preferred)?preferred:selection().identity;
    clear(select);
    for(const who of selection().identityNames)select.append(option(who.id,who.label));
    select.value=chosen;
  }
  function roleChoices(container,assigned=[]){
    clear(container);
    if(!roleIndex.length){container.append(text('p',t('No roles defined in this world.'),'helper'));return;}
    for(const role of roleIndex){
      const label=text('label',''), box=document.createElement('input');
      box.type='checkbox';box.name='roles';box.value=role.id;box.checked=assigned.includes(role.id);
      label.append(box,text('span',role.label));label.title=role.id;container.append(label);
    }
  }
  function showIdentityRoles(){
    const who=selection().identityNames.find(x=>x.id===el('access-identity').value);
    roleChoices(el('edit-role-options'),who?.roles??[]);
    el('access-save-hint').hidden=!who;
  }
  async function refreshAccess(preferred=el('access-identity').value){
    const [roles, people]=await Promise.all([api(endpoint('/roles')),api(endpoint('/identities'))]);
    roleIndex=roles;setIdentities(people);
    identityOptions(el('access-identity'),preferred);showIdentityRoles();
    const current=[...el('new-role-options').querySelectorAll(':checked')].map(x=>x.value);
    roleChoices(el('new-role-options'),current);
  }
  el('connect-explorer').onclick=pipe(()=>showSettingsPanel('mcp',el('access-identity').value));
  el('access-identity').onchange=()=>{showIdentityRoles();settingsMessage();};
  el('edit-roles').onsubmit=pipe(async e=>{
    const f=new FormData(e.currentTarget),identity=f.get('identity');
    await api(endpoint('/identity-roles'),{identity,roles:f.getAll('roles')});
    await refreshAccess(identity);settingsMessage('Access saved.');
  });
  el('new-identity').onsubmit=pipe(async e=>{
    const form=e.currentTarget,f=new FormData(form),identity=f.get('identity').trim()||'explorer-'+crypto.randomUUID().slice(0,8);
    await api(endpoint('/identities'),{identity,label:f.get('label'),roles:f.getAll('roles')});
    form.reset();await refreshAccess(identity);settingsMessage('Identity created.');
  });
  el('new-role').onsubmit=pipe(async e=>{
    const form=e.currentTarget;
    await api(endpoint('/roles'),Object.fromEntries(new FormData(form)));
    form.reset();await refreshAccess();settingsMessage('Role created.');
  });
  async function refreshConnections(preferred){
    el('remote-mcp-note').hidden=['127.0.0.1','localhost','[::1]'].includes(location.hostname);
    const select=el('connection-identity');
    identityOptions(select,preferred||select.value||selection().identity);
    await refreshCredentials();
  }
  async function refreshCredentials(){
    const selected=el('connection-identity').value,list=el('credential-list'),world=selection().world;
    const stillCurrent=()=>world===selection().world&&selected===el('connection-identity').value&&el('settings-dialog').open&&activeSettings==='mcp';
    clear(list);list.append(text('p',t('Loading connections…'),'helper'));
    let rows;
    try{rows=await api(endpoint('/credentials?identity='+encodeURIComponent(selected)));}
    catch(error){
      if(!stillCurrent())return;
      clear(list);list.append(text('p',t('Could not load connections.'),'helper'));throw error;
    }
    if(!stillCurrent())return;
    clear(list);
    if(!rows.length){list.append(text('p',t('No connections have been issued for this explorer.'),'helper'));return;}
    for(const c of rows){
      const item=text('div','','credential-row'), detail=text('div','');
      detail.append(text('strong',c.label||t('Unnamed connection')),text('small',c.createdAt?t('Issued {date}',{date:localDate(c.createdAt,{dateStyle:'medium'})}):''));
      const revoke=button(t('Disconnect'),async()=>{
        revoke.disabled=true;
        try{
          await api(endpoint('/revoke'),{identity:selected,credential:c.id});hideCredential();
          await refreshCredentials();settingsMessage('App disconnected.');
        }finally{revoke.disabled=false;}
      },'quiet danger');
      revoke.setAttribute('aria-label',t('Disconnect {name}',{name:c.label||c.id}));
      item.append(detail,revoke);list.append(item);
    }
  }
  el('connection-identity').onchange=pipe(async()=>{hideCredential();settingsMessage();await refreshCredentials();});
  el('issue-credential').onsubmit=pipe(async e=>{
    const form=e.currentTarget,identity=el('connection-identity').value;
    const label=String(new FormData(form).get('label')??'').trim();
    const issue=el('issue');issue.disabled=true;el('connection-identity').disabled=true;hideCredential();
    const currentView=credentialView;
    try{
      const r=await api(endpoint('/credential'),{identity,...(label?{label}:{})});
      if(!el('settings-dialog').open||activeSettings!=='mcp'||currentView!==credentialView)return;
      el('credential-url').value=r.url;
      el('credential-token').value=r.token;
      el('credential-box').hidden=false;form.reset();
      el('credential-url').focus();
      await refreshCredentials();
    }finally{issue.disabled=false;el('connection-identity').disabled=false;}
  });
  async function copyConnection(value,label){
    if(!navigator.clipboard?.writeText)throw new Error(t('Clipboard access is unavailable. Select and copy the details directly.'));
    await navigator.clipboard.writeText(value);settingsMessage(label);
  }
  el('copy-mcp-url').onclick=pipe(()=>copyConnection(el('credential-url').value,'Address copied.'));
  el('copy-mcp-token').onclick=pipe(()=>copyConnection(el('credential-token').value,'Token copied.'));
  el('copy-credential').onclick=pipe(()=>copyConnection(JSON.stringify({
    url:el('credential-url').value,authorization:'Bearer '+el('credential-token').value,
  },null,2),'Connection details copied.'));
  el('dismiss-credential').onclick=()=>{hideCredential();el('issue').focus();settingsMessage();};
  for(const b of settingButtons)b.onclick=pipe(()=>showSettingsPanel(b.dataset.settings));
  el('settings').onclick=pipe(async()=>{
    if(!selection().world)return;
    definition=null;hideCredential();el('connection-identity').value='';
    el('settings-dialog').showModal();await showSettingsPanel('world');
  });
  el('close-settings').onclick=()=>el('settings-dialog').close();
  el('settings-dialog').addEventListener('close',()=>{hideCredential();definition=null;settingsMessage();});
  el('doctor').onclick=pipe(async()=>{
    el('doctor-output').textContent=t('Checking Codex…');
    try{
      const r=await api('/api/runner');
      el('doctor-output').textContent=t(r.ready?'Codex is signed in with ChatGPT.':'Sign in with Codex before using the assistant.');
    }catch(error){el('doctor-output').textContent=error.message;throw error;}
  });
  return {showAgents};
}
