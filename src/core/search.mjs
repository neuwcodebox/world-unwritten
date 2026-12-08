import fs from 'node:fs/promises';
import path from 'node:path';

import { abortable, check, digest, id, Fault, readJson, writeJson } from './files.mjs';

export const norm = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const ord = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cjk = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function lexical(text) {
  const parts = norm(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  const grams = parts.flatMap((word) => {
    if (!cjk.test(word)) {
      return [];
    }
    const characters = [...word];
    return characters.slice(1).map((character, index) => characters[index] + character);
  });
  return [...parts, ...grams];
}

function validateMetadata(meta, filename) {
  const field = (name, valid, expected) =>
    check(
      valid,
      'INVALID_CONTENT',
      'Invalid metadata: ' + filename + ' (' + name + ': expected ' + expected + ')',
    );
  const string = (value, max) => typeof value === 'string' && value.length <= max;
  const label = (value, max) => string(value, max) && value.trim();
  const accessRule = /^(public|(?:role|identity):[a-z0-9][a-z0-9_-]{0,71})$/;

  field('id', id(meta.id), 'a lowercase record ID');
  field('type', id(meta.type), 'a lowercase type ID');
  field('title', label(meta.title, 180), 'a nonempty string up to 180 characters');
  field('source', label(meta.source, 240), 'a nonempty string up to 240 characters');
  field('date', string(meta.date, 100), 'a quoted date or period, or "" if unknown');
  field(
    'access',
    Array.isArray(meta.access) &&
      meta.access.length &&
      meta.access.every((entry) => typeof entry === 'string' && accessRule.test(entry)),
    'a nonempty array of public, role:<id> or identity:<id> strings',
  );
  field(
    'aliases',
    meta.aliases === undefined ||
      (Array.isArray(meta.aliases) && meta.aliases.every((alias) => string(alias, 120))),
    'an array of strings up to 120 characters each',
  );
  field(
    'status',
    meta.status === undefined || ['published', 'stub'].includes(meta.status),
    '"published" or "stub"',
  );
  for (const name of ['site', 'section']) {
    field(
      name,
      meta[name] === undefined || label(meta[name], 240),
      'a nonempty string up to 240 characters',
    );
  }
  field(
    'section',
    meta.section === undefined || meta.section.split('/').every((part) => part.trim()),
    'nonempty slash-separated parts',
  );
}

export function parseDoc(raw, filename) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  check(match, 'INVALID_CONTENT', 'Missing JSON front matter: ' + filename);
  let meta;
  try {
    meta = JSON.parse(match[1]);
  } catch {
    throw new Fault('INVALID_CONTENT', 'Invalid JSON front matter: ' + filename);
  }
  check(
    meta && typeof meta === 'object' && !Array.isArray(meta),
    'INVALID_CONTENT',
    'Expected a JSON metadata object: ' + filename,
  );
  validateMetadata(meta, filename);

  const parsed = {
    site: meta.site?.trim(),
    section: meta.section?.trim(),
    id: meta.id,
    type: meta.type,
    title: meta.title,
    source: meta.source,
    date: meta.date,
    access: meta.access,
    aliases: meta.aliases ?? [],
    status: meta.status ?? 'published',
    body: match[2].trim(),
    filename: path.posix.basename(filename),
    version: digest(raw).slice(0, 16),
  };
  if (parsed.status === 'published') {
    check(parsed.body, 'INVALID_CONTENT', 'Empty published document: ' + filename);
  }
  return parsed;
}

export async function docsAt(root, files) {
  const docs = [];
  const seen = new Set();
  for (const { path: file } of files) {
    if (!file.startsWith('content/') || !file.endsWith('.md')) {
      continue;
    }
    const doc = parseDoc(await fs.readFile(path.join(root, file), 'utf8'), file);
    check(!seen.has(doc.id), 'INVALID_CONTENT', 'Duplicate document ID: ' + doc.id);
    seen.add(doc.id);
    docs.push(doc);
  }
  return docs;
}

export const canRead = (doc, identity) =>
  doc.access.some(
    (entry) =>
      entry === 'public' ||
      entry === 'identity:' + identity.id ||
      (identity.roles.includes(entry.slice(5)) && entry.startsWith('role:')),
  );

const linkPrefix = 'world://records/';
export const recordUrl = (recordId) => linkPrefix + recordId;

