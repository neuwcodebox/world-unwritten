import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseDoc} from '../src/core/search.mjs';

test('draft validation names the invalid field, then accepts the corrected document',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'wu-validation-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await fs.mkdir(path.join(root,'content'));
  await fs.mkdir(path.join(root,'.git'));
  const relative='content/field-note.md', file=path.join(root,relative);
  const cli=fileURLToPath(new URL('../src/cli.mjs',import.meta.url));
  const validate=()=>spawnSync(process.execPath,[cli,'validate',root],{encoding:'utf8'});
  const doc=date=>'---\n'+JSON.stringify({id:'field-note',type:'note',title:'Field note',source:'Field notebook',date,access:['public']})+'\n---\nObserved a change.\n';
  await fs.writeFile(file,doc(2054));
  const failed=validate();
  assert.equal(failed.status,1);
  assert.match(failed.stderr,/field-note\.md \(date:/);
  assert.throws(()=>parseDoc(doc(2054),relative),{message:failed.stderr.trim()});
  await fs.writeFile(file,doc('2054'));
  const passed=validate();
  assert.equal(passed.status,0,passed.stderr);
  assert.deepEqual(JSON.parse(passed.stdout),{valid:true,documents:1});
  assert.equal(await fs.readFile(file,'utf8'),doc('2054'));

  const context=path.join(root,'request.json');
  await fs.writeFile(context,JSON.stringify({identity:{id:'guest',roles:[]},lexicalOnly:true}));
  const preview=spawnSync(process.execPath,[cli,'preview',root,context,'Field note'],{encoding:'utf8'});
  assert.equal(preview.status,0,preview.stderr);
  assert.match(preview.stdout,/field-note/);

  await fs.mkdir(path.join(root,'content','.hidden'));
  assert.match(validate().stderr,/Hidden workspace directories/);
});
