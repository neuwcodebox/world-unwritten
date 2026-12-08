import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { append, digest, Fault, writeJson } from '../src/core/files.mjs';
import { Library } from '../src/core/world.mjs';
import { launchHttp } from '../src/transport/http.mjs';
import { jobReceipts, jobStatus, report } from '../src/transport/jobs.mjs';
import { createRuntimeFixture, fixtureRecord } from './fixtures/harbour.mjs';
import { requestOwner, requestOwnerJson, waitForJob } from './fixtures/http.mjs';

test('each example opens with its own starting point and unwritten records', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'world-unwritten-example-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const library = new Library(root, null, { lexicalOnly: true });
  const app = await launchHttp({ library });
  t.after(() => app.close());
  const starters = new Map([
    ['second-korean-war', /Korean Peninsula before dawn.*morning of the first day of the war/s],
    ['gpt-8-launch', /first hour after release/],
    ['first-contact', /unidentified craft has appeared off the coast/],
    ['lunar-blackout', /first reports of the outage appear on Earth/],
    ['parallel-seoul', /passengers begin posting footage from the platform/],
  ]);
  const examples = await requestOwnerJson(app, '/api/examples');
  assert.deepEqual(
    examples.map(({ id }) => id),
    [...starters.keys()],
  );
  const invalid = await requestOwner(app, '/api/worlds', { example: 'missing-example' });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await requestOwnerJson(app, '/api/worlds'), []);

  for (const example of examples) {
    const cover = await fetch(`${app.origin}/examples/${example.id}.webp`);
    assert.equal(cover.status, 200);
    assert.equal(cover.headers.get('content-type'), 'image/webp');
    await cover.arrayBuffer();
    const response = await requestOwner(app, '/api/worlds', { example: example.id });
    assert.equal(response.status, 201);
    const { id, title, head, template } = await response.json();
    assert.equal(title, example.title);
    assert.equal(template, example.id);
    const definition = await requestOwnerJson(app, '/api/worlds/' + id + '/definition');
    assert.match(definition.seed, starters.get(example.id));
    const world = await library.get(id);
    assert.deepEqual(await world.load(head), []);
    assert.deepEqual(await world.access.roles(), []);
  }

  const previousDefault = await requestOwnerJson(app, '/api/worlds', { example: true });
  assert.equal(previousDefault.template, 'second-korean-war');
  assert.equal(previousDefault.title, 'Second Korean War');
});

test('the owner can delete an idle world with its sessions and connections', async (t) => {
  const searching = Promise.withResolvers();
  const finishSearch = Promise.withResolvers();
  const runner = {
    async master() {
      searching.resolve();
      await finishSearch.promise;
      throw new Fault('RUNNER_STOPPED', 'The test search was stopped.', 502);
    },
    async player({ onTool }) {
      await onTool('interact', { action: 'Ask about the ferry.' });
      return 'Done';
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const { id } = await harbour.meta();
  const other = await library.create({ title: 'Other world', seed: 'A busy port.' });
  const otherMeta = await other.meta();
  const { token } = await harbour.access.issue('visitor');
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp/' + id, app.origin), {
      requestInit: { headers: { authorization: 'Bearer ' + token } },
    }),
  );
  const identity = 'visitor';
  const route = '/api/worlds/' + id;
  const remove = (headers) => fetch(app.origin + route, { method: 'DELETE', headers });
  const owner = { 'x-world-owner': app.owner };
  assert.equal((await remove({ authorization: 'Bearer ' + token })).status, 403);
  assert.equal((await remove({ ...owner, origin: 'http://elsewhere.invalid' })).status, 403);
  await requestOwnerJson(app, '/api/selection', { world: id, identity, sid });
  const { job } = await requestOwnerJson(app, route + '/invoke', {
    identity,
    sid,
    tool: 'chat',
    input: 'Ask about the ferry.',
  });
  const jobRoute = '/api/jobs/' + job;
  const status = () => requestOwnerJson(app, jobRoute);
  await waitForJob(status, (value) => value.phase === 'approval');
  const busy = await remove(owner);
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error, 'WORLD_BUSY');
  assert.equal((await requestOwnerJson(app, route)).id, id);

  await requestOwnerJson(app, jobRoute + '/cancel', {});
  assert.equal((await waitForJob(status)).phase, 'cancelled');

  const search = client.callTool({ name: 'search', arguments: { query: 'ferry' } });
  try {
    await Promise.race([searching.promise, search.then(() => assert.fail('Search already ended.'))]);
    assert.equal((await remove(owner)).status, 409);
  } finally {
    finishSearch.resolve();
  }
  assert.equal((await search).isError, true);

  const deleted = await waitForJob(() => remove(owner), (response) => response.status !== 409);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { cleaned: true });
  assert.deepEqual((await fs.readdir(library.root)).sort(), ['.last-selection.json', otherMeta.id]);
  assert.equal(await requestOwnerJson(app, '/api/selection'), null);
  assert.deepEqual((await requestOwnerJson(app, '/api/worlds')).map((world) => world.id), [otherMeta.id]);
  assert.equal((await requestOwner(app, route)).status, 404);
  assert.equal((await requestOwner(app, jobRoute)).status, 404);
  assert.equal((await remove(owner)).status, 404);
  await assert.rejects(client.listTools(), { code: 404 });
});

