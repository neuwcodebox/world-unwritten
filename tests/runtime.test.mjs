import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { Library } from '../src/core/world.mjs';
import { writeJson } from '../src/core/files.mjs';
import { fullText, hybrid } from '../src/core/search.mjs';
import { toolServer } from '../src/transport/mcp.mjs';
import { createRuntimeFixture, fixtureRecord } from './fixtures/harbour.mjs';

const searchDocument = (id, title, body, access = ['public']) => ({
  id,
  title,
  body,
  access,
  aliases: [],
  date: 'today',
  source: 'fixture',
  type: 'post',
  version: id,
  status: 'published',
});

test('hybrid search merges deterministic lexical and semantic candidates without embedding secret text', async () => {
  const seen = [];
  const embedder = {
    key: 'fixture',
    embed: async (text) => {
      seen.push(text);
      return text.includes('boat') || text.includes('blue glow') ? [1, 0] : [0, 1];
    },
  };
  const set = [
    searchDocument('b', 'boatyard', 'repairs'),
    searchDocument('a', 'boat', 'logs'),
    searchDocument('c', 'A strange sight', 'blue glow'),
    searchDocument('secret', 'Boat', 'classified', ['role:chief']),
  ];
  const identity = { id: 'guest', roles: [] };
  const a = await hybrid(set, identity, 'boat', { embedder, explain: true });
  const b = await hybrid([...set].reverse(), identity, 'boat', { embedder, explain: true });
  assert.deepEqual(a, b);
  assert.equal(a.results[0].id, 'a');
  assert.ok(a.results.some((x) => x.id === 'c'));
  assert.ok(!seen.some((x) => x.includes('classified')));
  assert.ok(fullText(set, 'boat').length);
});

test('identity is authoritative, credentials can be revoked, and operations survive reopening', async (t) => {
  const { root, harbour, sid } = await createRuntimeFixture(t);
  const vis = await harbour.invoke('visitor', sid, 'search', {
    query: '백야호',
    roles: ['archive'],
  });
  assert.ok(vis.results.length);
  assert.ok(!vis.results.some((x) => x.id === 'internal-note'));
  await assert.rejects(harbour.invoke('visitor', sid, 'open', { id: 'internal-note' }), {
    code: 'NOT_FOUND',
  });
  await harbour.access.addIdentity({
    identity: 'librarian',
    label: 'Librarian',
    roles: ['archive'],
  });
  const ls = await harbour.newSession('librarian');
  assert.equal(
    (await harbour.invoke('librarian', ls, 'open', { id: 'internal-note' })).id,
    'internal-note',
  );
  await assert.rejects(harbour.events(ls, 'visitor'), { code: 'NOT_FOUND' });
  const credential = await harbour.access.issue('librarian');
  assert.equal((await harbour.access.authenticate(credential.token)).id, 'librarian');
  await harbour.access.revoke('librarian', credential.credential);
  await assert.rejects(harbour.access.authenticate(credential.token), { code: 'FORBIDDEN' });
  const reopened = await new Library(root, null, { lexicalOnly: true }).get(
    (await harbour.meta()).id,
  );
  assert.equal((await reopened.events(sid, 'visitor')).length, 2);
  assert.equal(
    (await reopened.invoke('visitor', sid, 'open', { id: 'witness' })).version,
    (await harbour.invoke('visitor', sid, 'open', { id: 'witness' })).version,
  );
});

test('master reviews a repeated search; rejects protected-file and ACL mutations before publish', async (t) => {
  let runs = 0;
  const runner = {
    async master({ cwd }) {
      runs++;
      const { request } = JSON.parse(
        await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8'),
      );
      if (request.tool === 'search') {
        await fs.writeFile(
          path.join(cwd, 'content/new.md'),
          fixtureRecord('tide', 'Tide Almanac', 'Ferry schedule by moon.'),
        );
      } else {
        await fs.writeFile(path.join(cwd, 'seed.md'), 'Tampered seed');
      }

      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'Recorded.',
        refs: [],
      });
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner);
  const a = await harbour.invoke('visitor', sid, 'search', { query: 'Tide Almanac' });
  const b = await harbour.invoke('visitor', sid, 'search', { query: 'Tide Almanac' });
  assert.equal(a.results[0].id, 'tide');
  assert.deepEqual(a, b);
  assert.equal(runs, 2);
  await assert.rejects(
    harbour.invoke('visitor', sid, 'interact', { action: 'I update the archive.' }),
    {
      code: 'MASTER_CONTRACT',
    },
  );
  assert.equal((await harbour.meta()).head, a.revision);
  assert.equal(
    (await harbour.invoke('visitor', sid, 'open', { id: 'tide' })).title,
    'Tide Almanac',
  );
});

