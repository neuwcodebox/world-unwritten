import { clear, el, option, text } from './dom.js';

export function settingsMessage(msg='',isError=false){
  const out=el('settings-status');out.textContent=msg;out.classList.toggle('error',isError);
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
      const worldId=selection().world;const world=await api(endpoint());if(selection().world===worldId)showWorld(world);
    }catch(error){
      if(error.status===409)el('reload-definition').hidden=false;
      throw error;
    }finally{submit.disabled=false;}
  });
  function identityOptions(select,preferred){
    const chosen=selection().identityNames.some(x=>x.id===preferred)?preferred:selection().identity;
    clear(select);
    for(const who of selection().identityNames)select.append(option(who.id,who.label+' · '+who.id));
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
    const who=selection().identityNames.find(x=>x.id===el('access-identity').value);
    roleChoices(el('edit-role-options'),who?.roles??[]);
  }
  async function refreshAccess(preferred=el('access-identity').value){
    const [roles, people]=await Promise.all([api(endpoint('/roles')),api(endpoint('/identities'))]);
    roleIndex=roles;setIdentities(people);
    identityOptions(el('access-identity'),preferred);showIdentityRoles();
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
    identityOptions(select,select.value||selection().identity);
    await refreshCredentials();
  }
  async function refreshCredentials(){
    const selected=el('connection-identity').value,list=el('credential-list'),world=selection().world;
    const stillCurrent=()=>world===selection().world&&selected===el('connection-identity').value&&el('settings-dialog').open&&activeSettings==='mcp';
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
      el('credential').textContent=JSON.stringify({url:location.origin+'/mcp/'+selection().world,authorization:'Bearer '+r.token,credential_id:r.credential},null,2);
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
    if(!selection().world)return;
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
  return {showAgents};
}
