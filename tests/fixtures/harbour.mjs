import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { digest, manifest } from '../../src/core/files.mjs';

const fixture = fileURLToPath(new URL('./harbour/', import.meta.url));

export async function createHarbourWorld(library, title='Test harbour') {
  const world = await library.create({title, seed:'The Whitewake cargo ferry is overdue.'});
  await world.access.addRole({role:'archive', label:'Port archive staff'});

  const {head} = await world.meta();
  const draft = world.file('fixture-draft');
  await fs.cp(world.file(`revisions/${head}`), draft, {recursive:true});
  await fs.cp(fixture, draft, {recursive:true});
  const revision = digest(JSON.stringify(await manifest(draft))).slice(0,24);
  await world.installRevision(draft, revision);
  await world.updateMeta(meta=>({...meta, head:revision}));
  return world;
}