test('actors receive separate context, master only publishes returned authorized references', async (t) => {
  const calls = [];
  const runner = {
    async master({ cwd }) {
      const file = path.join(cwd, 'exchange/result.json');
      const previous = await fs
        .readFile(path.join(cwd, 'exchange/actor-results.json'), 'utf8')
        .catch(() => null);
      if (!previous) {
        await writeJson(file, {
          status: 'actors',
          calls: [{ actor: 'sandglass', stimulus: 'A message reaches your inbox.' }],
        });
        return;
      }
      await writeJson(file, {
        status: 'done',
        text: 'A reply arrives.',
        refs: ['witness', 'internal-note'],
      });
    },
    async actor(o) {
      calls.push(o);
      return 'I saw a light, nothing more.';
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner);
  const r = await harbour.invoke('visitor', sid, 'interact', {
    action: 'I ask Sandglass about the light.',
  });
  assert.deepEqual(
    r.documents.map((x) => x.id),
    ['witness'],
  );
  assert.equal(calls.length, 1);
  assert.ok(calls[0].key.endsWith(':sandglass'));
  assert.doesNotMatch(calls[0].prompt, /carbon copy|Archive note|seed.md/);
  assert.equal((await fs.readdir(calls[0].cwd)).sort().join(','), 'AGENTS.md,perspective.md');
});

test('semantic candidates are reviewed independently on each new search', async (t) => {
  for (const publish of [true, false]) {
    await t.test(
      publish ? 'publish a related record' : 'leave existing records unchanged',
      async (t) => {
        let runs = 0;
        const query = 'Glass inspection register';
        const runner = {
          async master({ cwd }) {
            runs++;
            if (publish) {
              await fs.writeFile(
                path.join(cwd, 'content/glass.md'),
                fixtureRecord('glass-inspection', query, 'A public inspection account.'),
              );
            }
            await writeJson(path.join(cwd, 'exchange/result.json'), {
              status: 'done',
              text: '',
              refs: [],
            });
          },
        };
        const { harbour, sid } = await createRuntimeFixture(t, runner, {
          lexicalOnly: false,
          embedder: { key: 'match', embed: async () => [1, 0] },
        });
        const before = await harbour.meta();
        const candidates = await harbour.search(
          await harbour.load(before.head),
          { id: 'visitor', roles: [] },
          query,
        );
        assert.ok(candidates.results.length);
        assert.ok(!candidates.results.some((d) => d.id === 'internal-note'));
        const first = await harbour.invoke('visitor', sid, 'search', { query });
        assert.equal(runs, 1);
        assert.deepEqual(await harbour.invoke('visitor', sid, 'search', { query }), first);
        assert.equal(runs, 2);
        if (publish) {
          assert.ok(first.results.some((d) => d.id === 'glass-inspection'));
          assert.notEqual(first.revision, before.head);
          const opened = await harbour.invoke('visitor', sid, 'open', { id: 'glass-inspection' });
          assert.equal(
            opened.version,
            (await harbour.invoke('visitor', sid, 'open', { id: 'glass-inspection' })).version,
          );
        } else {
          assert.equal(first.revision, before.head);
        }
      },
    );
  }
});

test('private replies use registered player identities, never actor IDs as an ACL', async (t) => {
  let invalid = true;
  const runner = {
    async master({ cwd }) {
      const request = JSON.parse(
        await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8'),
      );
      assert.deepEqual(request.identities.map((x) => x.id).sort(), ['outsider', 'visitor']);
      assert.ok(request.identities.every((x) => !Object.hasOwn(x, 'credentials')));
      assert.ok(!request.identities.some((x) => x.id === 'sandglass'));
      await fs.writeFile(
        path.join(cwd, 'content/reply.md'),
        fixtureRecord('private-reply', 'Private reply', 'An observed answer.', [
          'identity:' + (invalid ? 'sandglass' : request.identity.id),
        ]),
      );
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'A private reply arrives.',
        refs: ['private-reply'],
      });
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner);
  await harbour.access.addIdentity({ identity: 'outsider', label: 'Another visitor' });
  await harbour.access.issue('visitor');
  const before = (await harbour.meta()).head;
  await assert.rejects(
    harbour.invoke('visitor', sid, 'interact', { action: 'I ask Sandglass about the light.' }),
    { code: 'MASTER_CONTRACT' },
  );
  assert.equal((await harbour.meta()).head, before);
  invalid = false;
  const result = await harbour.invoke('visitor', sid, 'interact', {
    action: 'I ask Sandglass about the light.',
  });
  assert.deepEqual(
    result.documents.map((d) => d.id),
    ['private-reply'],
  );
  assert.equal(
    (await harbour.invoke('visitor', sid, 'open', { id: 'private-reply' })).body,
    'An observed answer.',
  );
  const other = await harbour.newSession('outsider');
  await assert.rejects(harbour.invoke('outsider', other, 'open', { id: 'private-reply' }), {
    code: 'NOT_FOUND',
  });
});