export function recordId(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const key = value.startsWith(linkPrefix) ? value.slice(linkPrefix.length) : value;
  return id(key) ? key : null;
}

const filenameKey = (name) => name.normalize('NFC').toLowerCase().split('/').at(-1);
const fragment =
  /\[([^\]\n]{1,180})\]\((world:\/\/records\/[a-z0-9][a-z0-9_-]{0,71}|[a-z0-9][a-z0-9_-]{0,71}|[\p{L}\p{N}_/.-]+\.md)\)|\[(?:`)?([\p{L}\p{N}_/.-]+\.md)(?:`)?\]/giu;

export function pageLinks(docs, identity) {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const byFilename = new Map();
  for (const doc of docs) {
    const key = filenameKey(doc.filename ?? doc.id + '.md');
    byFilename.set(key, byFilename.has(key) ? null : doc);
  }
  return (body, { plain = false } = {}) =>
    String(body).replace(fragment, (_match, label, target, legacy) => {
      const ref = target ?? legacy;
      const key = recordId(ref);
      const doc = key ? byId.get(key) : byFilename.get(filenameKey(ref));
      // Resolve legacy basenames before checking access: permissions must not
      // make an ambiguous citation resolve to a different page.
      if (!doc || !canRead(doc, identity)) {
        return '…';
      }
      const title = doc.title.replace(/[\[\]\r\n]/g, ' ').trim();
      return plain ? title : '[' + title + '](' + recordUrl(doc.id) + ')';
    });
}

const snippet = (body) => body.replace(/\s+/g, ' ').slice(0, 230);
export const documentSite = (doc) => doc.site ?? doc.source;

export function describe(doc, full = false, linkContent = (body) => body) {
  const site = documentSite(doc);
  const siteQuery = 'site:' + JSON.stringify(site);
  return {
    id: doc.id,
    title: doc.title,
    source: doc.source,
    date: doc.date,
    type: doc.type,
    version: doc.version,
    url: recordUrl(doc.id),
    ...(site ? { site } : {}),
    ...(doc.section ? { section: doc.section } : {}),
    ...(full && site
      ? {
          navigation: {
            siteQuery,
            ...(doc.section
              ? {
                  sectionQuery: siteQuery + ' section:' + JSON.stringify(doc.section),
                }
              : {}),
            yearFilter: 'year:YYYY..YYYY',
          },
        }
      : {}),
    ...(full
      ? { body: linkContent(doc.body) }
      : { snippet: snippet(linkContent(doc.body, { plain: true })) }),
  };
}

const scopePattern = /(^|\s)(site|section|year):("(?:[^"\\]|\\.)*"|[^\s]+)(?=\s|$)/gi;

function yearRange(value) {
  const range = value.match(/^(\d{4})?(\.\.)(\d{4})?$/);
  check(
    /^\d{4}$/.test(value) || (range && (range[1] || range[3])),
    'BAD_QUERY',
    'Use a year or a range such as 2050..2054.',
  );
  if (!range) {
    return { from: Number(value), to: Number(value) };
  }
  const from = range[1] === undefined ? null : Number(range[1]);
  const to = range[3] === undefined ? null : Number(range[3]);
  check(
    from === null || to === null || from <= to,
    'BAD_QUERY',
    'The start year must be before the end year.',
  );
  return { from, to };
}

export function parseSearch(query) {
  check(typeof query === 'string' && query.trim(), 'BAD_QUERY', 'Enter a search query.');
  const filters = {};
  const terms = query
    .replace(scopePattern, (_match, separator, type, token) => {
      let value = token;
      if (token.startsWith('"')) {
        try {
          value = JSON.parse(token);
        } catch {
          throw new Fault('BAD_QUERY', 'Check the search filters.');
        }
      }
      type = type.toLowerCase();
      check(
        typeof value === 'string' && value.trim() && !Object.hasOwn(filters, type),
        'BAD_QUERY',
        'Check the search filters.',
      );
      if (type === 'year') {
        filters.year = yearRange(value);
      } else if (type === 'section') {
        const parts = value.split('/').map((part) => part.trim());
        check(parts.every(Boolean), 'BAD_QUERY', 'Choose a section path.');
        filters.section = parts.join('/');
      } else {
        filters[type] = value.trim();
      }
      return separator;
    })
    .trim();
  // Keep wildcard browsing available to clients with the non-empty query contract.
  return { terms: terms === '*' ? '' : terms, filters };
}

