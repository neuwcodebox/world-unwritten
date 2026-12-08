import { clear, el, option, text } from './dom.js';
import { mountSettings, settingsMessage } from './settings.js';
import { t, lang, setLocale, localize, localDate, localError } from './i18n.js';
import { mountViews, icon } from './views.js';
import { mergeHistory } from './history.js';

const fragment = location.hash.slice(1);
const routeParams = new URLSearchParams(location.search);
const worldListView = routeParams.get('view') === 'worlds';
const launchKey = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{44}$/i.test(fragment) ? fragment : null;
const state = {
  owner: launchKey ?? sessionStorage.getItem('wu-owner'),
  world: null,
  identity: null,
  sid: null,
  mode: 'chat',
  worlds: [],
  history: { chat: [], events: [], before: null },
  jobView: null,
  job: null,
  identityNames: [],
};
if (launchKey) {
  sessionStorage.setItem('wu-owner', launchKey);
  history.replaceState(null, '', location.pathname + location.search);
}
let remembered = {};
let saveSelection = Promise.resolve();

function remember() {
  const value = { world: state.world, identity: state.identity, sid: state.sid };
  remembered = value;
  sessionStorage.setItem('wu-selection:' + value.world, JSON.stringify(value));
  saveSelection = saveSelection.catch(() => {}).then(() => api('/api/selection', value));
  return saveSelection;
}

const endpoint = (suffix = '') => '/api/worlds/' + state.world + suffix;

