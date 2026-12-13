const { h, E } = UI;

let state = null;

const statusEl = document.getElementById('status');
const groupSelect = document.getElementById('groupSelect');
const presetSelect = document.getElementById('presetSelect');
const setupSelect = document.getElementById('setupSelect');
const setupLbl = document.getElementById('setupLbl');
const lockText = document.getElementById('lockText');
const errorEl = document.getElementById('error');
const curGroupEl = document.getElementById('curGroup');
const curPresetEl = document.getElementById('curPreset');
const welcomeEl = document.getElementById('welcome');
const lockNote = document.getElementById('lockNote');
const unlockRow = document.getElementById('unlockRow');
const unlockPw = document.getElementById('unlockPw');
const unlockBtn = document.getElementById('unlockBtn');
let wantUnlock = false;   // a refused action (deleting a reminder) asked for the password

function showError(msg) { errorEl.textContent = msg || ''; }

// With password protection on (and "protect switching" chosen), the quick switchers only
// work after unlocking here. Status information always stays visible.
const switchingLocked = () => !!(state && state.security && state.security.enabled && state.security.protectSwitching && !UI.hasToken());

// The short tutorial: explains the popup, offers the two default groups as a one-click start,
// and can be closed for good (Control Panel -> Settings -> Tutorial brings it back).
// Closing it never needs the password: it changes no setting.
function renderWelcome() {
  const show = !!state.onboarding;
  welcomeEl.classList.toggle('hidden', !show);
  if (!show) return;
  const choice = (gid) => {
    const g = state.groups[gid];
    if (!g) return null;
    return h('button', { class: 'choice', onclick: () => choose(gid) },
      h('b', {}, (gid === state.userGroupId ? '\u2713 ' : '') + g.name),
      h('span', {}, E.DEFAULT_GROUP_INFO[gid] || ''));
  };
  const choices = E.DEFAULT_GROUP_IDS.map(choice).filter(Boolean);
  welcomeEl.replaceChildren(
    h('div', { class: 'tut-head' }, h('h4', {}, 'Quick start'),
      h('button', { class: 'tut-close', id: 'tutClose', title: 'Close the tutorial', 'aria-label': 'Close tutorial', onclick: dismiss }, '\u00D7')),
    h('ol', {},
      h('li', {}, 'This popup shows the active group, preset and time left.'),
      h('li', {}, 'Use the Group and Preset menus below to switch.'),
      h('li', {}, 'Press Add reminder for a one-time reminder.'),
      h('li', {}, 'Open the Control Panel to edit presets, groups, budgets, the timeline and repeating reminders.')),
    choices.length ? h('div', { class: 'muted', style: 'margin-top:6px' }, 'Pick a starting group:') : null,
    choices.length ? h('div', { class: 'choices' }, choices) : null,
    h('div', { class: 'actions', style: 'margin-top:8px' }, h('button', { id: 'tutDismiss', onclick: dismiss }, 'Got it, don\'t show again')));
}

async function dismiss() {
  welcomeEl.classList.add('hidden'); // at once; the saved state follows
  const res = await UI.op('dismissTutorial', {});
  showError(res.ok ? '' : res.error);
  refresh(await UI.getState());
}

async function choose(gid) {
  const res = await UI.op('completeOnboarding', { groupId: gid });
  showError(res.ok ? '' : res.error);
  refresh(await UI.getState());
}

function render() {
  UI.applyTextSize(state.ui && state.ui.textSize);
  UI.setTimeFormat(state.ui && state.ui.timeFormat);
  renderWelcome();
  const status = E.computeStatus(state, Date.now());
  UI.renderStatus(statusEl, state, status, { hideTitle: true });
  curGroupEl.textContent = status.groups[status.activeGroupId].name;
  const ap = state.presets[status.activePresetId];
  curPresetEl.textContent = ap ? ap.name : '-';

  // Saved setups: switching one replaces the whole configuration, so with password protection on
  // it always needs the password (the "protect switching" choice only covers group/preset).
  const P = state.profiles || { order: [], items: {} };
  const hasSetups = P.order.length > 0;
  const setupsLocked = hasSetups && !!(state.security && state.security.enabled) && !UI.hasToken();
  const locked = switchingLocked();
  lockText.textContent = locked ? '\u{1F512} Switching is password-protected.' : '\u{1F512} Switching setups is password-protected.';
  lockNote.classList.toggle('hidden', !(locked || setupsLocked) || !unlockRow.classList.contains('hidden'));
  if (UI.hasToken() || !(state.security && state.security.enabled)) wantUnlock = false;
  if (wantUnlock) { unlockRow.classList.remove('hidden'); lockNote.classList.add('hidden'); }
  else if (!locked && !setupsLocked) unlockRow.classList.add('hidden');
  groupSelect.disabled = presetSelect.disabled = locked;
  setupLbl.classList.toggle('hidden', !hasSetups);
  setupSelect.classList.toggle('hidden', !hasSetups);
  setupSelect.disabled = setupsLocked;
  if (hasSetups) {
    const modified = !!P.activeId && E.configKey(state) !== P.activeKey;
    setupSelect.replaceChildren(
      P.activeId && P.items[P.activeId] ? null : h('option', { value: '', selected: true, disabled: true }, 'Not saved as a setup'),
      ...P.order.map((id) => h('option', { value: id, selected: id === P.activeId }, P.items[id].name + (id === P.activeId && modified ? ' (modified)' : ''))));
  }

  groupSelect.replaceChildren(...state.groupOrder.map((id) => {
    const g = status.groups[id];
    const note = g.available ? '' : ' (' + (g.blocked ? 'blocked' : 'budget used') + ')';
    return h('option', { value: id, selected: id === status.activeGroupId, disabled: !g.available }, g.name + note);
  }));

  const active = state.groups[status.activeGroupId];
  presetSelect.replaceChildren(...active.presetIds.map((id) =>
    h('option', { value: id, selected: id === active.activePresetId }, state.presets[id].name)));
  renderRemList();
}