function dateParts(date) {
  const match = String(date).match(
    /^(\d{4})(?=$|[^\p{L}\p{N}]|년)(?:[-./]\s*(\d{1,2})(?:[-./]\s*(\d{1,2}))?|년(?:\s*(\d{1,2})월(?:\s*(\d{1,2})일)?)?)?/u,
  );
  return match
    ? [Number(match[1]), Number(match[2] ?? match[4] ?? 0), Number(match[3] ?? match[5] ?? 0)]
    : null;
}

function chronology(doc) {
  const date = dateParts(doc.date);
  return date ? date[0] * 10000 + date[1] * 100 + date[2] : -1;
}

export function searchableDocs(docs, identity, filters) {
  const { site, section, year } = filters;
  const matches = (value, expected) => typeof value === 'string' && norm(value) === norm(expected);
  const sectionPath = (value) =>
    norm(value)
      .split('/')
      .map((part) => part.trim());
  const requestedPath = section ? sectionPath(section) : null;

  return docs.filter((doc) => {
    if (!canRead(doc, identity) || (site && !matches(documentSite(doc), site))) {
      return false;
    }
    if (requestedPath) {
      const candidate = doc.section ? sectionPath(doc.section) : [];
      if (!requestedPath.every((part, index) => candidate[index] === part)) {
        return false;
      }
    }
    if (!year) {
      return true;
    }
    const date = dateParts(doc.date);
    return (
      date !== null &&
      (year.from === null || date[0] >= year.from) &&
      (year.to === null || date[0] <= year.to)
    );
  });
}

function textIndex(doc) {
  const titles = [doc.title, ...doc.aliases].map(norm);
  const words = lexical(doc.body + ' ' + doc.title + ' ' + doc.aliases.join(' '));
  const frequencies = new Map();
  for (const word of words) {
    frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
  }
  return { doc, titles, frequencies, length: words.length };
}

export function fullText(docs, query) {
  const normalized = norm(query);
  const terms = [...new Set(lexical(normalized))];
  const pool = docs.map(textIndex);
  const averageLength =
    pool.reduce((sum, row) => sum + row.length, 0) / Math.max(pool.length, 1) || 1;
  const documentFrequency = new Map(
    terms.map((term) => [term, pool.filter((row) => row.frequencies.has(term)).length]),
  );

  return pool
    .map((row) => {
      const exact = row.titles.includes(normalized);
      let score = exact ? 24 : 0;
      if (normalized.length >= 2 && row.titles.some((title) => title.includes(normalized))) {
        score += 6;
      }
      if (normalized.length >= 2 && norm(row.doc.body).includes(normalized)) {
        score += 1.5;
      }
      for (const term of terms) {
        const count = row.frequencies.get(term) ?? 0;
        const frequency = documentFrequency.get(term);
        if (count) {
          score +=
            Math.log(1 + (pool.length - frequency + 0.5) / (frequency + 0.5)) *
            ((count * 2.2) / (count + 1.2 * (0.25 + (0.75 * row.length) / averageLength)));
        }
      }
      return { doc: row.doc, score, exact };
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || ord(a.doc.id, b.doc.id));
}

function cosine(a, b) {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
    aa += a[index] * a[index];
    bb += b[index] * b[index];
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

export class Embedder {
  #pipeline;

  constructor(cache) {
    this.cache = cache;
    this.key = 'multilingual-e5-small-q8-761b726d';
  }

  async embed(text) {
    try {
      this.#pipeline ??= import('@huggingface/transformers').then(({ pipeline, env }) => {
        env.allowLocalModels = false;
        env.cacheDir = path.join(this.cache, 'model');
        return pipeline('feature-extraction', 'Xenova/multilingual-e5-small', {
          dtype: 'q8',
          device: 'cpu',
          revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
        });
      });
      const model = await this.#pipeline;
      const vector = await model(text, { pooling: 'mean', normalize: true });
      return [...vector.data];
    } catch {
      this.#pipeline = undefined;
      throw new Fault(
        'EMBEDDINGS_UNAVAILABLE',
        'The local embedding model could not load. ' +
          'Check the model cache or internet access, then retry.',
        503,
      );
    }
  }
}

function validVector(vector) {
  return Array.isArray(vector) && vector.length && vector.every(Number.isFinite);
}

