import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

import { Fault } from '../core/files.mjs';

async function isFile(candidate) {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
      throw error;
    }
    return false;
  }
}

async function npmNativeExecutable(entry, arch) {
  const target = {
    x64: 'x86_64-pc-windows-msvc',
    arm64: 'aarch64-pc-windows-msvc',
  }[arch];
  if (!target) {
    throw new Fault(
      'RUNNER_UNAVAILABLE',
      'This Windows architecture is not supported by the Codex installation.',
      503,
    );
  }

  const installed = await fs.realpath(entry);
  const require = createRequire(installed);
  let vendor;
  try {
    const platformPackage = require.resolve('@openai/codex-win32-' + arch + '/package.json');
    vendor = path.join(path.dirname(platformPackage), 'vendor');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') {
      throw error;
    }
    vendor = path.join(path.dirname(installed), '..', 'vendor');
  }
  const native = path.join(vendor, target, 'bin', 'codex.exe');
  if (await isFile(native)) {
    return native;
  }
  throw new Fault(
    'RUNNER_UNAVAILABLE',
    'The npm Codex package has no native executable. ' +
      'Reinstall Codex with optional dependencies enabled.',
    503,
  );
}

// Windows cannot spawn npm's .cmd shim without a command shell. Execute
// the installed official package's Node entry directly, never parse the shim.
export async function codexCommand(
  binary,
  args,
  {
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    node = process.execPath,
  } = {},
) {
  if (platform !== 'win32') {
    return { command: binary, args };
  }
  const filename = path.basename(binary);
  if (/\.[cm]?js$/i.test(filename)) {
    return { command: node, args: [binary, ...args] };
  }
  const name = filename.toLowerCase();
  if (name !== 'codex' && name !== 'codex.cmd') {
    return { command: binary, args };
  }

  const explicit = path.dirname(binary) !== '.';
  const directories = explicit
    ? [path.dirname(binary)]
    : (env.Path ?? env.PATH ?? '')
        .split(';')
        .map((dir) => dir.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
  for (const directory of directories) {
    const executable = path.join(directory, 'codex.exe');
    if (name === 'codex' && (await isFile(executable))) {
      return { command: executable, args };
    }
    if (!(await isFile(path.join(directory, 'codex.cmd')))) {
      continue;
    }

    const packageRoot =
      path.basename(directory).toLowerCase() === '.bin'
        ? path.join(directory, '..')
        : path.join(directory, 'node_modules');
    const entry = path.join(packageRoot, '@openai', 'codex', 'bin', 'codex.js');
    if (await isFile(entry)) {
      return { command: await npmNativeExecutable(entry, arch), args };
    }
  }
  throw new Fault(
    'RUNNER_UNAVAILABLE',
    'Codex was not found on Windows. ' +
      'Install the official Codex CLI or set WU_CODEX to its executable.',
    503,
  );
}