function refresh(next) {
  if (next) state = next;
  if (!state) return;
  render();
}

groupSelect.addEventListener('change', async () => {
  const res = await UI.op('switchGroup', { groupId: groupSelect.value });
  showError(res.ok ? '' : res.error);
  refresh(await UI.getState());
});

presetSelect.addEventListener('change', async () => {
  const res = await UI.op('switchPreset', { presetId: presetSelect.value });
  showError(res.ok ? '' : res.error);
  refresh(await UI.getState());
});

setupSelect.addEventListener('change', async () => {
  const id = setupSelect.value;
  const P = state.profiles, p = P && P.items[id];
  if (!p) return;
  const safe = !!P.activeKey && E.configKey(state) === P.activeKey;
  const ok = await UI.confirmDialog(['Switch to the setup \u201c' + p.name + '\u201d?',
    'Your groups, presets, budgets, timeline and settings are replaced by that setup\'s. Usage history is kept.',
    safe ? null : 'Your current settings are not stored in a setup and will be lost.'].filter(Boolean),
  { title: 'Switch setup', confirmText: 'Switch', danger: !safe });
  if (ok) {
    const res = await UI.op('applyProfile', { id });
    showError(res.ok ? '' : res.error);
  }
  refresh(await UI.getState());
});

document.getElementById('unlockShow').addEventListener('click', () => {
  unlockRow.classList.remove('hidden');
  lockNote.classList.add('hidden');
  unlockPw.focus();
});
async function unlock() {
  if (!unlockPw.value) return;
  unlockBtn.disabled = true;
  const res = await UI.auth('unlock', { password: unlockPw.value });
  unlockPw.value = '';
  unlockBtn.disabled = false;
  showError(res.ok ? '' : res.error);
  if (res.ok) render();
}
unlockBtn.addEventListener('click', unlock);
unlockPw.addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
UI.onLocked(() => { if (state) render(); });

document.getElementById('manage').addEventListener('click', () => {
  UI.api.runtime.openOptionsPage();
  window.close();
});

// ------------------------------------------------------------------ one-time reminders
// The popup makes one-time reminders only. Repeating ones are set on the Control Panel's
// Timeline page. A reminder is saved at once (no "Save changes" step).
const remPanel = document.getElementById('remPanel');
const remMsg = document.getElementById('remMsg');
const remCount = document.getElementById('remCount');
const remDate = document.getElementById('remDate');
const remTimeHost = document.getElementById('remTimeHost');
const remError = document.getElementById('remError');
const remOk = document.getElementById('remOk');
const remList = document.getElementById('remList');
const remPerm = document.getElementById('remPerm');
const remSave = document.getElementById('remSave');
let remTime = null;       // chosen "HH:MM"
let remPicker = null;
let remOkTimer = null;
const tf = () => (state && state.ui && state.ui.timeFormat) || E.DEFAULT_TIME_FORMAT;
const hm2 = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');

// date + time fields to "minutes from now" (rounded up to a whole minute, so it is never in the past)
function setWhen(ms) {
  const d = new Date(Math.ceil(ms / 60000) * 60000);
  remDate.value = E.dateString(d.getTime());
  remTime = hm2(d);
  if (remPicker) remPicker.setValue(remTime);
}
function setIn(minutes) { setWhen(Date.now() + minutes * 60000); remError.textContent = ''; }

function buildPicker() {
  remPicker = UI.timePicker(remTime || '09:00', tf(), (v) => { remTime = v; remError.textContent = ''; }, 'Reminder time');
  remTimeHost.replaceChildren(remPicker);
}

