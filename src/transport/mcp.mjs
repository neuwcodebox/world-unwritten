import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { abortable, check, Fault } from '../core/files.mjs';
import { createToolContract, toolDefinitions, toolError } from '../core/tool-contract.mjs';

export function toolServer(invoke, { progressIntervalMs = 10000 } = {}) {
  const server = new McpServer({ name: 'World records and communications', version: '0.1.0' });
  for (const [name, definition] of Object.entries(toolDefinitions)) {
    server.registerTool(name, definition, async (args, extra) => {
      const progressToken = extra._meta?.progressToken;
      const started = performance.now();
      const interval =
        progressToken === undefined
          ? null
          : setInterval(() => {
              void extra
                .sendNotification({
                  method: 'notifications/progress',
                  params: {
                    progressToken,
                    progress: performance.now() - started,
                    message: 'Still waiting for the result.',
                  },
                })
                .catch(() => {});
            }, progressIntervalMs);
      try {
        const result = await invoke(name, args, extra.signal);
        if (result?.isError) {
          return result;
        }
        const value = result?.structuredContent ?? result;
        return {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value,
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(toolError(error)) }],
        };
      } finally {
        clearInterval(interval);
      }
    });
  }
  return server;
}

export function mcpHttp(library) {
  const sessions = new Map();
  const live = new Set();
  const contract = createToolContract();

  async function createSession(world, worldId, identity) {
    const worldSession = await world.newSession(identity.id);
    const lifetime = new AbortController();
    const server = toolServer(async (name, args, signal) => {
      const operationSignal = AbortSignal.any([signal, lifetime.signal]);
      return abortable(
        () =>
          world.use(async () => {
            const current = await world.access.identity(identity.id);
            const scope = JSON.stringify([
              worldId,
              identity.id,
              identity.credential,
              worldSession,
              [...current.roles].sort(),
            ]);
            return contract.invoke(
              name,
              args,
              (tool, input) =>
                world.invoke(identity.id, worldSession, tool, input, { signal: operationSignal }),
              scope,
            );
          }),
        operationSignal,
      );
    });

    let entry;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => sessions.set(id, entry),
    });
    let posting = 0;
    let revoked = false;
    const closeIfDrained = () => {
      if (revoked && posting === 0) {
        void server.close().catch(() => {});
      }
    };
    const track = (req, res) => {
      if (req.method !== 'POST') {
        return;
      }
      posting++;
      const done = () => {
        res.off('finish', done);
        res.off('close', done);
        posting--;
        closeIfDrained();
      };
      res.once('finish', done);
      res.once('close', done);
    };
    const stop = () => {
      lifetime.abort(new Fault('CANCELLED', 'The connection was closed.'));
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
      live.delete(entry);
      unsubscribe();
    };
    const unsubscribe = world.access.onCredentialRevoked((credential) => {
      if (credential !== identity.credential) {
        return;
      }
      revoked = true;
      lifetime.abort(new Fault('CANCELLED', 'The connection was closed.'));
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
      unsubscribe();
      // Let accepted requests deliver cancellation, then close their connection.
      closeIfDrained();
    });

    entry = {
      server,
      transport,
      worldId,
      identity: identity.id,
      credential: identity.credential,
      track,
      stop,
      signal: lifetime.signal,
    };
    live.add(entry);
    transport.onclose = stop;
    return entry;
  }

  async function handleWorld(req, res, world, worldId, body, secret) {
    const identity = await world.use(() => world.access.authenticate(secret));
    const sid = req.headers['mcp-session-id'];
    if (sid) {
      const entry = sessions.get(sid);
      const matches =
        entry?.worldId === worldId &&
        entry.identity === identity.id &&
        entry.credential === identity.credential;
      check(matches, 'NOT_FOUND', 'MCP session not found.', 404);
      entry.track(req, res);
      await entry.transport.handleRequest(req, res, body);
      return;
    }

    check(
      req.method === 'POST' && body?.method === 'initialize',
      'BAD_REQUEST',
      'Initialize the MCP connection first.',
    );
    check(sessions.size < 128, 'BUSY', 'Too many local MCP sessions.', 429);
    const entry = await world.use(() => createSession(world, worldId, identity));
    const { server, transport } = entry;
    try {
      // The credential may have been revoked while the conversation was opening.
      await world.access.authenticate(secret);
      entry.signal.throwIfAborted();
      await server.connect(transport);
      entry.track(req, res);
      await transport.handleRequest(req, res, body);
      if (!transport.sessionId) {
        await server.close();
      }
    } catch (error) {
      entry.stop();
      await server.close().catch(() => {});
      throw error;
    }
  }

  return {
    async handle(req, res, worldId, body) {
      const auth = String(req.headers.authorization ?? '').match(/^Bearer ([^\s]+)$/i);
      check(auth, 'FORBIDDEN', 'Player bearer token required.', 401);
      const world = await library.get(worldId);
      await handleWorld(req, res, world, worldId, body, auth[1]);
    },
    async close(worldId) {
      const entries = [...live].filter((entry) => worldId === undefined || entry.worldId === worldId);
      for (const entry of entries) {
        entry.stop();
      }
      await Promise.allSettled(entries.map((entry) => entry.server.close()));
    },
  };
}

function checkEndpoint(endpoint) {
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  const mcpPath = /^\/mcp\/[a-z0-9_-]+$/.test(endpoint.pathname);
  const plainAddress =
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash;
  check(
    endpoint.protocol === 'http:' && loopback && mcpPath && plainAddress,
    'INVALID_URL',
    'Use the loopback MCP address shown in World Unwritten.',
  );
}

export async function stdioBridge(url, secret) {
  const endpoint = new URL(url);
  checkEndpoint(endpoint);
  check(
    typeof secret === 'string' && secret.length > 15,
    'FORBIDDEN',
    'Set WU_PLAYER_TOKEN to the player credential.',
    401,
  );
  const client = new Client({ name: 'world-unwritten-stdio', version: '0.1.0' });
  const remote = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: 'Bearer ' + secret } },
  });
  await client.connect(remote);
  const local = toolServer((name, args, signal) =>
    client.callTool({ name, arguments: args }, undefined, {
      signal,
      resetTimeoutOnProgress: true,
      onprogress: () => {},
    }),
  );
  const transport = new StdioServerTransport();
  await local.connect(transport);
  process.stdin.once('end', () => {
    void local
      .close()
      .then(() => remote.terminateSession())
      .catch(() => {})
      .finally(() => client.close());
  });
}
