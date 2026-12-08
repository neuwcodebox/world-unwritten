function mergeRows(older, newer, key) {
  const rows = new Map([...older, ...newer].map((row) => [key(row), row]));
  return [...rows.values()].sort((a, b) => a.at.localeCompare(b.at));
}

// Retain loaded pages when the latest request adds or updates history entries.
export function mergeHistory(prior, latest) {
  return {
    before: {
      events: prior.events.length ? prior.before?.events : latest.before?.events,
      chat: prior.chat.length ? prior.before?.chat : latest.before?.chat,
    },
    chat: mergeRows(
      prior.chat,
      latest.chat,
      (row) => (row.turn ?? row.at) + ':' + row.role + ':' + row.text,
    ),
    events: mergeRows(prior.events, latest.events, (row) => row.call ?? row.at),
  };
}

function appendSearchPage(records, row) {
  const previous = records.at(-1);
  if (!row.input?.offset || previous?.result.query !== row.result.query) {
    records.push({ ...row });
    return;
  }

  previous.result = {
    ...previous.result,
    ...row.result,
    results: [...previous.result.results, ...row.result.results],
  };
  if (row.result.nextOffset === undefined) {
    delete previous.result.nextOffset;
  }
}

// Current entries have a turn ID; older saved sessions retain their time order.
export function partitionHistory({ chat, events }) {
  const rows = [
    ...chat.map((row) => ({ ...row, kind: 'chat' })),
    ...events.map((row) => ({ ...row, kind: 'event' })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const turns = [];
  const records = [];
  const actions = [];
  const turnsById = new Map();
  let legacyTurn;
  for (const row of rows) {
    if (row.kind === 'chat') {
      if (row.role === 'user') {
        legacyTurn = { user: row.text, reply: null, events: [] };
        turns.push(legacyTurn);
        if (row.turn) {
          turnsById.set(row.turn, legacyTurn);
        }
      } else {
        const turn = (row.turn && turnsById.get(row.turn)) || (!row.turn && legacyTurn);
        if (turn) {
          turn.reply = row.text;
        } else {
          turns.push({ user: null, reply: row.text, events: [] });
        }
        if (legacyTurn === turn) {
          legacyTurn = null;
        }
      }
      continue;
    }
    if (!row.result) {
      continue;
    }
    // An explicit null marks a direct tool call; only absent turn IDs use legacy ordering.
    const turn = row.turn ? turnsById.get(row.turn) : row.turn === undefined ? legacyTurn : null;
    if (turn) {
      turn.events.push(row);
      continue;
    }
    if (row.turn) {
      // The paired chat entry may be on an older page.
      continue;
    }
    if (row.tool === 'interact') {
      actions.push(row);
    } else if (row.tool === 'search') {
      appendSearchPage(records, row);
    }
  }
  return { turns, records, actions };
}

export function references(events) {
  const docs = new Map();
  for (const { tool, result } of events) {
    for (const doc of tool === 'open' ? [result] : (result.results ?? result.documents ?? [])) {
      if (!doc.id) {
        continue;
      }
      docs.set(doc.id, { ...docs.get(doc.id), ...doc });
    }
  }
  return [...docs.values()];
}