function openRem() {
  remPanel.classList.remove('hidden');
  remError.textContent = ''; remOk.textContent = '';
  remMsg.value = ''; remCount.textContent = '0 / ' + E.REMINDER_MESSAGE_MAX;
  remDate.min = E.dateString(Date.now());
  setWhen(Date.now() + 30 * 60000);
  buildPicker();
  checkPerm();
  remMsg.focus();
}
function closeRem() {
  remPanel.classList.add('hidden');
}

function checkPerm() {
  remPerm.classList.add('hidden');
  const perms = UI.api.permissions;
  if (!perms || !perms.contains) return;
  Promise.resolve(perms.contains({ permissions: ['notifications'] }))
    .then((on) => { remPerm.classList.toggle('hidden', !!on); }, () => {});
}
// permissions.request() has to run straight inside the click (a user action)
document.getElementById('remPermBtn').addEventListener('click', () => {
  let p;
  try { p = UI.api.permissions.request({ permissions: ['notifications'] }); }
  catch (e) { remError.textContent = 'Desktop notifications could not be turned on: ' + e.message; return; }
  Promise.resolve(p).then((granted) => { if (granted) remPerm.classList.add('hidden'); },
    (e) => { remError.textContent = 'Desktop notifications could not be turned on: ' + (e && e.message ? e.message : e); });
});

function buildQuick() {
  const opts = [[10, '10 min'], [30, '30 min'], [60, '1 hour'], [120, '2 hours']];
  document.getElementById('remQuick').replaceChildren(h('span', { class: 'muted', style: 'align-self:center' }, 'In'),
    ...opts.map(([m, label]) => h('button', { type: 'button', onclick: () => setIn(m) }, label)));
}
buildQuick();

document.getElementById('addRem').addEventListener('click', () => { if (remPanel.classList.contains('hidden')) openRem(); else closeRem(); });
document.getElementById('remClose').addEventListener('click', closeRem);
document.getElementById('remCancel').addEventListener('click', closeRem);
remMsg.addEventListener('input', () => { remCount.textContent = remMsg.value.length + ' / ' + E.REMINDER_MESSAGE_MAX; remError.textContent = ''; });
remDate.addEventListener('change', () => { if (!remDate.value) remDate.value = E.dateString(Date.now()); remError.textContent = ''; });
// Ctrl/Cmd+Enter sets it from the message box
remMsg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveRem(); } });

async function saveRem() {
  if (remSave.disabled) return;
  remError.textContent = '';
  remSave.disabled = true;
  const res = await UI.op('addReminder', { message: remMsg.value, date: remDate.value, time: remTime });
  remSave.disabled = false;
  if (!res.ok) { remError.textContent = res.error || 'The reminder could not be saved.'; return; }
  closeRem();
  remOk.textContent = '\u2713 Reminder set for ' + UI.fmtWhen(res.result.at, Date.now()) + '.';
  clearTimeout(remOkTimer);
  remOkTimer = setTimeout(() => { remOk.textContent = ''; }, 6000);
  refresh(await UI.getState());
}
remSave.addEventListener('click', saveRem);

// Upcoming one-time reminders (made here or imported): newest-first order is by time, soonest first.
function renderRemList() {
  const now = Date.now();
  const items = (state.reminders || [])
    .filter((r) => r.kind === 'time' && r.date)
    .map((r) => ({ r, at: E.reminderNextAfter(r, now) }))
    .filter((x) => x.at != null)
    .sort((a, b) => a.at - b.at);
  remList.classList.toggle('hidden', !items.length);
  if (!items.length) { remList.replaceChildren(); return; }
  const shown = items.slice(0, 5);
  remList.replaceChildren(
    h('div', { class: 'muted' }, 'Upcoming reminders'),
    ...shown.map(({ r, at }) => h('div', { class: 'item' },
      h('div', { class: 'body' }, h('div', { class: 'msg' }, r.message), h('div', { class: 'muted' }, '\u23F0 ' + UI.fmtWhen(at, now))),
      h('button', { class: 'del', title: 'Delete this reminder', 'aria-label': 'Delete reminder', onclick: () => delRem(r.id) }, '\u00D7'))),
    items.length > shown.length ? h('div', { class: 'muted' }, '+ ' + (items.length - shown.length) + ' more (not shown)') : null);
}
async function delRem(id) {
  const res = await UI.op('deleteReminder', { id });
  if (res.locked) { wantUnlock = true; showError(res.error); render(); unlockPw.focus(); return; }
  showError(res.ok ? '' : res.error);
  refresh(await UI.getState());
}

UI.onStateChange((next) => refresh(next));
// keep the countdowns/remaining time fresh while the popup stays open
setInterval(() => { if (state) render(); }, 5000);

UI.getState().then(refresh);
