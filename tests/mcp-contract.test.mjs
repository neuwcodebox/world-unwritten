import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Library } from '../src/core/world.mjs';
import { writeJson } from '../src/core/files.mjs';
import { createToolContract, dynamicTools, toolError } from '../src/core/tool-contract.mjs';
import { launchHttp } from '../src/transport/http.mjs';

function mockRecord(i) {
  const meta = {
    id: 'harbor-' + i,
    title: 'Harbor log ' + i,
    source: 'Harbor clerk',
    date: '2026-12-07',
    type: 'record',
    access: ['public'],
  };
  return '---\n' + JSON.stringify(meta) + '\n---\nEntry from the harbor clerk.\n';
}

async function fixture(t, runner) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'world-mcp-contract-'));
  const lib = new Library(root, runner, { lexicalOnly: true });
  const world = await lib.create({ title: 'Harbor records', seed: 'Records of the harbor clerk.' });
  const app = await launchHttp({ library: lib, runner });
  const worldId = (await world.meta()).id;
  const endpoint = new URL('/mcp/' + worldId, app.origin);
  const issued = await world.access.issue('visitor');
  const clients = [];
  // Close the client transports before closing the HTTP server on all platforms.
  t.after(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await app.close();
    await fs.rm(root, { force: true, recursive: true, maxRetries: 3 });
  });
  async function connect(transport) {
    const client = new Client({ name: 'contract-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    return client;
  }
  return { world, endpoint, issued, connect };
}

test('HTTP and stdio expose the same minimal tool schemas and semantic results', async (t) => {
  const received = [];
  const runner = {
    async master({ cwd }) {
      received.push(
        JSON.parse(await fs.readFile(path.join(cwd, 'exchange/request.json'), 'utf8')).request,
      );
      for (let i = 0; i < 11; i++) {
        await fs.writeFile(path.join(cwd, 'content', 'harbor-' + i + '.md'), mockRecord(i));
      }
      await writeJson(path.join(cwd, 'exchange/result.json'), {
        status: 'done',
        text: 'The clerk shared the logs.',
        refs: ['harbor-0'],
      });
    },
  };
  const { world, endpoint, issued, connect } = await fixture(t, runner);
  const http = await connect(
    new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: 'Bearer ' + issued.token } },
    }),
  );
  const cli = await connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(new URL('../src/cli.mjs', import.meta.url)),
        'mcp',
        '--url',
        endpoint.toString(),
      ],
      env: { WU_PLAYER_TOKEN: issued.token },
    }),
  );
  const listed = (await http.listTools()).tools;
  assert.deepEqual((await cli.listTools()).tools, listed);
  assert.deepEqual(
    listed.map((x) => x.name),
    ['search', 'open', 'interact'],
  );
  for (const [i, expected] of [
    ['context', 'query', 'scope', 'cursor'],
    ['id'],
    ['action', 'context'],
  ].entries()) {
    assert.deepEqual(Object.keys(listed[i].inputSchema.properties), expected);
    assert.deepEqual(Object.keys(dynamicTools[i].inputSchema.properties), expected);
    assert.ok(listed[i].outputSchema);
  }

  const action = await http.callTool({
    name: 'interact',
    arguments: {
      action: 'I ask the harbor clerk for the logs.',
      context: 'The insurance forms cite the original departure.',
    },
  });
  assert.equal(action.structuredContent.status, 'done');
  assert.equal(received[0].context, 'The insurance forms cite the original departure.');
  assert.equal(action.structuredContent.records[0].id, 'harbor-0');
  assert.deepEqual(Object.keys(action.structuredContent), ['status', 'text', 'records']);
  const firstHttp = await http.callTool({
    name: 'search',
    arguments: { query: 'harbor', context: 'Look for departure dates, not arrival dates.' },
  });
  assert.equal(received[1].searches[0].context, 'Look for departure dates, not arrival dates.');
  assert.equal(received[1].searches[0].query, 'harbor');
  const firstStdio = await cli.callTool({ name: 'search', arguments: { query: 'harbor' } });
  for (const [client, first] of [
    [http, firstHttp],
    [cli, firstStdio],
  ]) {
    assert.deepEqual(Object.keys(first.structuredContent), ['results', 'nextCursor']);
    assert.deepEqual(JSON.parse(first.content[0].text), first.structuredContent);
    assert.equal(first.structuredContent.results.length, 8);
    const next = await client.callTool({
      name: 'search',
      arguments: { query: 'harbor', cursor: first.structuredContent.nextCursor },
    });
    assert.equal(next.structuredContent.results.length, 3);
    assert.equal(next.structuredContent.nextCursor, undefined);
    assert.equal(
      new Set(
        [...first.structuredContent.results, ...next.structuredContent.results].map((x) => x.id),
      ).size,
      11,
    );
    const opened = await client.callTool({ name: 'open', arguments: { id: 'harbor-0' } });
    assert.deepEqual(Object.keys(opened.structuredContent), [
      'id',
      'title',
      'source',
      'site',
      'navigation',
      'date',
      'type',
      'url',
      'body',
    ]);
    assert.equal(opened.structuredContent.url, 'world://records/harbor-0');
    const viaUrl = await client.callTool({
      name: 'open',
      arguments: { id: opened.structuredContent.url },
    });
    assert.deepEqual(viaUrl.structuredContent, opened.structuredContent);
    assert.equal(opened.structuredContent.body, 'Entry from the harbor clerk.');
    const missing = await client.callTool({ name: 'open', arguments: { id: 'absent' } });
    assert.deepEqual(JSON.parse(missing.content[0].text), {
      error: 'RECORD_UNAVAILABLE',
      message: 'That record is not available to you.',
    });
    assert.equal(missing.isError, true);
  }
  const wrongQuery = await http.callTool({
    name: 'search',
    arguments: { query: 'lighthouse', cursor: firstHttp.structuredContent.nextCursor },
  });
  assert.equal(JSON.parse(wrongQuery.content[0].text).error, 'SEARCH_PAGE_UNAVAILABLE');
  const wrongClient = await cli.callTool({
    name: 'search',
    arguments: { query: 'harbor', cursor: firstHttp.structuredContent.nextCursor },
  });
  assert.equal(JSON.parse(wrongClient.content[0].text).error, 'SEARCH_PAGE_UNAVAILABLE');
  await world.access.addRole({ role: 'archives', label: 'Archives' });
  await world.access.setIdentityRoles('visitor', ['archives']);
  const changedAccess = await http.callTool({
    name: 'search',
    arguments: { query: 'harbor', cursor: firstHttp.structuredContent.nextCursor },
  });
  assert.equal(JSON.parse(changedAccess.content[0].text).error, 'SEARCH_PAGE_UNAVAILABLE');
});

