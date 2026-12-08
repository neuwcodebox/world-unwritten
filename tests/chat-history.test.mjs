import assert from 'node:assert/strict';
import test from 'node:test';

import { projectChat } from '../src/runner/chat-history.mjs';
import { partitionHistory } from '../web/history.js';

const playerMessage = (label) => ({
  type: 'userMessage',
  content: [
    {
      type: 'text',
      text: 'User identity: ' + JSON.stringify(label) + '. The user says:\nWhat happened?',
    },
  ],
});

test('native Codex history shows only player messages and finished replies, with the tool turn linked', () => {
  const turnId = '019abcdefa00-aaaa-7aaa-aaaa-aaaaaaaaaaaa';
  const [user, reply, waiting] = projectChat([
    {
      id: turnId,
      startedAt: 1,
      completedAt: 3,
      status: 'completed',
      items: [
        playerMessage('Field "Observer"'),
        { type: 'agentMessage', phase: 'commentary', text: 'Do not show this status as a reply.' },
        { type: 'commandExecution', text: 'Do not show command output.' },
        { type: 'agentMessage', phase: 'final_answer', text: 'The gauge recorded a new high.' },
      ],
    },
    {
      id: 'in-progress',
      startedAt: 5,
      status: 'inProgress',
      items: [
        playerMessage('Field Observer'),
        { type: 'agentMessage', text: 'Do not show a partial reply.' },
      ],
    },
    {
      id: 'non-player',
      startedAt: 6,
      status: 'completed',
      items: [
        { type: 'userMessage', content: [{ type: 'text', text: 'Do not expose other prompts.' }] },
      ],
    },
  ]);

  assert.equal(user.text, 'What happened?');
  assert.equal(reply.text, 'The gauge recorded a new high.');
  assert.equal(waiting.role, 'user');
  const { turns } = partitionHistory({
    chat: [user, reply, waiting],
    events: [
      { at: new Date(2000).toISOString(), turn: turnId, tool: 'search', result: { results: [] } },
    ],
  });
  assert.equal(turns[0].events.length, 1);
  assert.equal(turns[0].reply, reply.text);
  assert.equal(turns[1].reply, null);
});

test('resumed history keeps new chat text verbatim alongside earlier messages', () => {
  const quotedPrompt = playerMessage('Field Observer');
  const newMessage = '수위가 얼마나 올랐어?\n두 날짜를 비교해 줘.';
  const chatTurn = (id, message) => ({ id, status: 'completed', items: [message] });
  const rows = projectChat(
    [
      chatTurn('earlier', playerMessage('Field "Observer"')),
      chatTurn('first-new', { type: 'userMessage', content: [{ type: 'text', text: newMessage }] }),
      chatTurn('quote', quotedPrompt),
    ],
    'first-new',
  );
  assert.deepEqual(rows.map((row) => row.text), [
    'What happened?',
    newMessage,
    quotedPrompt.content[0].text,
  ]);
});
