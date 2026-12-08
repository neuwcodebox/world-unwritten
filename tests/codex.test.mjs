import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CodexRunner } from '../src/runner/codex.mjs';
import { Library } from '../src/core/world.mjs';

const mockCodexPath = fileURLToPath(new URL('../fixtures/mock-codex.mjs', import.meta.url));

function mockRunner(state) {
  return new CodexRunner(state, { binary: process.execPath, args: [mockCodexPath] });
}

async function createRunnerFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'world-unwritten-codex-'));
  const runner = mockRunner(root);
  t.after(async () => {
    runner.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  return { root, runner };
}

test('Codex connector checks sign-in, registers private world tools and resumes the same session', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  assert.deepEqual(await runner.inspect(), { ready: true, mode: 'chatgpt' });
  const options = {
    cwd: root,
    key: 'w:one',
    prompt: 'Show me the harbour',
    onTool: async (name, input) => {
      assert.equal(name, 'search');
      assert.equal(input.query, 'harbour');
      return { hits: 1 };
    },
  };
  assert.equal(await runner.player(options), 'start');
  assert.equal(await runner.player(options), 'resume');
  assert.equal(await runner.player({ ...options, key: 'w:two' }), 'start');
  assert.equal(
    await runner.master({ cwd: root, key: 'w:master', prompt: 'Extend the world' }),
    'start',
  );
  assert.equal(await fs.readFile(path.join(root, 'result.txt'), 'utf8'), 'written');
});

test('only explicitly final assistant text is streamed, in original delta order', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  const deltas = [];
  const reply = await runner.player({
    cwd: root,
    key: 'answer',
    prompt: 'Show the answer as it arrives',
    onAnswer: (delta) => deltas.push(delta),
    onTool: async () => ({ hits: 1 }),
  });
  assert.deepEqual(deltas, ['', 'Superseded', '', '', 'First', ' and second']);
  assert.equal(reply, 'First and second');
});

test('a waiting turn stays live and explicitly cancelling it cancels outstanding tool work', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  const controller = new AbortController();
  let toolSignal,
    stopped = false,
    finished = false;
  const started = Promise.withResolvers();
  const turn = runner.player({
    cwd: root,
    key: 'long',
    prompt: 'Search records',
    signal: controller.signal,
    onTool: async (name, args, signal) => {
      toolSignal = signal;
      started.resolve();
      await new Promise((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            stopped = true;
            resolve();
          },
          { once: true },
        ),
      );
      return { hits: 1 };
    },
  });
  turn.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
    },
  );
  try {
    await started.promise;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(finished, false);
    assert.equal(toolSignal.aborted, false);
    const reason = new Error('Stopped by user');
    controller.abort(reason);
    await assert.rejects(turn, (e) => e === reason);
    assert.ok(toolSignal.aborted);
    assert.equal(stopped, true);
  } finally {
    controller.abort();
  }
});

test('role model and reasoning overrides reach a resumed turn and clearing them restores defaults', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  const s = { cwd: root, key: 'role-aware', onTool: async () => ({ hits: 1 }) };
  const picked = await runner.models();
  assert.equal(picked.defaultModel, 'fixture-default');
  assert.deepEqual(picked.models[0].efforts, ['medium']);
  assert.equal(
    await runner.player({
      ...s,
      model: 'fixture-alternate',
      effort: 'xhigh',
      prompt: 'assert settings fixture-alternate xhigh',
    }),
    'start',
  );
  assert.equal(
    await runner.player({
      ...s,
      model: 'fixture-alternate',
      effort: 'low',
      prompt: 'assert settings fixture-alternate low',
    }),
    'resume',
  );
  assert.equal(
    await runner.player({ ...s, prompt: 'assert settings fixture-default medium' }),
    'resume',
  );
  assert.equal(
    await runner.master({
      ...s,
      key: 'master-role-aware',
      model: 'fixture-other',
      effort: 'high',
      prompt: 'assert settings fixture-other high',
    }),
    'start',
  );
});