test(
  'an MCP session belongs to its original credential; revocation cancels pending work',
  { timeout: 10000 },
  async (t) => {
    const running = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const runner = {
      async master({ signal }) {
        running.resolve();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        cancelled.resolve(signal.aborted);
        signal.throwIfAborted();
      },
    };
    const { world, endpoint, issued, connect } = await fixture(t, runner);
    const other = await world.access.issue('visitor');
    const first = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: 'Bearer ' + issued.token } },
    });
    const client = await connect(first);
    const backup = await connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { authorization: 'Bearer ' + other.token } },
      }),
    );
    const impersonation = await fetch(endpoint, {
      headers: {
        authorization: 'Bearer ' + other.token,
        'mcp-session-id': first.sessionId,
        accept: 'text/event-stream',
      },
    });
    assert.equal(impersonation.status, 404);
    const action = client.callTool(
      { name: 'interact', arguments: { action: 'I ask a question.' } },
      undefined,
      { timeout: 4000 },
    );
    action.catch(() => {});
    await running.promise;
    await world.access.revoke('visitor', issued.credential);
    assert.equal(await cancelled.promise, true);
    const stopped = await action;
    assert.equal(stopped.isError, true);
    assert.equal(JSON.parse(stopped.content[0].text).error, 'CANCELLED');
    assert.deepEqual(
      (await backup.listTools()).tools.map((x) => x.name),
      ['search', 'open', 'interact'],
    );
  },
);

test('Codex projection validates arguments and does not expose exceptions', async () => {
  const contract = createToolContract();
  let called = false;
  await assert.rejects(
    contract.invoke('search', { query: 'harbor', offset: 1 }, () => (called = true)),
    { code: 'BAD_REQUEST' },
  );
  assert.equal(called, false);
  assert.deepEqual(toolError(new Error('/private/file is readable')), {
    error: 'OPERATION_FAILED',
    message: 'The operation could not be completed.',
  });
  const declined = await contract.invoke('interact', { action: 'I ask.' }, async () => ({
    status: 'declined',
    message: 'User declined.',
  }));
  assert.deepEqual(declined, { status: 'declined', text: 'User declined.', records: [] });
});
