import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const observer = process.argv.includes('features.shell_tool=false');
const turnId = 'turn';
const toolCallId = 'tool';
const models = [
  {
    model: 'fixture-default',
    displayName: 'Default fixture',
    isDefault: true,
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
  },
  {
    model: 'fixture-alternate',
    displayName: 'Alternate fixture',
    supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }],
  },
];

let thread;
let pendingTool;

function send(message) {
  console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
}

function notify(method, params) {
  send({ method, params: { threadId: thread.id, turnId, ...params } });
}

function assertThreadOptions(method, params) {
  const { config } = params;
  assert.equal(params.approvalPolicy, 'never');
  assert.equal(config.mcp_servers.foreign.enabled, false);
  assert.equal(config.include_environment_context_time, false);
  assert.equal(config.features.current_time_reminder, false);
  assert.deepEqual(config.features.code_mode.excluded_tool_namespaces, ['custom', 'clock']);
  assert.deepEqual(config.features.code_mode.direct_only_tool_namespaces, ['another']);
  assert.equal(config.web_search, 'disabled');
  assert.equal(config.features.apps, false);

  if (observer) {
    assert.equal(params.permissions, 'world-observer');
    assert.equal(config.permissions['world-observer'].filesystem[':root'], 'deny');
    assert.equal(config.features.shell_tool, false);
    if (method === 'thread/start') {
      assert.deepEqual(params.environments, []);
      if (params.dynamicTools) {
        assert.deepEqual(
          params.dynamicTools.map(({ name }) => name),
          ['search', 'open', 'interact'],
        );
      }
    }
    return;
  }

  assert.equal(params.sandbox, 'workspace-write');
  if (method === 'thread/start') {
    assert.equal(params.ephemeral, false);
  }
  if (!fs.existsSync(path.join(params.cwd, 'exchange', 'request.json'))) {
    fs.writeFileSync(path.join(params.cwd, 'result.txt'), 'written');
  }
}

function openThread(method, params, id) {
  assertThreadOptions(method, params);

  if (params.threadId === 'gone') {
    send({ id, error: { message: 'thread not found' } });
    return;
  }

  let nextId = params.threadId;
  if (method === 'thread/fork') {
    assert.equal(observer, true);
    assert.equal(params.threadId, 'saved-actor');
    nextId = 'forked-actor';
  } else if (nextId == null) {
    const prefix = params.dynamicTools ? 'player-' : 'thread-';
    nextId = prefix + randomUUID();
  }

  thread = { id: nextId, cwd: params.cwd, operation: method.split('/')[1] };
  send({ id, result: { thread: { id: nextId } } });
}

function worldResult(request, prompt, exchange) {
  const continuing = prompt.startsWith('Continue');

  if (continuing) {
    assert.ok(fs.existsSync(path.join(exchange, 'actor-results.json')));
    assert.equal(thread.operation, 'resume');
  }

  switch (request.action) {
    case 'Ask the keeper':
      if (!continuing) {
        const actor = path.join(thread.cwd, 'actors', 'keeper');
        fs.mkdirSync(actor, { recursive: true });
        fs.writeFileSync(path.join(actor, 'index.md'), 'Archivist and keeper');
        return { status: 'actors', calls: [{ actor: 'keeper', stimulus: 'What did you see?' }] };
      }
      break;
    case 'Try without publishing':
      fs.writeFileSync(path.join(thread.cwd, 'world', 'uncommitted.md'), 'Do not commit this file');
      return { status: 'blocked', text: 'The door is locked' };
    case 'Inspect the world':
      assert.equal(fs.existsSync(path.join(thread.cwd, 'world', 'uncommitted.md')), false);
      assert.equal(fs.existsSync(path.join(exchange, 'actor-results.json')), false);
      break;
  }

  return { status: 'done', text: thread.operation + '|' + thread.id };
}

