import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  check,
  digest,
  Fault,
  id,
  publicError,
  readJson,
  token,
  verifyToken,
  writeJson,
} from '../core/files.mjs';
import { mcpHttp } from './mcp.mjs';
import { createJobManager } from './jobs.mjs';
import { examples } from '../core/examples.mjs';

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/dom.js': ['dom.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  ...Object.fromEntries(
    ['i18n', 'views', 'history'].map((name) => [
      '/' + name + '.js',
      [name + '.js', 'text/javascript; charset=utf-8'],
    ]),
  ),
  ...Object.fromEntries(
    examples.map(({ id }) => [`/examples/${id}.webp`, [`examples/${id}.webp`, 'image/webp']]),
  ),
};

function json(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function bodyOf(req) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    check(total <= 250000, 'BODY_TOO_LARGE', 'Request body too large.', 413);
    chunks.push(chunk);
  }
  if (!total) {
    return {};
  }
  check(
    String(req.headers['content-type']).startsWith('application/json'),
    'BAD_REQUEST',
    'JSON input required.',
    415,
  );
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new Fault('BAD_REQUEST', 'Invalid JSON request.');
  }
}

async function checkSession(world, sid, identity) {
  await world.access.identity(identity);
  await world.session(sid, identity);
}

function notFound() {
  return new Fault('NOT_FOUND', 'Page or endpoint not found.', 404);
}

