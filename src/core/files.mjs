import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';

export const digest = text => createHash('sha256').update(text).digest('hex');
export const token = () => randomUUID() + randomUUID().replaceAll('-', '');
export function verifyToken(secret, hash) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(hash ?? '')) return false;
  return timingSafeEqual(Buffer.from(digest(secret), 'hex'), Buffer.from(hash, 'hex'));
}
export const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,71}$/.test(value);
export class Fault extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
export function check(ok, code, message, status) { if (!ok) throw new Fault(code, message, status); }
export async function atomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try { await fs.writeFile(tmp, data, { mode: 0o600, flag: 'wx' }); await fs.rename(tmp, file); }
  finally { await fs.rm(tmp, { force: true }); }
}
export const writeJson = (file, obj) => atomic(file, JSON.stringify(obj, null, 2) + '\n');
export async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file,'utf8')); }
  catch(e) { if (e.code === 'ENOENT' && arguments.length > 1) return fallback; throw e; }
}
export async function manifest(root, { max = 5000, maxBytes = 1_000_000 } = {}) {
  const out = [];
  async function walk(dir) {
    for (const e of (await fs.readdir(dir, { withFileTypes:true })).sort((a,b)=>a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const full = path.join(dir,e.name);
      check(!e.isSymbolicLink(), 'INVALID_WORKSPACE', 'Workspace contains a symbolic link.');
      if (e.isDirectory()) { check(!e.name.startsWith('.'), 'INVALID_WORKSPACE', 'Hidden workspace directories are not supported.'); await walk(full); }
      else {
        const st = await fs.lstat(full);
        check(st.isFile() && st.nlink === 1 && st.size <= maxBytes && out.length < max, 'INVALID_WORKSPACE', 'Unsupported file, or workspace limit reached.');
        out.push({ path: path.relative(root,full).split(path.sep).join('/'), hash:digest(await fs.readFile(full)) });
      }
    }
  }
  await walk(root);
  return out;
}
export async function append(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive:true });
  await fs.appendFile(file, JSON.stringify(obj)+'\n', {mode:0o600});
}
export async function history(file, count = 32) {
  try { return (await fs.readFile(file,'utf8')).trim().split('\n').filter(Boolean).slice(-count).map(l=>JSON.parse(l)); }
  catch(e) { if(e.code==='ENOENT') return []; throw e; }
}
export const publicError = e => ({error:e.code ?? 'INTERNAL',message:e instanceof Fault ? e.message : 'Unexpected local runtime error.'});
export function withQueue() {
  let tail=Promise.resolve();
  return fn => { const next=tail.then(fn); tail=next.catch(()=>{}); return next; };
}