function runMaster(prompt) {
  const exchange = path.join(thread.cwd, 'exchange');
  const requestFile = path.join(exchange, 'request.json');
  if (!fs.existsSync(requestFile)) {
    return;
  }

  const { request } = JSON.parse(fs.readFileSync(requestFile));
  fs.writeFileSync(
    path.join(exchange, 'result.json'),
    JSON.stringify(worldResult(request, prompt, exchange)),
  );
}

function startTurn(params, reply) {
  if (observer) {
    assert.deepEqual(params.environments, []);
    assert.equal(params.permissions, 'world-observer');
  }

  const prompt = params.input[0].text;
  const modelOverride = prompt.match(/^assert settings (\S+) (\S+)$/);
  if (modelOverride) {
    assert.equal(params.model, modelOverride[1]);
    assert.equal(params.effort, modelOverride[2]);
  }

  reply({ turn: { id: turnId } });

  if (prompt === 'retry then stop') {
    notify('error', { willRetry: true, error: { message: 'Network retry' } });
    completeTurn('interrupted');
    return;
  }

  if (prompt === 'terminal failure') {
    notify('error', { willRetry: false, error: { message: 'Model unavailable' } });
    return;
  }

  if (!observer) {
    runMaster(prompt);
  }

  if (thread.id.startsWith('player-')) {
    pendingTool = { prompt };
    send({
      method: 'item/tool/call',
      id: toolCallId,
      params: { threadId: thread.id, turnId, tool: 'search', arguments: { query: 'harbour' } },
    });
    return;
  }

  finishTurn(prompt);
}

function messageItem(id, phase, text = '') {
  return { id, type: 'agentMessage', phase, text };
}

function streamAnswer() {
  const delta = (itemId, text) => notify('item/agentMessage/delta', { itemId, delta: text });

  delta('unclassified', 'Not public');
  notify('item/started', { item: messageItem('comment', 'commentary') });
  delta('comment', 'Not the answer');

  notify('item/started', { item: messageItem('answer', 'final_answer') });
  delta('answer', 'Superseded');
  notify('error', { willRetry: true });
  delta('answer', 'Late from old answer');

  notify('item/started', { item: messageItem('retry', 'final_answer') });
  delta('retry', 'First');
  delta('comment', 'Still not the answer');
  delta('retry', ' and second');
  notify('item/completed', { item: messageItem('retry', 'final_answer', 'First and second') });
}

function completeTurn(status) {
  notify('turn/completed', { turn: { id: turnId, status } });
}

function finishTurn(prompt) {
  if (prompt === 'Show the answer as it arrives') {
    streamAnswer();
  } else {
    notify('item/completed', { item: messageItem(undefined, 'final_answer', thread.operation) });
  }
  completeTurn('completed');
}

function receive({ id, method, params, result }) {
  const reply = (value) => send({ id, result: value });

  switch (method) {
    case 'initialize':
      assert.equal(params.capabilities.experimentalApi, true);
      reply({});
      break;
    case 'account/read':
      assert.equal(process.env.OPENAI_API_KEY, undefined);
      reply({ account: { type: 'chatgpt' } });
      break;
    case 'config/read':
      reply({
        config: {
          mcp_servers: { foreign: { enabled: true } },
          features: {
            code_mode: {
              excluded_tool_namespaces: ['custom'],
              direct_only_tool_namespaces: ['clock', 'another'],
            },
          },
        },
      });
      break;
    case 'model/list':
      reply({ data: models });
      break;
    case 'thread/start':
    case 'thread/resume':
    case 'thread/fork':
      openThread(method, params, id);
      break;
    case 'turn/start':
      startTurn(params, reply);
      break;
    case undefined:
      if (id === toolCallId && pendingTool) {
        assert.equal(result.success, true);
        assert.deepEqual(JSON.parse(result.contentItems[0].text), { hits: 1 });
        const { prompt } = pendingTool;
        pendingTool = undefined;
        finishTurn(prompt);
      }
      break;
  }
}

createInterface({ input: process.stdin }).on('line', (line) => receive(JSON.parse(line)));
