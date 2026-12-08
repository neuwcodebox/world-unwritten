import { clear, el, option, text } from './dom.js';
import { t, localDate } from './i18n.js';

export function settingsMessage(msg = '', isError = false) {
  const out = el('settings-status');
  out.textContent = t(msg);
  out.classList.toggle('error', isError);
}

export function mountSettings({
  api,
  endpoint,
  selection,
  setIdentities,
  showWorld,
  pipe,
  button,
}) {
  let catalog = null;
  let catalogRequest;
  let catalogChecked = false;
  const roleFields = ['master', 'player'];
  const defaultEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

  function fillSelect(select, choices, value) {
    // Keep an existing setting even when that model is not in the current account list.
    if (value && !choices.some(([id]) => id === value)) {
      choices.push([value, value]);
    }
    select.replaceChildren(...choices.map(([id, label]) => option(id, label)));
    select.value = value;
  }

  function showRole(role, model, effort, modelChanged = false) {
    const fields = el('set-agents').elements;
    const active = catalog?.models.find((entry) => entry.model === (model || catalog.defaultModel));
    const levels = active?.efforts ?? defaultEfforts;
    const codeDefault = catalog?.defaultModel;
    fillSelect(
      fields[role + 'Model'],
      [
        [
          '',
          codeDefault ? t('Codex default ({model})', { model: codeDefault }) : t('Codex default'),
        ],
        ...(catalog?.models ?? []).map((entry) => [entry.model, entry.label]),
      ],
      model,
    );
    fillSelect(
      fields[role + 'Effort'],
      [['', t('Default')], ...levels.map((level) => [level, t(level)])],
      modelChanged && !levels.includes(effort) ? '' : effort,
    );
  }

  function showAgents(agents) {
    for (const role of roleFields) {
      showRole(role, agents?.[role]?.model ?? '', agents?.[role]?.effort ?? '');
    }
  }

  const fields = el('set-agents').elements;
  for (const role of roleFields) {
    fields[role + 'Model'].addEventListener('change', () => {
      showRole(role, fields[role + 'Model'].value, fields[role + 'Effort'].value, true);
    });
  }

  function loadCatalog() {
    if (catalogRequest) {
      return catalogRequest;
    }
    const status = el('codex-status');
    const retry = el('codex-retry');
    status.textContent = t('Checking Codex…');
    retry.disabled = true;
    return (catalogRequest = (async () => {
      try {
        catalog = await api('/api/models');
        status.textContent = t('Signed in');
        el('codex-retry-row').hidden = true;
      } catch (error) {
        catalog = null;
        status.textContent = t(
          error.code === 'CODEX_LOGIN'
            ? 'Sign in to Codex with ChatGPT.'
            : 'Could not check Codex login.',
        );
        el('codex-retry-row').hidden = false;
      } finally {
        for (const role of roleFields) {
          showRole(role, fields[role + 'Model'].value, fields[role + 'Effort'].value);
        }
        retry.disabled = false;
        catalogChecked = true;
        catalogRequest = null;
      }
    })());
  }

  el('codex-retry').onclick = pipe(loadCatalog);
  el('set-agents').onsubmit = pipe(async (e) => {
    const data = new FormData(e.currentTarget);
    const fields = Object.fromEntries(
      roleFields.map((role) => [
        role,
        {
          model: data.get(role + 'Model').trim() || null,
          effort: data.get(role + 'Effort').trim() || null,
        },
      ]),
    );
    const { agents } = await api(endpoint('/agents'), fields);
    showAgents(agents);
    settingsMessage('Saved. Applies to the next request.');
  });
  let definition = null;
  let roleIndex = [];
  const settingButtons = [...document.querySelectorAll('[data-settings]')];
  let activeSettings = 'world';
  let credentialView = 0;

  function hideCredential() {
    credentialView++;
    el('credential-box').hidden = true;
    el('credential-url').value = '';
    el('credential-token').value = '';
  }

  function connectionsVisible() {
    return el('settings-dialog').open && activeSettings === 'mcp';
  }

  async function showSettingsPanel(panel) {
    if (activeSettings === 'mcp' && panel !== 'mcp') {
      hideCredential();
    }
    activeSettings = panel;
    settingsMessage();
    el('settings-dialog').querySelector('.settings-body').scrollTop = 0;
    for (const b of settingButtons) {
      b.setAttribute('aria-pressed', String(b.dataset.settings === panel));
    }
    for (const section of document.querySelectorAll('[data-panel]')) {
      section.hidden = section.dataset.panel !== panel;
    }
    if (panel === 'world' && !definition) {
      await refreshDefinition();
    }
    if (panel === 'agents' && !catalogChecked) {
      await loadCatalog();
    }
    if (panel === 'access') {
      await refreshAccess();
    }
    if (panel === 'mcp') {
      await refreshConnections();
    }
  }

  async function refreshDefinition() {
    const form = el('edit-definition');
    for (const field of form.elements) {
      field.disabled = true;
    }
    try {
      definition = await api(endpoint('/definition'));
      for (const name of ['title', 'seed', 'policy']) {
        form.elements[name].value = definition[name] ?? '';
      }
      el('reload-definition').hidden = true;
    } finally {
      // Keep the reload control usable when the definition wasn't opened.
      for (const field of form.elements) {
        field.disabled = !definition && field.id !== 'reload-definition';
      }
      if (!definition) {
        el('reload-definition').hidden = false;
      }
    }
  }

  el('reload-definition').onclick = pipe(async () => {
    await refreshDefinition();
    settingsMessage('Current definition loaded.');
  });
  el('edit-definition').onsubmit = pipe(async (e) => {
    if (!definition) {
      return;
    }
    const form = e.currentTarget;
    const submit = e.submitter ?? form.querySelector('button:not([type="button"])');
    const values = Object.fromEntries(new FormData(form));
    submit.disabled = true;
    settingsMessage('Saving definition…');
    try {
      definition = await api(endpoint('/definition'), { ...values, revision: definition.revision });
      for (const name of ['title', 'seed', 'policy']) {
        form.elements[name].value = definition[name] ?? values[name] ?? '';
      }
      showWorld(definition);
      el('reload-definition').hidden = true;
      settingsMessage('Saved. Existing history is unchanged.');
      const worldId = selection().world;
      const world = await api(endpoint());
      if (selection().world === worldId) {
        showWorld(world);
      }
    } catch (error) {
      if (error.status === 409) {
        el('reload-definition').hidden = false;
      }
      throw error;
    } finally {
      submit.disabled = false;
    }
  });

  function identityOptions(select, preferred) {
    const chosen = selection().identityNames.some((x) => x.id === preferred)
      ? preferred
      : selection().identity;
    clear(select);
    for (const who of selection().identityNames) {
      select.append(option(who.id, who.label));
    }
    select.value = chosen;
  }

  function roleChoices(container, assigned = []) {
    clear(container);
    if (!roleIndex.length) {
      container.append(text('p', t('No roles defined in this world.'), 'helper'));
      return;
    }
    for (const role of roleIndex) {
      const label = text('label', '');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.name = 'roles';
      box.value = role.id;
      box.checked = assigned.includes(role.id);
      label.append(box, text('span', role.label));
      label.title = role.id;
      container.append(label);
    }
  }

  function showIdentityRoles() {
    const who = selection().identityNames.find((x) => x.id === el('access-identity').value);
    roleChoices(el('edit-role-options'), who?.roles ?? []);
    updateRoleSave();
  }

  async function refreshAccess(preferred = el('access-identity').value) {
    const [roles, people] = await Promise.all([
      api(endpoint('/roles')),
      api(endpoint('/identities')),
    ]);
    roleIndex = roles;
    setIdentities(people);
    identityOptions(el('access-identity'), preferred);
    showIdentityRoles();
    el('save-roles-row').hidden = !roleIndex.length;
  }

  el('access-identity').onchange = () => {
    showIdentityRoles();
    settingsMessage();
  };

  function updateRoleSave() {
    const who = selection().identityNames.find((x) => x.id === el('access-identity').value);
    const before = who?.roles ?? [];
    const selected = [...el('edit-role-options').querySelectorAll(':checked')].map(
      (box) => box.value,
    );
    const unchanged =
      selected.length === before.length && selected.every((role) => before.includes(role));
    el('save-roles').disabled = !who || unchanged;
  }

  el('edit-role-options').onchange = () => {
    updateRoleSave();
    settingsMessage();
  };
  el('edit-roles').onsubmit = pipe(async (e) => {
    const f = new FormData(e.currentTarget);
    const identity = f.get('identity');
    await api(endpoint('/identity-roles'), { identity, roles: f.getAll('roles') });
    await refreshAccess(identity);
    settingsMessage('Access saved.');
  });

  function bindEditor({ kind, formId, prepare, save }) {
    const modal = el(kind + '-dialog');
    const form = el(formId);
    const submit = form.querySelector('.settings-actions button');
    const status = form.querySelector('.editor-error');
    let saving = false;
    el('add-' + kind).onclick = () => {
      form.reset();
      status.textContent = '';
      prepare?.();
      modal.showModal();
    };
    el('cancel-' + kind).onclick = () => modal.close();
    modal.addEventListener('cancel', (event) => {
      if (saving) {
        event.preventDefault();
      }
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (saving) {
        return;
      }
      saving = true;
      status.textContent = '';
      submit.disabled = true;
      el('cancel-' + kind).disabled = true;
      try {
        await save(new FormData(form), () => modal.close());
      } catch (error) {
        if (modal.open) {
          status.textContent = error.message;
        } else {
          settingsMessage(error.message, true);
        }
      } finally {
        saving = false;
        submit.disabled = false;
        el('cancel-' + kind).disabled = false;
      }
    };
  }

  bindEditor({
    kind: 'explorer',
    formId: 'new-identity',
    prepare: () => {
      el('new-roles-row').hidden = !roleIndex.length;
      roleChoices(el('new-role-options'));
    },
    async save(f, close) {
      const identity = f.get('identity').trim() || 'explorer-' + crypto.randomUUID().slice(0, 8);
      await api(endpoint('/identities'), {
        identity,
        label: f.get('label'),
        roles: f.getAll('roles'),
      });
      close();
      await refreshAccess(identity);
      settingsMessage('Identity created.');
    },
  });
  bindEditor({
    kind: 'role',
    formId: 'new-role',
    async save(f, close) {
      await api(endpoint('/roles'), Object.fromEntries(f));
      close();
      await refreshAccess();
      settingsMessage('Role created.');
    },
  });

  async function refreshConnections() {
    const select = el('connection-identity');
    identityOptions(select, select.value || selection().identity);
    await refreshCredentials();
  }

  function credentialRow(credential, identity) {
    const item = text('div', '', 'credential-row');
    const detail = text('div', '');
    const issuedDate = credential.createdAt
      ? t('Issued {date}', { date: localDate(credential.createdAt, { dateStyle: 'medium' }) })
      : '';
    detail.append(
      text('strong', credential.label || t('Unnamed connection')),
      text('small', issuedDate),
    );

    const revoke = button(
      t('Disconnect'),
      async () => {
        revoke.disabled = true;
        try {
          await api(endpoint('/revoke'), { identity, credential: credential.id });
          hideCredential();
          await refreshCredentials();
          settingsMessage('App disconnected.');
        } finally {
          revoke.disabled = false;
        }
      },
      'secondary danger',
    );
    revoke.setAttribute(
      'aria-label',
      t('Disconnect {name}', { name: credential.label || credential.id }),
    );
    item.append(detail, revoke);
    return item;
  }

  async function refreshCredentials() {
    const selected = el('connection-identity').value;
    const list = el('credential-list');
    const world = selection().world;
    const stillCurrent = () =>
      world === selection().world &&
      selected === el('connection-identity').value &&
      connectionsVisible();
    clear(list);
    list.append(text('p', t('Loading connections…'), 'helper'));
    let rows;
    try {
      rows = await api(endpoint('/credentials?identity=' + encodeURIComponent(selected)));
    } catch (error) {
      if (!stillCurrent()) {
        return;
      }
      clear(list);
      list.append(text('p', t('Could not load connections.'), 'helper'));
      throw error;
    }
    if (!stillCurrent()) {
      return;
    }
    clear(list);
    if (!rows.length) {
      list.append(text('p', t('No connections have been issued for this explorer.'), 'helper'));
      return;
    }
    for (const credential of rows) {
      list.append(credentialRow(credential, selected));
    }
  }

  el('connection-identity').onchange = pipe(async () => {
    hideCredential();
    settingsMessage();
    await refreshCredentials();
  });
  el('issue-credential').onsubmit = pipe(async (e) => {
    const form = e.currentTarget;
    const identity = el('connection-identity').value;
    const label = String(new FormData(form).get('label') ?? '').trim();
    const issue = el('issue');
    issue.disabled = true;
    el('connection-identity').disabled = true;
    hideCredential();
    const currentView = credentialView;
    try {
      const credential = await api(endpoint('/credential'), {
        identity,
        ...(label ? { label } : {}),
      });
      if (!connectionsVisible() || currentView !== credentialView) {
        return;
      }
      el('credential-url').value = credential.url;
      el('credential-token').value = credential.token;
      el('credential-box').hidden = false;
      form.elements.label.value = '';
      el('credential-url').focus();
      await refreshCredentials();
    } finally {
      issue.disabled = false;
      el('connection-identity').disabled = false;
    }
  });

  async function copyConnection(value, label) {
    if (!navigator.clipboard?.writeText) {
      throw new Error(t('Clipboard access is unavailable. Select and copy the details directly.'));
    }
    await navigator.clipboard.writeText(value);
    settingsMessage(label);
  }

  el('copy-mcp-url').onclick = pipe(() =>
    copyConnection(el('credential-url').value, 'Address copied.'),
  );
  el('copy-mcp-token').onclick = pipe(() =>
    copyConnection(el('credential-token').value, 'Token copied.'),
  );
  el('copy-credential').onclick = pipe(() =>
    copyConnection(
      JSON.stringify(
        {
          url: el('credential-url').value,
          authorization: 'Bearer ' + el('credential-token').value,
        },
        null,
        2,
      ),
      'Connection details copied.',
    ),
  );
  el('dismiss-credential').onclick = () => {
    hideCredential();
    el('issue').focus();
    settingsMessage();
  };
  for (const b of settingButtons) {
    b.onclick = pipe(() => showSettingsPanel(b.dataset.settings));
  }
  el('settings').onclick = pipe(async () => {
    if (!selection().world) {
      return;
    }
    definition = null;
    catalogChecked = false;
    hideCredential();
    el('connection-identity').value = '';
    el('settings-dialog').showModal();
    await showSettingsPanel('world');
  });
  el('close-settings').onclick = () => el('settings-dialog').close();
  el('settings-dialog').addEventListener('close', () => {
    hideCredential();
    definition = null;
    settingsMessage();
  });
  return { showAgents };
}