test('new actor work forks the committed conversation and subsequent work resumes only its staged fork', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  const transaction = { base: { threadId: 'saved-actor', overrides: {} } };
  const opts = {
    cwd: root,
    key: 'actor',
    model: 'fixture-character',
    effort: 'high',
    prompt: 'assert settings fixture-character high',
    transaction,
  };
  assert.equal(await runner.actor(opts), 'fork');
  assert.equal(transaction.thread.threadId, 'forked-actor');
  assert.equal(await runner.actor(opts), 'resume');
  assert.equal(transaction.base.threadId, 'saved-actor');
  await assert.rejects(fs.readFile(runner.saved('actor')), { code: 'ENOENT' });
});

test('provider retry, confirmed interruption, and terminal failure are different signals', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  const phases = [];
  await assert.rejects(
    runner.master({
      key: 'status',
      cwd: root,
      prompt: 'retry then stop',
      announce: (e) => phases.push(e.phase),
    }),
    { code: 'RUNNER_STOPPED' },
  );
  assert.ok(phases.includes('retrying'));
  await assert.rejects(runner.master({ key: 'status', cwd: root, prompt: 'terminal failure' }), {
    code: 'RUNNER_TURN',
    message: 'Model unavailable',
  });
  assert.equal(await runner.master({ key: 'status', cwd: root, prompt: 'Next request' }), 'resume');
});

test('a missing saved conversation does not silently start a different conversation', async (t) => {
  const { root, runner } = await createRunnerFixture(t);
  const file = runner.saved('missing');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ threadId: 'gone', overrides: {} }));
  await assert.rejects(runner.player({ key: 'missing', cwd: root, prompt: 'Search records' }), {
    code: 'SESSION_UNAVAILABLE',
  });
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).threadId, 'gone');
});

test('Windows launcher locates the installed npm-native CLI without executing the shell shim', async (t) => {
  const { codexCommand } = await import('../src/runner/launch.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ww-win-launch-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const platformPkg = path.join(dir, 'node_modules', '@openai', 'codex-win32-x64');
  const native = path.join(platformPkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, '// official package entry fixture');
  await fs.writeFile(path.join(dir, 'codex.cmd'), 'This shim must not execute.');
  const options = { platform: 'win32', arch: 'x64', env: { Path: '"' + dir + '"' } };
  await assert.rejects(codexCommand('codex', [], options), { code: 'RUNNER_UNAVAILABLE' });
  await fs.mkdir(path.dirname(native), { recursive: true });
  await fs.writeFile(native, 'binary fixture');
  await fs.writeFile(path.join(platformPkg, 'package.json'), '{"name":"@openai/codex-win32-x64"}');
  // npm package resolution canonicalizes aliases such as macOS /var and Windows short paths.
  assert.deepEqual(await codexCommand('codex', ['test arg'], options), {
    command: await fs.realpath(native),
    args: ['test arg'],
  });
  assert.deepEqual(await codexCommand('codex', ['plain'], { platform: 'linux' }), {
    command: 'codex',
    args: ['plain'],
  });
});

test('one master conversation spans actor replies, separate player sessions and restart, but not different worlds', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ww-master-continuity-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const state = path.join(root, '.runtime');
  const first = mockRunner(state);
  const second = mockRunner(state);
  t.after(() => {
    first.close();
    second.close();
  });
  const lib = await new Library(root, first, { lexicalOnly: true }).init();
  const world = await lib.create({ title: 'First world', seed: 'The city has an archive.' });
  const { id } = await world.meta();
  const a = await world.newSession('visitor'),
    b = await world.newSession('visitor');
  const act = (w, sid, action) => w.invoke('visitor', sid, 'interact', { action });
  const initial = await act(world, a, 'Walk to the archive');
  assert.match(initial.text, /^start\|/);
  const [, thread] = initial.text.split('|');
  assert.equal((await act(world, a, 'Ask the keeper')).text, 'resume|' + thread);
  assert.equal((await act(world, b, 'Try without publishing')).status, 'blocked');
  first.close();

  const reopened = await new Library(root, second, { lexicalOnly: true }).init();
  assert.equal(
    (await act(await reopened.get(id), b, 'Inspect the world')).text,
    'resume|' + thread,
  );
  const secondWorld = await reopened.create({
    title: 'Second world',
    seed: 'The moon has an archive.',
  });
  const separate = await act(
    secondWorld,
    await secondWorld.newSession('visitor'),
    'Walk to the archive',
  );
  assert.match(separate.text, /^start\|/);
  assert.notEqual(separate.text.split('|')[1], thread);
});