async function api(url, data, method = data === undefined ? 'GET' : 'POST') {
  const response = await fetch(url, {
    method,
    headers: {
      'x-world-owner': state.owner ?? '',
      ...(data === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(localError(result.error, result.message)), {
      status: response.status,
      code: result.error,
    });
  }
  return result;
}

const pipe = (fn) => async (e) => {
  e?.preventDefault();
  try {
    await fn(e);
  } catch (error) {
    message(error.message);
  }
};

function message(msg) {
  if (el('settings-dialog').open) {
    settingsMessage(msg, true);
    return;
  }
  if (state.world) {
    el('job-status').textContent = msg;
    return;
  }
  el(el('create-dialog').open ? 'create-error' : 'setup-error').textContent = msg;
}

function button(label, onClick, className = 'quiet') {
  const node = text('button', label, className);
  node.type = 'button';
  node.onclick = pipe(onClick);
  return node;
}

function oldSelection() {
  try {
    return JSON.parse(localStorage.getItem('wu-last') ?? 'null') ?? {};
  } catch {
    return {};
  }
}

const views = mountViews({ button, invoke, openRecord, prime });
const feed = el('feed');
let paging = false;

async function readEarlierHistory(before) {
  if (paging) {
    return;
  }
  paging = true;
  try {
    const scope = scopeNow();
    const oldHeight = feed.scrollHeight;
    const position = feed.scrollTop;
    const page = await api(endpoint('/history'), {
      sid: scope.sid,
      identity: scope.identity,
      before,
    });
    if (!sameScope(scope)) {
      return;
    }

    state.history = {
      before: page.before,
      chat: [...page.chat, ...state.history.chat],
      events: [...page.events, ...state.history.events],
    };
    renderHistory();
    feed.scrollTop = position + feed.scrollHeight - oldHeight;
  } finally {
    paging = false;
  }
}

function renderHistory({ scroll = 'preserve', keepExpanded = true } = {}) {
  const position = feed.scrollTop;
  const expanded = keepExpanded
    ? [...feed.querySelectorAll('.sources')].map((node) => node.open)
    : [];
  const workExpanded = feed.querySelector('.work-steps')?.open;
  parkApproval();
  views.render(state.history, state.mode);
  feed.querySelectorAll('.sources').forEach((node, i) => {
    node.open = Boolean(expanded[i]);
  });
  renderJob();
  const workSteps = feed.querySelector('.work-steps');
  if (workSteps && workExpanded) {
    workSteps.open = true;
  }
  const before = state.history.before;
  if (before?.events != null || before?.chat != null) {
    feed.prepend(button(t('Earlier entries'), () => readEarlierHistory(before), 'quiet earlier'));
  }
  feed.scrollTop = scroll === 'end' ? feed.scrollHeight : scroll === 'top' ? 0 : position;
}

async function readHistory({ scroll = 'end', retain = false, redraw = true } = {}) {
  if (!state.sid) {
    return;
  }
  const scope = scopeNow();
  const latest = await api(endpoint('/history'), { sid: scope.sid, identity: scope.identity });
  if (!sameScope(scope)) {
    return;
  }
  if (retain && state.history.chat.length + state.history.events.length) {
    state.history = mergeHistory(state.history, latest);
  } else {
    state.history = latest;
  }
  if (redraw) {
    renderHistory({ scroll });
  }
}

function errorEntry(error) {
  const item = text('p', localError(error.error, error.message), 'error-entry');
  feed.append(item);
  feed.scrollTop = feed.scrollHeight;
}

function workspaceUrl(world, identity, sid) {
  const route = new URLSearchParams({ world });
  if (identity) {
    route.set('identity', identity);
  }
  if (sid) {
    route.set('session', sid);
  }
  return '?' + route;
}

function savedWorld(world) {
  if (remembered.world === world) {
    return remembered;
  }
  try {
    return JSON.parse(sessionStorage.getItem('wu-selection:' + world));
  } catch {
    return null;
  }
}

const sessionsFor = (identity) => endpoint('/sessions?identity=' + encodeURIComponent(identity));

async function loadSessions(preferred) {
  const rows = await api(sessionsFor(state.identity));
  state.sid =
    rows.find((r) => r.id === preferred)?.id ??
    rows[0]?.id ??
    (await api(endpoint('/sessions'), { identity: state.identity })).sid;
  await remember();
  await readHistory();
  await restoreJob();
}

let loadingSession = false;

async function mountSession(work) {
  if (loadingSession) {
    return;
  }
  loadingSession = true;
  state.sid = null;
  controls(false);
  el('job-status').textContent = t('Loading session…');
  state.jobView = null;
  parkApproval();
  el('feed').setAttribute('aria-busy', 'true');
  clear(feed);
  state.history = { chat: [], events: [], before: null };
  try {
    await work();
  } catch (error) {
    if (!state.job) {
      state.sid = null;
    }
    throw error;
  } finally {
    loadingSession = false;
    el('feed').removeAttribute('aria-busy');
    if (!state.job) {
      controls(false);
    } else {
      el('open-session').disabled = false;
      el('input').disabled = false;
      for (const b of tabButtons) {
        b.disabled = false;
      }
    }
  }
}

async function selectWorld(worldId, saved) {
  const route = '/api/worlds/' + worldId;
  const [world, identities] = await Promise.all([api(route), api(route + '/identities')]);
  state.world = worldId;
  state.identityNames = identities;
  showWorld(world);
  settings.showAgents(world.agents);
  state.identity = identities.find((i) => i.id === saved?.identity)?.id ?? identities[0].id;
  await mountSession(async () => {
    el('welcome').hidden = true;
    el('workspace').hidden = false;
    el('brand').hidden = true;
    for (const id of ['world-heading', 'settings', 'open-session']) {
      el(id).hidden = false;
    }
    await loadSessions(saved?.sid);
  });
  if (state.sid) {
    history.replaceState(null, '', workspaceUrl(state.world, state.identity, state.sid));
  }
  el('world-heading').setAttribute('tabindex', '-1');
  el('world-heading').focus({ preventScroll: true });
}

function showWorld(world) {
  el('world-title').textContent = world.title;
  document.title = world.title + ' · World Unwritten';
}

function prime(mode, value) {
  setMode(mode);
  if (!el('input').value) {
    el('input').value = value;
  }
  el('input').focus();
}

async function loadWorlds() {
  state.worlds = await api('/api/worlds');
  showWorlds();
}

function navigationRow({ href, title, meta, glyph, current }) {
  const row = text('a', '', 'navigation-row');
  row.href = href;
  const copy = text('span', '', 'navigation-copy');
  copy.append(text('strong', title));
  if (meta) {
    copy.append(text('small', meta));
  }
  if (current) {
    row.setAttribute('aria-current', 'page');
  }
  row.append(icon(glyph), copy, icon(current ? 'check' : 'arrow'));
  return row;
}

function showWorlds() {
  el('world-list').replaceChildren(
    ...state.worlds.map((w) => {
      const saved = savedWorld(w.id);
      const row = text('div', '', 'world-row');
      const open = navigationRow({
        href: workspaceUrl(w.id, saved?.identity, saved?.sid),
        title: w.title,
        glyph: 'paper',
      });
      const remove = button(t('Delete'), () => confirmDeletion(w), 'quiet danger');
      remove.setAttribute('aria-label', t('Delete {name}', { name: w.title }));
      remove.setAttribute('aria-haspopup', 'dialog');
      row.append(open, remove);
      return row;
    }),
  );
}

const deleteDialog = el('delete-dialog');
let worldToDelete;
let deleting = false;

function confirmDeletion(world) {
  worldToDelete = world;
  el('world-list-status').textContent = '';
  el('delete-error').textContent = '';
  el('delete-world-name').textContent = world.title;
  deleteDialog.showModal();
}

deleteDialog.addEventListener('cancel', (event) => {
  if (deleting) {
    event.preventDefault();
  }
});
el('delete-world').onsubmit = async (event) => {
  event.preventDefault();
  if (deleting || !worldToDelete) {
    return;
  }
  const { id, title } = worldToDelete;
  const cancel = el('cancel-delete');
  const confirm = el('confirm-delete');
  const errorLine = el('delete-error');
  deleting = cancel.disabled = confirm.disabled = true;
  confirm.firstChild.data = t('Deleting…');
  errorLine.textContent = '';
  let cleaned = true;
  try {
    ({ cleaned } = await api('/api/worlds/' + id, undefined, 'DELETE'));
  } catch (error) {
    if (error.status !== 404) {
      errorLine.textContent = error.message;
      return;
    }
  } finally {
    deleting = cancel.disabled = confirm.disabled = false;
    confirm.firstChild.data = t('Delete world');
  }

  if (remembered.world === id) {
    remembered = {};
  }
  if (oldSelection().world === id) {
    localStorage.removeItem('wu-last');
  }
  sessionStorage.removeItem('wu-selection:' + id);
  const index = state.worlds.findIndex((world) => world.id === id);
  state.worlds = state.worlds.filter((world) => world.id !== id);
  deleteDialog.close();
  showWorlds();
  const links = el('world-list').querySelectorAll('a');
  (links[Math.min(index, links.length - 1)] ?? el('open-create')).focus();
  el('world-list-status').textContent = cleaned
    ? t('Deleted {name}.', { name: title })
    : t('Removed {name} from the list. Some local files could not be deleted.', { name: title });
};

let creating = false;
let examples = [];

function showExamples() {
  el('example-list').replaceChildren(
    ...examples.map(({ id, title, summary }) => {
      const card = button('', () => makeWorld({ example: id }), 'example-card');
      card.disabled = creating;
      const image = document.createElement('img');
      image.src = '/examples/' + id + '.webp';
      image.alt = '';
      const copy = text('span', '', 'example-copy');
      const heading = text('span', '', 'example-title');
      heading.append(text('strong', t(title)), icon('arrow'));
      copy.append(heading, text('small', t(summary)));
      card.append(image, copy);
      return card;
    }),
  );
  el('examples').hidden = !examples.length;
}

function setCreating(value) {
  creating = value;
  el('create-world').querySelector('button[type="submit"]').disabled = value;
  for (const card of el('example-list').children) {
    card.disabled = value;
  }
}

async function makeWorld(data) {
  if (creating) {
    return;
  }
  setCreating(true);
  el('setup-error').textContent = '';
  el('create-error').textContent = '';
  try {
    const world = await api('/api/worlds', data);
    if (el('create-dialog').open) {
      el('create-dialog').close();
    }
    location.assign(workspaceUrl(world.id));
  } finally {
    setCreating(false);
  }
}

const waitingDelay = (ms) => new Promise((r) => setTimeout(r, ms));

function feedNearEnd() {
  return feed.scrollHeight - feed.clientHeight - feed.scrollTop < 100;
}

function jobSettled(job) {
  return job.finished || job.phase === 'unavailable';
}

function parkApproval() {
  const approval = el('approval');
  const zone = el('input-zone');
  if (approval.parentElement !== zone) {
    zone.prepend(approval);
  }
}

function renderJob() {
  const view = state.jobView;
  const approval = el('approval');
  const active = view && !jobSettled(view);
  const visible =
    active && view.phase !== 'complete' && (view.tool === state.mode || view.tool === 'open');
  const nearEnd = feedNearEnd();
  for (const tab of tabButtons) {
    tab.classList.toggle('has-work', Boolean(active && view.tool === tab.dataset.mode && !visible));
  }
  if (!visible) {
    parkApproval();
  }
  const anchor = views.progress(visible ? view : null, {
    requestVisible:
      visible &&
      state.history.chat.some((row) => row.turn === (view.turn ?? view.id) && row.role === 'user'),
  });
  if (view?.pending && !view.finished) {
    if (anchor && approval.parentElement !== anchor) {
      anchor.append(approval);
    }
    if (el('approval-text').textContent !== view.pending) {
      el('approval-text').textContent = view.pending;
    }
    approval.hidden = false;
  } else {
    approval.hidden = true;
    parkApproval();
  }
  if (visible && nearEnd && state.mode !== 'search') {
    feed.scrollTop = feed.scrollHeight;
  }
}

function showJob(view) {
  state.jobView = view;
  el('job-status').textContent =
    view.phase === 'unavailable' ? t('The previous request has no confirmed result.') : '';
  renderJob();
}

function scopeNow() {
  return { world: state.world, sid: state.sid, identity: state.identity };
}

function scopeKey(scope) {
  return 'wu-request:' + scope.world + ':' + scope.sid + ':' + scope.identity;
}

function sameScope(scope) {
  return (
    scope.world === state.world && scope.sid === state.sid && scope.identity === state.identity
  );
}

function jobLink(scope, job) {
  const query = new URLSearchParams({
    sid: scope.sid,
    identity: scope.identity,
    ...(job ? { id: job } : {}),
  });
  return '/api/worlds/' + scope.world + '/job?' + query;
}

function controls(busy) {
  el('open-session').disabled = loadingSession;
  el('send').disabled = busy || loadingSession || !state.sid;
  el('input').disabled = loadingSession || !state.sid;
  for (const b of tabButtons) {
    b.disabled = loadingSession || !state.sid;
  }
  el('stop').hidden = !busy;
  el('stop').disabled = false;
  if (!busy) {
    el('approval').hidden = true;
    el('check-job').hidden = true;
  }
}

function forgetJob(scope) {
  sessionStorage.removeItem(scopeKey(scope));
  state.job = null;
  state.jobView = null;
  controls(false);
  renderJob();
}

let polling = false;

function showJobResult(job) {
  if (job.result?.error) {
    const error = localError(job.result.error, job.result.message);
    if (job.tool !== 'open' || !views.recordError(error)) {
      errorEntry(job.result);
    }
  }
  if (job.tool === 'open' && job.result?.id) {
    views.read(job.result);
  }
}

async function finishJob(scope, job) {
  const nearEnd = feedNearEnd();
  await readHistory({ retain: true, redraw: false });
  if (!sameScope(scope)) {
    return;
  }

  forgetJob(scope);
  if (job.tool !== 'open') {
    const scroll = state.mode === 'search' ? 'top' : nearEnd ? 'end' : 'preserve';
    renderHistory({ scroll });
  }
  if (job.phase === 'unavailable') {
    const messageText = t('The previous request has no confirmed result.');
    if (job.tool !== 'open' || !views.recordError(messageText)) {
      message(messageText);
    }
  }
  if (sameScope(scope)) {
    const world = await api(endpoint());
    if (sameScope(scope)) {
      showWorld(world);
    }
  }
  showJobResult(job);
}

async function followJob(scope, job) {
  if (polling || state.job !== job || !sameScope(scope)) {
    return;
  }
  polling = true;
  el('check-job').hidden = true;
  try {
    for (;;) {
      const current = await api(jobLink(scope, job));
      if (!sameScope(scope) || state.job !== job) {
        return;
      }
      if (!current) {
        forgetJob(scope);
        renderHistory();
        if (!views.recordError(t('No submitted request was found.'))) {
          message(t('No submitted request was found.'));
        }
        return;
      }
      if (jobSettled(current)) {
        await finishJob(scope, current);
        return;
      }
      showJob(current);
      el('stop').disabled = current.phase === 'cancelling';
      await waitingDelay(current.phase === 'writing' ? 160 : 450);
    }
  } catch (e) {
    if (state.job !== job) {
      message(e.message);
      return;
    }
    showJob({ ...state.jobView, phase: 'disconnected', pending: null });
    if (state.jobView.tool !== state.mode && state.jobView.tool !== 'open') {
      el('job-status').textContent = t('Status unavailable. The request may still be running.');
    }
    el('check-job').hidden = false;
  } finally {
    polling = false;
  }
}

async function restoreJob() {
  const scope = scopeNow();
  const id = sessionStorage.getItem(scopeKey(scope));
  const current = await api(jobLink(scope, id));
  if (!sameScope(scope)) {
    return;
  }
  if (!current) {
    if (id) {
      forgetJob(scope);
    }
    el('job-status').textContent = id ? t('No submitted request was found.') : '';
    return;
  }
  showJob(current);
  if (jobSettled(current)) {
    forgetJob(scope);
    if (current.phase === 'unavailable') {
      message(t('The previous request has no confirmed result.'));
    }
    if (current.result?.error) {
      errorEntry(current.result);
    }
    return;
  }
  state.job = current.id;
  controls(true);
  void followJob(scope, current.id);
}

el('check-job').onclick = pipe(() => state.job && followJob(scopeNow(), state.job));

async function openRecord(id) {
  if (!state.job || state.jobView?.tool === 'open') {
    return invoke('open', { id });
  }
  if (loadingSession || !state.sid) {
    return false;
  }
  const scope = scopeNow();
  try {
    const doc = await api(endpoint('/record'), { sid: scope.sid, identity: scope.identity, id });
    if (sameScope(scope)) {
      views.read(doc);
    }
  } catch (error) {
    if (sameScope(scope) && !views.recordError(error.message)) {
      errorEntry({ error: error.code, message: error.message });
    }
  }
  return false;
}

async function invoke(tool, input) {
  if (state.job || loadingSession || !state.sid) {
    return false;
  }
  const scope = scopeNow();
  const requestId = crypto.randomUUID();
  sessionStorage.setItem(scopeKey(scope), requestId);
  state.job = requestId;
  controls(true);
  const request =
    tool === 'chat'
      ? input
      : tool === 'search'
        ? input.query
        : tool === 'interact'
          ? input.action
          : null;
  showJob({ id: requestId, tool, request, phase: 'starting' });
  if (state.mode === tool && tool !== 'search') {
    feed.scrollTop = feed.scrollHeight;
  }
  try {
    const { job } = await api(endpoint('/invoke'), {
      sid: scope.sid,
      identity: scope.identity,
      requestId,
      tool,
      input,
    });
    state.job = job;
    sessionStorage.setItem(scopeKey(scope), job);
  } catch (e) {
    if (e.status >= 400 && e.status < 500) {
      forgetJob(scope);
      renderHistory();
      if (e.code === 'BUSY') {
        await restoreJob();
      } else {
        message(e.message);
      }
      return false;
    }
    showJob({ ...state.jobView, phase: 'unconfirmed' });
    el('check-job').hidden = false;
    return false;
  }
  void followJob(scope, state.job);
  return true;
}

el('create-world').onsubmit = pipe((e) =>
  makeWorld(Object.fromEntries(new FormData(e.currentTarget))),
);
let sessionRows = [];
let sessionListRead = 0;
let creatingSession = false;

function paintSessionList(identity) {
  el('session-list').replaceChildren(
    ...sessionRows.map((row) =>
      navigationRow({
        href: workspaceUrl(state.world, identity, row.id),
        title: row.title ?? t('Untitled session'),
        meta: localDate(row.created, { dateStyle: 'medium', timeStyle: 'short' }),
        glyph: 'chat',
        current: row.id === state.sid,
      }),
    ),
  );
}

async function showSessions() {
  const identity = el('identity').value;
  const read = ++sessionListRead;
  const status = el('session-status');
  const newSession = el('new-session');
  newSession.disabled = true;
  sessionRows = [];
  paintSessionList(identity);
  status.textContent = t('Loading sessions…');
  try {
    const rows = await api(sessionsFor(identity));
    if (read !== sessionListRead) {
      return;
    }
    sessionRows = rows;
    paintSessionList(identity);
    status.textContent = rows.length ? '' : t('No sessions for this explorer.');
  } catch (error) {
    if (read === sessionListRead) {
      status.textContent = error.message;
    }
  } finally {
    if (read === sessionListRead) {
      newSession.disabled = creatingSession;
    }
  }
}

el('open-session').onclick = () => {
  const select = el('identity');
  select.replaceChildren(...state.identityNames.map((i) => option(i.id, i.label)));
  select.value = state.identity;
  el('session-dialog').showModal();
  void showSessions();
};
el('identity').onchange = showSessions;
el('new-session').onclick = async () => {
  if (creatingSession) {
    return;
  }
  const select = el('identity');
  const identity = select.value;
  const newSession = el('new-session');
  creatingSession = true;
  select.disabled = newSession.disabled = true;
  try {
    const { sid } = await api(endpoint('/sessions'), { identity });
    location.assign(workspaceUrl(state.world, identity, sid));
  } catch (error) {
    el('session-status').textContent = error.message;
    creatingSession = false;
    select.disabled = newSession.disabled = false;
  }
};
for (const b of document.querySelectorAll('[data-close]')) {
  b.onclick = () => b.closest('dialog').close();
}
el('open-create').onclick = () => {
  el('create-error').textContent = '';
  el('create-dialog').showModal();
};
const tabButtons = [...document.querySelectorAll('[data-mode]')];
for (const b of tabButtons) {
  b.onclick = () => setMode(b.dataset.mode);
}
const modes = {
  chat: ['Chat', 'Ask about this world…', 'Send message', 'up'],
  search: ['Records', 'Search the archive…', 'Search', 'search'],
  interact: ['Actions', 'Describe an action…', 'Carry out action', 'arrow'],
};
const drafts = { chat: '', search: '', interact: '' };

function paintMode() {
  const [title, placeholder, label, glyph] = modes[state.mode];
  el('workspace').dataset.view = state.mode;
  for (const b of tabButtons) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode));
  }
  el('view-title').textContent = t(title);
  el('input').placeholder = t(placeholder);
  el('input-label').textContent = t(label);
  el('send').setAttribute('aria-label', t(label));
  el('send').title = t(label);
  el('send').replaceChildren(icon(glyph));
  renderHistory({ scroll: state.mode === 'search' ? 'top' : 'end', keepExpanded: false });
}

