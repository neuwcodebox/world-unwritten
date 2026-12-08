import fs from 'node:fs/promises';
import path from 'node:path';

import { Fault, digest, readJson, writeJson } from '../core/files.mjs';
import { dynamicTools, toolError } from '../core/tool-contract.mjs';
import { AppServerRpc } from './app-server-rpc.mjs';
import { codexCommand } from './launch.mjs';
import { projectChat } from './chat-history.mjs';

const OBSERVER_FEATURES = {
  shell_tool: false,
  apps: false,
  plugins: false,
  unified_exec: false,
  multi_agent: false,
};
const ROLE_INSTRUCTIONS = {
  master:
    'Develop this world according to its AGENTS.md. ' +
    'Work inside the task workspace and write the requested result.',
  actor:
    'Respond from your own record and observations. Give only your own words or intended action.',
  player:
    'Help the user investigate with the available tools. ' +
    'Ground dates and claims in records. Carry out only actions the user requests.',
};

async function catalog(rpc) {
  const models = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await rpc.call('model/list', {
      includeHidden: false,
      ...(cursor ? { cursor } : {}),
    });
    for (const entry of page.data ?? []) {
      const model = entry.model ?? entry.id;
      if (typeof model !== 'string' || seen.has(model)) {
        continue;
      }
      seen.add(model);
      models.push({
        model,
        label: entry.displayName ?? model,
        isDefault: entry.isDefault === true,
        defaultEffort: entry.defaultReasoningEffort ?? null,
        efforts: (entry.supportedReasoningEfforts ?? [])
          .map((option) => option.reasoningEffort)
          .filter((effort) => typeof effort === 'string'),
      });
    }
    if (cursor && cursor === page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  } while (cursor);
  return models;
}

function roleProfile(config, role) {
  const disabledServers = Object.fromEntries(
    Object.keys(config?.mcp_servers ?? {}).map((name) => [name, { enabled: false }]),
  );
  const configuredCodeMode = config?.features?.code_mode;
  const codeMode =
    typeof configuredCodeMode === 'boolean'
      ? { enabled: configuredCodeMode }
      : (configuredCodeMode ?? {});
  const features = {
    ...(role === 'master' ? { apps: false, plugins: false } : OBSERVER_FEATURES),
    current_time_reminder: false,
    code_mode: {
      ...codeMode,
      excluded_tool_namespaces: [
        ...new Set([...(codeMode.excluded_tool_namespaces ?? []), 'clock']),
      ],
      ...(codeMode.direct_only_tool_namespaces
        ? {
            direct_only_tool_namespaces: codeMode.direct_only_tool_namespaces.filter(
              (name) => name !== 'clock',
            ),
          }
        : {}),
    },
  };
  return {
    include_environment_context_time: false,
    web_search: 'disabled',
    features,
    mcp_servers: disabledServers,
    ...(role !== 'master'
      ? {
          default_permissions: 'world-observer',
          permissions: {
            'world-observer': {
              filesystem: { ':root': 'deny', ':minimal': 'read', ':workspace_roots': 'read' },
            },
          },
        }
      : {}),
  };
}

async function modelSettings(rpc, config, previous, model, effort) {
  // A resumed Codex thread can retain its previous model/effort. Resolve
  // the Codex defaults explicitly when removing a saved override.
  const reset =
    previous &&
    ((!previous.overrides && !model) ||
      (previous.overrides?.model && !model) ||
      (previous.overrides?.effort && !effort));
  const known = reset ? await catalog(rpc) : [];
  const runModel = model ?? config.model ?? known.find((entry) => entry.isDefault)?.model;
  const baseEffort = !model || model === config.model ? config.model_reasoning_effort : null;
  const runEffort =
    effort ?? baseEffort ?? known.find((entry) => entry.model === runModel)?.defaultEffort;
  return { runModel, runEffort };
}

async function openThread(rpc, settings, { role, previous, transaction }) {
  // A resumed thread keeps its dynamic tool registrations. Verify identity
  // through the caller's current handler when a tool is actually called.
  let response;
  if (previous?.threadId) {
    const fork = transaction && !transaction.thread;
    try {
      response = await rpc.call(
        fork ? 'thread/fork' : 'thread/resume',
        {
          ...settings,
          threadId: previous.threadId,
          excludeTurns: true,
          ...(fork ? { ephemeral: false, deferGoalContinuation: true } : {}),
        },
        null,
      );
    } catch (error) {
      const unavailable =
        error.code === 'RUNNER_RPC' &&
        /not found|no rollout|not persisted|unknown thread/i.test(error.message);
      if (unavailable) {
        throw new Fault(
          'SESSION_UNAVAILABLE',
          'Codex could not reopen the saved conversation. No replacement conversation was started.',
          409,
        );
      }
      throw error;
    }
  }
  if (!response) {
    response = await rpc.call(
      'thread/start',
      {
        ...settings,
        ephemeral: false,
        ...(role === 'master' ? {} : { environments: [] }),
        ...(role === 'player' ? { dynamicTools } : {}),
      },
      null,
    );
  }
  return response;
}

