import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import {
  atomic,
  append,
  check,
  digest,
  Fault,
  historyPage,
  id,
  manifest,
  readJson,
  withQueue,
  writeJson,
} from './files.mjs';
import {
  canRead,
  describe,
  docsAt,
  Embedder,
  hybrid,
  pageLinks,
  parseSearch,
  recordId,
} from './search.mjs';
import { WorldAccess } from './access.mjs';
import { runSteward } from './steward.mjs';
import { SearchReviews } from './search-review.mjs';
import { examples } from './examples.mjs';

function toolContext(args) {
  if (args.context === undefined) {
    return undefined;
  }
  check(
    typeof args.context === 'string' && args.context.trim(),
    'BAD_REQUEST',
    'Context must be nonempty text.',
  );
  return args.context.trim();
}

const template = fileURLToPath(new URL('../../templates/world/', import.meta.url));
const slug = (text) =>
  text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 45);
const defaultPolicy =
  '# Generation policy\n\nBuild out this world as people explore it. ' +
  'Decide relevant details that the seed and prior records leave open, then make them available ' +
  'through concrete records and events. Keep continuity across discoveries. ' +
  'Give people what they can observe or access from their position. ' +
  'An investigation can uncover a lead, encounter disagreement, or reach a dead end. ' +
  'Actions have consequences within this world only.\n';

const modelName = /^[a-zA-Z0-9._:/-]{1,100}$/;
const effortName = /^[a-zA-Z0-9_-]{1,48}$/;

function agentConfig(value) {
  check(
    value && typeof value === 'object' && !Array.isArray(value),
    'INVALID_AGENT',
    'Provide model and reasoning settings for this role.',
  );
  const model = value.model ?? null;
  const effort = value.effort ?? null;
  check(
    model === null || (typeof model === 'string' && modelName.test(model)),
    'INVALID_MODEL',
    'Invalid model name.',
  );
  check(
    effort === null || (typeof effort === 'string' && effortName.test(effort)),
    'INVALID_EFFORT',
    'Invalid reasoning effort.',
  );
  return { model, effort };
}

function agentsOf(meta) {
  const previous = { model: meta.model ?? null, effort: null };
  return { master: meta.agents?.master ?? previous, player: meta.agents?.player ?? previous };
}

function linkedHistoryRow(row, kind, links) {
  const preview = (doc) =>
    doc.snippet == null ? doc : { ...doc, snippet: links(doc.snippet, { plain: true }) };
  if (kind === 'chat') {
    return row.role === 'assistant' ? { ...row, text: links(row.text) } : row;
  }
  if (!row.result) {
    return row;
  }
  if (row.tool === 'open') {
    return { ...row, result: { ...row.result, body: links(row.result.body) } };
  }
  if (row.tool === 'interact') {
    return {
      ...row,
      result: {
        ...row.result,
        text: links(row.result.text),
        documents: (row.result.documents ?? []).map(preview),
      },
    };
  }
  if (row.tool === 'search') {
    return { ...row, result: { ...row.result, results: row.result.results.map(preview) } };
  }
  return row;
}

export class Library {
  constructor(root, runner, { lexicalOnly = false, embedder } = {}) {
    this.root = root;
    this.runner = runner;
    this.lexicalOnly = lexicalOnly;
    this.worlds = new Map();
    this.embedder = embedder ?? new Embedder(path.join(root, '.cache'));
  }

  async init() {
    await fs.mkdir(this.root, { recursive: true });
    return this;
  }

