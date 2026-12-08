import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Library } from '../src/core/world.mjs';
import { append, writeJson } from '../src/core/files.mjs';
import { launchHttp } from '../src/transport/http.mjs';
import { requestOwnerJson, waitForJob } from './fixtures/http.mjs';

const article = '전 세계와 한국의 해수면 관측 정리';
const report = '한국 연안 적응 보고서';
const original =
  '본문. [KOREA-COASTAL-ADAPTATION.MD] [기밀 부록](hidden.md) [shared.MD] [외부 링크](https://example.com/)';
const response = '[해수면 페이지](korea-global-sea-level-2054.md) 및 [비밀 부록](hidden.md).';
const page = (id, title, body, access = ['public']) =>
  '---\n' +
  JSON.stringify({
    id,
    title,
    access,
    date: '2054년 6월',
    source: '세계기상기구',
    type: 'report',
  }) +
  '\n---\n' +
  body +
  '\n';

test('the assistant, search, stored article citations, and nested reader share authorized in-world links', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wu-pages-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runner = {
    async master({ cwd }) {
      const store = async (file, ...values) => {
        const out = path.join(cwd, 'content', file);
        await fs.mkdir(path.dirname(out), { recursive: true });
        await fs.writeFile(out, page(...values));
      };
      await store('world/korea-global-sea-level-2054.md', 'sea-level', article, original);
      await store('world/korea-coastal-adaptation.md', 'adaptation', report, '관측 상세.');
      await store('hidden.md', 'internal-climate-note', '비밀 제목', '비밀 문서.', [
        'role:archive',
      ]);
      await store('alpha/shared.md', 'public-appendix', '공개 부록', '공개 문서.');
      await store('beta/shared.md', 'private-appendix', '비밀 부록', '비밀 문서.', [
        'role:archive',
      ]);
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'Records published.',
        refs: ['sea-level'],
      });
    },
    async player({ onTool }) {
      const found = await onTool('search', { query: article });
      assert.equal(found.results[0].title, article);
      assert.equal(found.results[0].source, '세계기상기구');
      assert.equal(found.results[0].date, '2054년 6월');
      assert.equal(found.results[0].url, 'world://records/sea-level');
      assert.ok(!found.results[0].snippet.includes('.MD'));
      const first = await onTool('open', { id: found.results[0].url });
      assert.match(first.body, /\[한국 연안 적응 보고서\]\(world:\/\/records\/adaptation\)/);
      const next = await onTool('open', { id: 'world://records/adaptation' });
      assert.equal(next.title, report);
      return response;
    },
  };
  const lib = new Library(root, runner, { lexicalOnly: true });
  const world = await lib.create({
    title: 'Rising seas',
    seed: 'Sea levels have risen around the world.',
  });
  await world.access.addRole({ role: 'archive', label: 'Archive staff' });
  const meta = await world.meta();
  const sid = await world.newSession('visitor');
  await world.invoke('visitor', sid, 'interact', { action: 'Collect observation reports.' });
  const stored = world.file(
    `revisions/${(await world.meta()).head}/content/world/korea-global-sea-level-2054.md`,
  );
  const bytes = await fs.readFile(stored, 'utf8');
  assert.ok(bytes.includes(original));
  const open = await world.invoke('visitor', sid, 'open', { id: 'world://records/sea-level' });
  assert.equal(
    open.body,
    `본문. [${report}](world://records/adaptation) … … [외부 링크](https://example.com/)`,
  );
  assert.equal(open.title, article);
  assert.equal(await fs.readFile(stored, 'utf8'), bytes);
  await assert.rejects(
    world.invoke('visitor', sid, 'open', { id: 'world://records/internal-climate-note' }),
    { code: 'NOT_FOUND' },
  );
  await world.access.addIdentity({ identity: 'librarian', label: 'Librarian', roles: ['archive'] });
  const librarian = await world.newSession('librarian');
  const allowed = await world.invoke('librarian', librarian, 'open', { id: 'sea-level' });
  assert.match(allowed.body, /\[비밀 제목\]\(world:\/\/records\/internal-climate-note\)/);
  assert.ok(
    !allowed.body.includes('world://records/public-appendix') &&
      !allowed.body.includes('world://records/private-appendix'),
  );
  const app = await launchHttp({ library: lib, runner });
  t.after(() => app.close());

  const base = '/api/worlds/' + meta.id;
  const { job } = await requestOwnerJson(app, base + '/invoke', {
    sid,
    identity: 'visitor',
    tool: 'chat',
    input: '해수면은 어떻게 됐어?',
  });
  const finished = await waitForJob(() => requestOwnerJson(app, '/api/jobs/' + job));
  assert.equal(finished.result.text, `[${article}](world://records/sea-level) 및 ….`);
  // Previously saved turns and reader contents are projected on read, not rewritten.
  const old = world.file(`sessions/${sid}/chat.jsonl`);
  await append(old, { at: new Date().toISOString(), role: 'assistant', text: response });
  const before = await fs.readFile(old, 'utf8');
  const history = await requestOwnerJson(app, base + '/history', { sid, identity: 'visitor' });
  assert.equal(history.chat.at(-1).text, `[${article}](world://records/sea-level) 및 ….`);
  assert.equal(await fs.readFile(old, 'utf8'), before);
});