test('actor conversations can have more than four actors and five rounds; repeat without progress stops', async (t) => {
  let long = true,
    round = 0,
    reactions = 0;
  const runner = {
    async master({ cwd }) {
      const f = path.join(cwd, 'exchange', 'result.json');
      round++;
      if (long && round === 8) {
        return writeJson(f, { status: 'done', text: 'All replies.', refs: [] });
      }
      if (long && round === 1) {
        for (let i = 0; i < 5; i++) {
          const dir = path.join(cwd, 'actors', 'traveller-' + i);
          await fs.mkdir(dir);
          await fs.writeFile(path.join(dir, 'index.md'), 'A traveller.');
        }
      }
      const calls =
        long && round === 1
          ? Array.from({ length: 5 }, (_, i) => ({
              actor: 'traveller-' + i,
              stimulus: 'First question.',
            }))
          : [{ actor: 'sandglass', stimulus: long ? 'Follow up ' + round : 'Repeated request' }];
      await writeJson(f, { status: 'actors', calls });
    },
    async actor() {
      reactions++;
      return 'Reply.';
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner);
  assert.equal(
    (await harbour.invoke('visitor', sid, 'interact', { action: 'Ask around.' })).text,
    'All replies.',
  );
  assert.equal(round, 8);
  assert.equal(reactions, 11);
  long = false;
  round = 0;
  reactions = 0;
  const before = (await harbour.meta()).head;
  await assert.rejects(harbour.invoke('visitor', sid, 'interact', { action: 'Ask once.' }), {
    code: 'MASTER_STALLED',
  });
  assert.equal(reactions, 1);
  assert.equal((await harbour.meta()).head, before);
});

test('failed draft keeps the last committed actor session checkpoint', async (t) => {
  let finish = 'done',
    sessions = 0;
  const seen = [];
  const runner = {
    async master({ cwd }) {
      const last = await fs
        .readFile(path.join(cwd, 'exchange/actor-results.json'), 'utf8')
        .catch(() => null);
      await writeJson(
        path.join(cwd, 'exchange/result.json'),
        last
          ? { status: finish, text: 'Reply', refs: [] }
          : { status: 'actors', calls: [{ actor: 'sandglass', stimulus: 'What did you see?' }] },
      );
    },
    async actor({ transaction }) {
      seen.push(transaction.base?.threadId ?? null);
      transaction.thread = { threadId: 'test-' + ++sessions };
      return 'A light.';
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner);
  await harbour.invoke('visitor', sid, 'interact', { action: 'Ask once.' });
  finish = 'blocked';
  await harbour.invoke('visitor', sid, 'interact', { action: 'Try again.' });
  finish = 'done';
  await harbour.invoke('visitor', sid, 'interact', { action: 'Follow up.' });
  assert.deepEqual(seen, [null, 'test-1', 'test-1']);
  assert.equal((await harbour.meta()).actorThreads.sandglass.threadId, 'test-3');
});

test('published reads, settings and permission changes do not wait for a running draft', async (t) => {
  let entering, release;
  const began = new Promise((r) => (entering = r)),
    gate = new Promise((r) => (release = r));
  const runner = {
    async master({ cwd }) {
      entering();
      await gate;
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'Reply',
        refs: [],
      });
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner);
  const busy = harbour.invoke('visitor', sid, 'interact', { action: 'Ask around.' });
  try {
    await began;
    assert.equal(
      (await harbour.invoke('visitor', sid, 'open', { id: 'harbour-log' })).id,
      'harbour-log',
    );
    await harbour.setAgents({ master: { model: 'new-model' }, player: {} });
    await harbour.access.setIdentityRoles('visitor', ['archive']);
  } finally {
    release();
  }
  await assert.rejects(busy, { code: 'ACCESS_CHANGED' });
  assert.equal((await harbour.meta()).agents.master.model, 'new-model');
});

test('semantic errors are explicit, and requested text-only mode and cancellation still work', async () => {
  const all = Array.from({ length: 12 }, (_, i) =>
    searchDocument('d-' + i, 'Port Record ' + i, 'Harbour register'),
  );
  const who = { id: 'visitor', roles: [] };
  const embedder = {
    key: 'offline',
    embed: async () => {
      throw Error('offline');
    },
  };
  await assert.rejects(hybrid(all, who, 'Harbour register', { embedder }), {
    code: 'EMBEDDINGS_UNAVAILABLE',
  });
  const first = await hybrid(all, who, 'Harbour register', { embedder, lexicalOnly: true });
  assert.equal(first.mode, 'text-only');
  assert.equal(first.nextOffset, 8);
  const second = await hybrid(all, who, 'Harbour register', {
    embedder,
    lexicalOnly: true,
    offset: first.nextOffset,
  });
  assert.equal(new Set([...first.results, ...second.results].map((d) => d.id)).size, 12);
  const control = new AbortController(),
    reason = new Error('Cancelled');
  const work = hybrid(all, who, 'Harbour register', {
    embedder: { key: 'wait', embed: () => new Promise(() => {}) },
    signal: control.signal,
  });
  control.abort(reason);
  await assert.rejects(work, (e) => e === reason);
});

test('older Codex chat entries are available instead of being silently clipped', async (t) => {
  const rows = Array.from({ length: 105 }, (_, n) => ({
    role: 'user',
    text: 'Line ' + n,
    at: new Date(n).toISOString(),
  }));
  const { harbour, sid } = await createRuntimeFixture(t, { playerHistory: async () => rows });
  const newest = await harbour.eventPage(sid, 'visitor', 'chat');
  assert.equal(newest.rows.length, 100);
  assert.equal(newest.before, 5);
  const oldest = await harbour.eventPage(sid, 'visitor', 'chat', newest.before);
  assert.equal(oldest.rows[0].text, 'Line 0');
  assert.equal(oldest.before, null);
});

test('active MCP calls keep the client alive past its idle deadline', async () => {
  const [left, right] = InMemoryTransport.createLinkedPair();
  const server = toolServer(
    async () => {
      await new Promise((r) => setTimeout(r, 270));
      return { status: 'done', text: 'Done.', records: [] };
    },
    { progressIntervalMs: 20 },
  );
  const client = new Client({ name: 'slow-progress', version: '1.0.0' });
  try {
    await server.connect(left);
    await client.connect(right);
    let updates = 0;
    const result = await client.callTool(
      { name: 'interact', arguments: { action: 'Ask around.' } },
      undefined,
      {
        timeout: 160,
        resetTimeoutOnProgress: true,
        onprogress: () => updates++,
      },
    );
    assert.equal(result.structuredContent.status, 'done');
    assert.ok(updates >= 3);
  } finally {
    await client.close();
    await server.close();
  }
});

test('semantic failure after expansion does not publish or quietly use another search mode', async (t) => {
  const query = 'Unlisted glass tax tariff';
  const embedder = {
    key: 'explode-after-publish',
    embed: async (text) => {
      if (text.includes('NEWly staged tariff example')) {
        throw new Error('engine failed');
      }
      return [1, 0];
    },
  };
  let runs = 0;
  const runner = {
    async master({ cwd }) {
      runs++;
      await fs.writeFile(
        path.join(cwd, 'content/tariff.md'),
        fixtureRecord('tariff-record', query, 'NEWly staged tariff example'),
      );
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: '',
        refs: [],
      });
    },
  };
  const { harbour, sid } = await createRuntimeFixture(t, runner, { lexicalOnly: false, embedder });
  const before = (await harbour.meta()).head;
  await assert.rejects(harbour.invoke('visitor', sid, 'search', { query }), {
    code: 'EMBEDDINGS_UNAVAILABLE',
  });
  assert.equal(runs, 1);
  assert.equal((await harbour.meta()).head, before);
  await assert.rejects(harbour.invoke('visitor', sid, 'open', { id: 'tariff-record' }), {
    code: 'NOT_FOUND',
  });
});