  async list() {
    await this.init();
    const worlds = [];
    for (const entry of await fs.readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !id(entry.name)) {
        continue;
      }
      const meta = await readJson(path.join(this.root, entry.name, 'world.json'), null);
      if (meta) {
        worlds.push({
          id: meta.id,
          title: meta.title,
          revision: meta.head,
          model: meta.model ?? null,
        });
      }
    }
    return worlds.sort((a, b) => a.title.localeCompare(b.title));
  }

  async create({ title, seed, policy, example = false, model }) {
    const exampleId = example === true ? 'second-korean-war' : example;
    const preset = examples.find(({ id }) => id === exampleId);
    check(example === false || preset, 'INVALID_WORLD', 'Choose an available example world.');
    if (preset) {
      title = title === undefined ? preset.title : title;
      seed = `# ${preset.title}\n\n${preset.seed}`;
    }
    check(
      typeof title === 'string' && title.trim() && title.length <= 100,
      'INVALID_WORLD',
      'A world title of up to 100 characters is required.',
    );
    check(typeof seed === 'string' && seed.trim(), 'INVALID_WORLD', 'Seed text is required.');
    check(
      policy === undefined || typeof policy === 'string',
      'INVALID_WORLD',
      'Invalid generation policy.',
    );
    check(
      model === undefined || model === null || (typeof model === 'string' && modelName.test(model)),
      'INVALID_WORLD',
      'Invalid model.',
    );
    await this.init();
    const worldId = (slug(title) || 'world') + '-' + randomUUID().slice(0, 8);
    const base = path.join(this.root, worldId);
    const initial = path.join(base, 'revisions', 'initial');

    try {
      await fs.mkdir(initial, { recursive: true });
      for (const directory of ['content', 'world', 'actors']) {
        await fs.mkdir(path.join(initial, directory));
      }
      await fs.copyFile(
        path.join(template, 'master-instructions.md'),
        path.join(initial, 'AGENTS.md'),
      );
      await atomic(path.join(initial, 'seed.md'), seed.trim() + '\n');
      await atomic(path.join(initial, 'policy.md'), policy?.trim() || defaultPolicy);
      await atomic(
        path.join(initial, 'world', 'index.md'),
        '# World index\n\nLink durable entities and events here.\n',
      );
      const files = await manifest(initial);
      const head = digest(JSON.stringify(files)).slice(0, 24);
      await fs.rename(initial, path.join(base, 'revisions', head));
      await writeJson(path.join(base, 'world.json'), {
        schema: 1,
        id: worldId,
        title: title.trim(),
        head,
        model: model ?? null,
        ...(preset ? { template: preset.id } : {}),
      });
      await writeJson(path.join(base, 'auth.json'), {
        roles: [],
        identities: [{ id: 'visitor', label: 'Visitor', roles: [], credentials: [] }],
      });
      return await this.get(worldId);
    } catch (error) {
      await fs.rm(base, { recursive: true, force: true });
      throw error;
    }
  }

  async #open(worldId) {
    const base = path.join(this.root, worldId);
    const stat = await fs.lstat(base).catch((error) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    check(stat?.isDirectory() && !stat.isSymbolicLink(), 'NOT_FOUND', 'World not found.', 404);
    const meta = await readJson(path.join(base, 'world.json'), null);
    check(
      meta?.schema === 1 && meta.id === worldId,
      'NOT_FOUND',
      'World not found or unsupported workspace format.',
      404,
    );
    return new World(this, base);
  }

  async get(worldId) {
    check(id(worldId), 'NOT_FOUND', 'World not found.', 404);
    if (!this.worlds.has(worldId)) {
      // Cache the opening promise so simultaneous callers share the world's queues.
      const opening = this.#open(worldId);
      this.worlds.set(worldId, opening);
      opening.catch(() => {
        if (this.worlds.get(worldId) === opening) {
          this.worlds.delete(worldId);
        }
      });
    }
    return this.worlds.get(worldId);
  }

  async remove(worldId) {
    const world = await this.get(worldId);
    const directory = await world.detach();
    this.worlds.delete(worldId);
    const cleanupError = await fs
      .rm(directory, { recursive: true, force: true })
      .catch((error) => error);
    return { base: world.base, cleanupError };
  }
}

export class World {
  #active = 0;
  #detached = false;

  constructor(lib, base) {
    this.lib = lib;
    this.base = base;
    this.queue = withQueue();
    this.metaQueue = withQueue();
    this.access = new WorldAccess(this.file('auth.json'));
    this.index = new Map();
    this.searchReviews = new SearchReviews(this);
  }

