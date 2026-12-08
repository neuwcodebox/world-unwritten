import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { atomic, check, digest, Fault, id, manifest, readJson, writeJson } from './files.mjs';
import { docsAt, norm } from './search.mjs';

const template = fileURLToPath(new URL('../../templates/world/', import.meta.url));

async function prepareDraft(world, meta, identity, sid, request, catalog, workspace) {
  const { temp, draft, exchanges, rulesFile } = workspace;
  await fs.rm(temp, { recursive: true, force: true });
  await fs.mkdir(temp, { recursive: true });
  await fs.cp(world.file('revisions/' + meta.head), draft, { recursive: true });
  const originalRules = await fs.readFile(rulesFile);
  const runtimeRules = await fs.readFile(path.join(template, 'master-instructions.md'));
  await atomic(rulesFile, runtimeRules);

  const requestFile = path.join(exchanges, 'request.json');
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const command = (...args) =>
    [process.execPath, cli, ...args].map((value) => JSON.stringify(value)).join(' ');
  await writeJson(requestFile, {
    request,
    identity,
    ...catalog,
    previewCommand: command('preview', draft, requestFile),
    validateCommand: command('validate', draft),
    lexicalOnly: world.lib.lexicalOnly,
    modelCache: path.join(world.lib.root, '.cache'),
  });
  const historyFile = path.join(exchanges, 'session-history.jsonl');
  await fs
    .copyFile(world.file('sessions/' + sid + '/events.jsonl'), historyFile)
    .catch(async (error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      await atomic(historyFile, '');
    });
  return { originalRules, runtimeRules };
}

async function masterResult(runner, meta, workspace, runtimeRules, prompt, signal, announce) {
  const { draft, exchanges } = workspace;
  await fs.rm(path.join(exchanges, 'result.json'), { force: true });
  await runner.master({
    key: 'master:' + meta.id,
    cwd: draft,
    ...meta.agents.master,
    signal,
    announce,
    prompt,
  });
  const files = await manifest(draft);
  check(
    files.find((file) => file.path === 'AGENTS.md')?.hash === digest(runtimeRules),
    'MASTER_CONTRACT',
    'The request tried to change runtime instructions.',
    502,
  );
  check(
    files.some((file) => file.path === 'exchange/result.json'),
    'MASTER_CONTRACT',
    'The world did not complete this request.',
    502,
  );
  const result = await readJson(path.join(exchanges, 'result.json'), null);
  check(
    result && ['done', 'clarify', 'blocked', 'actors'].includes(result.status),
    'MASTER_CONTRACT',
    'The world returned an invalid result.',
    502,
  );
  return result;
}

async function actorReplies(
  world,
  meta,
  workspace,
  calls,
  answered,
  transactions,
  signal,
  announce,
) {
  check(
    Array.isArray(calls) && calls.length > 0,
    'MASTER_CONTRACT',
    'Invalid actor requests.',
    502,
  );
  const { draft, exchanges } = workspace;
  const previous = await readJson(path.join(exchanges, 'actor-results.json'), []);
  let advanced = false;
  for (const call of calls) {
    signal?.throwIfAborted();
    check(
      id(call?.actor) && typeof call?.stimulus === 'string' && call.stimulus.trim(),
      'MASTER_CONTRACT',
      'Invalid actor or stimulus.',
      502,
    );
    const perspective = await manifest(path.join(draft, 'actors', call.actor));
    const callHash = digest(JSON.stringify([call.actor, norm(call.stimulus), perspective]));
    if (answered.has(callHash)) {
      continue;
    }
    answered.add(callHash);
    advanced = true;
    const transaction = transactions.get(call.actor) ?? {
      base: meta.actorThreads?.[call.actor] ?? null,
    };
    transactions.set(call.actor, transaction);
    announce({ phase: 'working', role: 'actor', step: 'respond' });
    previous.push(
      await consultActor(world, draft, meta, call, signal, perspective, transaction, announce),
    );
  }
  check(
    advanced,
    'MASTER_STALLED',
    'The world repeated the same actor requests without new information.',
    502,
  );
  await writeJson(path.join(exchanges, 'actor-results.json'), previous);
}

function validateResult(result, request) {
  check(
    result?.status !== 'actors' &&
      typeof result?.text === 'string' &&
      (result.refs == null || (Array.isArray(result.refs) && result.refs.every(id))),
    'MASTER_CONTRACT',
    'The world did not finish with a valid response.',
    502,
  );
  if (request.tool === 'search' && result.absent !== undefined) {
    check(
      Array.isArray(result.absent) &&
        result.absent.every((id) => request.searches.some((search) => search.id === id)),
      'MASTER_CONTRACT',
      'Search absence must reference a supplied search ID.',
      502,
    );
  }
}

