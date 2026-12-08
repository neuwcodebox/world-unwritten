import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, digest, Fault, id, publicError, readJson, token, verifyToken, writeJson } from '../core/files.mjs';
import { mcpHttp } from './mcp.mjs';
import { createJobManager } from './jobs.mjs';

const web = fileURLToPath(new URL('../../web/',import.meta.url));
const staticFiles={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/settings.js':['settings.js','text/javascript; charset=utf-8'],'/dom.js':['dom.js','text/javascript; charset=utf-8'],'/styles.css':['styles.css','text/css; charset=utf-8'],...Object.fromEntries(['i18n','views','history','markdown-table'].map(name=>['/'+name+'.js',[name+'.js','text/javascript; charset=utf-8']]))};
function json(res,code,data){res.writeHead(code,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));}
async function bodyOf(req){
  let total=0;const chunks=[];
  for await(const x of req){total+=x.length;check(total<=250000,'BODY_TOO_LARGE','Request body too large.',413);chunks.push(x);}
  if(!total)return {};
  check(String(req.headers['content-type']).startsWith('application/json'),'BAD_REQUEST','JSON input required.',415);
  try{return JSON.parse(Buffer.concat(chunks).toString());}catch{throw new Fault('BAD_REQUEST','Invalid JSON request.');}
}
export async function launchHttp({library,runner,port=0,owner=token(),onError=()=>{}}){
  const ownerHash=digest(owner), mcp=mcpHttp(library), jobs=createJobManager({runner,onError});let origin;
  const selectionFile=path.join(library.root,'.last-selection.json');
  async function selection({world,identity,sid}){
    check(id(world)&&id(identity)&&id(sid),'BAD_REQUEST','Invalid workspace selection.');
    const w=await library.get(world);await w.access.identity(identity);await w.session(sid,identity);
    return {world,identity,sid};
  }
  const server=createServer({requestTimeout:240000},async(req,res)=>{
    res.setHeader('x-content-type-options','nosniff');res.setHeader('referrer-policy','no-referrer');res.setHeader('cache-control','no-store');
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try{
      check(req.headers.host===new URL(origin).host,'FORBIDDEN','Invalid local host.',403);
      check(!req.headers.origin||req.headers.origin===origin,'FORBIDDEN','Cross-origin request denied.',403);
      const p=new URL(req.url,origin).pathname;
      if(req.method==='GET'&&Object.hasOwn(staticFiles,p)){
        const [file,type]=staticFiles[p];res.writeHead(200,{'content-type':type});res.end(await fs.readFile(path.join(web,file)));return;
      }
      const parts=p.split('/').filter(Boolean);
      if(parts[0]==='mcp'&&parts.length===2){
        const body=req.method==='POST'?await bodyOf(req):undefined;
        await mcp.handle(req,res,parts[1],body);return;
      }
      check(parts[0]==='api'&&verifyToken(req.headers['x-world-owner'],ownerHash),'FORBIDDEN','Open the private local URL printed by the launcher.',403);
      const method=req.method;
      const data=method==='POST'?await bodyOf(req):{};
      const [,resource,w,verb]=parts;
      if(resource==='selection'&&!w){
        if(method==='POST'){const saved=await selection(data);await writeJson(selectionFile,saved);return json(res,200,saved);}
        if(method==='GET'){
          const saved=await readJson(selectionFile,null).catch(e=>{if(e instanceof SyntaxError)return null;throw e;});
          if(!saved||typeof saved!=='object')return json(res,200,null);
          const current=await selection(saved).catch(e=>{if(e instanceof Fault&&e.status<500)return null;throw e;});
          return json(res,200,current);
        }
      }
      if(resource==='models'&&method==='GET')return json(res,200,await runner.models());
      if(resource==='runner'&&method==='GET')return json(res,200,await runner.inspect());
      if(resource==='jobs'&&w){
        if(method==='GET')return json(res,200,jobs.status(w));
        if(method==='POST'&&verb==='cancel')return json(res,200,jobs.cancel(w));
        if(method==='POST'&&verb==='approve')return json(res,200,jobs.approve(w,data.allowed));
      }
      if(resource==='worlds'&&!w){
        if(method==='GET')return json(res,200,await library.list());
        if(method==='POST'){const world=await library.create(data);return json(res,201,await world.meta());}
      }
      if(resource==='worlds'&&w){
        const world=await library.get(w);
        if(!verb&&method==='GET'){const {actorThreads,...meta}=await world.meta();return json(res,200,meta);}
        if(verb==='definition'&&method==='GET')return json(res,200,await world.definition());
        if(verb==='definition'&&method==='POST')return json(res,200,await world.updateDefinition(data));
        if(verb==='agents'&&method==='POST')return json(res,200,await world.setAgents(data));
        if(verb==='model'&&method==='POST')return json(res,200,await world.setModel(data.model??null));
        if(verb==='roles'&&method==='GET')return json(res,200,await world.access.roles());
        if(verb==='roles'&&method==='POST')return json(res,201,await world.access.addRole(data));
        if(verb==='identities'&&method==='GET')return json(res,200,await world.access.identities());
        if(verb==='identities'&&method==='POST')return json(res,201,await world.access.addIdentity(data));
        if(verb==='identity-roles'&&method==='POST')return json(res,200,await world.access.setIdentityRoles(data.identity,data.roles));
        if(verb==='credentials'&&method==='GET')return json(res,200,await world.access.credentials(new URL(req.url,origin).searchParams.get('identity')));
        if(verb==='credential'&&method==='POST')return json(res,201,{...await world.access.issue(data.identity,data.label),url:origin+'/mcp/'+w});
        if(verb==='revoke'&&method==='POST')return json(res,200,await world.access.revoke(data.identity,data.credential));
        if(verb==='sessions'&&method==='GET')return json(res,200,await world.sessions(new URL(req.url,origin).searchParams.get('identity')));
        if(verb==='sessions'&&method==='POST')return json(res,201,{sid:await world.newSession(data.identity)});
        if(verb==='history'&&method==='POST'){
          const [events,chat]=await Promise.all([
            world.eventPage(data.sid,data.identity,'events',data.before?.events===null?0:data.before?.events),
            world.eventPage(data.sid,data.identity,'chat',data.before?.chat===null?0:data.before?.chat),
          ]);
          return json(res,200,{events:events.rows,chat:chat.rows,before:{events:events.before,chat:chat.before}});
        }
        if(verb==='job'&&method==='GET'){
          const params=new URL(req.url,origin).searchParams;
          const sid=params.get('sid'),identity=params.get('identity'),jobId=params.get('id');
          await world.access.identity(identity);await world.session(sid,identity);
          return json(res,200,await jobs.find(world,sid,jobId));
        }
        if(verb==='invoke'&&method==='POST'){
          check(['search','open','interact','chat'].includes(data.tool),'NO_TOOL','Unknown action.');
          await world.access.identity(data.identity);await world.session(data.sid,data.identity);return json(res,202,{job:await jobs.start(world,data)});
        }
      }
      throw new Fault('NOT_FOUND','Page or endpoint not found.',404);
    }catch(e){
      if(!(e instanceof Fault))onError(e);
      if(!res.headersSent)json(res,e.status??500,publicError(e));else res.end();
    }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  origin='http://127.0.0.1:'+server.address().port;
  return {server,origin,owner,url:origin+'/#'+owner,close:async()=>{
    const finishing=jobs.close();
    await mcp.close();
    await finishing;
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});
  }};
}
