import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Fault } from '../core/files.mjs';

async function file(candidate){
  try{return (await fs.stat(candidate)).isFile();}
  catch(e){if(e.code!=='ENOENT'&&e.code!=='ENOTDIR')throw e;return false;}
}

// Windows cannot spawn npm's .cmd shim without a command shell. Execute
// the installed official package's Node entry directly, never parse the shim.
export async function codexCommand(binary,args,{platform=process.platform,arch=process.arch,env=process.env,node=process.execPath}={}){
  if(platform!=='win32')return {command:binary,args};
  const filename=path.basename(binary);
  if(/\.[cm]?js$/i.test(filename)){
    return {command:node,args:[binary,...args]};
  }
  if(filename.toLowerCase()!=='codex'&&filename.toLowerCase()!=='codex.cmd')return {command:binary,args};
  const explicit=path.dirname(binary)!=='.';
  const directories=explicit?[path.dirname(binary)]:(env.Path??env.PATH??'').split(';').map(dir=>dir.trim().replace(/^"|"$/g,'')).filter(Boolean);
  for(const dir of directories){
    const exe=path.join(dir,'codex.exe');
    if(filename.toLowerCase()==='codex'&&await file(exe))return {command:exe,args};
    if(!(await file(path.join(dir,'codex.cmd'))))continue;
    const packageRoot=path.basename(dir).toLowerCase()==='.bin'?path.join(dir,'..'):path.join(dir,'node_modules');
    const entry=path.join(packageRoot,'@openai','codex','bin','codex.js');
    if(!await file(entry))continue;
    const target={x64:'x86_64-pc-windows-msvc',arm64:'aarch64-pc-windows-msvc'}[arch];
    if(!target)throw new Fault('RUNNER_UNAVAILABLE','This Windows architecture is not supported by the Codex installation.',503);
    const installed=await fs.realpath(entry);
    const require=createRequire(installed);
    let vendor;
    try{
      vendor=path.join(path.dirname(require.resolve(`@openai/codex-win32-${arch}/package.json`)),'vendor');
    }catch(e){
      if(e.code!=='MODULE_NOT_FOUND')throw e;
      vendor=path.join(path.dirname(installed),'..','vendor');
    }
    const native=path.join(vendor,target,'bin','codex.exe');
    if(await file(native))return {command:native,args};
    throw new Fault('RUNNER_UNAVAILABLE','The npm Codex package has no native executable. Reinstall Codex with optional dependencies enabled.',503);
  }
  throw new Fault('RUNNER_UNAVAILABLE','Codex was not found on Windows. Install the official Codex CLI or set WU_CODEX to its executable.',503);
}