  async use(work) {
    check(!this.#detached, 'NOT_FOUND', 'World not found.', 404);
    this.#active++;
    try {
      return await work();
    } finally {
      this.#active--;
    }
  }

  async detach() {
    check(
      !this.#detached && this.#active === 0,
      'WORLD_BUSY',
      'Wait for the world’s active requests to finish or stop them, then try again.',
      409,
    );
    const directory = path.join(
      this.lib.root,
      '.deleted-' + path.basename(this.base) + '-' + randomUUID(),
    );
    this.#detached = true;
    try {
      // Remove the whole workspace from view before deleting any of its files.
      await fs.rename(this.base, directory);
      return directory;
    } catch (error) {
      this.#detached = false;
      throw error;
    }
  }

  file(name) {
    return path.join(this.base, name);
  }

  async meta() {
    const meta = await readJson(this.file('world.json'));
    return { ...meta, agents: agentsOf(meta) };
  }

  definitionRevision({ title, seed, policy }) {
    return digest(JSON.stringify([title, seed, policy]));
  }

  async definition(meta) {
    meta ??= await this.meta();
    const snapshot = this.file('revisions/' + meta.head);
    const [seed, policy] = await Promise.all(
      ['seed.md', 'policy.md'].map((name) => fs.readFile(path.join(snapshot, name), 'utf8')),
    );
    const values = { title: meta.title, seed, policy };
    return { ...values, revision: this.definitionRevision(values) };
  }

  async #stageDefinition(before, next) {
    const stage = this.file('staging/definition-' + randomUUID());
    try {
      await fs.mkdir(path.dirname(stage), { recursive: true });
      await fs.cp(this.file('revisions/' + before.head), stage, { recursive: true });
      await atomic(path.join(stage, 'seed.md'), next.seed);
      await atomic(path.join(stage, 'policy.md'), next.policy);
      const files = await manifest(stage);
      const head = digest(JSON.stringify(files)).slice(0, 24);
      await this.installRevision(stage, head);
      return head;
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }

  async updateDefinition({ title, seed, policy, revision }) {
    check(
      typeof title === 'string' && title.trim() && title.length <= 100,
      'INVALID_WORLD',
      'Enter a world title of up to 100 characters.',
    );
    check(
      typeof seed === 'string' && seed.trim(),
      'INVALID_WORLD',
      'Enter the starting point for this world.',
    );
    check(typeof policy === 'string', 'INVALID_WORLD', 'Invalid generation rules.');
    return this.queue(async () => {
      const before = await this.meta();
      const old = await this.definition(before);
      check(
        revision === old.revision,
        'WORLD_CHANGED',
        'The world definition changed while settings were open. ' +
          'Reopen the current definition before saving.',
        409,
      );
      const seedChanged = old.seed.trimEnd() !== seed.trimEnd();
      const policyChanged = old.policy.trimEnd() !== policy.trimEnd();
      const next = {
        title: title.trim(),
        seed: seedChanged ? seed.trimEnd() + '\n' : old.seed,
        policy: policyChanged ? policy.trimEnd() + (policy.trim() ? '\n' : '') : old.policy,
      };
      if (old.title === next.title && old.seed === next.seed && old.policy === next.policy) {
        return old;
      }
      const head =
        seedChanged || policyChanged ? await this.#stageDefinition(before, next) : before.head;
      await this.updateMeta((current) => ({ ...current, head, title: next.title }));
      await this.recordRevision({ revision: head, parent: before.head, tool: 'definition' });
      return { ...next, revision: this.definitionRevision(next) };
    });
  }

  async installRevision(staged, revision, signal) {
    signal?.throwIfAborted();
    try {
      await fs.rename(staged, this.file('revisions/' + revision));
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) {
        throw error;
      }
    }
  }

  async updateMeta(change, beforeWrite = () => {}) {
    return this.metaQueue(async () => {
      const next = change(await this.meta());
      await beforeWrite();
      await writeJson(this.file('world.json'), next);
      return next;
    });
  }

  recordRevision(change) {
    return append(this.file('changes.jsonl'), { at: new Date().toISOString(), ...change });
  }

  async assertSameAccess(previous) {
    const current = await this.access.identity(previous.id);
    check(
      previous.roles.length === current.roles.length &&
        previous.roles.every((role) => current.roles.includes(role)),
      'ACCESS_CHANGED',
      'The identity’s access changed. Retry using the updated permissions.',
      409,
    );
  }

  async setAgents(data) {
    const agents = { master: agentConfig(data.master), player: agentConfig(data.player) };
    await this.updateMeta((meta) => ({ ...meta, model: null, agents }));
    return { agents };
  }

  async setModel(model) {
    const candidate = agentConfig({ model }).model;
    await this.updateMeta((meta) => ({
      ...meta,
      model: candidate,
      agents: {
        master: { ...meta.agents.master, model: candidate },
        player: { ...meta.agents.player, model: candidate },
      },
    }));
    return { model: candidate };
  }

  async newSession(identityId) {
    await this.access.identity(identityId);
    const sid = randomUUID();
    await writeJson(this.file('sessions/' + sid + '/session.json'), {
      id: sid,
      identity: identityId,
      created: new Date().toISOString(),
    });
    return sid;
  }