test('session lists keep the first compact title and do not mix explorer identities', async (t) => {
  const { harbour, sid } = await createRuntimeFixture(t);
  await harbour.access.addIdentity({ identity: 'archivist', label: 'Archivist', roles: [] });
  const other = await harbour.newSession('archivist');
  await assert.rejects(harbour.titleSession(sid, 'archivist', 'Wrong explorer'), {
    code: 'NOT_FOUND',
  });
  await harbour.titleSession(sid, 'visitor', '  첫 질문 \n' + '🌊'.repeat(100));
  await harbour.titleSession(sid, 'visitor', 'A later question');
  const [named] = await harbour.sessions('visitor');
  assert.equal(named.id, sid);
  assert.ok(named.title.startsWith('첫 질문 🌊') && named.title.endsWith('…'));
  assert.equal(Array.from(named.title).length, 72);
  const [unstarted] = await harbour.sessions('archivist');
  assert.equal(unstarted.id, other);
  assert.equal(unstarted.title, undefined);
});

test('opening an existing world concurrently shares one publication and access coordinator', async (t) => {
  const { library, harbour } = await createRuntimeFixture(t);
  const { id } = await harbour.meta();
  const next = new Library(library.root, null, { lexicalOnly: true });
  const opened = await Promise.all(Array.from({ length: 20 }, () => next.get(id)));
  assert.ok(opened.every((x) => x === opened[0]));
});
