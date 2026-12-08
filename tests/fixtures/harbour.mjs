import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { digest, manifest } from '../../src/core/files.mjs';
import { Library } from '../../src/core/world.mjs';

const fixture = fileURLToPath(new URL('./harbour/', import.meta.url));

export async function createHarbourWorld(library, title = 'Test harbour') {
  const world = await library.create({ title, seed: 'The Whitewake cargo ferry is overdue.' });
  await world.access.addRole({ role: 'archive', label: 'Port archive staff' });

  const { head } = await world.meta();
  const draft = world.file('fixture-draft');
  await fs.cp(world.file(`revisions/${head}`), draft, { recursive: true });
  await fs.cp(fixture, draft, { recursive: true });
  const revision = digest(JSON.stringify(await manifest(draft))).slice(0, 24);
  await world.installRevision(draft, revision);
  await world.updateMeta((meta) => ({ ...meta, head: revision }));
  return world;
}

export async function createRuntimeFixture(t, runner = null, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'world-unwritten-test-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));

  const library = new Library(root, runner, { lexicalOnly: true, ...options });
  const harbour = await createHarbourWorld(library);
  const sid = await harbour.newSession('visitor');
  return { root, library, harbour, sid };
}

export function fixtureRecord(id, title, body, access = ['public']) {
  const header = { id, title, access, date: 'today', source: 'fixture', type: 'record' };
  return `---\n${JSON.stringify(header)}\n---\n${body}\n`;
}
