#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

import { Fault, manifest, readJson } from './core/files.mjs';
import { docsAt, Embedder, hybrid } from './core/search.mjs';
import { Library } from './core/world.mjs';
import { CodexRunner } from './runner/codex.mjs';
import { launchHttp } from './transport/http.mjs';
import { stdioBridge } from './transport/mcp.mjs';

function options(args) {
  const result = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (['--no-open', '--text-only', '--help'].includes(flag)) {
      result[flag.slice(2)] = true;
      continue;
    }
    if (!['--root', '--port', '--url'].includes(flag) || !args[index + 1]) {
      throw new Fault('ARGS', 'Unknown or incomplete argument ' + flag);
    }
    result[flag.slice(2)] = args[++index];
  }
  return result;
}

function openBrowser(url) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.once('error', () => {});
  child.unref();
}

async function lock(root) {
  await fs.mkdir(root, { recursive: true });
  const filename = path.join(root, '.launcher-lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(filename, 'wx', 0o600);
      await handle.writeFile(String(process.pid));
      await handle.close();
      return () => fs.rm(filename, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      const ownerPid = Number(await fs.readFile(filename, 'utf8').catch(() => 0));
      let stale = false;
      if (ownerPid > 0) {
        try {
          process.kill(ownerPid, 0);
        } catch (error) {
          stale = error.code === 'ESRCH';
        }
      }
      if (!stale) {
        break;
      }
      await fs.rm(filename, { force: true });
    }
  }
  throw new Fault(
    'LOCKED',
    'A launcher is already using this world directory. Close it before starting another.',
  );
}

// Authoring checks inspect records, not the agent runtime's workspace mounts.
async function draftDocuments(draft) {
  const content = path.join(draft, 'content');
  const stat = await fs.lstat(content).catch((error) => {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  });
  if (!stat) {
    return [];
  }
  if (!stat.isDirectory()) {
    throw new Fault('INVALID_WORKSPACE', 'The content directory must be a real directory.');
  }
  const files = (await manifest(content)).map((file) => ({ path: 'content/' + file.path }));
  return docsAt(draft, files);
}

async function validate(args) {
  const [draft] = args;
  if (!draft || args.length !== 1) {
    throw new Fault('ARGS', 'validate takes one workspace directory.');
  }
  const docs = await draftDocuments(draft);
  console.log(JSON.stringify({ valid: true, documents: docs.length }));
}

async function preview(args) {
  const [draft, context, query] = args;
  if (!draft || !context || !query) {
    throw new Fault('ARGS', 'preview takes workspace, request JSON and query.');
  }
  const request = await readJson(context);
  const docs = await draftDocuments(draft);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'world-preview-'));
  try {
    const results = await hybrid(docs, request.identity, query, {
      embedder: new Embedder(request.modelCache ?? temp),
      cache: temp,
      lexicalOnly: request.lexicalOnly === true,
      explain: true,
    });
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function start(root, runner, settings) {
  const port = Number(settings.port ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Fault('ARGS', 'Choose a valid port or use 0 for any free port.');
  }

  const unlock = await lock(root);
  try {
    const library = new Library(root, runner, { lexicalOnly: settings['text-only'] });
    await library.init();
    const app = await launchHttp({
      library,
      runner,
      port,
      onError: (error) => console.error('[runtime]', error.message),
    });
    let stopping = false;
    const stop = async () => {
      if (stopping) {
        return;
      }
      stopping = true;
      try {
        await app.close();
      } finally {
        await unlock();
      }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    console.log('Open this private local link: ' + app.url);
    if (!settings['no-open']) {
      openBrowser(app.url);
    }
  } catch (error) {
    await unlock();
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0]?.startsWith('-') || !args[0] ? 'start' : args.shift();
  if (command === 'validate') {
    return validate(args);
  }
  if (command === 'preview') {
    return preview(args);
  }

  const settings = options(args);
  if (command === 'help' || settings.help) {
    console.log(
      'World Unwritten\n' +
        '  world-unwritten [--root DIRECTORY] [--port 0] [--no-open]\n' +
        '  world-unwritten mcp --url http://127.0.0.1:PORT/mcp/WORLD   (set WU_PLAYER_TOKEN)\n' +
        '  world-unwritten doctor\n' +
        '  --text-only explicitly disables local semantic search for offline diagnostics.',
    );
    return;
  }
  if (command === 'mcp') {
    return stdioBridge(settings.url, process.env.WU_PLAYER_TOKEN);
  }

  const root = path.resolve(settings.root ?? path.join(process.cwd(), 'worlds'));
  const runner = new CodexRunner(path.join(root, '.runtime'));
  if (command === 'doctor') {
    const status = await runner.inspect();
    console.log(JSON.stringify({ codex: status, worlds: root }, null, 2));
    if (!status.ready) {
      process.exitCode = 2;
    }
    return;
  }
  if (command !== 'start') {
    throw new Fault('ARGS', 'Run world-unwritten --help to see the commands.');
  }
  await start(root, runner, settings);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