test('loopback interface, human-controlled assistant actions, and a real MCP client', async (t) => {
  const message = 'Could you ask about the light?\nCheck the harbour log first.';
  const runner = {
    inspect: async () => ({ ready: true, mode: 'chatgpt' }),
    async player({ prompt, onTool }) {
      assert.equal(prompt, message);
      assert.equal((await onTool('open', { id: 'harbour-log' })).id, 'harbour-log');
      await assert.rejects(onTool('open', { id: 'internal-note' }), { code: 'NOT_FOUND' });
      const r = await onTool('interact', { action: 'I send a question to Sandglass.' });
      assert.equal(r.status, 'declined');
      assert.match(r.text, /user declined this action.*not carried out/);
      return 'Outcome: ' + r.status;
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const meta = await harbour.meta();
  const key = await harbour.access.issue('visitor');
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  assert.equal((await fetch(app.origin + '/api/worlds')).status, 403);
  assert.equal(
    (
      await fetch(app.origin + '/api/worlds', {
        headers: { origin: 'http://malicious.invalid', 'x-world-owner': app.owner },
      })
    ).status,
    403,
  );
  assert.match(await (await fetch(app.origin)).text(), /World Unwritten/);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp/' + meta.id, app.origin), {
      requestInit: { headers: { authorization: 'Bearer ' + key.token } },
    }),
  );
  assert.deepEqual(
    (await client.listTools()).tools.map((x) => x.name),
    ['search', 'open', 'interact'],
  );
  const a = await client.callTool({ name: 'open', arguments: { id: 'harbour-log' } });
  assert.equal(a.structuredContent.id, 'harbour-log');
  const hidden = await client.callTool({ name: 'open', arguments: { id: 'internal-note' } });
  assert.equal(hidden.isError, true);
  await client.close();
  const { job } = await requestOwnerJson(app, '/api/worlds/' + meta.id + '/invoke', {
    sid,
    identity: 'visitor',
    tool: 'chat',
    input: message,
  });
  const jobRoute = '/api/jobs/' + job;
  const status = () => requestOwnerJson(app, jobRoute);
  const pending = await waitForJob(status, (job) => job.phase === 'approval');
  assert.match(pending.pending, /Sandglass/);

  await requestOwnerJson(app, jobRoute + '/approve', { allowed: false });
  const finished = await waitForJob(status);
  assert.equal(finished.result.text, 'Outcome: declined');
});