  async session(sid, identityId) {
    check(id(sid), 'NOT_FOUND', 'Session not found.', 404);
    const session = await readJson(this.file('sessions/' + sid + '/session.json'), null);
    check(session?.identity === identityId, 'NOT_FOUND', 'Session not found.', 404);
    return session;
  }

  async titleSession(sid, identityId, input) {
    const singleLine = typeof input === 'string' ? input.replace(/\s+/gu, ' ').trim() : '';
    if (!singleLine) {
      return;
    }
    const characters = Array.from(singleLine);
    const title =
      characters.length <= 72 ? singleLine : characters.slice(0, 71).join('').trimEnd() + '…';
    await this.metaQueue(async () => {
      const session = await this.session(sid, identityId);
      if (!session.title) {
        await writeJson(this.file('sessions/' + sid + '/session.json'), { ...session, title });
      }
    });
  }

  async sessions(identityId) {
    const rows = [];
    const entries = await fs
      .readdir(this.file('sessions'))
      .catch((error) => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
    for (const entry of entries) {
      if (!id(entry)) {
        continue;
      }
      const session = await readJson(this.file('sessions/' + entry + '/session.json'), null);
      if (session?.identity === identityId) {
        rows.push(session);
      }
    }
    return rows.sort((a, b) => b.created.localeCompare(a.created));
  }

  async events(sid, identityId, kind = 'events') {
    return (await this.eventPage(sid, identityId, kind)).rows;
  }

  async #chatPage(session, before) {
    const { id: sid, identity } = session;
    if (before === 0) {
      return { rows: [], before: null };
    }
    const { id } = await this.meta();
    const chat = await this.lib.runner?.playerHistory?.('player:' + id + ':' + sid);
    if (!chat?.length) {
      return historyPage(this.file('sessions/' + sid + '/chat.jsonl'), 100, before);
    }
    if (!session.title && before === undefined) {
      await this.titleSession(sid, identity, chat.find((row) => row.role === 'user')?.text).catch(
        () => {},
      );
    }
    const end = Math.min(before ?? chat.length, chat.length);
    const start = Math.max(0, end - 100);
    return { rows: chat.slice(start, end), before: start || null };
  }

  async eventPage(sid, identityId, kind, before) {
    const identity = await this.access.identity(identityId);
    const session = await this.session(sid, identityId);
    check(
      before === undefined || (Number.isSafeInteger(before) && before >= 0),
      'BAD_REQUEST',
      'Invalid history cursor.',
    );
    const page =
      kind === 'chat'
        ? await this.#chatPage(session, before)
        : await historyPage(this.file('sessions/' + sid + '/events.jsonl'), 100, before);
    if (!page.rows.length) {
      return page;
    }
    const links = pageLinks(await this.load((await this.meta()).head), identity);
    const rows = page.rows.map((row) => linkedHistoryRow(row, kind, links));
    await this.assertSameAccess(identity);
    return { ...page, rows };
  }

  async load(revision) {
    check(/^[a-f0-9]{24}$/.test(revision), 'INVALID_WORKSPACE', 'Invalid revision.');
    if (!this.index.has(revision)) {
      const directory = this.file('revisions/' + revision);
      this.index.set(revision, await docsAt(directory, await manifest(directory)));
      if (this.index.size > 12) {
        this.index.delete(this.index.keys().next().value);
      }
    }
    return this.index.get(revision);
  }

  search(docs, identity, query, options = {}) {
    return hybrid(docs, identity, query, {
      embedder: this.lib.embedder,
      cache: path.join(this.lib.root, '.cache'),
      lexicalOnly: this.lib.lexicalOnly,
      ...options,
    });
  }

