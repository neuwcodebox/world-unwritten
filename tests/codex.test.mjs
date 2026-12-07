import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CodexRunner } from '../src/runner/codex.mjs';

test('Codex connector checks sign-in, registers private world tools and resumes the same session',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ww-rpc-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const r=new CodexRunner(root,{binary:process.execPath,args:[fileURLToPath(new URL('../fixtures/mock-codex.mjs',import.meta.url))],turnTimeout:5000});
  t.after(()=>r.close());
  assert.deepEqual(await r.inspect(),{ready:true,mode:'chatgpt'});
  const options={cwd:root,key:'w:one',prompt:'Show me the harbour',onTool:async(name,input)=>{
    assert.equal(name,'search');assert.equal(input.query,'harbour');return {hits:1};
  }};
  assert.equal(await r.player(options),'start');assert.equal(await r.player(options),'resume');assert.equal(await r.player({...options,key:'w:two'}),'start');
  assert.equal(await r.master({cwd:root,key:'w:master',prompt:'Extend the world'}),'start');
  assert.equal(await fs.readFile(path.join(root,'result.txt'),'utf8'),'written');
});