function setMode(mode) {
  if (mode === state.mode) {
    return;
  }
  drafts[state.mode] = el('input').value;
  state.mode = mode;
  el('input').value = drafts[mode];
  paintMode();
}

localize();
el('language').value = lang();
el('language').onchange = pipe(async (e) => {
  setLocale(e.target.value);
  localize();
  showWorlds();
  showExamples();
  paintMode();
  if (state.jobView) {
    showJob(state.jobView);
  }
  if (el('session-dialog').open) {
    void showSessions();
  }
});
paintMode();
async function submitComposer() {
  const input = el('input');
  const raw = input.value;
  const value = raw.trim();
  const mode = state.mode;
  if (!value || state.job) {
    return;
  }
  const sent = await invoke(
    mode,
    mode === 'chat' ? value : mode === 'search' ? { query: value } : { action: value },
  );
  if (sent) {
    if (state.mode === mode && input.value === raw) {
      input.value = '';
    }
    if (drafts[mode] === raw) {
      drafts[mode] = '';
    }
  }
}

el('composer').onsubmit = pipe(submitComposer);
el('input').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.shiftKey) {
    return;
  }
  if (!e.ctrlKey && !e.metaKey && (state.mode !== 'chat' || e.altKey)) {
    return;
  }
  e.preventDefault();
  if (!e.repeat && !el('send').disabled) {
    el('composer').requestSubmit();
  }
};
el('stop').onclick = pipe(() => state.job && api('/api/jobs/' + state.job + '/cancel', {}));
for (const [name, allowed] of [
  ['approve', true],
  ['decline', false],
]) {
  el(name).onclick = pipe(async () => {
    if (!state.job || el('approve').disabled) {
      return;
    }
    el('approve').disabled = el('decline').disabled = true;
    try {
      await api('/api/jobs/' + state.job + '/approve', { allowed });
      showJob({
        ...state.jobView,
        pending: null,
        phase: allowed ? 'working' : 'thinking',
        step: allowed ? 'action' : null,
      });
    } finally {
      el('approve').disabled = el('decline').disabled = false;
    }
  });
}
const settings = mountSettings({
  api,
  endpoint,
  showWorld,
  pipe,
  button,
  selection: () => ({
    world: state.world,
    identity: state.identity,
    identityNames: state.identityNames,
  }),
  setIdentities(people) {
    state.identityNames = people;
  },
});
async function initialize() {
  remembered = (await api('/api/selection')) ?? oldSelection();
  await loadWorlds();
  const world = routeParams.get('world') ?? remembered.world;
  const saved = routeParams.has('identity')
    ? { identity: routeParams.get('identity'), sid: routeParams.get('session') }
    : savedWorld(world);
  if (!worldListView && state.worlds.some((w) => w.id === world)) {
    await selectWorld(world, saved);
    return;
  }
  if (worldListView) {
    (el('world-list').querySelector('a') ?? el('open-create')).focus();
  }
  examples = await api('/api/examples');
  showExamples();
}

await pipe(initialize)();
