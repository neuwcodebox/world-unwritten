const userPrompt = /^User identity: "(?:[^"\\]|\\.)*". The user says:\n/;

function turnStartedAt(turn) {
  if (Number.isFinite(turn.startedAt)) {
    return turn.startedAt * 1000;
  }

  // UUID v7 embeds the timestamp even when Codex omits the explicit time.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(turn.id)) {
    return parseInt(turn.id.replaceAll('-', '').slice(0, 12), 16);
  }
  return 0;
}

export function projectChat(turns) {
  return turns.flatMap((turn) => {
    const user = turn.items
      .find((item) => item.type === 'userMessage')
      ?.content?.filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n');
    if (!user || !userPrompt.test(user)) {
      return [];
    }

    const started = turnStartedAt(turn);
    const completed = Number.isFinite(turn.completedAt)
      ? Math.max(started, turn.completedAt * 1000 + 999)
      : started + 1;
    const row = (role, text, time) => ({
      role,
      text,
      turn: turn.id,
      at: new Date(time).toISOString(),
    });
    const rows = [row('user', user.replace(userPrompt, ''), started)];
    const reply =
      turn.status === 'completed'
        ? turn.items.findLast(
            (item) =>
              item.type === 'agentMessage' &&
              item.phase !== 'commentary' &&
              typeof item.text === 'string' &&
              item.text.trim(),
          )
        : null;
    if (reply) {
      rows.push(row('assistant', reply.text, completed));
    }
    return rows;
  });
}