function toolReply(success, text) {
  return { success, contentItems: [{ type: 'inputText', text }] };
}

function observeTurn(
  rpc,
  { role, threadId, currentTurn, signal, onAnswer, announce, hasToolCalls, onCompleted },
) {
  let finalText = '';
  let answerItem;
  let settled = false;
  let resolveTurn;
  let rejectTurn;
  const completion = new Promise((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  completion.catch(() => {});
  rpc.once('closed', (error) => rejectTurn(signal?.aborted ? signal.reason : error));

  rpc.on('note', ({ method, params }) => {
    if (params?.threadId && params.threadId !== threadId) {
      return;
    }
    const turnId = currentTurn();
    if (turnId && params?.turnId && params.turnId !== turnId) {
      return;
    }

    const item = params?.item;
    if (
      method === 'item/completed' &&
      item?.type === 'agentMessage' &&
      item.phase !== 'commentary'
    ) {
      finalText = item.text;
    }
    if (
      role === 'player' &&
      method === 'item/started' &&
      item?.type === 'agentMessage' &&
      item.phase === 'final_answer'
    ) {
      answerItem = item.id;
      onAnswer?.('');
    }

    const answerDelta =
      role === 'player' &&
      method === 'item/agentMessage/delta' &&
      answerItem &&
      params.itemId === answerItem &&
      typeof params.delta === 'string' &&
      params.delta &&
      !hasToolCalls();
    if (answerDelta) {
      announce({ phase: 'writing', role });
      onAnswer?.(params.delta);
    } else if (
      !hasToolCalls() &&
      (method === 'turn/started' || method.startsWith('item/reasoning/'))
    ) {
      announce({ phase: 'thinking', role });
    }
    if (
      method === 'item/commandExecution/outputDelta' ||
      (method === 'item/started' && item?.type === 'commandExecution')
    ) {
      announce({ phase: 'working', role, step: 'review' });
    }

    if (method === 'error' && !settled) {
      if (params.willRetry === true) {
        if (answerItem) {
          answerItem = undefined;
          onAnswer?.('');
        }
        announce({ phase: 'retrying', role });
      }
      if (params.willRetry === false) {
        settled = true;
        rejectTurn(
          new Fault(
            'RUNNER_TURN',
            String(params.error?.message ?? 'Codex reported a terminal error.').slice(0, 260),
            502,
          ),
        );
      }
    }
    if (method === 'turn/completed' && !settled) {
      settled = true;
      onCompleted();
      resolveTurn(params.turn);
    }
  });
  return { completion, answer: () => finalText };
}

export class CodexRunner {
  constructor(state, { binary = process.env.WU_CODEX ?? 'codex', args = [] } = {}) {
    this.state = state;
    this.binary = binary;
    this.args = args;
    this.active = new Set();
  }

  async connection(role) {
    const launch = await codexCommand(this.binary, this.args);
    const rpc = new AppServerRpc(launch.command, role, launch.args);
    this.active.add(rpc);
    return rpc;
  }

  async inspect() {
    const rpc = await this.connection('player');
    try {
      await rpc.init();
      const account = await rpc.call('account/read', { refreshToken: false });
      return {
        ready: account?.account?.type === 'chatgpt',
        mode: account?.account?.type ?? 'signed-out',
      };
    } finally {
      rpc.close();
      this.active.delete(rpc);
    }
  }

  async models() {
    const rpc = await this.connection('player');
    try {
      await rpc.init();
      const account = await rpc.call('account/read', { refreshToken: false });
      if (account?.account?.type !== 'chatgpt') {
        throw new Fault(
          'CODEX_LOGIN',
          'Sign in to Codex with your ChatGPT account to list models.',
          503,
        );
      }
      const { config } = await rpc.call('config/read', { includeLayers: false });
      const models = await catalog(rpc);
      return {
        models,
        defaultModel: config?.model ?? models.find((model) => model.isDefault)?.model ?? null,
      };
    } finally {
      rpc.close();
      this.active.delete(rpc);
    }
  }

  saved(key) {
    return path.join(this.state, 'threads', digest(key) + '.json');
  }

  async playerHistory(key) {
    const saved = await readJson(this.saved(key), null);
    if (!saved?.threadId) {
      return [];
    }
    const rpc = await this.connection('player');
    try {
      await rpc.init();
      const { thread } = await rpc.call('thread/read', {
        threadId: saved.threadId,
        includeTurns: true,
      });
      return projectChat(thread.turns ?? [], saved.firstUnwrappedTurnId);
    } finally {
      rpc.close();
      this.active.delete(rpc);
    }
  }

  async reset(key) {
    await fs.rm(this.saved(key), { force: true });
  }

  master(options) {
    return this.run({ ...options, role: 'master' });
  }

  actor(options) {
    return this.run({ ...options, role: 'actor' });
  }

  player(options) {
    return this.run({ ...options, role: 'player' });
  }

  close() {
    for (const rpc of this.active) {
      rpc.close();
    }
  }

  async run({
    role,
    key,
    cwd,
    model,
    effort,
    prompt,
    signal,
    transaction,
    onTool,
    onTurn,
    onAnswer,
    announce = () => {},
  }) {
    signal?.throwIfAborted();
    announce({ phase: 'starting', role });
    const rpc = await this.connection(role);
    const work = new AbortController();
    let threadId;
    let turnId;
    let ended = false;
    let didOpen = false;
    let playerToolCalls = 0;

    const cancel = () => {
      work.abort(
        signal?.aborted
          ? signal.reason
          : new Fault('CANCELLED', 'The owning Codex turn stopped.', 499),
      );
      if (threadId && turnId) {
        void rpc.call('turn/interrupt', { threadId, turnId }, 3000).catch(() => {});
      }
      if (!ended) {
        rpc.close();
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });

    try {
      await rpc.init();
      const account = await rpc.call('account/read', { refreshToken: false });
      if (account?.account?.type !== 'chatgpt') {
        throw new Fault(
          'CODEX_LOGIN',
          'Sign in to Codex with your ChatGPT account before running an AI session.',
          503,
        );
      }
      const view = await rpc.call('config/read', { cwd, includeLayers: false });
      const profile = roleProfile(view?.config, role);
      const previous = transaction
        ? (transaction.thread ?? transaction.base)
        : await readJson(this.saved(key), null);
      const { runModel, runEffort } = await modelSettings(
        rpc,
        view?.config ?? {},
        previous,
        model,
        effort,
      );
      const settings = {
        cwd: path.resolve(cwd),
        approvalPolicy: 'never',
        config: profile,
        developerInstructions: ROLE_INSTRUCTIONS[role],
        ...(role === 'master' ? { sandbox: 'workspace-write' } : { permissions: 'world-observer' }),
        ...(runModel ? { model: runModel } : {}),
      };
      const response = await openThread(rpc, settings, { role, previous, transaction });
      threadId = response.thread.id;
      didOpen = true;
      const state = { threadId, overrides: { model: model ?? null, effort: effort ?? null } };

      rpc.handler = async (params) => {
        const available =
          params.threadId === threadId &&
          role === 'player' &&
          dynamicTools.some((tool) => tool.name === params.tool) &&
          onTool;
        if (!available) {
          return toolReply(false, 'Tool is unavailable in this session.');
        }
        playerToolCalls++;
        try {
          const result = await onTool(params.tool, params.arguments, work.signal, params.turnId);
          return toolReply(true, JSON.stringify(result));
        } catch (error) {
          return toolReply(false, toolError(error).message);
        } finally {
          playerToolCalls--;
          if (playerToolCalls === 0 && !work.signal.aborted) {
            announce({ phase: 'thinking', role });
          }
        }
      };

      announce({ phase: 'thinking', role });
      const observed = observeTurn(rpc, {
        role,
        threadId,
        signal,
        onAnswer,
        announce,
        currentTurn: () => turnId,
        hasToolCalls: () => playerToolCalls > 0,
        onCompleted: () => {
          ended = true;
        },
      });
      const started = await rpc.call(
        'turn/start',
        {
          threadId,
          input: [{ type: 'text', text: prompt, text_elements: [] }],
          ...(runModel ? { model: runModel } : {}),
          ...(runEffort ? { effort: runEffort } : {}),
          ...(role !== 'master' ? { environments: [], permissions: 'world-observer' } : {}),
        },
        null,
      );
      turnId = started.turn.id;
      onTurn?.(turnId);
      if (!transaction) {
        if (role === 'player') {
          state.firstUnwrappedTurnId = previous?.firstUnwrappedTurnId ?? turnId;
        }
        await writeJson(this.saved(key), state);
      }

      const finished = await observed.completion;
      if (finished.status === 'interrupted') {
        throw new Fault('RUNNER_STOPPED', 'Codex reported that the turn stopped.', 502);
      }
      if (finished.status !== 'completed') {
        throw new Fault(
          'RUNNER_TURN',
          String(finished.error?.message ?? 'Codex stopped before completing the turn.').slice(
            0,
            260,
          ),
          502,
        );
      }
      if (transaction) {
        transaction.thread = state;
      }
      return observed.answer();
    } catch (error) {
      if (!transaction && didOpen && role === 'actor' && !ended) {
        await this.reset(key);
      }
      throw error;
    } finally {
      work.abort(new Fault('CANCELLED', 'The owning Codex turn stopped.', 499));
      signal?.removeEventListener('abort', cancel);
      rpc.close();
      this.active.delete(rpc);
    }
  }
}