test('local stdio bridge works with a standard MCP client', async (t) => {
  const { library, harbour } = await createRuntimeFixture(t);
  const app = await launchHttp({ library });
  t.after(() => app.close());
  const { id } = await harbour.meta();
  const { token } = await harbour.access.issue('visitor');
  const client = new Client({ name: 'stdio-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL('../src/cli.mjs', import.meta.url)),
      'mcp',
      '--url',
      app.origin + '/mcp/' + id,
    ],
    env: { WU_PLAYER_TOKEN: token },
  });
  try {
    await client.connect(transport);
    assert.deepEqual(
      (await client.listTools()).tools.map((x) => x.name),
      ['search', 'open', 'interact'],
    );
    const result = await client.callTool({ name: 'open', arguments: { id: 'harbour-log' } });
    assert.equal(result.structuredContent.id, 'harbour-log');
  } finally {
    await client.close();
  }
});

test('relaunch on a different port restores the selected world, non-default identity, and older session', async (t) => {
  const { library, harbour } = await createRuntimeFixture(t);
  const { id: world } = await harbour.meta();
  await harbour.access.addIdentity({
    identity: 'librarian',
    label: 'Librarian',
    roles: ['archive'],
  });
  const sid = await harbour.newSession('librarian');
  await harbour.newSession('librarian');
  await append(harbour.file(`sessions/${sid}/chat.jsonl`), {
    at: new Date().toISOString(),
    role: 'user',
    text: 'Continue my archive investigation.',
  });
  const first = await launchHttp({ library });
  const selection = { world, identity: 'librarian', sid };
  let second;
  try {
    assert.deepEqual(await requestOwnerJson(first, '/api/selection', selection), selection);
    assert.equal(
      (await requestOwner(first, '/api/selection', { ...selection, identity: 'visitor' })).status,
      404,
    );
    const fresh = new Library(library.root, null, { lexicalOnly: true });
    second = await launchHttp({ library: fresh });
    assert.notEqual(first.origin, second.origin);
    await first.close();
    assert.equal(
      (await requestOwner(second, '/api/selection', undefined, first.owner)).status,
      403,
    );
    assert.deepEqual(await requestOwnerJson(second, '/api/selection'), selection);
    const resumed = await requestOwnerJson(second, '/api/worlds/' + world + '/history', {
      identity: selection.identity,
      sid,
    });
    assert.equal(resumed.chat[0].text, 'Continue my archive investigation.');
  } finally {
    if (first.server.listening) {
      await first.close();
    }
    await second?.close();
  }
});

