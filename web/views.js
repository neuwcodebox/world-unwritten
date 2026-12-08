import { el, text, clear } from './dom.js';
import { t } from './i18n.js';
import { partitionHistory, references } from './history.js';
// Parse GitHub-style pipe rows without treating escaped pipes as separators.

function cells(line) {
  const raw = line.trim();
  const result = [''];
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    const next = raw[i + 1];
    if (char === '\\' && (next === '|' || next === '\\')) {
      result[result.length - 1] += next === '|' ? '|' : '\\\\';
      i++;
    } else if (char === '|') {
      result.push('');
    } else {
      result[result.length - 1] += char;
    }
  }
  const piped = result.length > 1;
  if (piped && raw.startsWith('|')) {
    result.shift();
  }
  if (piped && result.at(-1) === '') {
    result.pop();
  }
  return { piped, values: result.map((cell) => cell.trim()) };
}

const otherBlock = /^\s*(?:>|#{1,6}(?:\s|$)|[`~]{3,}|[-+]\s|\*\s|\d+[.)]\s|(?:[-*_]\s*){3,}$)/;

export function tableAt(lines, start) {
  if (
    lines[start + 1] === undefined ||
    otherBlock.test(lines[start]) ||
    /^(?: {4}|\t)/.test(lines[start])
  ) {
    return null;
  }
  const { piped, values: headers } = cells(lines[start]);
  const delimiter = cells(lines[start + 1]).values;
  if (
    !piped ||
    !headers.length ||
    headers.length !== delimiter.length ||
    !delimiter.every((cell) => /^:?-+:?$/.test(cell))
  ) {
    return null;
  }
  const alignment = delimiter.map((cell) =>
    cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left',
  );
  const rows = [];
  let next = start + 2;
  for (; next < lines.length && lines[next].trim() && !otherBlock.test(lines[next]); next++) {
    const { values } = cells(lines[next]);
    rows.push(headers.map((_, col) => values[col] ?? ''));
  }
  return { headers, alignment, rows, next };
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

const phaseLabels = {
  starting: 'Connecting to your AI…',
  thinking: 'Considering your request…',
  writing: 'Writing a reply…',
  approval: 'Waiting for your approval',
  retrying: 'Reconnecting…',
  cancelling: 'Stopping…',
  unconfirmed: 'Submission unconfirmed. Check its status before retrying.',
  disconnected: 'Status unavailable. The request may still be running.',
};

export function progressLine({ phase, step, role, subject, tool }) {
  if (phase === 'starting' && !role && tool !== 'chat') {
    return t('Starting the request…');
  }
  if (phase === 'approval') {
    return t(phaseLabels.approval);
  }
  if (step === 'search') {
    return subject ? t('Searching records for “{subject}”', { subject }) : t('Searching records…');
  }
  if (step === 'open') {
    return subject ? t('Reading “{subject}”', { subject }) : t('Opening record…');
  }
  if (step === 'expand') {
    return t('Checking for more records…');
  }
  if (step === 'publish') {
    return t('Saving to the world…');
  }
  if (step === 'action' || role === 'actor') {
    return t(
      role === 'actor' ? 'Waiting for a character’s response…' : 'Working through the action…',
    );
  }
  const masterReview =
    role === 'master' && !['retrying', 'cancelling', 'disconnected', 'unconfirmed'].includes(phase);
  if (step === 'review' || masterReview) {
    return t('Reviewing world records…');
  }
  return t(phaseLabels[phase] ?? 'Considering your request…');
}

function workDetail(item) {
  if (item.subject && item.step === 'search') {
    return t('Search: {subject}', { subject: item.subject });
  }
  if (item.subject && item.step === 'open') {
    return t('Read: {subject}', { subject: item.subject });
  }
  return t(
    item.phase === 'approval'
      ? 'Requested action approval'
      : ({
          search: 'Record search',
          open: 'Record lookup',
          expand: 'Additional record check',
          review: 'World record review',
          publish: 'Saving world changes',
          respond: 'Character response requested',
          action: 'Action handling',
        }[item.step] ?? 'World activity'),
  );
}

export function mountViews({ button, invoke, prime }) {
  const feed = el('feed');
  const dialog = el('record-dialog');
  const readerHistory = [];
  let currentPage = null;
  let openPending = null;
  dialog.addEventListener('close', () => {
    currentPage = null;
    readerHistory.length = 0;
    if (openPending?.nested) {
      openPending.dismissed = true;
    }
  });

  function recordError(message) {
    const pending = openPending;
    openPending = null;
    if (!dialog.open || !pending?.nested) {
      return false;
    }
    pending.feedback.textContent = message || t('This page is unavailable.');
    return true;
  }

  async function openPage(id) {
    if (openPending) {
      return;
    }
    const nested = dialog.open;
    const feedback = nested ? el('record-content').querySelector('.reader-status') : null;
    if (feedback) {
      feedback.textContent = t('Loading page…');
    }
    const pending = { nested, feedback, dismissed: false };
    openPending = pending;
    if (!(await invoke('open', { id })) && openPending === pending) {
      recordError();
    }
  }

  function renderReader(doc) {
    el('record-title').textContent = doc.title || t('Record');
    const body = el('record-content');
    clear(body);
    if (readerHistory.length) {
      body.append(
        button(
          t('Back to previous page'),
          () => {
            currentPage = readerHistory.pop();
            renderReader(currentPage);
          },
          'quiet',
        ),
      );
    }
    if (doc.source || doc.date) {
      body.append(text('p', [doc.source, doc.date].filter(Boolean).join(' · '), 'record-meta'));
    }
    const status = text('p', '', 'reader-status helper');
    status.setAttribute('role', 'status');
    body.append(status, prose(doc.body));
    if (!dialog.open) {
      dialog.showModal();
    }
    el('record-title').tabIndex = -1;
    el('record-title').focus();
  }

  function read(doc) {
    if (!doc.body) {
      return openPage(doc.url ?? doc.id);
    }
    const pending = openPending;
    openPending = null;
    if (pending?.dismissed) {
      return;
    }
    if (dialog.open && currentPage) {
      readerHistory.push(currentPage);
    }
    currentPage = doc;
    renderReader(doc);
  }

  function inline(node, value, links) {
    for (const part of String(value).split(
      /(\[[^\]\n]{1,180}\]\((?:world:\/\/records\/)?[a-z0-9][a-z0-9_-]{0,71}\)|\*\*[^*\n]+\*\*|`[^`\n]+`)/g,
    )) {
      const link = part.match(
        /^\[([^\]]+)\]\(((?:world:\/\/records\/)?[a-z0-9][a-z0-9_-]{0,71})\)$/,
      );
      if (link) {
        node.append(
          links
            ? button(link[1], () => openPage(link[2]), 'record-link')
            : document.createTextNode(link[1]),
        );
      } else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        node.append(text('strong', part.slice(2, -2)));
      } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        node.append(text('code', part.slice(1, -1)));
      } else {
        node.append(document.createTextNode(part));
      }
    }
  }

  function renderTable({ headers, alignment, rows }, links) {
    const wrap = text('div', '', 'prose-table');
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', t('Table'));
    const table = document.createElement('table');
    const row = (parent, values, header = false) => {
      const tr = parent.insertRow();
      values.forEach((value, i) => {
        const cell = document.createElement(header ? 'th' : 'td');
        if (header) {
          cell.scope = 'col';
        }
        cell.className = 'align-' + alignment[i];
        inline(cell, value, links);
        tr.append(cell);
      });
    };
    row(table.createTHead(), headers, true);
    if (rows.length) {
      const body = table.createTBody();
      for (const values of rows) {
        row(body, values);
      }
    }
    wrap.append(table);
    return wrap;
  }

  function prose(value, { links = true } = {}) {
    const body = text('div', '', 'prose');
    const lines = String(value).replace(/\r\n?/g, '\n').split('\n');
    let list;
    let paragraph;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        list = paragraph = null;
        continue;
      }
      const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (fence) {
        const code = [];
        const marker = fence[1];
        const end = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$');
        while (++i < lines.length && !end.test(lines[i])) {
          code.push(lines[i]);
        }
        const block = document.createElement('pre');
        block.append(text('code', code.join('\n')));
        body.append(block);
        list = paragraph = null;
        continue;
      }
      const table = tableAt(lines, i);
      if (table) {
        body.append(renderTable(table, links));
        i = table.next - 1;
        list = paragraph = null;
        continue;
      }
      const head = line.match(/^#{1,6}\s+(.*)/);
      const item = line.match(/^([-*]|\d+\.)\s+(.*)/);
      if (item) {
        const tag = /^\d/.test(item[1]) ? 'OL' : 'UL';
        if (list?.tagName !== tag) {
          list = document.createElement(tag.toLowerCase());
          body.append(list);
        }
        const li = text('li', '');
        inline(li, item[2], links);
        list.append(li);
        paragraph = null;
        continue;
      }
      list = null;
      if (head) {
        const h = text('h3', '');
        inline(h, head[1], links);
        body.append(h);
        paragraph = null;
        continue;
      }
      if (!paragraph) {
        paragraph = text('p', '');
        body.append(paragraph);
      } else {
        paragraph.append(document.createElement('br'));
      }
      inline(paragraph, line, links);
    }
    return body;
  }

  function recordRow(doc, { preview = false } = {}) {
    const row = button('', () => read(doc), 'record-row');
    const copy = text('span', '', 'record-copy');
    copy.append(text('strong', doc.title || t('Record')));
    const meta = [doc.source, doc.date].filter(Boolean);
    if (meta.length) {
      copy.append(text('small', meta.join(' · ')));
    }
    if (preview && doc.snippet) {
      copy.append(text('span', doc.snippet, 'record-snippet'));
    }
    row.append(icon('paper'), copy, icon('arrow'));
    return row;
  }

  function related(docs) {
    if (!docs.length) {
      return null;
    }
    const group = document.createElement('details');
    group.className = 'sources';
    const summary = text('summary', '');
    summary.append(
      icon('paper'),
      text('span', t('Sources ({n})', { n: docs.length })),
      icon('chevron'),
    );
    group.append(summary);
    for (const doc of docs) {
      group.append(recordRow(doc));
    }
    return group;
  }

  const assistantReply = () => text('div', '', 'reply-content');

  function conversation({ user, reply, events }) {
    const turn = text('article', '', 'turn');
    if (user) {
      turn.append(text('p', user, 'user-text'));
    }
    const sources = related(references(events));
    if (reply || sources) {
      const content = assistantReply();
      if (reply) {
        content.append(prose(reply));
      }
      if (sources) {
        content.append(sources);
      }
      turn.append(content);
    }
    return turn;
  }

  function search(row) {
    const area = text('section', '', 'result-group');
    const { query, results, nextOffset, revision, mode } = row.result;
    area.append(
      text('h3', query),
      text(
        'p',
        results.length ? t('Records found ({n})', { n: results.length }) : t('No records found.'),
        'result-count',
      ),
    );
    for (const doc of results) {
      area.append(recordRow(doc, { preview: true }));
    }
    if (nextOffset !== undefined) {
      area.append(
        button(
          t('More records'),
          () => invoke('search', { query, offset: nextOffset, revision, mode }),
          'quiet more',
        ),
      );
    }
    return area;
  }

  function action(row) {
    const area = text('article', '', 'result-group');
    area.append(text('p', row.input?.action ?? '', 'user-text'));
    if (row.result.status === 'blocked' || row.result.status === 'clarify') {
      area.append(
        text(
          'p',
          t(row.result.status === 'blocked' ? 'Action blocked' : 'More details needed'),
          'result-count',
        ),
      );
    }
    if (row.result.text) {
      area.append(prose(row.result.text));
    }
    const sources = related(row.result.documents ?? []);
    if (sources) {
      area.append(sources);
    }
    return area;
  }

  function empty(mode) {
    const block = text('div', '', 'empty');
    const mark = text('span', '', 'empty-mark');
    mark.append(icon({ chat: 'brand', search: 'search', interact: 'action' }[mode]));
    const copy = {
      chat: ['What would you like to find out?', 'Ask about a person, place, or event.'],
      search: ['Search the archive', 'Look up a name, phrase, or topic.'],
      interact: ['Make a move', 'Describe what you do. Sending it carries out the action.'],
    }[mode];
    block.append(mark, text('h2', t(copy[0])), text('p', t(copy[1])));
    if (mode === 'chat') {
      block.append(
        button(
          t('Find a starting point'),
          () => prime('chat', t('What should I look into first?')),
          'quiet',
        ),
      );
    }
    return block;
  }

  function render(page, mode) {
    const { turns, records, actions } = partitionHistory(page);
    let rows;
    if (mode === 'chat') {
      rows = turns.map(conversation);
    } else if (mode === 'search') {
      rows = [...records].reverse().map(search);
    } else {
      rows = actions.map(action);
    }
    feed.replaceChildren(...(rows.length ? rows : [empty(mode)]));
  }

  function createProgressGroup(id, tool) {
    feed.querySelector('.empty')?.remove();
    const group = text('article', '', 'turn pending-turn');
    group.dataset.job = id;
    const request = text('p', '', 'user-text pending-request');
    request.hidden = true;

    const content = assistantReply();
    const line = text('div', '', 'progress-line');
    line.setAttribute('role', 'status');
    const details = text('details', '', 'work-steps');
    details.hidden = true;
    details.append(text('summary', ''), text('ol', ''));
    const draft = text('div', '', 'live-answer');
    draft.hidden = true;
    draft.setAttribute('aria-live', 'off');
    content.append(line, details, draft);
    group.append(request, content);

    if (tool === 'search') {
      feed.prepend(group);
    } else {
      feed.append(group);
    }
    return group;
  }

  function updateWorkDetails(details, activity) {
    details.hidden = !activity.length;
    const summary = details.querySelector('summary');
    const summaryText = t('Work details ({n})', { n: activity.length });
    if (summary.textContent !== summaryText) {
      summary.textContent = summaryText;
    }
    const key = JSON.stringify([summaryText, activity]);
    if (details.dataset.source !== key) {
      details.dataset.source = key;
      details
        .querySelector('ol')
        .replaceChildren(...activity.map((item) => text('li', workDetail(item))));
    }
  }

  function progress(view, { requestVisible = false } = {}) {
    if (!view) {
      feed.querySelector('.pending-turn')?.remove();
      return null;
    }
    const { id, tool, request, phase, step, role, activity = [], answer } = view;
    const tail = activity.at(-1);
    const subject =
      tail?.step === step && tail?.role === role && tail?.phase === phase ? tail?.subject : null;
    const label = progressLine({ phase, step, role, subject, tool });
    let group = feed.querySelector('.pending-turn');
    if (!group || group.dataset.job !== id) {
      group?.remove();
      group = createProgressGroup(id, tool);
    }
    const requestNode = group.querySelector('.pending-request');
    const showRequest = Boolean(request && !requestVisible && tool !== 'open');
    requestNode.hidden = !showRequest;
    if (showRequest && requestNode.textContent !== request) {
      requestNode.textContent = request;
    }
    const line = group.querySelector('.progress-line');
    if (line.textContent !== label) {
      line.textContent = label;
    }
    const draft = group.querySelector('.live-answer');
    draft.hidden = !answer;
    line.hidden = Boolean(answer && phase === 'writing');
    if (draft.dataset.answer !== (answer ?? '')) {
      draft.dataset.answer = answer ?? '';
      draft.replaceChildren(...(answer ? [prose(answer, { links: false })] : []));
    }
    updateWorkDetails(group.querySelector('.work-steps'), activity);
    return group.querySelector('.reply-content');
  }

  return { render, progress, read, recordError };
}