export async function launchHttp({
  library,
  runner,
  port = 0,
  owner = token(),
  onError = () => {},
}) {
  const ownerHash = digest(owner);
  const mcp = mcpHttp(library);
  const jobs = createJobManager({ runner, onError });
  const selectionFile = path.join(library.root, '.last-selection.json');
  let origin;

  async function selection({ world, identity, sid }) {
    check(id(world) && id(identity) && id(sid), 'BAD_REQUEST', 'Invalid workspace selection.');
    const selected = await library.get(world);
    await checkSession(selected, sid, identity);
    return { world, identity, sid };
  }

  async function readSelection() {
    const saved = await readJson(selectionFile, null).catch((error) => {
      if (error instanceof SyntaxError) {
        return null;
      }
      throw error;
    });
    if (!saved || typeof saved !== 'object') {
      return null;
    }
    return selection(saved).catch((error) => {
      if (error instanceof Fault && error.status < 500) {
        return null;
      }
      throw error;
    });
  }

  async function routeWorld(res, world, worldId, verb, method, data, params) {
    switch (verb) {
      case undefined:
        if (method === 'GET') {
          const { actorThreads, ...meta } = await world.meta();
          return json(res, 200, meta);
        }
        break;
      case 'definition':
        if (method === 'GET') {
          return json(res, 200, await world.definition());
        }
        if (method === 'POST') {
          return json(res, 200, await world.updateDefinition(data));
        }
        break;
      case 'agents':
        if (method === 'POST') {
          return json(res, 200, await world.setAgents(data));
        }
        break;
      case 'model':
        if (method === 'POST') {
          return json(res, 200, await world.setModel(data.model ?? null));
        }
        break;
      case 'roles':
        if (method === 'GET') {
          return json(res, 200, await world.access.roles());
        }
        if (method === 'POST') {
          return json(res, 201, await world.access.addRole(data));
        }
        break;
      case 'identities':
        if (method === 'GET') {
          return json(res, 200, await world.access.identities());
        }
        if (method === 'POST') {
          return json(res, 201, await world.access.addIdentity(data));
        }
        break;
      case 'identity-roles':
        if (method === 'POST') {
          return json(res, 200, await world.access.setIdentityRoles(data.identity, data.roles));
        }
        break;
      case 'credentials':
        if (method === 'GET') {
          return json(res, 200, await world.access.credentials(params.get('identity')));
        }
        break;
      case 'credential':
        if (method === 'POST') {
          return json(res, 201, {
            ...(await world.access.issue(data.identity, data.label)),
            url: origin + '/mcp/' + worldId,
          });
        }
        break;
      case 'revoke':
        if (method === 'POST') {
          return json(res, 200, await world.access.revoke(data.identity, data.credential));
        }
        break;
      case 'sessions':
        if (method === 'GET') {
          return json(res, 200, await world.sessions(params.get('identity')));
        }
        if (method === 'POST') {
          return json(res, 201, { sid: await world.newSession(data.identity) });
        }
        break;
      case 'history':
        if (method === 'POST') {
          const [events, chat] = await Promise.all([
            world.eventPage(
              data.sid,
              data.identity,
              'events',
              data.before?.events === null ? 0 : data.before?.events,
            ),
            world.eventPage(
              data.sid,
              data.identity,
              'chat',
              data.before?.chat === null ? 0 : data.before?.chat,
            ),
          ]);
          return json(res, 200, {
            events: events.rows,
            chat: chat.rows,
            before: { events: events.before, chat: chat.before },
          });
        }
        break;
      case 'job':
        if (method === 'GET') {
          const sid = params.get('sid');
          const identity = params.get('identity');
          const jobId = params.get('id');
          await checkSession(world, sid, identity);
          return json(res, 200, await jobs.find(world, sid, jobId, identity));
        }
        break;
      case 'record':
        if (method === 'POST') {
          const result = await world.invoke(data.identity, data.sid, 'open', { id: data.id }, {
            publishedOnly: true,
          });
          return json(res, 200, result);
        }
        break;
      case 'invoke':
        if (method === 'POST') {
          check(
            ['search', 'open', 'interact', 'chat'].includes(data.tool),
            'NO_TOOL',
            'Unknown action.',
          );
          await checkSession(world, data.sid, data.identity);
          return json(res, 202, { job: await jobs.start(world, data) });
        }
        break;
    }
    throw notFound();
  }

  async function routeApi(req, res, url, parts) {
    check(
      parts[0] === 'api' && verifyToken(req.headers['x-world-owner'], ownerHash),
      'FORBIDDEN',
      'Open the private local URL printed by the launcher.',
      403,
    );
    const method = req.method;
    const data = method === 'POST' ? await bodyOf(req) : {};
    const [, resource, worldId, verb] = parts;

    if (resource === 'selection' && !worldId) {
      if (method === 'POST') {
        const saved = await selection(data);
        await writeJson(selectionFile, saved);
        return json(res, 200, saved);
      }
      if (method === 'GET') {
        return json(res, 200, await readSelection());
      }
    }
    if (resource === 'models' && method === 'GET') {
      return json(res, 200, await runner.models());
    }
    if (resource === 'runner' && method === 'GET') {
      return json(res, 200, await runner.inspect());
    }
    if (resource === 'examples' && !worldId && method === 'GET') {
      return json(res, 200, examples.map(({ id, title, summary }) => ({ id, title, summary })));
    }
    if (resource === 'jobs' && worldId) {
      if (method === 'GET') {
        return json(res, 200, jobs.status(worldId));
      }
      if (method === 'POST' && verb === 'cancel') {
        return json(res, 200, jobs.cancel(worldId));
      }
      if (method === 'POST' && verb === 'approve') {
        return json(res, 200, jobs.approve(worldId, data.allowed));
      }
    }
    if (resource === 'worlds') {
      if (worldId) {
        if (method === 'DELETE' && parts.length === 3) {
          const { base, cleanupError } = await library.remove(worldId);
          jobs.forgetWorld(base);
          await mcp.close(worldId);
          if (cleanupError) {
            onError(cleanupError);
          }
          return json(res, 200, { cleaned: !cleanupError });
        }
        const world = await library.get(worldId);
        return world.use(() => routeWorld(res, world, worldId, verb, method, data, url.searchParams));
      }
      if (method === 'GET') {
        return json(res, 200, await library.list());
      }
      if (method === 'POST') {
        const world = await library.create(data);
        return json(res, 201, await world.meta());
      }
    }
    throw notFound();
  }

  const server = createServer({ requestTimeout: 240000 }, async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    res.setHeader(
      'content-security-policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
        "img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    try {
      check(req.headers.host === new URL(origin).host, 'FORBIDDEN', 'Invalid local host.', 403);
      check(
        !req.headers.origin || req.headers.origin === origin,
        'FORBIDDEN',
        'Cross-origin request denied.',
        403,
      );
      const url = new URL(req.url, origin);
      const pathname = url.pathname;
      if (req.method === 'GET' && Object.hasOwn(staticFiles, pathname)) {
        const [file, type] = staticFiles[pathname];
        res.writeHead(200, { 'content-type': type });
        res.end(await fs.readFile(path.join(web, file)));
        return;
      }
      const parts = pathname.split('/').filter(Boolean);
      if (parts[0] === 'mcp' && parts.length === 2) {
        const body = req.method === 'POST' ? await bodyOf(req) : undefined;
        await mcp.handle(req, res, parts[1], body);
        return;
      }
      await routeApi(req, res, url, parts);
    } catch (error) {
      if (!(error instanceof Fault)) {
        onError(error);
      }
      if (!res.headersSent) {
        json(res, error.status ?? 500, publicError(error));
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    server,
    origin,
    owner,
    url: origin + '/#' + owner,
    close: async () => {
      const finishing = jobs.close();
      await mcp.close();
      await finishing;
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}