test('the owner HTTP interface uses a tool’s owning turn cancellation signal', async (t) => {
  const runner = {
    async player({ onTool }) {
      const owningTurn = new AbortController();
      owningTurn.abort(new Error('Owning turn ended'));
      await onTool('search', { query: '백야호' }, owningTurn.signal);
      return 'Completed';
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner),
    meta = await harbour.meta();
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  const { job } = await requestOwnerJson(app, '/api/worlds/' + meta.id + '/invoke', {
    identity: 'visitor',
    sid,
    tool: 'chat',
    input: 'Search the records',
  });
  const result = await waitForJob(() => requestOwnerJson(app, '/api/jobs/' + job));
  assert.equal(result.phase, 'error');
  assert.deepEqual(await harbour.events(sid, 'visitor'), []);
  assert.equal((await harbour.meta()).head, meta.head);
});

test('role settings migrate legacy worlds and reach the right AI independently', async (t) => {
  const calls = [];
  const runner = {
    async player(o) {
      calls.push(['player', o.model, o.effort]);
      return 'ready';
    },
    async master(o) {
      calls.push(['master', o.model, o.effort]);
      const f = path.join(o.cwd, 'exchange', 'actor-results.json');
      const stage = await fs.readFile(f, 'utf8').catch(() => null);
      await writeJson(
        path.join(o.cwd, 'exchange/result.json'),
        stage
          ? { status: 'done', text: 'Answer.', refs: [] }
          : { status: 'actors', calls: [{ actor: 'sandglass', stimulus: 'Answer please.' }] },
      );
    },
    async actor(o) {
      calls.push(['actor', o.model, o.effort]);
      return 'Answer.';
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const meta = await harbour.meta();
  await harbour.setModel('legacy-model');
  assert.deepEqual((await harbour.meta()).agents, {
    master: { model: 'legacy-model', effort: null },
    player: { model: 'legacy-model', effort: null },
  });
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  const world = '/api/worlds/' + meta.id;
  assert.equal(
    (await requestOwner(app, world + '/agents', { master: {}, player: { effort: 'bad value' } }))
      .status,
    400,
  );
  const roles = {
    master: { model: 'master-model', effort: 'high' },
    player: { model: 'player-model', effort: 'low' },
  };
  assert.deepEqual((await requestOwnerJson(app, world + '/agents', roles)).agents, roles);
  assert.deepEqual((await requestOwnerJson(app, world)).agents, roles);
  const { job } = await requestOwnerJson(app, world + '/invoke', {
    sid,
    identity: 'visitor',
    tool: 'chat',
    input: 'Hello',
  });
  const result = await waitForJob(() => requestOwnerJson(app, '/api/jobs/' + job));
  assert.equal(result.phase, 'complete');
  await harbour.invoke('visitor', sid, 'interact', { action: 'Ask Sandglass.' });
  assert.deepEqual(calls, [
    ['player', 'player-model', 'low'],
    ['master', 'master-model', 'high'],
    ['actor', 'master-model', 'high'],
    ['master', 'master-model', 'high'],
  ]);
  await requestOwnerJson(app, world + '/agents', { master: {}, player: {} });
  assert.deepEqual(
    (await new Library(library.root, runner).get(meta.id).then((x) => x.meta())).agents,
    { master: { model: null, effort: null }, player: { model: null, effort: null } },
  );
});

test('job status retains distinct observable activity even when a poll misses a step', () => {
  const job = { finished: null, startedAt: Date.now(), request: 'Find the ferry' };
  report(job, 'working', { step: 'search', subject: '  ferry\n   route  ' });
  report(job, 'working', { step: 'search', subject: 'ferry route' });
  report(job, 'working', { step: 'open', subject: 'Harbour Log', body: 'private' });
  report(job, 'working', { step: 'review', role: 'master', command: 'private' });
  report(job, 'writing', { role: 'player' });
  const status = jobStatus(job);
  assert.equal(status.request, 'Find the ferry');
  assert.equal(status.phase, 'writing');
  assert.deepEqual(
    status.activity.map((row) => [row.step, row.subject]),
    [
      ['search', 'ferry route'],
      ['open', 'Harbour Log'],
      ['review', null],
    ],
  );
  assert.equal(JSON.stringify(status).includes('private'), false);
});

test('live job reports observed stages, and a stopped engine is not a slow or user-cancelled turn', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runner = {
    async player({ announce }) {
      announce({ phase: 'retrying', role: 'player' });
      entered.resolve();
      await release.promise;
      throw new Fault('RUNNER_EXIT', 'Codex App Server exited before finishing.', 503);
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const { id } = await harbour.meta();
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  const { job } = await requestOwnerJson(app, '/api/worlds/' + id + '/invoke', {
    sid,
    identity: 'visitor',
    tool: 'chat',
    input: 'Search records.',
  });
  const status = () => requestOwnerJson(app, '/api/jobs/' + job);
  try {
    await entered.promise;
    const first = await status();
    assert.equal(first.phase, 'retrying');

    const later = await waitForJob(status, (job) => job.activityAgeMs > first.activityAgeMs);
    assert.equal(later.phase, 'retrying');
    assert.equal(later.role, 'player');
    assert.equal(later.result, null);
  } finally {
    release.resolve();
  }

  const final = await waitForJob(status);
  assert.equal(final.phase, 'stopped');
  assert.equal(final.result.error, 'RUNNER_EXIT');
});

test(
  'active chat exposes readable citations without publishing chat history or private citations',
  { timeout: 5000 },
  async (t) => {
    const firstDelta = Promise.withResolvers();
    const sendSecondDelta = Promise.withResolvers();
    const secondDelta = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const runner = {
      async player({ onAnswer }) {
        onAnswer('First [public](world://records/witness). [restricted](world://records/inte');
        firstDelta.resolve();
        await sendSecondDelta.promise;
        onAnswer('rnal-note). Second.');
        secondDelta.resolve();
        await finish.promise;
        return 'Finished.';
      },
    };
    const { library, harbour, sid } = await createRuntimeFixture(t, runner);
    const { id } = await harbour.meta();
    const app = await launchHttp({ library, runner });
    t.after(() => app.close());
    const route = '/api/worlds/' + id;
    const { job } = await requestOwnerJson(app, route + '/invoke', {
      sid,
      identity: 'visitor',
      tool: 'chat',
      input: 'What happened?',
    });
    const lookup = () =>
      requestOwnerJson(app, route + '/job?sid=' + sid + '&identity=visitor&id=' + job);
    try {
      await firstDelta.promise;
      const partial = await lookup();
      assert.equal(partial.finished, false);
      assert.equal(partial.result, null);
      assert.equal(partial.answer, 'First [A light out beyond the pier](world://records/witness). ');
      const read = (id, session = sid) =>
        requestOwner(app, route + '/record', { sid: session, identity: 'visitor', id });
      const opened = await read('world://records/witness');
      assert.equal(opened.status, 200);
      assert.match((await opened.json()).body, /low, moving light past the north pier/);
      assert.equal((await read('world://records/internal-note')).status, 404);
      assert.equal((await read('world://records/witness', 'missing-session')).status, 404);
      const active = await requestOwnerJson(app, route + '/job?sid=' + sid + '&identity=visitor');
      assert.equal(active.id, job);
      assert.equal(active.finished, false);
      assert.deepEqual(
        (await requestOwnerJson(app, route + '/history', { sid, identity: 'visitor' })).chat,
        [],
      );
      sendSecondDelta.resolve();
      await secondDelta.promise;
      const longer = await lookup();
      assert.equal(longer.answer, partial.answer + '…. Second.');
      assert.equal(longer.finished, false);
    } finally {
      sendSecondDelta.resolve();
      finish.resolve();
    }
    const completed = await waitForJob(lookup);
    assert.equal(completed.answer, undefined);
    assert.equal(completed.result.text, 'Finished.');
  },
);

test('a new view recovers pending approval and consistent outcome without replaying the action', async (t) => {
  let executions = 0;
  const chat = [];
  const runner = {
    async player({ onTool, signal, onTurn }) {
      onTurn('native-turn');
      chat.push({
        role: 'user',
        text: 'Ask after the ferry.',
        turn: 'native-turn',
        at: new Date().toISOString(),
      });
      const action = await onTool(
        'interact',
        { action: 'I ask after the ferry.' },
        signal,
        'native-turn',
      );
      const text = action.status === 'declined' ? 'No action taken.' : 'A reply arrived.';
      chat.push({ role: 'assistant', text, turn: 'native-turn', at: new Date().toISOString() });
      return text;
    },
    playerHistory: async () => chat,
    async master({ cwd }) {
      executions++;
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'A reply arrived.',
        refs: [],
      });
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const { id: world } = await harbour.meta();
  await harbour.access.addIdentity({ identity: 'other', label: 'Other' });
  let app = await launchHttp({ library, runner });
  async function api(route, body, owner = app.owner) {
    const response = await requestOwner(app, route, body, owner);
    return [response.status, await response.json()];
  }

  const endpoint = '/api/worlds/' + world;
  const requestId = 'job-reload-test';
  const body = { sid, identity: 'visitor', tool: 'chat', input: 'Ask after the ferry.', requestId };
  try {
    const [status, { job }] = await api(endpoint + '/invoke', body);
    assert.equal(status, 202);
    assert.equal(job, requestId);
    assert.deepEqual(await api(endpoint + '/invoke', body), [202, { job }]);
    assert.equal((await api(endpoint + '/invoke', { ...body, input: 'Different action' }))[0], 409);
    const lookup = endpoint + '/job?sid=' + sid + '&identity=visitor';
    const statusOfJob = () => requestOwnerJson(app, lookup);
    const ready = await waitForJob(statusOfJob, (job) => job.phase === 'approval');
    assert.equal(ready.id, job);
    assert.equal(ready.pending, 'I ask after the ferry.');
    assert.equal((await api(lookup, undefined, 'unrelated key'))[0], 403);
    assert.equal((await api(endpoint + '/job?sid=' + sid + '&identity=other'))[0], 404);
    assert.equal((await api('/api/jobs/' + job + '/approve', { allowed: true }))[0], 200);
    assert.equal((await api('/api/jobs/' + job + '/approve', { allowed: true }))[0], 409);
    const done = await waitForJob(statusOfJob);
    assert.equal(done.phase, 'complete');
    assert.equal(executions, 1);
    assert.equal((await harbour.events(sid, 'visitor', 'chat')).at(-1).text, 'A reply arrived.');
    assert.equal((await harbour.events(sid, 'visitor')).at(-1).turn, 'native-turn');
    await assert.rejects(fs.stat(harbour.file(`sessions/${sid}/chat.jsonl`)), { code: 'ENOENT' });
    await app.close();
    app = await launchHttp({
      library: new Library(library.root, runner, { lexicalOnly: true }),
      runner,
    });
    const [, archived] = await api(lookup);
    assert.equal(archived.id, job);
    assert.equal(archived.phase, 'complete');
    assert.equal(archived.finished, true);
    assert.deepEqual(await api(endpoint + '/invoke', body), [202, { job }]);
    assert.equal(executions, 1);
  } finally {
    await app.close();
  }
});

test('an accepted request without a confirmed outcome is not replayed after launcher restart', async (t) => {
  let calls = 0;
  const runner = {
    async player() {
      calls++;
      return 'Duplicate';
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const { id: world } = await harbour.meta();
  const id = 'job-with-unknown-outcome',
    body = { sid, identity: 'visitor', tool: 'chat', input: 'Perform action.', requestId: id };
  await jobReceipts(harbour, sid).accept({
    id,
    kind: body.tool,
    signature: digest(JSON.stringify([body.tool, body.input])),
    startedAt: Date.now(),
  });
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  const endpoint = '/api/worlds/' + world;
  const status = await requestOwnerJson(app, endpoint + '/job?sid=' + sid + '&identity=visitor');
  assert.equal(status.id, id);
  assert.equal(status.phase, 'unavailable');
  assert.equal(status.finished, false);
  assert.deepEqual(await requestOwnerJson(app, endpoint + '/invoke', body), { job: id });
  assert.equal(calls, 0);
});

test('owner can revise the world definition without rewriting old canon or blocking on unrelated play', async (t) => {
  const runner = {
    async master({ cwd }) {
      await fs.writeFile(
        path.join(cwd, 'content/later.md'),
        fixtureRecord('later-record', 'Later record', 'After playing.'),
      );
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'A record appeared.',
        refs: [],
      });
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const { id, head } = await harbour.meta();
  const app = await launchHttp({ library, runner });
  t.after(() => app.close());
  const route = '/api/worlds/' + id + '/definition';
  const before = await requestOwnerJson(app, route);
  assert.match(before.seed, /Whitewake/);
  assert.equal((await requestOwner(app, route, undefined, 'player-not-owner')).status, 403);
  await harbour.setAgents({ master: { model: 'pinned', effort: 'high' }, player: {} });
  await harbour.invoke('visitor', sid, 'interact', { action: 'Record one update.' });
  const update = await requestOwner(app, route, {
    ...before,
    title: 'Updated World',
    seed: 'An amended starting point.',
    policy: 'Check the records.',
  });
  assert.equal(update.status, 200);
  const newDefinition = await update.json();
  assert.equal(newDefinition.title, 'Updated World');
  assert.equal(newDefinition.seed, 'An amended starting point.\n');
  assert.notEqual(newDefinition.revision, before.revision);
  assert.equal(
    (await requestOwner(app, route, { ...before, title: 'Overwrites update' })).status,
    409,
  );
  assert.match(
    await fs.readFile(harbour.file('revisions/' + head + '/seed.md'), 'utf8'),
    /Whitewake/,
  );
  assert.equal(
    (await harbour.invoke('visitor', sid, 'open', { id: 'later-record' })).id,
    'later-record',
  );
  assert.deepEqual((await harbour.meta()).agents.master, { model: 'pinned', effort: 'high' });
});

test('the owner can list connections by name without exposing any token or digest', async (t) => {
  const { library, harbour } = await createRuntimeFixture(t);
  const { id } = await harbour.meta();
  const granted = await harbour.access.issue('visitor', 'Research assistant');
  assert.equal((await harbour.access.authenticate(granted.token)).credential, granted.credential);
  const app = await launchHttp({ library });
  t.after(() => app.close());
  const path = '/api/worlds/' + id + '/credentials?identity=visitor';
  assert.equal(
    (await fetch(app.origin + path, { headers: { authorization: 'Bearer ' + granted.token } }))
      .status,
    403,
  );
  const rows = await requestOwnerJson(app, path);
  assert.deepEqual(rows, [
    { id: granted.credential, label: 'Research assistant', createdAt: rows[0].createdAt },
  ]);
  let revoked;
  const remove = harbour.access.onCredentialRevoked((id) => (revoked = id));
  await harbour.access.revoke('visitor', granted.credential);
  remove();
  assert.equal(revoked, granted.credential);
  assert.deepEqual(await harbour.access.credentials('visitor'), []);
});

test('built-in chat sends per-tool purpose but does not copy a transcript to the master', async (t) => {
  const samples = [];
  const context = 'Need the cumulative gauge change between the two dates, not today’s reading.';
  const runner = {
    async player({ prompt, onTool }) {
      if (prompt.includes('How much did it rise?')) {
        await onTool('search', { query: 'coastal gauge tables', context });
      }
      return 'I checked the records.';
    },
    async master({ cwd, prompt, key }) {
      const { request } = JSON.parse(
        await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8'),
      );
      samples.push({ request, prompt, key });
      await fs.readFile(path.join(cwd, 'exchange/session-history.jsonl'), 'utf8');
      await assert.rejects(fs.readFile(path.join(cwd, 'exchange/session-chat.jsonl')), {
        code: 'ENOENT',
      });
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: '',
        refs: [],
      });
    },
  };
  const { library, harbour, sid } = await createRuntimeFixture(t, runner);
  const app = await launchHttp({ library, runner });
  try {
    const { id: worldId } = await harbour.meta();
    const { job } = await requestOwnerJson(app, '/api/worlds/' + worldId + '/invoke', {
      sid,
      identity: 'visitor',
      tool: 'chat',
      input: 'How much did it rise?',
    });
    const result = await waitForJob(() => requestOwnerJson(app, '/api/jobs/' + job));
    assert.equal(result.phase, 'complete');
    assert.equal(samples.length, 1);
    assert.equal(samples[0].request.searches[0].context, context);
    assert.equal(samples[0].request.searches[0].query, 'coastal gauge tables');
    assert.doesNotMatch(samples[0].prompt, /How much/);
    await assert.rejects(fs.stat(harbour.file(`sessions/${sid}/chat.jsonl`)), { code: 'ENOENT' });
  } finally {
    await app.close();
  }
});