  async #reviewSearch(args, call) {
    const offset = args?.offset ?? 0;
    check(Number.isSafeInteger(offset) && offset >= 0, 'BAD_QUERY', 'Invalid search offset.');
    check(
      !args?.revision || args.revision === call.revision,
      'STALE_SEARCH',
      'Records changed. Start the search again to see the new results.',
      409,
    );
    const { terms, filters } = parseSearch(args?.query);
    const mode = !terms ? 'browse' : this.lib.lexicalOnly ? 'text-only' : 'hybrid';
    check(
      !offset || !args.mode || args.mode === mode,
      'STALE_SEARCH',
      'Search mode changed. Start the search again.',
      409,
    );
    call.announce({
      phase: 'working',
      step: 'search',
      subject: terms || filters.section || filters.site || null,
    });
    return this.searchReviews.complete({
      ...call,
      query: args.query,
      context: toolContext(args),
      terms,
      filters,
      offset,
    });
  }

  async #interact(meta, identity, sid, args, signal, announce) {
    check(
      typeof args?.action === 'string' && args.action.trim(),
      'BAD_ACTION',
      'Enter one natural-language action.',
    );
    check(this.lib.runner, 'RUNNER_UNAVAILABLE', 'Codex is required to process this action.', 503);
    const context = toolContext(args);
    const turn = await runSteward(
      this,
      meta,
      identity,
      sid,
      {
        tool: 'interact',
        action: args.action,
        ...(context ? { context } : {}),
      },
      signal,
      announce,
    );
    const available = await this.load(turn.revision);
    const links = pageLinks(available, identity);
    const documents = (turn.result.refs ?? []).flatMap((ref) => {
      const doc = available.find(
        (candidate) => candidate.id === ref && canRead(candidate, identity),
      );
      return doc ? [describe(doc, false, links)] : [];
    });
    return {
      revision: turn.revision,
      result: { status: turn.result.status, text: links(turn.result.text), documents },
    };
  }

  async invoke(
    identityId,
    sid,
    tool,
    args,
    { signal, write = false, publishedOnly = false, turn: chatTurn = null, announce = () => {} } = {},
  ) {
    check(
      ['search', 'open', 'interact'].includes(tool),
      'NO_TOOL',
      'Unknown world operation.',
      404,
    );
    const queuedOptions = { signal, write: true, turn: chatTurn, announce };
    if (tool === 'interact' && !write) {
      return this.queue(() => this.invoke(identityId, sid, tool, args, queuedOptions));
    }

    signal?.throwIfAborted();
    await this.session(sid, identityId);
    const identity = await this.access.identity(identityId);
    const meta = await this.meta();
    const docs = await this.load(meta.head);
    const stamp = new Date().toISOString();
    let revision = meta.head;
    const log = this.file('sessions/' + sid + '/events.jsonl');
    const call = randomUUID();
    let result;

    try {
      if (tool === 'search') {
        result = await this.#reviewSearch(args, {
          identity,
          sid,
          chatTurn,
          signal,
          announce,
          docs,
          revision,
        });
        revision = result.revision;
      }
      if (tool === 'open') {
        const key = recordId(args?.id);
        check(key, 'NOT_FOUND', 'Document not found.', 404);
        let available = docs;
        let doc = docs.find((candidate) => candidate.id === key && canRead(candidate, identity));
        check(doc, 'NOT_FOUND', 'Document not found.', 404);
        announce({ phase: 'working', step: 'open', subject: doc.title });
        if (doc.status === 'stub') {
          check(
            !publishedOnly,
            'RECORD_PENDING',
            'Open this record after the current request finishes to create its full text.',
            409,
          );
          if (!write && this.lib.runner) {
            // Re-read the committed head after entering the world's publication queue.
            return this.queue(() => this.invoke(identityId, sid, tool, args, queuedOptions));
          }
          check(this.lib.runner, 'RUNNER_UNAVAILABLE', 'The document is not available yet.', 503);
          const turn = await runSteward(
            this,
            meta,
            identity,
            sid,
            { tool, id: doc.id },
            signal,
            announce,
          );
          revision = turn.revision;
          available = await this.load(revision);
          doc = available.find(
            (candidate) =>
              candidate.id === key &&
              canRead(candidate, identity) &&
              candidate.status === 'published',
          );
          check(doc, 'NOT_FOUND', 'Document not found.', 404);
          announce({ phase: 'working', step: 'open', subject: doc.title });
        }
        result = describe(doc, true, pageLinks(available, identity));
      }
      if (tool === 'interact') {
        const outcome = await this.#interact(meta, identity, sid, args, signal, announce);
        revision = outcome.revision;
        result = outcome.result;
      }
      if (!write) {
        signal?.throwIfAborted();
      }
      await this.assertSameAccess(identity);
      await append(log, { call, at: stamp, tool, turn: chatTurn, input: args, result, revision });
      return result;
    } catch (error) {
      await append(log, {
        call,
        at: stamp,
        tool,
        turn: chatTurn,
        input: args,
        error:
          error instanceof Fault
            ? { code: error.code, message: error.message }
            : { code: signal?.aborted ? 'CANCELLED' : 'INTERNAL' },
        revision: meta.head,
      });
      throw error;
    }
  }

  async citePages(identityId, value) {
    const identity = await this.access.identity(identityId);
    const links = pageLinks(await this.load((await this.meta()).head), identity);
    await this.assertSameAccess(identity);
    return links(value);
  }
}