async function embedding(embedder, cache, key, input, signal) {
  signal?.throwIfAborted();
  const file = cache
    ? path.join(cache, 'vectors', digest(embedder.key + '\0' + key) + '.json')
    : null;
  if (file) {
    const cached = await readJson(file, null).catch((error) => {
      if (error instanceof SyntaxError) {
        return null;
      }
      throw error;
    });
    if (validVector(cached)) {
      return cached;
    }
  }

  const vector = await abortable(() => embedder.embed(input), signal).catch((error) => {
    signal?.throwIfAborted();
    if (error instanceof Fault) {
      throw error;
    }
    throw new Fault(
      'EMBEDDINGS_UNAVAILABLE',
      'The semantic search model could not run. Search was not performed.',
      503,
    );
  });
  signal?.throwIfAborted();
  check(
    validVector(vector),
    'EMBEDDINGS_UNAVAILABLE',
    'The semantic search model returned an invalid vector.',
    503,
  );
  if (file) {
    await writeJson(file, vector);
  }
  return vector;
}

async function semanticMatches(docs, terms, embedder, cache, signal) {
  check(embedder, 'EMBEDDINGS_UNAVAILABLE', 'The semantic search model is unavailable.', 503);
  const query = await embedding(
    embedder,
    cache,
    'query:' + norm(terms),
    'query: ' + norm(terms),
    signal,
  );
  const matches = [];
  for (const doc of docs) {
    const text = [doc.title, ...doc.aliases, doc.body].join('\n').slice(0, 8000);
    const vector = await embedding(
      embedder,
      cache,
      'doc:' + doc.version,
      'passage: ' + text,
      signal,
    );
    check(
      vector.length === query.length,
      'EMBEDDINGS_UNAVAILABLE',
      'Semantic search vectors are incompatible. Search was not performed.',
      503,
    );
    const score = cosine(query, vector);
    if (score >= 0.7) {
      matches.push({ doc, score });
    }
  }
  return matches.sort((a, b) => b.score - a.score || ord(a.doc.id, b.doc.id));
}

function addRanks(ranks, order, key) {
  order.forEach(({ doc, score, exact }, index) => {
    const row = ranks.get(doc.id) ?? { doc, fusion: 0, exact: false };
    row.fusion += 1 / (60 + index + 1);
    row.exact ||= Boolean(exact);
    row[key] = { rank: index + 1, score: Number(score.toFixed(6)) };
    ranks.set(doc.id, row);
  });
}

export async function hybrid(
  docs,
  identity,
  query,
  { embedder, cache, lexicalOnly = false, limit = 8, offset = 0, explain = false, signal } = {},
) {
  const { terms, filters } = parseSearch(query);
  signal?.throwIfAborted();
  const eligible = searchableDocs(docs, identity, filters);
  const linkContent = pageLinks(docs, identity);
  const summary = Object.keys(filters).length || !terms ? { terms, filters } : {};
  if (!terms) {
    const sorted = eligible.sort((a, b) => chronology(b) - chronology(a) || ord(a.id, b.id));
    return {
      query,
      ...summary,
      mode: 'browse',
      results: sorted.slice(offset, offset + limit).map((doc) => describe(doc, false, linkContent)),
      ...(sorted.length > offset + limit ? { nextOffset: offset + limit } : {}),
    };
  }

  const ranks = new Map();
  addRanks(ranks, fullText(eligible, terms), 'text');
  const mode = lexicalOnly ? 'text-only' : 'hybrid';
  if (eligible.length && !lexicalOnly) {
    addRanks(ranks, await semanticMatches(eligible, terms, embedder, cache, signal), 'semantic');
  }
  signal?.throwIfAborted();

  const ranked = [...ranks.values()].sort(
    (a, b) => Number(b.exact) - Number(a.exact) || b.fusion - a.fusion || ord(a.doc.id, b.doc.id),
  );
  const results = ranked.slice(offset, offset + limit).map((row) => ({
    ...describe(row.doc, false, linkContent),
    ...(explain
      ? {
          score: {
            rankFusion: row.fusion,
            text: row.text,
            semantic: row.semantic,
            exact: row.exact,
          },
        }
      : {}),
  }));
  return {
    query,
    ...summary,
    mode,
    results,
    ...(ranked.length > offset + limit ? { nextOffset: offset + limit } : {}),
  };
}
