import { randomUUID } from 'node:crypto';
import { check, digest, Fault, id, readJson, token, verifyToken, withQueue, writeJson } from './files.mjs';

function publicIdentity({id,label,roles}){return {id,label,roles};}
function knownRoles(access,roles){return roles.every(role=>access.roles.some(r=>r.id===role));}

export class WorldAccess {
  constructor(file){
    this.file=file;
    this.queue=withQueue();
    this.revokeListeners=new Set();
  }
  read(){return readJson(this.file);}
  async acceptsVisibility(documents){
    const {roles,identities}=await this.read();
    const catalog=new Set(['public',...roles.map(r=>'role:'+r.id),...identities.map(i=>'identity:'+i.id)]);
    return documents.every(doc=>doc.access.every(entry=>catalog.has(entry)));
  }
  async roles(){return (await this.read()).roles;}

  async identities(){
    return (await this.read()).identities.filter(i=>!i.disabled).map(({credentials,...identity})=>identity);
  }

  async identity(identityId){
    const who=(await this.read()).identities.find(i=>i.id===identityId&&!i.disabled);
    check(who,'FORBIDDEN','Unknown or disabled identity.',403);
    return publicIdentity(who);
  }

  change(apply, afterSave=()=>{}){
    return this.queue(async()=>{
      const access=await this.read();
      const value=apply(access);
      await writeJson(this.file,access);
      afterSave();
      return value;
    });
  }

  async addRole({role,label}){
    check(id(role)&&typeof label==='string'&&label.trim()&&label.length<=100,'INVALID_ROLE','Role ID and label are required.');
    return this.change(access=>{
      check(!access.roles.some(r=>r.id===role),'INVALID_ROLE','That role already exists.',409);
      access.roles.push({id:role,label:label.trim()});
      return access.roles;
    });
  }

  async addIdentity({identity,label,roles=[]}){
    check(id(identity)&&typeof label==='string'&&label.trim()&&label.length<=100&&Array.isArray(roles),'INVALID_IDENTITY','Provide a valid identity ID and label.');
    return this.change(access=>{
      const exists=access.identities.some(i=>i.id===identity);
      check(!exists&&knownRoles(access,roles),'INVALID_IDENTITY','An identity already exists or references an unknown role.');
      const who={id:identity,label:label.trim(),roles:[...new Set(roles)],credentials:[]};
      access.identities.push(who);
      return publicIdentity(who);
    });
  }

  async setIdentityRoles(identity,roles){
    check(Array.isArray(roles),'INVALID_ROLE','Roles must be a list.');
    return this.change(access=>{
      const who=access.identities.find(i=>i.id===identity&&!i.disabled);
      check(who&&knownRoles(access,roles),'INVALID_ROLE','Unknown identity or role.');
      who.roles=[...new Set(roles)];
      return publicIdentity(who);
    });
  }

  async credentials(identity){
    const who=(await this.read()).identities.find(i=>i.id===identity&&!i.disabled);
    check(who,'FORBIDDEN','Unknown identity.',403);
    return who.credentials.map(({id,label,createdAt})=>({id,label:label??'External client',createdAt}));
  }

  async issue(identity,label='External client'){
    check(typeof label==='string'&&label.trim()&&label.length<=100,'INVALID_CREDENTIAL','Enter a connection name of up to 100 characters.');
    return this.change(access=>{
      const who=access.identities.find(i=>i.id===identity&&!i.disabled);
      check(who,'FORBIDDEN','Unknown identity.',403);
      const secret=token(), credential=randomUUID();
      who.credentials.push({id:credential,label:label.trim(),hash:digest(secret),createdAt:new Date().toISOString()});
      return {credential,token:secret,identity};
    });
  }

  onCredentialRevoked(listener){
    this.revokeListeners.add(listener);
    return ()=>this.revokeListeners.delete(listener);
  }

  async revoke(identity,credential){
    check(id(credential),'INVALID_CREDENTIAL','Choose an existing connection.');
    return this.change(access=>{
      const who=access.identities.find(i=>i.id===identity);
      check(who,'FORBIDDEN','Unknown identity.',403);
      check(who.credentials.some(c=>c.id===credential),'NOT_FOUND','Connection not found.',404);
      who.credentials=who.credentials.filter(c=>c.id!==credential);
      return {ok:true};
    },()=>{
      for(const listener of this.revokeListeners)listener(credential);
    });
  }

  async authenticate(secret){
    check(typeof secret==='string'&&secret.length<=100,'FORBIDDEN','Player bearer token required.',401);
    for(const who of (await this.read()).identities){
      if(who.disabled)continue;
      const match=who.credentials.find(c=>verifyToken(secret,c.hash));
      if(match)return {...publicIdentity(who),credential:match.id};
    }
    throw new Fault('FORBIDDEN','That player token is invalid or revoked.',401);
  }
}
