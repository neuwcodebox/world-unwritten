import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Library } from '../src/core/world.mjs';
import { createToolContract } from '../src/core/tool-contract.mjs';
import { hybrid, parseSearch } from '../src/core/search.mjs';
import { writeJson } from '../src/core/files.mjs';
import { createHarbourWorld } from './fixtures/harbour.mjs';

const visitor = { id: 'visitor', roles: [] };

test('keyword, publisher, nested section and inclusive publication years compose before ranking', async () => {
  const page = (id, date, site = 'WMO', section = 'Observations', access = ['public']) => ({
    id,
    date,
    site,
    section,
    access,
    title: 'Sea levels ' + id,
    source: 'Research desk',
    body: 'Sea levels',
    aliases: [],
    type: 'article',
  });
  const docs = [
    page('early', '2050-01-01'),
    { ...page('late', '2054년 6월 9일', 'WMO', 'Observations / Coastal'), type: 'forum-post' },
    page('old', '2049-12-31'),
    page('future', '2055-01-01'),
    page('wrong-site', '2053', 'NOAA'),
    page('wrong-section', '2053', 'WMO', 'Observations extra'),
    page('unknown-date', 'Last spring'),
    page('private', '2054년 12월', 'WMO', 'Observations', ['role:staff']),
  ];
  for (const q of [
    'Sea levels site:wmo section:Observations year:2050..2054',
    'site:WMO year:2050..2054 section:observations',
  ]) {
    const out = await hybrid(docs, visitor, q, { lexicalOnly: true });
    assert.deepEqual(new Set(out.results.map((x) => x.id)), new Set(['early', 'late']));
    if (out.mode === 'browse') {
      assert.deepEqual(
        out.results.map((x) => x.id),
        ['late', 'early'],
      );
    }
  }
  assert.deepEqual(
    parseSearch('site:"Ocean News" section:"Field \\"Reports\\"" year:2050..').filters,
    { site: 'Ocean News', section: 'Field "Reports"', year: { from: 2050, to: null } },
  );
  assert.throws(() => parseSearch('site:WMO year:2054..2050'), { code: 'BAD_QUERY' });
  assert.throws(() => parseSearch('site:WMO site:NOAA'), { code: 'BAD_QUERY' });
});

test('listings produce stable titles, open materializes just one page, and emptiness is qualified', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wu-world-browse-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  let listings = 0,
    opens = 0;
  const runner = {
    async master({ cwd }) {
      const { request } = JSON.parse(
        await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8'),
      );
      const page = (n, body = '') => {
        const id = 'gauge-' + n;
        const site = 'Ocean News';
        return fs.writeFile(
          path.join(cwd, 'content', id + '.md'),
          '---\n' +
            JSON.stringify({
              id,
              title: 'Gauge report ' + n,
              source: 'Observations Desk',
              site,
              section: 'Gauges',
              date: '2054-01-' + String(n).padStart(2, '0'),
              type: 'article',
              access: ['public'],
              status: body ? 'published' : 'stub',
            }) +
            '\n---\n' +
            body,
        );
      };
      const outcome = { status: 'done', text: '', refs: [] };
      if (request.tool === 'open') {
        opens++;
        await page(
          Number(request.id.split('-')[1]),
          'The gauge measured 155 mm above the 1993 baseline.',
        );
      } else {
        for (const entry of request.searches) {
          assert.equal(entry.discover, 'listing');
          listings++;
          if (entry.scope?.site === 'Ocean News') {
            assert.equal(entry.scope.section, 'Gauges');
            await Promise.all(
              Array.from({ length: 11 }, async (_, i) => {
                const filename = path.join(cwd, 'content', 'gauge-' + (i + 1) + '.md');
                const existing = await fs.stat(filename).catch(() => null);
                if (!existing) {
                  await page(i + 1);
                }
              }),
            );
          } else if (entry.scope?.site === 'Paper Clock') {
            outcome.absent = [entry.id];
          }
        }
      }
      await writeJson(path.join(cwd, 'exchange/result.json'), outcome);
    },
  };
  const lib = new Library(root, runner, { lexicalOnly: true });
  const world = await lib.create({
    title: 'Coast',
    seed: 'Modern coastal observation sites publish daily gauges.',
  });
  const sid = await world.newSession('visitor');
  const contract = createToolContract(),
    call = (tool, args) => world.invoke('visitor', sid, tool, args);
  const search = (query, cursor) =>
    contract.invoke('search', { query, ...(cursor ? { cursor } : {}) }, call, sid);
  assert.equal((await search('*')).availability, 'unconfirmed');
  assert.equal(listings, 1);
  assert.equal((await search('site:"Missing Index"')).availability, 'unconfirmed');
  assert.equal((await search('site:"Paper Clock"')).availability, 'absent');
  const q = 'site:"Ocean News" section:Gauges year:2054';
  const scope = { site: 'Ocean News', section: 'Gauges', fromYear: 2054, toYear: 2054 };
  const first = await contract.invoke('search', { scope }, call, sid);
  assert.equal(first.availability, 'available');
  assert.equal(first.results.length, 8);
  assert.deepEqual(first.results[0], { title: 'Gauge report 11', url: 'world://records/gauge-11' });
  assert.equal(opens, 0);
  await assert.rejects(search('site:"Other"', first.nextCursor), { code: 'STALE_SEARCH' });
  const second = await contract.invoke('search', { scope, cursor: first.nextCursor }, call, sid);
  assert.equal(second.results.length, 3);
  assert.equal(listings, 4);
  const selected = await contract.invoke('open', { id: first.results[0].url }, call, sid);
  assert.match(selected.body, /155 mm/);
  assert.deepEqual(selected.navigation, {
    siteQuery: 'site:"Ocean News"',
    sectionQuery: 'site:"Ocean News" section:"Gauges"',
    yearFilter: 'year:YYYY..YYYY',
  });
  const docs = await world.load((await world.meta()).head);
  assert.equal(docs.filter((d) => d.status === 'stub').length, 10);
  assert.equal(opens, 1);
  const again = await search(q);
  assert.deepEqual(again.results, first.results);
  assert.equal(listings, 5);
  assert.equal(opens, 1);
});

