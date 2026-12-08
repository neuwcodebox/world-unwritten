import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';

export const digest = (text) => createHash('sha256').update(text).digest('hex');
export const token = () => randomUUID() + randomUUID().replaceAll('-', '');

export function verifyToken(secret, hash) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(hash ?? '')) {
    return false;
  }
  return timingSafeEqual(Buffer.from(digest(secret), 'hex'), Buffer.from(hash, 'hex'));
}

export const id = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,71}$/.test(value);

export class Fault extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function check(ok, code, message, status) {
  if (!ok) {
    throw new Fault(code, message, status);
  }
}

export async function atomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

export const writeJson = (file, obj) => atomic(file, JSON.stringify(obj, null, 2) + '\n');

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length > 1) {
      return fallback;
    }
    throw error;
  }
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function manifest(root) {
  const files = [];
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      check(!entry.isSymbolicLink(), 'INVALID_WORKSPACE', 'Workspace contains a symbolic link.');
      if (entry.isDirectory()) {
        check(
          !entry.name.startsWith('.'),
          'INVALID_WORKSPACE',
          'Hidden workspace directories are not supported.',
        );
        await walk(full);
      } else {
        const stat = await fs.lstat(full);
        check(
          stat.isFile() && stat.nlink === 1,
          'INVALID_WORKSPACE',
          'Unsupported or linked workspace file.',
        );
        files.push({
          path: path.relative(root, full).split(path.sep).join('/'),
          hash: await fileDigest(full),
        });
      }
    }
  }
  await walk(root);
  return files;
}

export async function append(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(obj) + '\n', { mode: 0o600 });
}

export async function historyPage(file, count = 100, before = Infinity) {
  try {
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n').filter(Boolean);
    const end = Math.min(before, lines.length);
    const start = Math.max(0, end - count);
    return { rows: lines.slice(start, end).map((line) => JSON.parse(line)), before: start || null };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { rows: [], before: null };
    }
    throw error;
  }
}

export async function history(file, count = 32) {
  return (await historyPage(file, count)).rows;
}

export async function abortable(work, signal) {
  if (!signal) {
    return work();
  }
  signal.throwIfAborted();
  let cancel;
  const stop = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(work), stop]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export const publicError = (error) => ({
  error: error.code ?? 'INTERNAL',
  message: error instanceof Fault ? error.message : 'Unexpected local runtime error.',
});

export function withQueue() {
  let tail = Promise.resolve();
  return (work) => {
    const next = tail.then(work);
    // A failed operation must not prevent later queued work from running.
    tail = next.catch(() => {});
    return next;
  };
}