async function validateDraft(world, meta, draft) {
  const files = await manifest(draft);
  const previous = await manifest(world.file('revisions/' + meta.head));
  for (const name of ['AGENTS.md', 'seed.md', 'policy.md']) {
    check(
      files.find((file) => file.path === name)?.hash ===
        previous.find((file) => file.path === name)?.hash,
      'MASTER_CONTRACT',
      'The request tried to change a protected world file.',
      502,
    );
  }
  check(
    files.every((file) =>
      /^(AGENTS\.md|seed\.md|policy\.md|(?:world|actors|content)\/.+\.md)$/.test(file.path),
    ),
    'MASTER_CONTRACT',
    'The world produced an unsupported file.',
    502,
  );
  const docs = await docsAt(draft, files);
  check(
    await world.access.acceptsVisibility(docs),
    'MASTER_CONTRACT',
    'The world used an unregistered visibility rule.',
    502,
  );
  return { docs, revision: digest(JSON.stringify(files)).slice(0, 24) };
}

async function publishDraft(world, meta, identity, publication, signal, announce) {
  const { request, workspace, rules, transactions, requestId, result } = publication;
  announce({ phase: 'working', role: 'master', step: 'publish' });
  const { draft, exchanges, rulesFile } = workspace;
  await fs.rm(exchanges, { recursive: true, force: true });
  await atomic(rulesFile, rules.originalRules);
  const { docs, revision } = await validateDraft(world, meta, draft);
  const changed = revision !== meta.head;

  // Prepare search responses before moving the head so failures cannot publish a partial result.
  let search;
  if (request.tool === 'search' && changed) {
    search = new Map(
      await Promise.all(
        request.searches.map(async ({ id, query }) => [
          id,
          await world.search(docs, identity, query, { signal }),
        ]),
      ),
    );
  }
  if (changed) {
    await world.installRevision(draft, revision, signal);
  }
  const actorThreads = Object.fromEntries(
    [...transactions]
      .filter(([, transaction]) => transaction.thread)
      .map(([actor, transaction]) => [actor, transaction.thread]),
  );
  await world.updateMeta(
    (current) => ({
      ...current,
      head: revision,
      actorThreads: { ...current.actorThreads, ...actorThreads },
    }),
    async () => {
      await world.assertSameAccess(identity);
      signal?.throwIfAborted();
    },
  );
  if (changed) {
    await world.recordRevision({
      revision,
      parent: meta.head,
      request: requestId,
      tool: request.tool,
    });
  }
  return { revision, result, search };
}

export async function runSteward(world, meta, identity, sid, request, signal, announce) {
  const runner = world.lib.runner;
  const requestId = randomUUID();
  announce({
    phase: 'working',
    role: 'master',
    step: request.tool === 'interact' ? 'action' : 'expand',
  });
  const temp = world.file('staging/master');
  const draft = path.join(temp, 'draft');
  const workspace = {
    temp,
    draft,
    exchanges: path.join(draft, 'exchange'),
    rulesFile: path.join(draft, 'AGENTS.md'),
  };
  const roles = await world.access.roles();
  const identities = await world.access.identities();
  const transactions = new Map();
  const answered = new Set();

  try {
    const rules = await prepareDraft(
      world,
      meta,
      identity,
      sid,
      request,
      { roles, identities },
      workspace,
    );
    let result;
    let prompt = 'Use AGENTS.md to handle the request in exchange/request.json.';
    for (;;) {
      signal?.throwIfAborted();
      result = await masterResult(
        runner,
        meta,
        workspace,
        rules.runtimeRules,
        prompt,
        signal,
        announce,
      );
      if (result.status !== 'actors') {
        break;
      }
      await actorReplies(
        world,
        meta,
        workspace,
        result.calls,
        answered,
        transactions,
        signal,
        announce,
      );
      prompt =
        'Continue the request in exchange/request.json with the actor replies ' +
        'in exchange/actor-results.json.';
    }
    signal?.throwIfAborted();
    validateResult(result, request);
    if (result.status !== 'done') {
      return { revision: meta.head, result };
    }
    return await publishDraft(
      world,
      meta,
      identity,
      {
        request,
        workspace,
        rules,
        transactions,
        requestId,
        result,
      },
      signal,
      announce,
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Fault('MASTER_CONTRACT', 'The world returned malformed data.', 502);
    }
    throw error;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function consultActor(world, draft, meta, call, signal, files, transaction, announce) {
  const source = path.join(draft, 'actors', call.actor);
  const pages = await Promise.all(
    files
      .filter((file) => file.path.endsWith('.md'))
      .map(async (file) => [file.path, await fs.readFile(path.join(source, file.path), 'utf8')]),
  );
  const record = pages.map(([name, text]) => name + '\n' + text).join('\n\n');
  const cwd = world.file('role-sessions/actors/' + call.actor);
  await fs.mkdir(cwd, { recursive: true });
  await fs.copyFile(path.join(template, 'actor-instructions.md'), path.join(cwd, 'AGENTS.md'));
  await atomic(path.join(cwd, 'perspective.md'), record);
  const text = await world.lib.runner.actor({
    key: 'actor:' + meta.id + ':' + call.actor,
    cwd,
    ...meta.agents.master,
    signal,
    transaction,
    announce,
    prompt:
      'What you know:\n' +
      record +
      '\n\nWhat just reached you:\n' +
      call.stimulus +
      '\n\nHow do you respond?',
  });
  return { actor: call.actor, text };
}
