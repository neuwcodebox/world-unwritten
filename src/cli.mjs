#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Fault, manifest, readJson } from './core/files.mjs';
import { docsAt, Embedder, hybrid } from './core/search.mjs';
import { Library } from './core/world.mjs';
import { CodexRunner } from './runner/codex.mjs';
import { launchHttp } from './transport/http.mjs';
import { stdioBridge } from './transport/mcp.mjs';

function opts(args){
  const opt={};for(let i=0;i<args.length;i++){
    const f=args[i];if(['--no-open','--text-only','--help'].includes(f)){opt[f.slice(2)]=true;continue;}
    if(!['--root','--port','--url'].includes(f)||!args[i+1])throw new Fault('ARGS','Unknown or incomplete argument '+f);
    opt[f.slice(2)]=args[++i];
  }return opt;
}
function open(url){
  const cmd=process.platform==='darwin'?'open':process.platform==='win32'?'rundll32':'xdg-open';
  const args=process.platform==='win32'?['url.dll,FileProtocolHandler',url]:[url];
  const child=spawn(cmd,args,{stdio:'ignore',detached:true,windowsHide:true});child.once('error',()=>{});child.unref();
}
async function lock(root){
  await fs.mkdir(root,{recursive:true});const f=path.join(root,'.launcher-lock');
  for(let i=0;i<2;i++){
    try{const h=await fs.open(f,'wx',0o600);await h.writeFile(String(process.pid));await h.close();return ()=>fs.rm(f,{force:true});}
    catch(e){if(e.code!=='EEXIST')throw e;const old=Number(await fs.readFile(f,'utf8').catch(()=>0));let stale=false;if(old>0){try{process.kill(old,0);}catch(x){stale=x.code==='ESRCH';}}if(stale){await fs.rm(f,{force:true});continue;}break;}
  }
  throw new Fault('LOCKED','A launcher is already using this world directory. Close it before starting another.');
}
// Authoring checks inspect records, not the agent runtime's workspace mounts.
async function draftDocuments(draft){
  const content=path.join(draft,'content');
  const stat=await fs.lstat(content).catch(error=>{
    if(error.code==='ENOENT')return null;
    throw error;
  });
  if(!stat)return [];
  if(!stat.isDirectory())throw new Fault('INVALID_WORKSPACE','The content directory must be a real directory.');
  const files=(await manifest(content)).map(file=>({path:'content/'+file.path}));
  return docsAt(draft,files);
}
async function main(){
  const args=process.argv.slice(2), sub=args[0]?.startsWith('-')||!args[0]?'start':args.shift();
  if(sub==='validate'){
    const [draft]=args;
    if(!draft||args.length!==1)throw new Fault('ARGS','validate takes one workspace directory.');
    const docs=await draftDocuments(draft);
    console.log(JSON.stringify({valid:true,documents:docs.length}));
    return;
  }
  if(sub==='preview'){
    const [draft,context,query]=args;
    if(!draft||!context||!query)throw new Fault('ARGS','preview takes workspace, request JSON and query.');
    const req=await readJson(context);
    const docs=await draftDocuments(draft);
    const temp=await fs.mkdtemp(path.join(os.tmpdir(),'world-preview-'));
    try{console.log(JSON.stringify(await hybrid(docs,req.identity,query,{embedder:new Embedder(req.modelCache??temp),cache:temp,lexicalOnly:req.lexicalOnly===true,explain:true}),null,2));}
    finally{await fs.rm(temp,{recursive:true,force:true});}
    return;
  }
  const o=opts(args);
  if(sub==='help'||o.help){
    console.log('World Unwritten\n  world-unwritten [--root DIRECTORY] [--port 0] [--no-open]\n  world-unwritten mcp --url http://127.0.0.1:PORT/mcp/WORLD   (set WU_PLAYER_TOKEN)\n  world-unwritten doctor\n  --text-only explicitly disables local semantic search for offline diagnostics.');
    return;
  }
  if(sub==='mcp')return stdioBridge(o.url,process.env.WU_PLAYER_TOKEN);
  const root=path.resolve(o.root??path.join(process.cwd(),'worlds'));
  const runner=new CodexRunner(path.join(root,'.runtime'));
  if(sub==='doctor'){
    const a=await runner.inspect();console.log(JSON.stringify({codex:a,worlds:root},null,2));
    if(!a.ready)process.exitCode=2;return;
  }
  if(sub!=='start')throw new Fault('ARGS','Run world-unwritten --help to see the commands.');
  const port=Number(o.port??0);
  if(!Number.isInteger(port)||port<0||port>65535)throw new Fault('ARGS','Choose a valid port or use 0 for any free port.');
  const unlock=await lock(root);
  try{
    const library=new Library(root,runner,{lexicalOnly:o['text-only']});await library.init();
    const app=await launchHttp({library,runner,port,onError:e=>console.error('[runtime]',e.message)});
    let stopping=false;
    const stop=async()=>{if(stopping)return;stopping=true;try{await app.close();}finally{await unlock();}};
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    console.log('Open this private local link: '+app.url);
    if(!o['no-open'])open(app.url);
  }catch(e){await unlock();throw e;}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