test(
  'nearby searches rank in parallel, share one master turn and receive separate results',
  { timeout: 5000 },
  async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wu-world-batch-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const turns = [];
    const runner = {
      async master({ cwd }) {
        const { request } = JSON.parse(
          await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8'),
        );
        turns.push(request.searches);
        const absent = request.searches
          .filter((q) => q.scope?.site === 'Empty Clock')
          .map((q) => q.id);
        const existing = request.searches.find((q) =>
          q.matches.some((row) => row.id === 'harbour-log'),
        );
        if (existing) {
          await fs.writeFile(
            path.join(cwd, 'content/supplement.md'),
            '---\n' +
              JSON.stringify({
                id: 'supplement',
                title: existing.query + ' supplement',
                source: 'Harbor office',
                date: '2054',
                type: 'report',
                access: ['public'],
              }) +
              '\n---\nA missing table with the requested dates.',
          );
        }
        await writeJson(path.join(cwd, 'exchange/result.json'), {
          status: 'done',
          text: '',
          refs: [],
          absent,
        });
      },
    };
    const world = await createHarbourWorld(
      new Library(root, runner, { lexicalOnly: true }),
      'Coast',
    );
    const sid = await world.newSession('visitor');
    const rank = world.search.bind(world);
    let concurrent = 0;
    let peak = 0;
    const rankedTogether = Promise.withResolvers();
    world.search = async (...args) => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      try {
        if (turns.length === 0) {
          if (concurrent === 2) {
            rankedTogether.resolve();
          }
          await rankedTogether.promise;
        }
        return await rank(...args);
      } finally {
        concurrent--;
      }
    };
    // An exact title must not bypass the master even when a relevant page exists.
    const exact = (await world.load((await world.meta()).head)).find(
      (x) => x.id === 'harbour-log',
    ).title;
    const search = (query) =>
      world.invoke('visitor', sid, 'search', { query }, { turn: 'same-turn' });
    const [match, missing] = await Promise.all([search(exact), search('site:"Empty Clock"')]);
    assert.equal(peak, 2);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].length, 2);
    assert.equal(turns[0].find((q) => q.query === exact).matches[0].id, 'harbour-log');
    assert.ok(match.results.some((row) => row.id === 'harbour-log'));
    assert.ok(match.results.some((row) => row.id === 'supplement'));
    assert.equal(missing.availability, 'absent');
    assert.equal(match.revision, missing.revision);
    assert.deepEqual(await search(exact), match);
    assert.deepEqual(await search('site:"Empty Clock"'), missing);
    assert.equal(turns.length, 3);
  },
);

test('different sessions keep separate master turns even under concurrent searches', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wu-separate-search-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const turns = [];
  const runner = {
    async master({ cwd }) {
      const { request } = JSON.parse(
        await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8'),
      );
      const chat = await fs.readFile(path.join(cwd, 'exchange/session-history.jsonl'), 'utf8');
      turns.push({ chat, queries: request.searches.map((x) => x.query) });
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: '',
        refs: [],
      });
    },
  };
  const world = await createHarbourWorld(new Library(root, runner, { lexicalOnly: true }), 'Coast');
  const a = await world.newSession('visitor'),
    b = await world.newSession('visitor');
  await world.invoke('visitor', a, 'open', { id: 'harbour-log' });
  await world.invoke('visitor', b, 'open', { id: 'witness' });
  await Promise.all([
    world.invoke('visitor', a, 'search', { query: 'glass' }),
    world.invoke('visitor', b, 'search', { query: 'moon' }),
  ]);
  assert.equal(turns.length, 2);
  const { chat } = turns.find((turn) => turn.queries.includes('glass'));
  assert.deepEqual(
    chat
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).input.id),
    ['harbour-log'],
  );
});
