import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

import { Fault } from '../core/files.mjs';

export class AppServerRpc extends EventEmitter {
  pending = new Map();
  handler;
  sequence = 0;
  stopped = false;

  constructor(binary, role, prefix = []) {
    super();
    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
    delete env.OPENAI_BASE_URL;

    const args = [
      ...prefix,
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'model_provider="openai"',
      '-c',
      'web_search="disabled"',
      '-c',
      'features.apps=false',
      '-c',
      'features.plugins=false',
    ];
    if (role !== 'master') {
      args.push(
        '-c',
        'features.shell_tool=false',
        '-c',
        'features.unified_exec=false',
        '-c',
        'features.multi_agent=false',
      );
    }
    this.child = spawn(binary, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    let readOnly = false;
    this.child.stderr.on('data', (chunk) => {
      if (/read-only file system|unable to open database file/i.test(chunk.toString())) {
        readOnly = true;
      }
    });
    this.child.stdin.on('error', () => {});
    this.child.on('error', () =>
      this.fail(
        new Fault(
          'RUNNER_UNAVAILABLE',
          'Codex could not start. Check the existing Codex installation.',
          503,
        ),
      ),
    );
    this.child.on('close', () =>
      this.fail(
        readOnly
          ? new Fault(
              'CODEX_STATE_READ_ONLY',
              'Codex cannot write its own local state directory in this environment. ' +
                'The existing Codex installation must be able to start App Server.',
              503,
            )
          : new Fault('RUNNER_EXIT', 'Codex App Server exited before finishing.', 503),
      ),
    );
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      try {
        void this.receive(JSON.parse(line));
      } catch {}
    });
  }

  fail(error) {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.emit('closed', error);
  }

  send(value) {
    if (!this.stopped) {
      this.child.stdin.write(JSON.stringify(value) + '\n');
    }
  }

  async answerRequest(message) {
    const { id, method, params } = message;
    try {
      let answer;
      if (method === 'item/tool/call') {
        answer = this.handler
          ? await this.handler(params)
          : {
              success: false,
              contentItems: [{ type: 'inputText', text: 'This tool is not available.' }],
            };
      } else if (method.includes('requestApproval')) {
        answer = { decision: 'decline' };
      } else {
        this.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: 'This request is not supported by the world runner.' },
        });
        return;
      }
      this.send({ jsonrpc: '2.0', id, result: answer });
    } catch {
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'Tool request was not completed.' },
      });
    }
  }

  async receive(message) {
    if (message.method && message.id !== undefined) {
      await this.answerRequest(message);
      return;
    }
    if (message.id === undefined) {
      if (message.method) {
        this.emit('note', message);
      }
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(
        new Fault(
          'RUNNER_RPC',
          String(message.error.message ?? 'Codex rejected the request.').slice(0, 260),
          502,
        ),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  call(method, params, ms = 20000) {
    if (this.stopped) {
      return Promise.reject(new Fault('RUNNER_EXIT', 'Codex process is not running.', 503));
    }
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer =
        ms === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(
                new Fault(
                  'RUNNER_RPC_TIMEOUT',
                  'The Codex service did not answer ' + method + '.',
                  504,
                ),
              );
            }, ms);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async init() {
    await this.call('initialize', {
      clientInfo: { name: 'world_unwritten', title: 'World Unwritten', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    this.send({ jsonrpc: '2.0', method: 'initialized' });
  }

  close() {
    this.child.kill();
    this.fail(new Fault('CANCELLED', 'Codex process stopped.', 499));
  }
}
