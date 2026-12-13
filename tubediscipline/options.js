const { h, E, op, fmtDuration, fmtWhen } = UI;
const Backup = globalThis.UnhookBackup;

// ======================================================================
// Control Panel
//
// Everything editable here (presets, groups, timeline schedules, reminders, general settings) is
// edited on ONE in-memory draft. Nothing reaches storage until the universal Save button
// sends the whole draft to the background in a single atomic `saveConfig` operation.
// Switching pages never touches the draft, so pending edits survive navigation.
// Live actions that are not configuration (switching the active preset) stay immediate.
// ======================================================================

const TABS = [
  ['overview', 'Overview', 'Overview', 'Today\'s usage and what is active right now.'],
  ['presets', 'Presets', 'Presets', 'A preset is one complete set of YouTube hide options, including its optional advanced interface settings. Create and edit presets here; the toolbar popup only shows which one is active.'],
  ['groups', 'Groups', 'Groups', 'A group collects presets and carries the daily time budget. When the budget runs out, the extension moves to the group\'s destination group.'],
  ['timeline', 'Timeline', 'Timeline', 'Schedules that block groups, or let them ignore their daily budget, at set times of the day. Repeating reminders (a message every few minutes, or on chosen days) are set here too.'],
  ['settings', 'Settings', 'General settings', 'Text size, daily reset time, the restriction lock and restoring the default configuration.'],
  ['profiles', 'Setups', 'Saved setups', 'Save your whole setup under a name, for example one per person who uses this browser. Switch between setups, make a copy to customize for someone else, and choose \u201cmy default\u201d to go back to instead of the add-on defaults.'],
  ['backup', 'Export / Import', 'Export and import', 'Save your presets, groups, schedules and settings to a file, or load them from one. Use it for a backup, or to move your setup to another browser or computer.'],
  ['security', 'Security', 'Password protection', 'Optionally require a password before anything in the Control Panel can be viewed or changed.']
];
// Which parts of the draft belong to which page (used for the per-page "unsaved" markers).
const PAGE_PARTS = {
  presets: ['presets', 'presetOrder', 'showAdvanced'],
  groups: ['groups', 'groupOrder'],
  timeline: ['schedules', 'timeFormat', 'reminders'],
  settings: ['resetTime', 'lockWhileRestricted', 'textSize', 'timeFormat', 'squareCorners']
};

let state = null;        // last state from the background (the saved truth)
let draft = null;        // working copy of the configuration (what the pages edit)
let baseline = null;     // JSON of each draft part as last loaded/saved
let tab = 'overview';
let lastLiveKey = null;
let saving = false;
let saveError = null;    // message of the last failed save; cleared by the next edit/save
let savedNote = false;   // show "All changes saved" after a successful save
let savedTimer = null;
let locked = false;      // password protection on and this page not unlocked
let authInfo = null;     // last auth status { enabled, protectSwitching, unlocked, expiresAt, ... }
let notice = null;       // one-off success message shown above the page
let noticeTimer = null;
function setNotice(msg) {
  notice = msg;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = null; const n = document.querySelector('.notice'); if (n) n.remove(); }, 6000); // no rebuild: never steal focus
}

const saveBtn = document.getElementById('saveBtn');
const discardBtn = document.getElementById('discardBtn');
const saveMsg = document.getElementById('saveMsg');
const tabsEl = document.getElementById('tabs');
const errorEl = document.getElementById('error');
const contentEl = document.getElementById('content');

const lockAreaEl = document.getElementById('lockArea');

function showError(msg) { errorEl.textContent = msg || ''; }

// ------------------------------------------------------------------ draft model

// The configuration part of the state. Live selections (which preset a group currently uses,
// which group the user picked) and the usage counters are deliberately not part of the draft.
const configOf = (s) => E.configOf(s);

const partKey = (obj, k) => JSON.stringify(obj[k]);
function snapshot(obj) { const o = {}; Object.keys(obj).forEach((k) => { o[k] = partKey(obj, k); }); return o; }

function dirtyParts() { return Object.keys(baseline).filter((k) => partKey(draft, k) !== baseline[k]); }
function dirtyPages() {
  const parts = new Set(dirtyParts());
  return Object.keys(PAGE_PARTS).filter((p) => PAGE_PARTS[p].some((k) => parts.has(k)));
}
const isDirty = () => !!draft && dirtyParts().length > 0;

// The Control Panel always shows the draft's text size (a live preview until saved).
// The time format is likewise previewed from the draft (display only: schedules keep "HH:MM").
function loadDraft() { draft = configOf(state); baseline = snapshot(draft); UI.applyTextSize(draft.textSize); UI.setTimeFormat(draft.timeFormat); }

const newId = (p) => p + ((globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID().replace(/-/g, '').slice(0, 10) : Math.random().toString(36).slice(2, 12));
const pname = (id) => (draft.presets[id] ? draft.presets[id].name : '?');
const gname = (id) => (draft.groups[id] ? draft.groups[id].name : '?');
const groupsOfPreset = (pid) => draft.groupOrder.filter((g) => draft.groups[g].presetIds.includes(pid));
const nameTaken = (map, name, exceptId) => Object.values(map).some((x) => x.id !== exceptId && x.name.trim().toLowerCase() === String(name).trim().toLowerCase());
function uniqueName(base, map) {
  let n = base, i = 2;
  while (nameTaken(map, n)) n = base + ' ' + i++;
  return n;
}
const isSavedPreset = (id) => !!state.presets[id];
const isSavedGroup = (id) => !!state.groups[id];

// Called after every edit, on any page.
function changed() {
  saveError = null; savedNote = false;
  updateBar();
}

// ------------------------------------------------------------------ save bar

function updateBar() {
  const pages = dirtyPages();
  const dirty = pages.length > 0;
  saveBtn.className = 'save ' + (saving ? 'busy' : saveError ? 'fail' : dirty ? 'dirty' : 'clean');
  saveBtn.textContent = saving ? 'Saving…' : saveError ? 'Retry save' : dirty ? 'Save changes' : 'Saved';
  // Only an in-flight save really disables the button (no duplicate submissions). When there is
  // nothing to save it stays focusable and normal looking, and a click is just a no-op.
  saveBtn.disabled = saving;
  saveBtn.setAttribute('aria-disabled', (!saving && !dirty && !saveError) ? 'true' : 'false');
  saveBtn.setAttribute('aria-busy', saving ? 'true' : 'false');
  discardBtn.classList.toggle('hidden', !dirty || saving);
  discardBtn.disabled = saving;
  const label = (p) => TABS.find((t) => t[0] === p)[1];
  if (saveError) { saveMsg.className = 'save-msg err'; saveMsg.textContent = 'Not saved: ' + saveError + ' Your changes are still pending.'; }
  else if (dirty) { saveMsg.className = 'save-msg dirty'; saveMsg.textContent = 'Unsaved changes in ' + pages.map(label).join(', ') + '.'; }
  else if (savedNote) { saveMsg.className = 'save-msg ok'; saveMsg.textContent = 'All changes saved.'; }
  else { saveMsg.className = 'save-msg'; saveMsg.textContent = 'No unsaved changes.'; }
  tabsEl.querySelectorAll('button').forEach((b) => b.classList.toggle('dirty', pages.includes(b.dataset.id)));
  document.title = (dirty ? '• ' : '') + 'TubeDiscipline Control Panel';
  if (locked) {
    saveBtn.classList.add('hidden'); discardBtn.classList.add('hidden');
    saveMsg.className = 'save-msg' + (dirty ? ' dirty' : '');
    saveMsg.textContent = dirty ? 'Locked. Your unsaved changes are kept; unlock to save them.' : 'Locked.';
  } else saveBtn.classList.remove('hidden');
  lockAreaEl.replaceChildren(...(authInfo && authInfo.enabled && !locked
    ? [h('span', { class: 'lock-pill', title: 'Relocks after 15 idle minutes, when this page is closed, or when the browser restarts.' }, '\u{1F513} Unlocked'),
      h('button', { onclick: lockNow, title: 'Lock the Control Panel now' }, 'Lock')]
    : []));
}

async function save() {
  if (saving || !draft) return;
  if (!isDirty() && !saveError) return;
  // A block overlapping an allow is legal but usually a mistake: ask once before saving everything.
  const real = E.findConflicts(draft.schedules).filter((c) => c.kind === 'conflict');
  if (real.length) {
    saving = true; updateBar(); // no second save while the question is open
    const go = await UI.confirmDialog(['Some schedules conflict with each other:',
      h('ul', {}, real.map((c) => h('li', {}, conflictText(c, draft.schedules)))), 'Save all changes anyway?'],
    { title: 'Schedule conflicts', confirmText: 'Save anyway' });
    saving = false; updateBar();
    if (!go) return;
  }
  saving = true; saveError = null; showError('');
  updateBar();
  // What is being sent. Edits the user makes while the request is in flight are NOT part of it
  // and must stay pending afterwards, so remember exactly what went out.
  const sentBaseline = snapshot(draft);
  const res = await op('saveConfig', { config: structuredClone(draft) });
  try {
    if (res.ok) {
      // Persisted: only now does the saved state (and the baseline) move forward.
      let fresh = null;
      try { state = await UI.getState(); fresh = configOf(state); } catch (e) { /* the storage listener will deliver it */ }
      const editedWhileSaving = Object.keys(sentBaseline).filter((k) => partKey(draft, k) !== sentBaseline[k]);
      if (fresh) {
        // Parts untouched since the request left take the stored (normalised) values; parts edited
        // meanwhile keep the user's draft and show as unsaved against the new baseline.
        Object.keys(fresh).forEach((k) => { if (!editedWhileSaving.includes(k)) draft[k] = fresh[k]; });
        baseline = snapshot(fresh);
      } else baseline = sentBaseline;
      UI.applyTextSize(draft.textSize); UI.setTimeFormat(draft.timeFormat);
      saving = false;
      if (!editedWhileSaving.length) {
        savedNote = true;
        clearTimeout(savedTimer);
        savedTimer = setTimeout(() => { savedNote = false; updateBar(); }, 4000);
      }
      renderAll(true);
    } else if (res.locked) {
      saving = false;
      updateBar(); // the lock screen is shown; the draft is kept and can be saved after unlocking
    } else {
      saving = false;
      saveError = res.error || 'Unknown error.'; // draft and baseline untouched: still unsaved
      updateBar();
    }
  } finally {
    if (saving) { saving = false; updateBar(); } // never leave the button stuck on "Saving…"
  }
}

async function discard() {
  if (!isDirty() || saving) return;
  if (!(await UI.confirmDialog('Discard all unsaved changes on every page?', { title: 'Discard changes', confirmText: 'Discard', danger: true }))) return;
  loadDraft(); saveError = null; savedNote = false; showError('');
  selId = null; remSel = null; addMenu = null;
  renderAll(true);
}

saveBtn.addEventListener('click', () => {
  if (!saving && draft && !isDirty() && !saveError) { savedNote = false; updateBar(); return; } // nothing pending
  save();
});
discardBtn.addEventListener('click', discard);
window.addEventListener('beforeunload', (e) => { if (isDirty()) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (!locked) save(); }
});

// Live (non-configuration) action: runs immediately and reloads the saved state.
async function live(name, args) {
  const res = await op(name, args);
  showError(res.ok ? '' : res.error);
  state = await UI.getState();
  renderAll(true);
  return res;
}

// ------------------------------------------------------------------ page chrome

function pageHeader(id) {
  const t = TABS.find((x) => x[0] === id);
  return [h('h2', { class: 'page-title' }, t[2], UI.tip(t[3], t[2]))];
}

// ------------------------------------------------------------------ overview

// First run (or after Restore Defaults): pick the group to start with, or just keep going.
function welcomeCard() {
  if (!state.onboarding) return null;
  const choice = (gid) => state.groups[gid] ? h('button', { class: 'choice', onclick: () => live('completeOnboarding', { groupId: gid }) },
    h('b', {}, state.groups[gid].name + (gid === state.userGroupId ? ' (current)' : '')), h('span', {}, E.DEFAULT_GROUP_INFO[gid] || '')) : null;
  const starts = E.DEFAULT_GROUP_IDS.map(choice).filter(Boolean);
  return h('div', { class: 'welcome' },
    h('div', { class: 'tut-head' }, h('h4', {}, 'Welcome to TubeDiscipline. Which group do you want to start with?'),
      h('button', { class: 'tut-close', title: 'Close the tutorial (Settings can show it again)', 'aria-label': 'Close tutorial', onclick: () => live('dismissTutorial', {}) }, '\u00D7')),
    h('div', { class: 'muted' }, 'The groups below are ready to use. ' +
      'You can switch any time from the toolbar popup, and rename, edit or delete the groups and their presets under Groups and Presets.'),
    starts.length
      ? h('div', { class: 'choices' }, starts)
      : h('div', { class: 'hint' }, 'The default groups were removed. Settings \u2192 Restore add-on defaults brings them back.'),
    h('div', { class: 'actions' }, h('button', { onclick: () => live('dismissTutorial', {}) }, 'Don\'t show again'),
      h('span', { class: 'muted' }, 'You can bring it back under Settings \u2192 Tutorial.')));
}

function renderOverview(el, status) {
  const welcome = welcomeCard();
  if (welcome) el.append(welcome);
  const now = status.now;
  const card = h('div', {});
  UI.renderStatus(card, state, status);
  const rows = state.groupOrder.map((id) => {
    const g = status.groups[id];
    return h('tr', {},
      h('td', {}, state.groups[id].name + (id === status.activeGroupId ? ' (active)' : '')),
      h('td', {}, fmtDuration(g.usedMs)),
      h('td', {}, g.limited ? fmtDuration(g.budgetMs) : 'no limit'),
      h('td', {}, g.limited ? fmtDuration(g.remainingMs) : '-'),
      h('td', {}, UI.groupNote(g, now) || 'Available'));
  });
  el.append(h('div', { class: 'section' }, h('h4', {}, 'Right now'), card),
    h('div', { class: 'section' }, h('h4', {}, 'Today'),
      h('table', {}, h('tr', {}, ['Group', 'Used', 'Budget', 'Left', 'State'].map((t) => h('th', {}, t))), rows),
      h('div', { class: 'hint' }, 'Usage resets ' + fmtWhen(status.nextResetAt, now) + '. Presets in the same group share that group\'s budget.')));

  const days = [{ start: state.usage.periodStart, perGroup: state.usage.perGroup }].concat(state.usage.history).slice(0, 7);
  // Usage of groups that no longer exist (deleted, or replaced by Restore Defaults) is kept
  // in the history; it is summed up in its own column instead of disappearing.
  const removed = (d) => Object.keys(d.perGroup).filter((id) => !state.groups[id]).reduce((t, id) => t + (d.perGroup[id] || 0), 0);
  const showRemoved = days.some((d) => removed(d) > 0);
  el.append(h('div', { class: 'section' }, h('h4', {}, 'Last days'),
    h('table', {}, h('tr', {}, h('th', {}, 'Day'), state.groupOrder.map((id) => h('th', {}, state.groups[id].name)), showRemoved ? h('th', {}, 'Removed groups') : null),
      days.map((d) => h('tr', {}, h('td', {}, new Date(d.start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })),
        state.groupOrder.map((id) => h('td', {}, fmtDuration(d.perGroup[id] || 0))),
        showRemoved ? h('td', {}, fmtDuration(removed(d))) : null)))));
}

// ------------------------------------------------------------------ presets

// Editor state lives here (not in the DOM) so it survives every re-render.
const openEditors = new Set(); // preset ids whose settings editor is open

function addPreset(name, settingsSrc, groupId) {
  const n = String(name || '').trim().slice(0, 40);
  if (!n) { showError('Preset name cannot be empty.'); return null; }
  if (nameTaken(draft.presets, n)) { showError('A preset named "' + n + '" already exists.'); return null; }
  const id = newId('p');
  draft.presets[id] = { id, name: n, settings: E.normalizeSettings(settingsSrc) };
  draft.presetOrder.push(id);
  if (groupId && draft.groups[groupId]) draft.groups[groupId].presetIds.push(id);
  showError('');
  changed();
  return id;
}

function deletePresetDraft(id) {
  const blocker = draft.groupOrder.map((g) => draft.groups[g]).find((g) => g.presetIds.includes(id) && g.presetIds.length === 1);
  if (blocker) { showError('"' + pname(id) + '" is the only preset in group "' + blocker.name + '". Add another preset to that group first.'); return false; }
  Object.values(draft.groups).forEach((g) => { g.presetIds = g.presetIds.filter((x) => x !== id); });
  delete draft.presets[id];
  draft.presetOrder = draft.presetOrder.filter((x) => x !== id);
  openEditors.delete(id);
  showError('');
  changed();
  return true;
}

// ---- preset editor layout -----------------------------------------------------------------
// ONE list of sections. Each section holds the everyday ("basic") settings of its topic and,
// when "Show Advanced Settings" is on, the advanced options of the same topic right after
// them. This is only a layout: it decides where a control is drawn, never what a setting does
// or how it is stored (keys, polarity and defaults stay in engine.js). Every key of
// E.TOGGLE_DEFS and E.ADVANCED_DEFS is listed exactly once; a key somebody adds to the engine
// without listing it here still shows up (in "Other"), so a setting can never go missing.
// Order inside `basic` matters: a def flagged `sub` is drawn indented under the one before it.
const PRESET_SECTIONS = [
  { id: 'navigation', title: 'Navigation',
    tip: 'Settings for the Home feed, the side menu and where YouTube takes you.',
    basic: ['hideHomeFeed', 'redirectToSubscriptions', 'hideExplore', 'hideMoreFromYT', 'hideSubscriptions'],
    advanced: ['hideHomeShortsNav', 'hideYouSection', 'hideReportHistory', 'hideAboutLegal', 'hideYouTubeLogo', 'hideCountryCode'] },
  { id: 'search', title: 'Top bar and search',
    tip: 'Settings for the bar across the top of YouTube: its search field and buttons, and the row of category chips under it.',
    basic: ['hideTopHeader'],
    advanced: ['hideSearchBar', 'hideSearchIcon', 'hideVoiceSearch', 'hideCategoryBar', 'hideTopBarBlur'] },
  { id: 'notifications', title: 'Notifications',
    tip: 'Three levels, mildest first. "Hide Notification Bell Icon" (advanced) hides only the bell picture; the button stays and still opens your notifications. "Hide Notification Button" removes the whole button. "Block Notifications" removes the button and its menu and also stops YouTube\'s notification banners and desktop notification prompts.',
    basic: ['hideNotifications', 'blockNotifications'],
    advanced: ['hideNotificationBell'] },
  { id: 'video', title: 'Video page',
    tip: 'Settings for everything around the video you are watching: the sidebar, end screen cards and the information under the player.',
    basic: ['alwaysTheaterMode', 'hideVideoSidebar', 'hideRecommended', 'hideLiveChat', 'hidePlaylist', 'hideFundraiser', 'hideEndScreenCards',
      'hideVideoInfo', 'hideButtonsBar', 'hideChannel', 'hideDescription'],
    advanced: ['hideLikeInfo'] },
  { id: 'comments', title: 'Comments',
    tip: 'Settings for the comment section under videos.',
    basic: ['hideComments', 'hideProfilePhotos'],
    advanced: [] },
  { id: 'content', title: 'Shorts, shelves and video details',
    tip: 'Settings for Shorts, mixes, shopping shelves and the details shown on every video in feeds, search results and related videos.',
    basic: ['hideShorts', 'hideMixes', 'hideMerch', 'hideEventTickets'],
    advanced: ['hideAllShorts', 'hideVideoThumbnail', 'hideVideoTitle', 'hideChannelLogo', 'hideChannelName', 'hideViewCount'] }
];

// The sections with every engine setting placed exactly once (unlisted ones go to "Other").
function presetSections() {
  const placed = new Set();
  PRESET_SECTIONS.forEach((s) => s.basic.concat(s.advanced).forEach((k) => placed.add(k)));
  const strayBasic = E.TOGGLE_DEFS.filter((d) => !placed.has(d.key)).map((d) => d.key);
  const strayAdv = E.ADVANCED_DEFS.filter((d) => !placed.has(d.key)).map((d) => d.key);
  const secs = PRESET_SECTIONS.slice();
  if (strayBasic.length || strayAdv.length) secs.push({ id: 'other', title: 'Other', basic: strayBasic, advanced: strayAdv });
  return secs;
}

const collapsedSections = new Set(); // "presetId:sectionId" of sections folded shut (view state only)

// Everyday setting: a checked box HIDES the element on YouTube. `sub` marks it as part of the
// setting above it (drawn indented); it only counts when that setting is in the same section.
function toggleRow(preset, def, isSub) {
  const row = h('label', { class: isSub ? 'sub' : '' },
    h('input', { type: 'checkbox', checked: preset.settings[def.key] === true,
      onchange: (e) => { preset.settings[def.key] = e.target.checked; changed(); } }),
    def.label);
  return def.hint ? h('div', { class: 'opt' }, row, UI.tip(def.hint, def.label)) : row;
}

// Advanced option: same as the everyday ones, a checked box HIDES the element. Stored as the
// preset's hide flag, so a preset that never touched an option keeps showing it. Only the controls come
// and go with "Show Advanced Settings": the saved values live in the preset and keep being applied.
function advancedRow(preset, def) {
  return h('div', { class: 'opt' },
    h('label', {},
      h('input', { type: 'checkbox', checked: preset.settings[def.key] === true,
        onchange: (e) => { preset.settings[def.key] = e.target.checked; changed(); } }),
      def.label),
    UI.tip(def.hint, def.label));
}

// Everyday settings grouped for display: a setting followed by its `sub` settings stays together.
function toggleClusters(defs) {
  const out = [];
  defs.forEach((d) => { if (d.sub && out.length) out[out.length - 1].push(d); else out.push([d]); });
  return out;
}

function presetSection(preset, sec) {
  const basicDefs = sec.basic.map((k) => E.TOGGLE_DEFS.find((d) => d.key === k)).filter(Boolean);
  const advDefs = draft.showAdvanced ? sec.advanced.map((k) => E.ADVANCED_DEFS.find((d) => d.key === k)).filter(Boolean) : [];
  const id = 'sec-' + preset.id + '-' + sec.id;
  const stateKey = preset.id + ':' + sec.id;
  const open = !collapsedSections.has(stateKey);
  const body = h('div', { class: 'sec-body' + (open ? '' : ' hidden'), id },
    basicDefs.length ? h('div', { class: 'checks' }, toggleClusters(basicDefs).map((cl) =>
      h('div', { class: 'cluster' }, cl.map((d, i) => toggleRow(preset, d, i > 0))))) : null,
    advDefs.length ? h('div', { class: 'adv' },
      h('div', { class: 'adv-label' }, h('span', { class: 'chip info' }, 'Advanced'),
        UI.tip('Extra options for this section. Each one works on its own and only changes what you set here.', sec.title + ' advanced options')),
      h('div', { class: 'checks' }, advDefs.map((d) => advancedRow(preset, d)))) : null);
  const caret = h('span', { class: 'sec-caret', 'aria-hidden': 'true' }, open ? '\u25BE' : '\u25B8');
  const head = h('button', { type: 'button', class: 'sec-head', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': id,
    onclick: () => {
      const nowOpen = collapsedSections.has(stateKey);
      if (nowOpen) collapsedSections.delete(stateKey); else collapsedSections.add(stateKey);
      body.classList.toggle('hidden', !nowOpen);
      head.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      caret.textContent = nowOpen ? '\u25BE' : '\u25B8';
    } }, caret, h('span', { class: 'sec-title' }, sec.title));
  return h('section', { class: 'sec' },
    h('div', { class: 'sec-bar' }, head, sec.tip ? UI.tip(sec.tip, sec.title) : null),
    body);
}

// The settings editor of one preset: the sections above, basic and advanced options together.
function presetSettingsEditor(preset) {
  return presetSections().map((sec) => presetSection(preset, sec));
}

function renderPresets(el, status) {
  const nameInput = h('input', { type: 'text', placeholder: 'New preset name', maxLength: 40 });
  const activeSaved = state.groups[status.activeGroupId].activePresetId;
  const copySel = h('select', { 'aria-label': 'Copy settings from' }, h('option', { value: '' }, 'Start empty'),
    draft.presetOrder.map((id) => h('option', { value: id, selected: id === activeSaved }, 'Copy of ' + pname(id))));
  const groupSel = h('select', { 'aria-label': 'Add to group' }, h('option', { value: '' }, 'No group yet'),
    draft.groupOrder.map((id) => h('option', { value: id, selected: id === status.activeGroupId }, 'Add to ' + gname(id))));
  const create = () => {
    const id = addPreset(nameInput.value, copySel.value ? draft.presets[copySel.value].settings : {}, groupSel.value || null);
    if (id) { openEditors.add(id); renderAll(true); }
  };
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  el.append(h('div', { class: 'card adv-switch' },
    h('div', { class: 'opt' },
      h('label', {}, h('input', { type: 'checkbox', checked: draft.showAdvanced,
        onchange: (e) => { draft.showAdvanced = e.target.checked; changed(); renderAll(true); } }), 'Show Advanced Settings'),
      UI.tip('Adds extra options to every preset\'s sections, such as the logo, search bar, side menu entries or category bar. ' +
        'It only shows or hides those options here. Anything already set in a preset keeps working while they are hidden, and nothing is reset.', 'Show Advanced Settings'))),
  h('div', { class: 'section' }, h('h4', {}, 'New preset'),
    h('div', { class: 'card' }, h('div', { class: 'field' }, nameInput, copySel, groupSel, h('button', { class: 'primary', onclick: create }, 'Create preset')))));

  const list = h('div', { class: 'section' }, h('h4', {}, 'Your presets (' + draft.presetOrder.length + ')'));
  const activeGroupSaved = state.groups[status.activeGroupId];
  draft.presetOrder.forEach((id) => {
    const p = draft.presets[id];
    const saved = isSavedPreset(id);
    const canSwitch = saved && activeGroupSaved.presetIds.includes(id) && id !== status.activePresetId;
    const nameEl = h('input', { type: 'text', class: 'grow', value: p.name, maxLength: 40, 'aria-label': 'Preset name',
      oninput: (e) => { p.name = e.target.value; changed(); } });
    const editor = h('div', { class: 'editor' + (openEditors.has(id) ? '' : ' hidden') }, presetSettingsEditor(p));
    const toggleBtn = h('button', { class: openEditors.has(id) ? '' : '', onclick: () => {
      const open = !openEditors.has(id);
      if (open) openEditors.add(id); else openEditors.delete(id);
      editor.classList.toggle('hidden', !open);
      toggleBtn.textContent = open ? 'Hide settings' : 'Edit settings';
    } }, openEditors.has(id) ? 'Hide settings' : 'Edit settings');
    const groups = groupsOfPreset(id);
    list.append(h('div', { class: 'card' + (saved ? '' : ' unsaved') },
      h('div', { class: 'head' }, nameEl,
        id === status.activePresetId ? h('span', { class: 'chip good' }, 'Active') : null,
        saved ? null : h('span', { class: 'chip warn' }, 'Not saved yet')),
      h('div', { class: 'muted' }, groups.length ? 'In: ' + groups.map(gname).join(', ') : 'Not in any group'),
      h('div', { class: 'actions' },
        toggleBtn,
        h('button', { disabled: !canSwitch, title: !saved ? 'Save first to use this preset' : canSwitch ? 'Use this preset now' : id === status.activePresetId ? 'Already active' : 'Only presets of the active group can be switched to',
          onclick: () => live('switchPreset', { presetId: id }) }, 'Use now'),
        h('button', { onclick: () => {
          const nid = addPreset(uniqueName(p.name + ' copy', draft.presets), p.settings, null);
          if (nid) { groups.forEach((g) => draft.groups[g].presetIds.push(nid)); changed(); renderAll(true); }
        } }, 'Duplicate'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'danger', onclick: async () => {
          if (await UI.confirmDialog('Delete preset "' + p.name + '"? (Applied when you save.)', { title: 'Delete preset', confirmText: 'Delete', danger: true }) && deletePresetDraft(id)) renderAll(true);
        } }, 'Delete')),
      editor));
  });
  el.append(list);
}

// ------------------------------------------------------------------ groups

let addMenu = null;   // { gid, selected:Set } while an "Add Presets" dropdown is open
let adders = [];      // redraw functions of the dropdowns on screen

function redrawAdders() { adders.forEach((f) => f()); }
function closeAddMenu() { if (addMenu) { addMenu = null; redrawAdders(); } }

// Clicks inside a dropdown never count as outside clicks; anything else closes it.
document.addEventListener('pointerdown', (e) => {
  if (!addMenu) return;
  const w = e.target.closest && e.target.closest('.addmenu');
  if (!w) closeAddMenu();
  else if (w.dataset.gid !== addMenu.gid) addMenu = null; // that dropdown's own click handler redraws
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAddMenu(); });

// "Add Presets" button + dropdown listing only the presets this group doesn't have yet.
function presetAdder(g) {
  const wrap = h('div', { class: 'addmenu', 'data-gid': g.id });
  const draw = () => {
    const open = !!addMenu && addMenu.gid === g.id;
    const available = draft.presetOrder.filter((pid) => !g.presetIds.includes(pid));
    const parts = [h('button', { 'aria-expanded': open ? 'true' : 'false', onclick: () => {
      addMenu = open ? null : { gid: g.id, selected: new Set() };
      redrawAdders();
    } }, 'Add presets ▾')];
    if (open) {
      const sel = addMenu.selected;
      const addBtn = h('button', { class: 'primary', disabled: sel.size === 0, onclick: () => {
        g.presetIds = draft.presetOrder.filter((pid) => g.presetIds.includes(pid) || sel.has(pid)); // never duplicates
        addMenu = null; changed(); renderAll(true);
      } }, 'Add selected (' + sel.size + ')');
      parts.push(h('div', { class: 'panel' },
        available.length
          ? [h('div', { class: 'list' }, available.map((pid) => h('label', {},
              h('input', { type: 'checkbox', checked: sel.has(pid), onchange: (e) => {
                if (e.target.checked) sel.add(pid); else sel.delete(pid);
                addBtn.disabled = sel.size === 0;
                addBtn.textContent = 'Add selected (' + sel.size + ')';
              } }), pname(pid)))),
            h('div', { class: 'actions' }, addBtn, h('button', { onclick: closeAddMenu }, 'Cancel'))]
          : h('div', { class: 'muted' }, 'Every preset is already in this group.')));
    }
    wrap.replaceChildren(...parts);
  };
  adders.push(draw);
  draw();
  return wrap;
}

function deleteGroupDraft(id) {
  delete draft.groups[id];
  draft.groupOrder = draft.groupOrder.filter((x) => x !== id);
  Object.values(draft.groups).forEach((g) => { if (g.destinationGroupId === id) g.destinationGroupId = null; });
  draft.schedules.forEach((s) => { s.groupIds = s.groupIds.filter((x) => x !== id); });
  draft.schedules = draft.schedules.filter((s) => s.groupIds.length);
  if (selId && !draft.schedules.some((s) => s.id === selId)) selId = null;
  // A budget without destination can't be enforced: drop it, like the engine does.
  Object.values(draft.groups).forEach((g) => { if (g.budgetMs != null && !g.destinationGroupId) g.budgetMs = null; });
  changed();
}

function renderGroups(el, status) {
  adders = [];
  const nameInput = h('input', { type: 'text', placeholder: 'New group name', maxLength: 40 });
  const create = () => {
    const n = nameInput.value.trim().slice(0, 40);
    if (!n) { showError('Group name cannot be empty.'); return; }
    if (nameTaken(draft.groups, n)) { showError('A group named "' + n + '" already exists.'); return; }
    // Like before: a new group starts with a copy of the active preset (named after that preset, not the group).
    const srcId = state.groups[status.activeGroupId].activePresetId;
    const src = draft.presets[srcId] || draft.presets[draft.presetOrder[0]];
    const pid = newId('p'), gid = newId('g');
    draft.presets[pid] = { id: pid, name: uniqueName((src ? src.name : 'Preset') + ' copy', draft.presets), settings: E.normalizeSettings(src ? src.settings : {}) };
    draft.presetOrder.push(pid);
    draft.groups[gid] = { id: gid, name: n, presetIds: [pid], budgetMs: null, destinationGroupId: null };
    draft.groupOrder.push(gid);
    showError(''); changed(); renderAll(true);
  };
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  el.append(h('div', { class: 'section' }, h('h4', {}, 'New group'),
    h('div', { class: 'card' },
      h('div', { class: 'field' }, nameInput, h('button', { class: 'primary', onclick: create }, 'Create group')),
      h('div', { class: 'hint' }, 'A new group starts with a copy of the active preset. Add more presets to it afterwards.'))));

  const list = h('div', { class: 'section' }, h('h4', {}, 'Your groups (' + draft.groupOrder.length + ')'));
  draft.groupOrder.forEach((id) => {
    const g = draft.groups[id];
    const saved = isSavedGroup(id);
    const st = status.groups[id]; // undefined for a group that has not been saved yet
    const nameEl = h('input', { type: 'text', class: 'grow', value: g.name, maxLength: 40, 'aria-label': 'Group name',
      oninput: (e) => { g.name = e.target.value; changed(); } });

    const limited = g.budgetMs != null;
    const hoursEl = h('input', { type: 'number', min: 0, max: 24, value: limited ? Math.floor(g.budgetMs / 3600000) : 1, disabled: !limited, 'aria-label': 'Budget hours' });
    const minsEl = h('input', { type: 'number', min: 0, max: 59, value: limited ? Math.floor((g.budgetMs % 3600000) / 60000) : 0, disabled: !limited, 'aria-label': 'Budget minutes' });
    const limitEl = h('input', { type: 'checkbox', checked: limited });
    const applyBudget = () => {
      hoursEl.disabled = minsEl.disabled = !limitEl.checked;
      g.budgetMs = limitEl.checked ? ((+hoursEl.value || 0) * 60 + (+minsEl.value || 0)) * 60000 : null;
      // A limit needs somewhere to go when the time is up. If none is chosen yet, pick one
      // (preferably a group without its own limit) so the person doesn't have to find the
      // dropdown first; it can still be changed.
      if (limitEl.checked && !g.destinationGroupId) {
        const others = draft.groupOrder.filter((o) => o !== id && draft.groups[o]);
        const pick = others.find((o) => draft.groups[o].budgetMs == null) || others[0];
        if (pick) { g.destinationGroupId = pick; destEl.value = pick; }
      }
      changed();
    };
    limitEl.addEventListener('change', applyBudget);
    hoursEl.addEventListener('input', applyBudget);
    minsEl.addEventListener('input', applyBudget);
    const destEl = h('select', { 'aria-label': 'Destination group', onchange: (e) => { g.destinationGroupId = e.target.value || null; changed(); } },
      h('option', { value: '' }, '- choose -'),
      draft.groupOrder.filter((o) => o !== id).map((o) => h('option', { value: o, selected: o === g.destinationGroupId }, gname(o))));

    const newPresetInput = h('input', { type: 'text', placeholder: 'New preset in this group', maxLength: 40 });
    const members = g.presetIds.filter((pid) => draft.presets[pid]);
    const memberRows = members.map((pid) => h('div', { class: 'prow' },
      h('span', { class: 'grow' }, pname(pid)),
      isSavedGroup(id) && pid === state.groups[id].activePresetId ? h('span', { class: 'chip good' }, 'In use') : null,
      h('button', { class: 'danger', disabled: members.length <= 1, title: members.length <= 1 ? 'A group needs at least one preset' : 'Remove from this group (the preset itself is kept)',
        onclick: () => { g.presetIds = members.filter((x) => x !== pid); changed(); renderAll(true); } }, 'Remove')));

    list.append(h('div', { class: 'card group' + (saved ? '' : ' unsaved') },
      h('div', { class: 'head' }, h('span', { class: 'tag' }, 'Group'), nameEl,
        id === status.activeGroupId ? h('span', { class: 'chip good' }, 'Active') : null,
        saved ? null : h('span', { class: 'chip warn' }, 'Not saved yet'),
        st && !st.available ? h('span', { class: 'chip bad' }, st.reason) : null),
      h('div', { class: 'field' }, h('span', { class: 'k' }, 'Daily budget'),
        h('label', {}, limitEl, 'Limit to'), hoursEl, 'h', minsEl, 'min',
        st && st.limited ? h('span', { class: 'muted' }, 'used ' + fmtDuration(st.usedMs) + ', ' + fmtDuration(st.remainingMs) + ' left') : null,
        UI.tip('The most time per day you can spend on YouTube while this group is active. It refills at the daily reset time (see General settings). With no limit the group never runs out.', 'Daily budget')),
      h('div', { class: 'field' }, h('span', { class: 'k' }, 'When it runs out, switch to'), destEl,
        UI.tip('The group that takes over when this group\'s daily budget is used up. A limited group needs one.', 'When it runs out, switch to')),
      h('h4', {}, 'Presets in this group (' + members.length + ')'),
      h('div', { class: 'plist' }, memberRows),
      h('div', { class: 'actions' }, presetAdder(g),
        newPresetInput,
        h('button', { onclick: () => {
          const srcId = (saved && state.groups[id].activePresetId) || members[0];
          const pid = addPreset(newPresetInput.value, draft.presets[srcId] ? draft.presets[srcId].settings : {}, id);
          if (pid) renderAll(true);
        } }, 'Create preset here'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'danger', disabled: draft.groupOrder.length <= 1, title: draft.groupOrder.length <= 1 ? 'You need at least one group' : '',
          onclick: async () => {
            if (await UI.confirmDialog('Delete group "' + g.name + '"? Its presets are kept. (Applied when you save.)', { title: 'Delete group', confirmText: 'Delete', danger: true })) { deleteGroupDraft(id); renderAll(true); }
          } }, 'Delete group'))));
  });
  el.append(list);
}

// ------------------------------------------------------------------ timeline
// A visual 24 h day view: one lane per group, schedules drawn as blocks, a coloured
// strip per lane showing the combined result, and hatched areas where schedules collide.
// All rules still live in engine.js; this draws them and edits the draft's schedules.

const SNAP = 15; // minutes
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
// Row metrics follow the text size (block height is 1.692rem in options.css).
let ROW_H = 26, TOP_PAD = 14;
function measureTimeline() { const r = UI.remPx(); ROW_H = Math.round(r * 2); TOP_PAD = Math.round(r * 9 / 13); }

let tlDay = new Date().getDay(); // weekday shown in the chart
let selId = null;                // id of the schedule open in the form (it lives in draft.schedules)
let tlUI = null;                 // live elements of the timeline page

const hm = (m) => { m = ((Math.round(m) % 1440) + 1440) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
// Display only. Everything stored or compared stays in minutes / 24-hour "HH:MM" (hm()).
const tfmt = () => (draft && draft.timeFormat) || E.DEFAULT_TIME_FORMAT;
const fmtMin = (m) => E.formatMinutes(m, tfmt());
const showHM = (v) => E.formatHM(v, tfmt());
const rangeText = (s) => (s.start === s.end ? 'all day' : showHM(s.start) + '–' + showHM(s.end) + (E.parseHM(s.end) <= E.parseHM(s.start) ? ' (next day)' : ''));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const snapMin = (m) => Math.round(m / SNAP) * SNAP;
const effectWord = (s) => (s.effect === 'block' ? 'Blocks' : 'Allows (budget ignored)');
const schedName = (s) => s.name || (s.effect === 'block' ? 'Block' : 'Allow');
const dayList = (days) => {
  const u = Array.from(new Set(days)).sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b));
  return u.length === 7 ? 'Every day' : u.map((d) => E.DAY_NAMES[d]).join(', ');
};
const selected = () => draft.schedules.find((s) => s.id === selId) || null;
const isSelected = (s) => s.id === selId;
const isSavedSchedule = (id) => state.schedules.some((s) => s.id === id);
// Only one thing (a schedule or a reminder) is open in the editor at a time.
const openSchedule = (id) => { selId = id; remSel = null; };
const openReminder = (id) => { remSel = id; selId = null; };

// The Type switch at the top of both editors: Block / Allow / Reminder. Changing it moves
// the item between the schedule list and the reminder list, keeping its days and hours.
function typeSwitch(cur) {
  return h('div', { class: 'field' }, h('span', { class: 'k' }, 'Type'), h('div', { class: 'seg' },
    [['block', 'Block'], ['override', 'Allow'], ['reminder', 'Reminder']].map(([v, label]) =>
      h('button', { class: cur === v ? 'on' : '', title: { block: 'Block these groups', override: 'Allow, ignoring the daily budget', reminder: 'Show a message' }[v], onclick: () => setType(v) }, label))));
}
function setType(v) {
  const s = selected(), r = remSelected();
  if (s) {
    if (v === 'reminder') {
      const n = { id: newId('r'), name: s.name, enabled: s.enabled !== false, kind: 'interval', message: '', everyMinutes: 25,
        days: s.days.length ? s.days.slice() : [tlDay], start: s.start, end: s.end, onlyWhileWatching: false };
      if (s.groupIds.length) n.groupIds = s.groupIds.slice();
      draft.schedules = draft.schedules.filter((x) => x.id !== s.id);
      draft.reminders.push(n);
      openReminder(n.id);
    } else s.effect = v;
  } else if (r && v !== 'reminder') {
    const tm = r.kind === 'time' ? E.parseHM(r.time) : null;
    const n = { id: newId('s'), name: /^(Every \d+ min|Reminder)$/.test(r.name || '') ? '' : (r.name || ''), enabled: r.enabled !== false,
      days: r.days && r.days.length ? r.days.slice() : [tlDay], groupIds: r.groupIds && r.groupIds.length ? r.groupIds.slice() : draft.groupOrder.slice(0, 1),
      start: r.kind === 'time' ? r.time : r.start, end: r.kind === 'time' ? hm(Math.min(tm + 60, 1440)) : r.end, effect: v };
    draft.reminders = draft.reminders.filter((x) => x.id !== r.id);
    draft.schedules.push(n);
    openSchedule(n.id);
  } else return;
  changed();
  renderAll(true);
}

function scheduleSummary(s) {
  const days = s.days.length === 7 ? 'Every day' : s.days.map((d) => E.DAY_NAMES[d]).join(' ');
  const time = rangeText(s);
  return (s.effect === 'block' ? 'Blocks ' : 'Allows, ignoring budget: ') + s.groupIds.map(gname).join(', ') + ' · ' + days + ' · ' + time;
}

function addSchedule(over) {
  const s = Object.assign({ id: newId('s'), name: '', enabled: true, days: [tlDay], groupIds: [], start: '06:00', end: '10:00', effect: 'block' }, over);
  draft.schedules.push(s);
  openSchedule(s.id);
  changed();
  return s;
}

function conflictText(c, list) {
  const A = list.find((s) => s.id === c.a), B = list.find((s) => s.id === c.b);
  const when = new Map();
  c.items.slice().sort((x, y) => DAY_ORDER.indexOf(x.day) - DAY_ORDER.indexOf(y.day) || x.from - y.from).forEach((i) => {
    const k = fmtMin(i.from) + '–' + fmtMin(i.to);
    if (!when.has(k)) when.set(k, []);
    when.get(k).push(i.day);
  });
  const whenText = Array.from(when).map(([k, days]) => dayList(days) + ' ' + k).join('; ');
  const head = '"' + gname(c.groupId) + '": ';
  if (c.kind === 'conflict') {
    const blk = A.effect === 'block' ? A : B, alw = blk === A ? B : A;
    return head + '"' + schedName(blk) + '" blocks while "' + schedName(alw) + '" allows (' + whenText + '). The block wins, so "' + schedName(alw) + '" has no effect then.';
  }
  return head + '"' + schedName(A) + '" and "' + schedName(B) + '" both ' + (A.effect === 'block' ? 'block' : 'allow') + ' (' + whenText + '). Harmless, but redundant.';
}

// ---- drag maths (all in minutes since midnight; 1440 = end of the day)
function dragTo(mode, o, target) {
  const dur = o.crossing ? 1440 - o.sm + o.em : o.em - o.sm;
  let sm = o.sm, em = o.em;
  if (mode === 'move') {
    if (o.crossing) { sm = ((snapMin(target) % 1440) + 1440) % 1440; em = (sm + dur) % 1440; }
    else { sm = clamp(snapMin(target), 0, 1440 - dur); em = sm + dur; }
  } else if (mode === 'start') {
    sm = o.crossing ? clamp(snapMin(target), o.em + SNAP, 1440 - SNAP) : clamp(snapMin(target), 0, o.em - SNAP);
  } else {
    em = o.crossing ? clamp(snapMin(target), SNAP, o.sm - SNAP) : clamp(snapMin(target), o.sm + SNAP, 1440);
  }
  return { start: hm(sm), end: hm(em) }; // an end of 24:00 is stored as 00:00 (same meaning)
}

function syncTimeInputs() {
  const cur = selected() || remSelected();
  if (!tlUI || !cur) return;
  const a = cur.kind ? tlUI.remStartEl : tlUI.startEl, b = cur.kind ? tlUI.remEndEl : tlUI.endEl;
  if (a && cur.start) a.setValue(cur.start);
  if (b && cur.end) b.setValue(cur.end);
  if (tlUI.remTimeEl && cur.time) tlUI.remTimeEl.setValue(cur.time);
}

function beginBlockDrag(e, s, seg, mode, isRem) {
  e.preventDefault(); e.stopPropagation();
  const width = e.currentTarget.closest('.tl-track').getBoundingClientRect().width;
  if (isRem ? s.id !== remSel : !isSelected(s)) { (isRem ? openReminder : openSchedule)(s.id); renderAll(true); } // show the form for the newly selected item
  const cur = isRem ? remSelected() : selected();
  // A reminder at a set time is a single moment: it can only be moved.
  const o = cur && (cur.kind === 'time' ? { sm: E.parseHM(cur.time), em: Math.min(1440, E.parseHM(cur.time) + 20), crossing: false } : E.virtualRange(cur));
  if (!o) return;
  const startX = e.clientX;
  // The grab offset keeps the block under the pointer instead of jumping to it.
  const anchor = mode === 'end' ? o.em : o.sm;
  let moved = false;
  const onMove = (ev) => {
    const dx = ev.clientX - startX;
    if (!moved && Math.abs(dx) < 3) return;
    moved = true;
    const target = anchor + (dx / width) * 1440;
    if (cur.kind === 'time') cur.time = hm(clamp(snapMin(target), 0, 1439));
    else Object.assign(cur, dragTo(mode, o, target));
    syncTimeInputs();
    changed();
    redrawTimeline();
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

function beginCreateDrag(e, gid, track) {
  if (e.button !== 0) return;
  e.preventDefault();
  const rect = track.getBoundingClientRect();
  const at = (ev) => clamp(snapMin(((ev.clientX - rect.left) / rect.width) * 1440), 0, 1440);
  const from = at(e);
  let to = from;
  const ghost = h('div', { class: 'tl-ghost' });
  track.append(ghost);
  const paint = () => {
    const lo = Math.min(from, to), hi = Math.max(from, to);
    ghost.style.left = (lo / 14.4) + '%'; ghost.style.width = ((hi - lo) / 14.4) + '%';
    ghost.textContent = fmtMin(lo) + '–' + fmtMin(hi);
  };
  paint();
  const onMove = (ev) => { to = at(ev); paint(); };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    ghost.remove();
    let lo = Math.min(from, to), hi = Math.max(from, to);
    if (hi - lo < 30) { lo = Math.min(from, 1380); hi = lo + 60; } // a plain click makes a one-hour block
    addSchedule({ groupIds: [gid], days: [tlDay], start: hm(lo), end: hm(hi) });
    renderAll(true);
    const f = document.getElementById('tl-name'); if (f) { f.scrollIntoView({ block: 'nearest' }); f.focus(); }
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

// ---- drawing
function laneBlocks(list, gid) {
  const items = [];
  list.forEach((s) => {
    if (!s.groupIds || !s.groupIds.includes(gid)) return;
    E.daySegments(s, tlDay).forEach((seg) => items.push({ s, seg }));
  });
  // reminders of this group (a reminder with no group belongs to every group)
  draft.reminders.filter((r) => isRepeating(r) && (!r.groupIds || !r.groupIds.length || r.groupIds.includes(gid))).forEach((r) => {
    if (r.kind === 'time') {
      const tm = E.parseHM(r.time);
      if ((r.days || []).includes(tlDay) && tm != null) items.push({ r, seg: { from: tm, to: Math.min(1440, tm + 20), kind: 'full' } });
    } else E.daySegments(r, tlDay).forEach((seg) => items.push({ r, seg }));
  });
  items.sort((a, b) => a.seg.from - b.seg.from || a.seg.to - b.seg.to);
  const ends = [];
  items.forEach((it) => {
    let r = ends.findIndex((x) => x <= it.seg.from);
    if (r < 0) { r = ends.length; ends.push(0); }
    ends[r] = it.seg.to; it.row = r;
  });
  return { items, rows: Math.max(1, ends.length) };
}

function drawBlock(gid, it) {
  const { s, seg } = it;
  const arrowL = seg.kind === 'tail' ? '← ' : '';
  const arrowR = seg.kind === 'head' ? ' →' : '';
  const canStart = seg.kind !== 'tail', canEnd = seg.kind !== 'head';
  const pct = (m) => (m / 14.4) + '%';
  const range = rangeText(s);
  const title = [schedName(s), effectWord(s) + ' ' + gname(gid), dayList(s.days || []) + ', ' + range,
    s.enabled === false ? 'Disabled' : null, 'Drag to move; drag the edges to change start/end.'].filter(Boolean).join('\n');
  return h('div', {
    class: 'tl-block ' + s.effect + (s.enabled === false ? ' off' : '') + (isSelected(s) ? ' draft' : ''),
    style: 'left:' + pct(seg.from) + ';width:' + pct(seg.to - seg.from) + ';top:' + (TOP_PAD + it.row * ROW_H) + 'px',
    title,
    onpointerdown: (e) => { if (e.button === 0) beginBlockDrag(e, s, seg, 'move'); }
  },
  canStart ? h('span', { class: 'tl-handle l', onpointerdown: (e) => { if (e.button === 0) beginBlockDrag(e, s, seg, 'start'); } }) : null,
  h('span', { class: 'tl-text' }, arrowL, h('b', {}, gname(gid)), ' · ' + schedName(s) + arrowR),
  canEnd ? h('span', { class: 'tl-handle r', onpointerdown: (e) => { if (e.button === 0) beginBlockDrag(e, s, seg, 'end'); } }) : null);
}

function drawRemBlock(it) {
  const { r, seg } = it;
  const pct = (m) => (m / 14.4) + '%';
  const canStart = seg.kind !== 'tail' && r.kind !== 'time', canEnd = seg.kind !== 'head' && r.kind !== 'time';
  const title = [r.name || remTitle(r), r.message, remSummary(r), r.enabled === false ? 'Disabled' : null,
    r.kind === 'time' ? 'Drag to move.' : 'Drag to move; drag the edges to change start/end.'].filter(Boolean).join('\n');
  return h('div', {
    class: 'tl-block remind' + (r.enabled === false ? ' off' : '') + (r.id === remSel ? ' draft' : ''),
    style: 'left:' + pct(seg.from) + ';width:' + pct(seg.to - seg.from) + ';top:' + (TOP_PAD + it.row * ROW_H) + 'px',
    title, onpointerdown: (e) => { if (e.button === 0) beginBlockDrag(e, r, seg, 'move', true); }
  },
  canStart ? h('span', { class: 'tl-handle l', onpointerdown: (e) => { if (e.button === 0) beginBlockDrag(e, r, seg, 'start', true); } }) : null,
  h('span', { class: 'tl-text' }, '\u23F0 ' + (r.kind === 'time' ? '' : (r.name || remTitle(r)))),
  canEnd ? h('span', { class: 'tl-handle r', onpointerdown: (e) => { if (e.button === 0) beginBlockDrag(e, r, seg, 'end', true); } }) : null);
}

const dayStatesFree = (list, gid) => E.dayStates(list, gid, tlDay).filter((p) => p.state === 'free');

function drawChart(list, conflicts) {
  measureTimeline();
  const axis = h('div', { class: 'tl-row' }, h('div', { class: 'tl-label' }),
    h('div', { class: 'tl-axis' }, Array.from({ length: 13 }, (_, i) => {
      const hr = i * 2;
      return h('span', { style: 'left:' + (hr / 24 * 100) + '%', class: hr === 0 ? 'first' : hr === 24 ? 'last' : '' }, E.formatMinutes(hr * 60, tfmt(), { compact: true }));
    })));
  const lanes = draft.groupOrder.map((gid) => {
    const { items, rows } = laneBlocks(list, gid);
    const track = h('div', { class: 'tl-track', style: 'height:' + (TOP_PAD + rows * ROW_H + 4) + 'px',
      title: 'Drag on an empty area to add something to ' + gname(gid),
      onpointerdown: (e) => { if (e.target === track || e.target.classList.contains('tl-result') || e.target.parentNode.classList.contains('tl-result')) beginCreateDrag(e, gid, track); } });
    // combined result for this group
    const strip = h('div', { class: 'tl-result' }, E.dayStates(list, gid, tlDay).map((p) =>
      h('div', { class: p.state, style: 'left:' + (p.from / 14.4) + '%;width:' + ((p.to - p.from) / 14.4) + '%',
        title: { blocked: 'Blocked', override: 'Allowed, daily budget ignored', free: 'Allowed (daily budget applies)' }[p.state] + ' ' + fmtMin(p.from) + '–' + fmtMin(p.to) })));
    // reminders of this group: the green (free) parts of the strip turn teal where a reminder is active.
    // A block or an allow keeps its own colour.
    const remSegs = items.filter((it) => it.r && it.r.enabled !== false);
    dayStatesFree(list, gid).forEach((f) => remSegs.forEach((it) => {
      const lo = Math.max(f.from, it.seg.from), hi = Math.min(f.to, it.seg.to);
      if (hi > lo) strip.append(h('div', { class: 'rem', style: 'left:' + (lo / 14.4) + '%;width:' + ((hi - lo) / 14.4) + '%',
        title: 'Reminder: ' + (it.r.name || remTitle(it.r)) + ' (' + remSummary(it.r) + ')' }));
    }));
    track.append(strip);
    items.forEach((it) => track.append(it.r ? drawRemBlock(it) : drawBlock(gid, it)));
    conflicts.filter((c) => c.groupId === gid).forEach((c) => c.items.filter((i) => i.day === tlDay).forEach((i) =>
      track.append(h('div', { class: 'tl-conf ' + c.kind, style: 'left:' + (i.from / 14.4) + '%;width:' + ((i.to - i.from) / 14.4) + '%',
        title: (c.kind === 'conflict' ? 'Conflict: ' : 'Overlap: ') + fmtMin(i.from) + '–' + fmtMin(i.to) }, c.kind === 'conflict' ? '⚠' : ''))));
    if (tlDay === new Date().getDay()) {
      const d = new Date(); track.append(h('div', { class: 'tl-now', title: 'Now', style: 'left:' + ((d.getHours() * 60 + d.getMinutes()) / 14.4) + '%' }));
    }
    return h('div', { class: 'tl-row tl-lane' }, h('div', { class: 'tl-label', title: gname(gid) }, gname(gid)), track);
  });
  return [axis, lanes];
}

const mineConflicts = (conflicts) => conflicts.filter((c) => c.a === selId || c.b === selId);

function redrawTimeline() {
  if (!tlUI) return;
  const list = draft.schedules;
  const cur = selected();
  const conflicts = E.findConflicts(list);
  tlUI.chartEl.replaceChildren(...[].concat(...drawChart(list, conflicts)));

  // day tabs: highlight the shown day, dot the days the open schedule runs on
  const curAny = cur || remSelected();
  const runsOn = (d) => !!curAny && (curAny.kind === 'time' ? (curAny.days || []).includes(d) : E.daySegments({ start: curAny.start, end: curAny.end, days: curAny.days }, d).length > 0);
  tlUI.daysEl.replaceChildren(...DAY_ORDER.map((d) => h('button', { class: (d === tlDay ? 'on ' : '') + (runsOn(d) ? 'dot' : ''),
    title: runsOn(d) ? 'The item you are editing is active on this day' : '',
    onclick: () => { tlDay = d; redrawTimeline(); } }, E.DAY_NAMES[d] + (d === new Date().getDay() ? ' • today' : ''))));

  // conflicts across the week
  const real = conflicts.filter((c) => c.kind === 'conflict'), redundant = conflicts.filter((c) => c.kind === 'overlap');
  const editBtn = (id) => {
    const s = list.find((x) => x.id === id);
    if (!s || isSelected(s)) return null;
    return h('button', { onclick: () => { const first = conflicts.find((c) => c.a === id || c.b === id); openSchedule(id); if (first) tlDay = first.items[0].day; renderAll(true); } }, 'Edit "' + schedName(s) + '"');
  };
  const item = (c) => h('div', { class: 'cf ' + c.kind + (cur && mineConflicts([c]).length ? ' mine' : '') },
    h('div', {}, conflictText(c, list)),
    h('div', { class: 'actions' }, editBtn(c.a), editBtn(c.b)));
  tlUI.conflictsEl.replaceChildren(...[
    real.length ? h('div', {}, h('h4', { class: 'bad' }, '⚠ ' + real.length + ' conflict' + (real.length > 1 ? 's' : '') + ' (a block overlaps an allow)'), real.map(item)) : null,
    redundant.length ? h('div', {}, h('h4', { class: 'warn' }, redundant.length + ' redundant overlap' + (redundant.length > 1 ? 's' : '')), redundant.map(item)) : null,
  ].filter(Boolean));

  // warnings for the open schedule
  if (tlUI.infoEl && cur) {
    const mine = mineConflicts(conflicts);
    const mineReal = mine.filter((c) => c.kind === 'conflict');
    const r = E.virtualRange(cur);
    tlUI.infoEl.replaceChildren(...[
      r && r.crossing ? h('div', { class: 'hint' }, 'Runs past midnight: ' + showHM(cur.start) + ' on the selected day until ' + showHM(cur.end) + ' the next day.') : null,
      mine.length ? h('div', { class: 'cf-box' }, h('b', {}, mineReal.length ? 'This schedule conflicts with other schedules:' : 'This schedule overlaps other schedules:'),
        mine.map((c) => h('div', { class: 'cf-line ' + c.kind }, conflictText(c, list)))) : null].filter(Boolean));
  }
}

function renderScheduleForm(el) {
  const s = selected();
  const touch = () => { changed(); redrawTimeline(); };
  const nameEl = h('input', { type: 'text', id: 'tl-name', value: s.name, placeholder: 'Schedule name', maxLength: 40, oninput: (e) => { s.name = e.target.value; touch(); } });
  const groupBoxes = draft.groupOrder.map((id) => h('label', {}, h('input', { type: 'checkbox', checked: s.groupIds.includes(id), onchange: (e) => {
    s.groupIds = draft.groupOrder.filter((g) => (g === id ? e.target.checked : s.groupIds.includes(g))); touch();
  } }), gname(id)));
  const dayBoxes = E.DAY_NAMES.map((n, d) => h('input', { type: 'checkbox', checked: s.days.includes(d), onchange: (e) => {
    s.days = DAY_ORDER.filter((x) => (x === d ? e.target.checked : s.days.includes(x))).sort((a, b) => a - b); touch();
  } }));
  const setDays = (list) => { s.days = list.slice().sort((a, b) => a - b); dayBoxes.forEach((b, d) => { b.checked = list.includes(d); }); touch(); };
  const startEl = UI.timePicker(s.start, tfmt(), (v) => { s.start = v; touch(); }, 'Start');
  const endEl = UI.timePicker(s.end, tfmt(), (v) => { s.end = v; touch(); }, 'End');
  const infoEl = h('div', {});
  tlUI.startEl = startEl; tlUI.endEl = endEl; tlUI.infoEl = infoEl;

  el.append(h('div', { class: 'card' + (isSavedSchedule(s.id) ? '' : ' unsaved') },
    h('div', { class: 'head' }, h('h4', { class: 'grow' }, isSavedSchedule(s.id) ? 'Edit' : 'New'),
      isSavedSchedule(s.id) ? null : h('span', { class: 'chip warn' }, 'Not saved yet')),
    typeSwitch(s.effect),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Name'), nameEl,
      h('label', {}, h('input', { type: 'checkbox', checked: s.enabled !== false, onchange: (e) => { s.enabled = e.target.checked; touch(); } }), 'Enabled')),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Groups'), h('div', { class: 'checks' }, groupBoxes)),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Days'),
      DAY_ORDER.map((d) => h('label', {}, dayBoxes[d], E.DAY_NAMES[d])),
      h('button', { onclick: () => setDays([0, 1, 2, 3, 4, 5, 6]) }, 'Every day'),
      h('button', { onclick: () => setDays([1, 2, 3, 4, 5]) }, 'Weekdays'),
      h('button', { onclick: () => setDays([0, 6]) }, 'Weekends')),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Time'), startEl, 'to', endEl,
      UI.tip('You can also drag the block or its edges on the chart. An end earlier than the start runs past midnight; equal times mean all day.', 'Time')),
    infoEl,
    h('div', { class: 'actions' },
      h('button', { onclick: () => { selId = null; renderAll(true); } }, 'Close'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'danger', onclick: async () => {
        if (await UI.confirmDialog('Delete "' + schedName(s) + '"? (Applied when you save.)', { title: 'Delete', confirmText: 'Delete', danger: true })) { draft.schedules = draft.schedules.filter((x) => x.id !== s.id); selId = null; changed(); renderAll(true); }
      } }, 'Delete'))));
}

function renderTimeline(el, status) {
  tlUI = { chartEl: h('div', { class: 'tl-chart' }), daysEl: h('div', { class: 'tl-days' }), conflictsEl: h('div', { class: 'tl-conflicts' }), infoEl: null, startEl: null, endEl: null };
  el.append(
    h('div', { class: 'tl-help' },
      h('span', {}, h('i', { class: 'sw block' }), 'Block'), h('span', {}, h('i', { class: 'sw override' }), 'Allow'), h('span', {}, h('i', { class: 'sw remind' }), 'Reminder'),
      UI.tip('Drag on a row to add something, then pick its Type (Block, Allow or Reminder). Click a block to edit it, drag it to move it and drag its edges to change the start and end. Schedules use your local time. A block always wins over an allow, and an allow only lifts the daily budget (never a block). Reminders only show a message; one-time reminders are made with Add reminder in the toolbar popup.', 'Timeline help')),
    tlUI.daysEl, tlUI.chartEl, tlUI.conflictsEl);
  if (selected() && remSelected()) remSel = null;
  if (selected()) renderScheduleForm(el); else selId = null;
  if (remSel && !(remSelected() && isRepeating(remSelected()))) remSel = null;
  if (remSelected()) renderReminderForm(el, remSelected());

  const rows = [];
  draft.schedules.forEach((s) => {
    const live = isSavedSchedule(s.id) && E.isScheduleActive(s, status.now);
    rows.push(h('div', { class: 'tl-item' + (isSelected(s) ? ' sel' : '') },
      h('i', { class: 'sw ' + s.effect }),
      h('strong', {}, schedName(s)),
      h('span', { class: 'muted txt' }, scheduleSummary(s)),
      live ? h('span', { class: 'chip ' + (s.effect === 'block' ? 'bad' : 'info') }, 'Active') : null,
      isSavedSchedule(s.id) ? null : h('span', { class: 'chip warn' }, 'Not saved'),
      h('input', { type: 'checkbox', title: 'Enabled', 'aria-label': 'Enabled', checked: s.enabled, onchange: (e) => { s.enabled = e.target.checked; changed(); redrawTimeline(); } }),
      h('button', { onclick: () => { openSchedule(s.id); tlDay = s.days[0] != null ? s.days[0] : tlDay; renderAll(true); window.scrollTo(0, 0); } }, 'Edit'),
      h('button', { class: 'danger', onclick: async () => {
        if (await UI.confirmDialog('Delete \"' + schedName(s) + '\"? (Applied when you save.)', { title: 'Delete', confirmText: 'Delete', danger: true })) { draft.schedules = draft.schedules.filter((x) => x.id !== s.id); if (selId === s.id) selId = null; changed(); renderAll(true); }
      } }, 'Delete')));
  });
  draft.reminders.filter(isRepeating).forEach((r) => {
    const c = remCheck(r);
    rows.push(h('div', { class: 'tl-item' + (r.id === remSel ? ' sel' : '') },
      h('i', { class: 'sw remind' }),
      h('strong', {}, remTitle(r)),
      h('span', { class: 'muted txt' }, remSummary(r) + (r.message ? ' \u00b7 \u201c' + r.message.replace(/\s+/g, ' ') + '\u201d' : '')),
      c.error ? h('span', { class: 'chip warn', title: c.error }, 'Needs a message') : null,
      isSavedReminder(r.id) ? null : h('span', { class: 'chip warn' }, 'Not saved'),
      h('input', { type: 'checkbox', title: 'Enabled', 'aria-label': 'Enabled', checked: r.enabled !== false, onchange: (e) => { r.enabled = e.target.checked; changed(); redrawTimeline(); } }),
      h('button', { onclick: () => { openReminder(r.id); renderAll(true); window.scrollTo(0, 0); } }, 'Edit'),
      h('button', { class: 'danger', onclick: () => deleteReminderDraft(r) }, 'Delete')));
  });
  if (rows.length) el.append(h('div', { class: 'section tl-list' }, h('h4', {}, 'All (' + rows.length + ')'), rows));
  // the log of shown reminders stays out of the way until it is opened
  remFeedEl = h('details', { class: 'rem-feed' }, h('summary', {}, 'Recently shown reminders'), h('div', {}));
  remFeedKey = null;
  el.append(remFeedEl);
  drawReminderFeed();
  redrawTimeline();
}

// ------------------------------------------------------------------ reminders
// Repeating reminders live in the draft like everything else (saved with "Save changes") and
// are made and edited on the Timeline page: a message every N minutes during chosen hours, or
// a message at a set time on chosen days. engine.js decides when they are due; background.js
// shows them. One-time reminders are made from the toolbar popup (saved at once) and are not
// listed here.

let remSel = null;        // id of the reminder open in the editor (it lives in draft.reminders)
let remFeedEl = null;     // "Recently shown" list, redrawn in place when a reminder fires
let remFeedKey = null;
const EVERY_CHOICES = [15, 20, 25, 30, 45, 60];

// One-time reminders (made from the toolbar popup) are not part of the Timeline.
const isRepeating = (r) => r.kind === 'interval' || (r.kind === 'time' && !r.date);
const remSelected = () => draft.reminders.find((r) => r.id === remSel) || null;
const isSavedReminder = (id) => (state.reminders || []).some((r) => r.id === id);
const remTitle = (r) => r.name || (r.kind === 'interval' ? 'Every ' + fmtEvery(r.everyMinutes) : 'Reminder');
function fmtEvery(n) {
  n = Number(n) || 0;
  if (n < 60) return n + ' min';
  const hh = Math.floor(n / 60), mm = n % 60;
  return hh + ' h' + (mm ? ' ' + mm + ' min' : '');
}
function fmtDate(str) {
  const d = E.parseDate(str);
  return d ? d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) : String(str);
}
const remGroups = (r) => (r.groupIds && r.groupIds.length ? r.groupIds.map(gname).join(', ') : 'Every group');
function remSummary(r) {
  if (r.kind === 'time') {
    return (r.date ? 'Once, ' + fmtDate(r.date) : remGroups(r) + ' \u00b7 ' + dayList(r.days || [])) + ' at ' + showHM(r.time);
  }
  return remGroups(r) + ' \u00b7 every ' + fmtEvery(r.everyMinutes) + ' \u00b7 ' + dayList(r.days || []) + ' \u00b7 ' + rangeText(r) +
    (r.onlyWhileWatching ? ' \u00b7 only while YouTube is in use' : '');
}
// The cleaned reminder, or { error } when it can't be saved like this.
function remCheck(r) {
  try { return { r: E.cleanReminder(r) }; } catch (e) { return { error: e.message }; }
}
function remNextTimes(r, count) {
  const out = [];
  let t = Date.now();
  for (let i = 0; i < count; i++) {
    const n = E.reminderNextAfter(r, t);
    if (n == null) break;
    out.push(n); t = n;
  }
  return out;
}
function remNextText(r) {
  const c = remCheck(r);
  if (c.error) return null;
  const times = remNextTimes(c.r, r.kind === 'interval' ? 3 : 1);
  if (!times.length) return r.kind === 'time' && r.date ? 'Done (the date has passed)' : 'Nothing in the next 8 days';
  const now = Date.now();
  return 'Next: ' + times.map((t) => fmtWhen(t, now)).join(', ') + (times.length > 1 ? ' \u2026' : '');
}

async function deleteReminderDraft(r) {
  if (!(await UI.confirmDialog('Delete \u201c' + remTitle(r) + '\u201d? (Applied when you save.)', { title: 'Delete reminder', confirmText: 'Delete', danger: true }))) return;
  draft.reminders = draft.reminders.filter((x) => x.id !== r.id);
  if (remSel === r.id) remSel = null;
  changed();
  renderAll(true);
}

// Shows the reminder right now (desktop notification + YouTube banner). Changes nothing.
async function testReminder(r) {
  const c = remCheck(r);
  if (c.error) { showError(c.error); return; }
  let res;
  try { res = await UI.send({ type: 'reminderTest', reminder: c.r }); } catch (e) { res = { ok: false, error: e.message }; }
  if (!res.ok) { showError(res.error || 'The test failed.'); return; }
  showError('');
  const where = [];
  if (res.notified) where.push('as a desktop notification');
  if (res.tabs) where.push('on ' + res.tabs + ' open YouTube ' + (res.tabs === 1 ? 'page' : 'pages'));
  setNotice(where.length ? 'Test shown ' + where.join(' and ') + '.'
    : 'Nothing could show the test: desktop notifications are off and no YouTube page is open. Allow desktop notifications above, or open YouTube and try again.');
  renderAll(true);
}

// The optional "notifications" permission. permissions.request() must run directly inside the
// click handler (a user action), so nothing is awaited before it.
function allowNotifications() {
  let p;
  try { p = UI.api.permissions.request({ permissions: ['notifications'] }); }
  catch (e) { showError('Desktop notifications could not be turned on: ' + e.message); return; }
  Promise.resolve(p).then((granted) => {
    setNotice(granted ? 'Desktop notifications are on.' : 'Desktop notifications were not allowed. Reminders still appear on open YouTube pages.');
    renderAll(true);
  }, (e) => showError('Desktop notifications could not be turned on: ' + (e && e.message ? e.message : e)));
}
function disallowNotifications() {
  Promise.resolve(UI.api.permissions.remove({ permissions: ['notifications'] }))
    .then(() => { setNotice('Desktop notifications are off. Reminders still appear on open YouTube pages.'); renderAll(true); }, () => {});
}

function notifyCard() {
  const text = h('span', { class: 'grow' }, 'Checking\u2026');
  const actions = h('span', { class: 'inline' });
  const card = settingsCard('How reminders are shown',
    'Reminders always appear as a banner on open YouTube pages. With desktop notifications on they also appear as a system notification, even when no YouTube page is open (Firefox must be running). ' +
    'Firefox asks you once to allow it; you can turn it off again here or in the add-on\u2019s permissions.',
    h('div', { class: 'field' }, text, actions));
  const perms = UI.api.permissions;
  if (!perms) { text.textContent = 'Desktop notifications are not available in this browser. Reminders appear on open YouTube pages.'; return card; }
  Promise.resolve(perms.contains({ permissions: ['notifications'] })).then((on) => {
    text.textContent = on
      ? 'Desktop notifications are on: reminders appear as a system notification and on open YouTube pages.'
      : 'Desktop notifications are off: reminders only appear on open YouTube pages.';
    actions.replaceChildren(on
      ? h('button', { onclick: disallowNotifications }, 'Turn off')
      : h('button', { class: 'primary', onclick: allowNotifications }, 'Allow desktop notifications'));
  }, () => { text.textContent = 'Could not check the notification permission.'; });
  return card;
}

function dayPicker(r, touch) {
  const boxes = E.DAY_NAMES.map((n, d) => h('input', { type: 'checkbox', checked: r.days.includes(d), onchange: (e) => {
    r.days = DAY_ORDER.filter((x) => (x === d ? e.target.checked : r.days.includes(x))).sort((a, b) => a - b); touch();
  } }));
  const setDays = (list) => { r.days = list.slice(); boxes.forEach((b, d) => { b.checked = list.includes(d); }); touch(); };
  return h('div', { class: 'field' }, h('span', { class: 'k' }, 'Days'),
    DAY_ORDER.map((d) => h('label', {}, boxes[d], E.DAY_NAMES[d])),
    h('button', { onclick: () => setDays([0, 1, 2, 3, 4, 5, 6]) }, 'Every day'),
    h('button', { onclick: () => setDays([1, 2, 3, 4, 5]) }, 'Weekdays'),
    h('button', { onclick: () => setDays([0, 6]) }, 'Weekends'));
}

function renderReminderForm(el, r) {
  const infoEl = h('div', { class: 'rem-info' });
  const updateInfo = () => {
    const c = remCheck(r);
    const next = c.error ? null : remNextText(r);
    infoEl.replaceChildren(c.error ? h('div', { class: 'rem-err' }, c.error) : h('div', { class: 'hint' }, next));
  };
  const touch = () => { changed(); updateInfo(); redrawTimeline(); };
  const count = h('span', { class: 'muted' });
  tlUI.remStartEl = tlUI.remEndEl = tlUI.remTimeEl = null;
  const setCount = () => { count.textContent = r.message.length + ' / ' + E.REMINDER_MESSAGE_MAX; };
  setCount();
  const switchKind = (kind) => {
    if (r.kind === kind) return;
    r.kind = kind;
    if (kind === 'time') { Object.assign(r, { time: hm(Math.ceil((new Date().getHours() * 60 + new Date().getMinutes() + 60) / 5) * 5 % 1440), date: null, days: [0, 1, 2, 3, 4, 5, 6] }); delete r.everyMinutes; delete r.start; delete r.end; delete r.onlyWhileWatching; }
    else { Object.assign(r, { everyMinutes: 25, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', onlyWhileWatching: false }); delete r.time; delete r.date; }
    changed(); renderAll(true);
  };
  const fields = [
    typeSwitch('reminder'),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Name'),
      h('input', { type: 'text', id: 'tl-name', value: r.name, maxLength: 40, placeholder: r.kind === 'interval' ? 'e.g. Take a break' : 'e.g. Homework time', oninput: (e) => { r.name = e.target.value; touch(); } }),
      h('label', {}, h('input', { type: 'checkbox', checked: r.enabled !== false, onchange: (e) => { r.enabled = e.target.checked; touch(); } }), 'Enabled')),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Groups'), h('div', { class: 'checks' }, draft.groupOrder.map((id) =>
      h('label', {}, h('input', { type: 'checkbox', checked: (r.groupIds || []).includes(id), onchange: (e) => {
        const next = draft.groupOrder.filter((g) => (g === id ? e.target.checked : (r.groupIds || []).includes(g)));
        if (next.length) r.groupIds = next; else delete r.groupIds;
        touch();
      } }), gname(id)))),
      UI.tip('The reminder only speaks while one of these groups is the active group. With none ticked it speaks for every group.', 'Groups')),
    h('div', { class: 'field rem-msg' }, h('span', { class: 'k' }, 'Message'),
      h('textarea', { id: 'rem-msg', rows: 2, maxLength: E.REMINDER_MESSAGE_MAX, value: r.message, placeholder: 'What should the reminder say?',
        oninput: (e) => { r.message = e.target.value; setCount(); touch(); } }), count),
    h('div', { class: 'field' }, h('span', { class: 'k' }, 'Repeat'), h('div', { class: 'seg' },
      h('button', { class: r.kind === 'interval' ? 'on' : '', onclick: () => switchKind('interval') }, 'Every few minutes'),
      h('button', { class: r.kind === 'time' ? 'on' : '', onclick: () => switchKind('time') }, 'At one time of day')))
  ];

  if (r.kind === 'time') {
    fields.push(dayPicker(r, touch));
    tlUI.remTimeEl = UI.timePicker(r.time, tfmt(), (v) => { r.time = v; touch(); }, 'Reminder time');
    fields.push(h('div', { class: 'field' }, h('span', { class: 'k' }, 'Time'), tlUI.remTimeEl));
  } else {
    const num = h('input', { type: 'number', min: E.REMINDER_EVERY_MIN, max: E.REMINDER_EVERY_MAX, step: 1, value: r.everyMinutes,
      oninput: (e) => { r.everyMinutes = e.target.value === '' ? '' : Number(e.target.value); markChoice(); touch(); } });
    const choiceBtns = EVERY_CHOICES.map((n) => h('button', { 'data-n': n, onclick: () => { r.everyMinutes = n; num.value = n; markChoice(); touch(); } }, fmtEvery(n)));
    const markChoice = () => choiceBtns.forEach((b) => b.classList.toggle('on', Number(b.dataset.n) === Number(r.everyMinutes)));
    markChoice();
    fields.push(h('div', { class: 'field' }, h('span', { class: 'k' }, 'Every'), num, 'minutes', h('div', { class: 'seg' }, choiceBtns)));
    fields.push(dayPicker(r, touch));
    const allDay = r.start === r.end;
    fields.push(h('div', { class: 'field' }, h('span', { class: 'k' }, 'Hours'),
      h('label', {}, h('input', { type: 'checkbox', checked: allDay, onchange: (e) => {
        if (e.target.checked) { r.start = '00:00'; r.end = '00:00'; } else { r.start = '09:00'; r.end = '17:00'; }
        changed(); renderAll(true);
      } }), 'All day'),
      allDay ? null : [(tlUI.remStartEl = UI.timePicker(r.start, tfmt(), (v) => { r.start = v; touch(); }, 'From')), 'to',
        (tlUI.remEndEl = UI.timePicker(r.end, tfmt(), (v) => { r.end = v; touch(); }, 'Until'))]));
    fields.push(h('div', { class: 'field' }, h('span', { class: 'k' }, ''),
      h('label', {}, h('input', { type: 'checkbox', checked: !!r.onlyWhileWatching, onchange: (e) => { r.onlyWhileWatching = e.target.checked; touch(); } }),
        'Only while YouTube is in use'),
      UI.tip('When on, a message that falls due while you are not using YouTube (no video playing and no recent activity on a YouTube page) is skipped. The timing does not shift: the next one comes at its usual time.', 'Only while YouTube is in use')));
  }

  el.append(h('div', { class: 'card' + (isSavedReminder(r.id) ? '' : ' unsaved') },
    h('div', { class: 'head' }, h('h4', { class: 'grow' }, isSavedReminder(r.id) ? 'Edit' : 'New'),
      isSavedReminder(r.id) ? null : h('span', { class: 'chip warn' }, 'Not saved yet')),
    fields, infoEl,
    h('div', { class: 'actions' },
      h('button', { onclick: () => testReminder(r), title: 'Show this reminder right now' }, 'Test'),
      h('button', { onclick: () => { remSel = null; renderAll(true); } }, 'Close'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'danger', onclick: () => deleteReminderDraft(r) }, 'Delete'))));
  updateInfo();
}

function drawReminderFeed() {
  if (!remFeedEl || !remFeedEl.isConnected) return;
  const feed = state.reminderFeed || [];
  const key = JSON.stringify(feed) + '|' + tfmt();
  if (key === remFeedKey) return;
  remFeedKey = key;
  const now = Date.now();
  remFeedEl.lastElementChild.replaceChildren(
    feed.length
      ? h('table', {}, h('tr', {}, ['When', 'Reminder', 'Message'].map((t) => h('th', {}, t))),
        feed.map((f) => h('tr', {}, h('td', { class: 'nowrap' }, fmtWhen(f.shownAt || f.at, now)), h('td', {}, f.name), h('td', { class: 'rem-text' }, f.message))))
      : h('div', { class: 'muted' }, 'No reminder has been shown yet.'),
    feed.length ? h('div', { class: 'actions' }, h('button', { onclick: () => live('clearReminderFeed', {}) }, 'Clear list')) : null);
}

// ------------------------------------------------------------------ settings

// 12/24-hour switch. Changes only how times are shown and typed; part of the draft like the
// text size (shown immediately, kept with Save). Schedules are never rewritten by it.
function timeFormatSwitch() {
  return h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Time format' }, E.TIME_FORMATS.map((f) =>
    h('button', { class: draft.timeFormat === f.key ? 'on' : '', role: 'radio', 'aria-checked': draft.timeFormat === f.key ? 'true' : 'false',
      title: f.label + ', e.g. ' + f.example,
      onclick: () => { if (draft.timeFormat === f.key) return; draft.timeFormat = f.key; UI.setTimeFormat(f.key); changed(); renderAll(true); } },
    f.key === '12h' ? '12-hour' : '24-hour')));
}

// Square corners: Off / YouTube only / All websites. Part of the draft, applied when saved.
// "All websites" needs Firefox's permission to access every site. permissions.request() has to
// run straight inside the click (a user action), so it is called first thing in the handler.
const ALL_SITES = { origins: ['*://*/*'] };
let allSitesOk = null; // null = not checked yet, true / false = Firefox's answer
function checkAllSites() {
  try { Promise.resolve(UI.api.permissions.contains(ALL_SITES)).then((v) => { if (allSitesOk !== !!v) { allSitesOk = !!v; if (tab === 'settings') renderAll(true); } }, () => {}); }
  catch (e) { /* no permissions API: the note simply stays hidden */ }
}
function requestAllSites() {
  let p;
  try { p = UI.api.permissions.request(ALL_SITES); } catch (e) { showError('Access to all websites could not be requested: ' + e.message); return; }
  Promise.resolve(p).then((ok) => { allSitesOk = !!ok; if (!ok) showError('Firefox did not allow access to all websites, so Square corners can only change YouTube.'); else showError(''); renderAll(true); },
    (e) => showError('Access to all websites could not be requested: ' + (e && e.message ? e.message : e)));
}
function squareCornersSwitch() {
  return h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Square corners' }, E.SQUARE_MODES.map((m) =>
    h('button', { class: draft.squareCorners === m.key ? 'on' : '', role: 'radio', 'aria-checked': draft.squareCorners === m.key ? 'true' : 'false',
      onclick: () => {
        if (m.key === 'all' && allSitesOk !== true) requestAllSites(); // first, inside the click
        if (draft.squareCorners === m.key) return;
        draft.squareCorners = m.key; changed(); renderAll(true);
      } }, m.label)));
}

// A titled settings card: heading (+ optional tooltip) and its rows. Used by every section of the
// Settings and Security pages so they share one layout. Long explanations go into the tooltip.
function settingsCard(title, tipText, ...children) {
  return h('div', { class: 'card set-card' },
    h('div', { class: 'set-head' }, h('h4', {}, title), tipText ? UI.tip(tipText, title) : null),
    ...children);
}
// One row: label, control, optional tooltip (descriptions are never printed under the control).
function settingRow(label, control, tipText) {
  return h('div', { class: 'field set-row' }, h('span', { class: 'k' }, label), control, tipText ? UI.tip(tipText, label) : null);
}

function renderSettings(el) {
  checkAllSites();
  // ---- Appearance: text size and time format (both part of the draft: previewed immediately, kept when saved)
  const sizes = h('div', { class: 'sizes', role: 'radiogroup', 'aria-label': 'Text size' }, E.TEXT_SIZES.map((t) =>
    h('label', { class: draft.textSize === t.key ? 'on' : '' },
      h('input', { type: 'radio', name: 'textSize', value: t.key, checked: draft.textSize === t.key, onchange: () => {
        draft.textSize = t.key; UI.applyTextSize(t.key); changed(); renderAll(true);
      } }), t.label)));
  el.append(settingsCard('Appearance', null,
    settingRow('Text size', sizes,
      'Applies to the whole extension interface (this Control Panel and the toolbar popup). It is previewed right away and kept when you save.'),
    h('div', { class: 'size-preview' }, 'Preview: text, buttons and menus look like this.'),
    settingRow('Time format', h('div', { class: 'inline' }, timeFormatSwitch(),
      h('span', { class: 'muted' }, 'e.g. ' + [360, 600, 900, 1020].map((m) => E.formatMinutes(m, draft.timeFormat)).join(', '))),
    'How times are shown and entered in the timeline, the daily reset time and the status. It only changes the display: your schedules stay exactly as they are.'),
    settingRow('Square corners', squareCornersSwitch(),
      'Removes all rounded corners (buttons, thumbnails, profile pictures, cards, the search bar) so everything has sharp corners. \u201cYouTube only\u201d changes youtube.com; \u201cAll websites\u201d changes every site you open in this browser. It applies after you save. Pages that were already open need one reload the first time you allow all websites.'),
    draft.squareCorners === 'all' && allSitesOk === false
      ? h('div', { class: 'field set-row' }, h('span', { class: 'hint' }, 'Firefox has not allowed this add-on to access all websites yet, so only YouTube changes. Reload open pages after allowing.'),
          h('button', { class: 'primary', onclick: requestAllSites }, 'Allow all websites'))
      : null));

  // ---- Reminders: how they are shown (desktop notifications permission)
  el.append(notifyCard());

  // ---- Time and limits: daily reset time and the restriction lock
  const timeEl = UI.timePicker(draft.resetTime, tfmt(), (v) => { draft.resetTime = v; changed(); }, 'Daily reset time');
  el.append(settingsCard('Time and limits',
    'How time is counted: time counts when a video is playing, or when a YouTube tab is visible, focused and you used it in the last 2 minutes. Several tabs never count the same minute twice.',
    settingRow('Daily reset time', timeEl,
      'Group budgets refill at this local time. A new time takes effect after the current period ends; it can postpone the next reset but never bring it forward.'),
    h('div', { class: 'opt set-row' },
      h('label', {}, h('input', { type: 'checkbox', checked: draft.lockWhileRestricted, onchange: (e) => { draft.lockWhileRestricted = e.target.checked; changed(); } }),
        'Lock settings while a group is restricted'),
      UI.tip('While a group is blocked or out of time, changes that would unlock it (raising its budget, disabling or editing the schedule that blocks it, deleting it) are refused when you save. The lock itself can only be turned off while nothing is restricted.',
        'Lock settings while a group is restricted'))));

  // ---- Help: the tutorial (an immediate action, not part of the draft)
  el.append(settingsCard('Tutorial',
    state.onboarding
      ? 'The short tutorial is currently shown in the toolbar popup and on the Overview page.'
      : 'The short tutorial is hidden. Show it again in the toolbar popup and on the Overview page.',
    h('div', { class: 'actions' },
      state.onboarding
        ? h('button', { onclick: async () => { await live('dismissTutorial', {}); } }, 'Hide the tutorial')
        : h('button', { onclick: async () => { const r = await live('showTutorial', {}); if (r.ok) { tab = 'overview'; renderAll(true); } } }, 'Show the tutorial again'))));

  // ---- Reset: back to my own default (a saved setup) or to what the add-on shipped with
  const P = state.profiles;
  const mine = P && P.defaultId && P.items[P.defaultId];
  const reset = settingsCard('Restore defaults',
    'Brings back a known-good configuration in one step. \u201cMy default\u201d is the saved setup you marked on the Setups page; the add-on defaults are the ones shipped with the extension (defaults.js). ' +
    'Groups, presets, timeline, budgets, reminders, daily reset time, restriction lock, text size and time format are replaced. Your usage history, your saved setups and password protection are kept.',
    h('div', { class: 'actions' },
      mine ? h('button', { class: 'danger', onclick: () => restoreMyDefault(P.defaultId) }, 'Restore my default (' + mine.name + ')\u2026') : null,
      h('button', { class: 'danger', onclick: restoreDefaults }, 'Restore add-on defaults\u2026')),
    mine ? null : h('p', { class: 'hint' }, 'No personal default yet. On the Setups page, save your setup and choose \u201cSet as my default\u201d to be able to come back to it here.'));
  reset.classList.add('danger-zone');
  el.append(reset);
}

async function restoreDefaults() {
  const ok = await UI.confirmDialog([
    'This replaces your current configuration with the original defaults:',
    h('ul', {},
      h('li', {}, 'All your groups and presets are replaced by the add-on\'s own: ' + E.defaultConfig().groupOrder.map((id) => '\u201c' + E.defaultConfig().groups[id].name + '\u201d').join(' and ') + ', with their presets.'),
      h('li', {}, 'All timeline schedules and daily budgets are removed.'),
      h('li', {}, E.defaultConfig().reminders.length ? 'Your reminders are replaced by the add-on\'s own reminders.' : 'All your reminders are removed.'),
      h('li', {}, 'Daily reset time, restriction lock, text size and time format go back to their defaults.'),
      h('li', {}, 'Every preset goes back to its original settings, including its advanced interface options. Whether the Advanced section is visible stays as it is.')),
    'Kept: your YouTube usage history and today\'s time, your saved setups and your password protection.',
    isDirty() ? 'Your unsaved changes on every page will be discarded too.' : null,
    'This can\'t be undone.'].filter(Boolean),
  { title: 'Restore add-on defaults?', confirmText: 'Restore add-on defaults', danger: true });
  if (!ok) return;
  const res = await op('restoreDefaults', {});
  if (!res.ok) { if (!res.locked) showError('Defaults were not restored: ' + res.error); return; }
  state = await UI.getState();
  loadDraft(); saveError = null; selId = null; remSel = null; addMenu = null; openEditors.clear();
  setNotice('The add-on defaults were restored.');
  tab = 'overview';
  UI.setTimeFormat(draft.timeFormat);
  renderAll(true);
}

// ------------------------------------------------------------------ saved setups
// A "setup" is a named snapshot of the whole SAVED configuration, kept by the background.
// Using one replaces the live configuration in one atomic step (restriction lock and password
// apply, exactly like Restore defaults). Making a copy gives it fresh ids, so the copy counts
// its daily time separately from the original.

function downloadText(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name, class: 'hidden' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

const profilesOf = () => state.profiles || { order: [], items: {}, defaultId: null, activeId: null, activeKey: null };
const countText0 = (n, one, many) => n + ' ' + (n === 1 ? one : many);
const profileSummary = (cfg) => [countText0(cfg.presetOrder.length, 'preset', 'presets'), countText0(cfg.groupOrder.length, 'group', 'groups'),
  countText0(cfg.schedules.length, 'schedule', 'schedules')].join(' \u00b7 ');

// Only what is saved goes into a setup: warn once if there are pending edits.
async function confirmSavedOnly(confirmText) {
  if (!isDirty()) return true;
  return UI.confirmDialog(['You have unsaved changes. A setup stores only what is saved, so those changes will not be in it.',
    'Press \u201cSave changes\u201d first if you want them included.'], { title: 'Unsaved changes', confirmText });
}

// Asks for a name and runs the operation inside the dialog, so a problem ("name already used",
// locked, \u2026) is shown right there and the dialog stays open.
async function nameDialog(opName, args, o) {
  let result = null;
  const done = await UI.dialog({
    title: o.title, message: o.message, confirmText: o.confirmText,
    text: [{ id: 'name', label: 'Name', value: o.value || '', maxLength: 40 }],
    onConfirm: async (v) => {
      if (!v.name.trim()) return 'Enter a name.';
      const res = await op(opName, Object.assign({}, args, { name: v.name.trim() }));
      if (res.locked) return null;
      if (!res.ok) return res.error;
      result = res;
      return null;
    }
  });
  if (!done || !result) return null;
  state = await UI.getState();
  return { name: done.name.trim(), result };
}

async function saveNewSetup() {
  if (!(await confirmSavedOnly('Save the saved settings'))) return;
  const r = await nameDialog('saveProfile', {}, { title: 'Save as a new setup', confirmText: 'Save setup',
    message: 'Give this setup a name, for example the name of the person who uses it. It stores everything you have saved: presets, groups, budgets, timeline, reset time, lock, text size and time format.' });
  if (!r) return;
  setNotice('Saved the setup \u201c' + r.name + '\u201d.');
  renderAll(true);
}

async function updateSetup(id) {
  const p = profilesOf().items[id];
  if (!(await confirmSavedOnly('Continue'))) return;
  if (!(await UI.confirmDialog('Replace the stored setup \u201c' + p.name + '\u201d with your current saved settings?', { title: 'Update setup', confirmText: 'Update setup' }))) return;
  const res = await op('saveProfile', { id });
  if (!res.ok) { if (!res.locked) showError(res.error); return; }
  state = await UI.getState();
  showError('');
  setNotice('Updated the setup \u201c' + p.name + '\u201d.');
  renderAll(true);
}

// After the live configuration was replaced by a setup / the defaults: reload the draft from it.
async function afterReplace(noticeText) {
  state = await UI.getState();
  loadDraft(); saveError = null; selId = null; remSel = null; addMenu = null; openEditors.clear();
  setNotice(noticeText);
  tab = 'overview';
  renderAll(true);
}

async function useSetup(id, why) {
  const P = profilesOf(), p = P.items[id];
  const safe = !!P.activeKey && E.configKey(state) === P.activeKey;
  const ok = await UI.confirmDialog([
    why || ('Switch to \u201c' + p.name + '\u201d?'),
    h('ul', {},
      h('li', {}, 'Your groups, presets, budgets, timeline, daily reset time, restriction lock, text size and time format are replaced by the ones in this setup (' + profileSummary(p.config) + ').'),
      safe ? null : h('li', {}, 'Your current settings are not stored in a setup, so they are lost. Use \u201cSave as new setup\u201d first if you want to keep them.'),
      isDirty() ? h('li', {}, 'Your unsaved changes on every page are discarded.') : null),
    'Kept: your YouTube usage history and today\'s time, all saved setups and your password protection.'].filter(Boolean),
  { title: 'Use this setup?', confirmText: 'Use \u201c' + p.name + '\u201d', danger: !safe });
  if (!ok) return;
  const res = await op('applyProfile', { id });
  if (!res.ok) { if (!res.locked) showError('The setup was not applied: ' + res.error); return; }
  showError('');
  await afterReplace('Now using the setup \u201c' + p.name + '\u201d.');
}

function restoreMyDefault(id) {
  return useSetup(id, 'Go back to your own default, the setup \u201c' + profilesOf().items[id].name + '\u201d?');
}

async function copySetup(id) {
  const p = profilesOf().items[id];
  const r = await nameDialog('duplicateProfile', { id }, { title: 'Make a copy', confirmText: 'Make copy', value: 'Copy of ' + p.name,
    message: 'The copy starts exactly like \u201c' + p.name + '\u201d. Use it, change it and save it as you like: the original stays as it is. The copy counts its daily YouTube time separately.' });
  if (!r) return;
  setNotice('Made the setup \u201c' + r.name + '\u201d. Press \u201cUse\u201d on it to switch to it, then edit it on the other pages.');
  renderAll(true);
}

async function renameSetup(id) {
  const p = profilesOf().items[id];
  const r = await nameDialog('renameProfile', { id }, { title: 'Rename setup', confirmText: 'Rename', value: p.name });
  if (!r) return;
  renderAll(true);
}

async function setMyDefault(id) {
  const res = await op('setDefaultProfile', { id });
  if (!res.ok) { if (!res.locked) showError(res.error); return; }
  showError('');
  state = await UI.getState();
  renderAll(true);
}

async function deleteSetup(id) {
  const p = profilesOf().items[id];
  if (!(await UI.confirmDialog('Delete the saved setup \u201c' + p.name + '\u201d? Your current settings are not changed. This can\'t be undone.', { title: 'Delete setup', confirmText: 'Delete', danger: true }))) return;
  const res = await op('deleteProfile', { id });
  if (!res.ok) { if (!res.locked) showError(res.error); return; }
  showError('');
  state = await UI.getState();
  renderAll(true);
}

// Writes a ready-to-use defaults.js for the source folder (see README: "Publish your own defaults").
async function exportAsDefaults(id) {
  if (!id && !(await confirmSavedOnly('Export saved settings'))) return;
  const P = profilesOf();
  const cfg = id ? P.items[id].config : configOf(state);
  let version = null;
  try { version = UI.api.runtime.getManifest().version; } catch (e) { /* no version in the file */ }
  downloadText('defaults.js', Backup.defaultsFileText(cfg, { setupName: id ? P.items[id].name : 'current settings', appVersion: version }), 'text/javascript');
  setNotice('Downloaded defaults.js. Put it in the source folder (replace the old defaults.js) and run \u201cnode build.js\u201d to build an extension that starts with these defaults.');
  renderAll(true);
}

function renderProfiles(el) {
  const P = profilesOf();
  const active = P.activeId && P.items[P.activeId];
  const modified = !!active && E.configKey(state) !== P.activeKey;

  el.append(settingsCard('Your current settings',
    'A setup stores what is saved right now: presets, groups, daily budgets, timeline, daily reset time, restriction lock, text size and time format. Not stored: usage history, password protection and which group or preset is active at the moment.',
    h('p', { class: 'hint' }, active
      ? 'You are using \u201c' + active.name + '\u201d' + (modified ? ', with changes made since. The changes are not stored in the setup yet.' : '.')
      : (P.order.length ? 'These settings are not stored in any setup yet.' : 'Nothing is stored yet. Save your settings as a setup to be able to switch, copy or restore them later.')),
    h('div', { class: 'actions' },
      h('button', { class: 'primary', onclick: saveNewSetup }, 'Save as new setup\u2026'),
      active ? h('button', { onclick: () => updateSetup(active.id) }, 'Update \u201c' + active.name + '\u201d') : null),
    P.order.length >= E.MAX_PROFILES ? h('p', { class: 'hint' }, 'You have reached the limit of ' + E.MAX_PROFILES + ' setups.') : null));

  const list = h('div', { class: 'setup-list' }, P.order.map((id) => {
    const p = P.items[id];
    const cur = id === P.activeId;
    const when = p.updatedAt ? new Date(p.updatedAt).toLocaleDateString() : '';
    return h('div', { class: 'setup' + (cur ? ' current' : '') },
      h('div', { class: 'name' }, p.name,
        cur ? h('span', { class: 'chip info' }, modified ? 'in use (modified)' : 'in use') : null,
        id === P.defaultId ? h('span', { class: 'chip info' }, 'my default') : null),
      h('div', { class: 'meta' }, profileSummary(p.config) + (when ? ' \u00b7 saved ' + when : '')),
      h('div', { class: 'actions' },
        h('button', { class: cur && !modified ? '' : 'primary', onclick: () => useSetup(id) }, cur && modified ? 'Revert to this' : 'Use'),
        h('button', { onclick: () => copySetup(id), title: 'Start a new setup from this one, for example for another person' }, 'Make a copy\u2026'),
        h('button', { onclick: () => renameSetup(id) }, 'Rename\u2026'),
        h('button', { onclick: () => setMyDefault(id === P.defaultId ? null : id) }, id === P.defaultId ? 'Remove as my default' : 'Set as my default'),
        h('button', { onclick: () => exportAsDefaults(id), title: 'Download a defaults.js built from this setup, to ship it as the add-on\'s defaults' }, 'Export as add-on defaults'),
        h('span', { class: 'spacer' }),
        h('button', { class: 'danger', onclick: () => deleteSetup(id) }, 'Delete\u2026')));
  }));
  el.append(settingsCard('Saved setups',
    'Use switches the whole configuration to that setup. Make a copy starts a new setup from an existing one (for example for a brother or sister) with its own daily time counters. My default is what Settings \u2192 Restore my default goes back to.',
    P.order.length ? list : h('p', { class: 'hint' }, 'No setups yet. Press \u201cSave as new setup\u201d above. Several people can share this browser: give each person a setup, then switch from here or from the toolbar popup.')));

  el.append(settingsCard('Publish your own defaults',
    'The add-on\'s defaults live in one file, defaults.js, in the source folder. Exporting writes your current settings in exactly that format.',
    h('p', { class: 'hint' }, 'Turn your saved settings into the defaults every new install starts with, and share the result with others. See README.md in the source folder.'),
    h('div', { class: 'actions' }, h('button', { onclick: () => exportAsDefaults(null) }, 'Export current settings as add-on defaults (defaults.js)'))));
}

// ------------------------------------------------------------------ export / import
// Export writes the SAVED configuration to a JSON file. Import reads such a file into the DRAFT
// (nothing is stored yet): the user reviews the result on the normal pages and presses Save, or
// Discard to undo it. So the restriction lock, the password and all validation of `saveConfig`
// apply to imported data exactly as to anything typed in by hand. The file format, its
// validation and the merge rules live in backup.js.

let backupMsg = null; // { ok, text }: result of the last export/import, shown on the page

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('The file could not be read.'));
    r.readAsText(file);
  });
}

async function exportBackup() {
  backupMsg = null;
  if (isDirty() && !(await UI.confirmDialog(
    ['You have unsaved changes. The export contains only what is saved, so those changes will not be in the file.', 'Export anyway?'],
    { title: 'Unsaved changes', confirmText: 'Export saved settings' }))) return;
  let version = null;
  try { version = UI.api.runtime.getManifest().version; } catch (e) { /* not available: the file just has no version */ }
  const backup = Backup.createBackup(configOf(state), { appVersion: version });
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2) + '\n'], { type: 'application/json' }));
  const name = Backup.backupFileName(Date.now());
  const a = h('a', { href: url, download: name, class: 'hidden' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  backupMsg = { ok: true, text: 'Exported ' + backup.presets.length + ' presets, ' + backup.groups.length + ' groups, ' + backup.schedules.length + ' schedules and ' + backup.reminders.length + ' reminders to "' + name + '" (see your browser\'s downloads).' };
  renderAll(true);
}

async function importBackupFile(file) {
  backupMsg = null;
  let parsed;
  try {
    if (file.size > 2 * 1024 * 1024) throw new Error('That file is far too large to be a TubeDiscipline backup.');
    parsed = Backup.parseBackup(await readFileText(file));
  } catch (e) {
    backupMsg = { ok: false, text: 'Nothing was imported. ' + e.message };
    renderAll(true);
    return;
  }
  const choose = { library: parsed.has.library, schedules: parsed.has.schedules, reminders: parsed.has.reminders, general: parsed.has.general };
  const boxes = {};
  const notesEl = h('ul', { class: 'imp-notes' });
  const refreshNotes = () => {
    notesEl.replaceChildren();
    let res = null;
    try { res = Backup.applyImport(draft, parsed, choose); } catch (e) { /* nothing selected */ }
    (res ? res.notes : []).forEach((n) => notesEl.append(h('li', {}, n)));
    notesEl.classList.toggle('hidden', !notesEl.children.length);
  };
  const row = (key, label, detail, available) => {
    const cb = h('input', { type: 'checkbox', checked: available, disabled: !available, onchange: () => { choose[key] = cb.checked; refreshNotes(); } });
    boxes[key] = cb;
    return h('label', { class: 'imp-row' + (available ? '' : ' off') }, cb, h('span', {}, h('b', {}, label), h('span', { class: 'muted' }, ' \u2013 ' + detail)));
  };
  const countText = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const when = parsed.meta.exportedAt ? new Date(parsed.meta.exportedAt).toLocaleString() : null;
  refreshNotes();
  const ok = await UI.dialog({
    title: 'Import backup',
    message: [
      h('p', {}, '\u201c' + file.name + '\u201d' + (when ? ' \u00b7 made ' + when : '') + (parsed.meta.appVersion ? ' \u00b7 TubeDiscipline ' + parsed.meta.appVersion : '')),
      h('p', {}, 'Choose what to load. Each selected part replaces what you have now:'),
      h('div', { class: 'imp-list' },
        row('library', 'Presets and groups', parsed.has.library ? countText(parsed.presets.length, 'preset', 'presets') + ', ' + countText(parsed.groups.length, 'group', 'groups') + ', with daily budgets' : 'not in this file', parsed.has.library),
        row('schedules', 'Schedules (timeline)', parsed.has.schedules ? countText(parsed.schedules.length, 'schedule', 'schedules') : 'none in this file', parsed.has.schedules),
        row('reminders', 'Reminders', parsed.has.reminders ? countText(parsed.reminders.length, 'reminder', 'reminders') : 'none in this file', parsed.has.reminders),
        row('general', 'General settings', parsed.has.general ? 'daily reset time, restriction lock, text size, time format' : 'not in this file', parsed.has.general)),
      notesEl,
      parsed.warnings.length ? h('ul', { class: 'imp-warn' }, parsed.warnings.map((w) => h('li', {}, w))) : null,
      h('p', { class: 'muted' }, 'Nothing is saved yet. The result appears as unsaved changes: look it over, then press \u201cSave changes\u201d (or \u201cDiscard changes\u201d to undo).')
    ].filter(Boolean),
    confirmText: 'Load into Control Panel',
    onConfirm: () => (Object.values(choose).some(Boolean) ? null : 'Select at least one part to import.')
  });
  if (!ok) return;
  let res;
  try { res = Backup.applyImport(draft, parsed, choose); }
  catch (e) { backupMsg = { ok: false, text: 'Nothing was imported. ' + e.message }; renderAll(true); return; }
  draft = res.draft;
  selId = null; remSel = null; addMenu = null; openEditors.clear();
  UI.applyTextSize(draft.textSize); UI.setTimeFormat(draft.timeFormat);
  changed();
  const parts = [];
  if (res.summary.presets) parts.push(countText(res.summary.presets, 'preset', 'presets'));
  if (res.summary.groups) parts.push(countText(res.summary.groups, 'group', 'groups'));
  if (choose.schedules && parsed.has.schedules) parts.push(countText(res.summary.schedules, 'schedule', 'schedules'));
  if (res.summary.reminders) parts.push(countText(res.summary.reminders, 'reminder', 'reminders'));
  if (res.summary.general) parts.push('general settings');
  backupMsg = isDirty()
    ? { ok: true, text: 'Loaded ' + parts.join(', ') + ' from the backup. It is not saved yet: look through the pages marked with \u25cf, then press \u201cSave changes\u201d at the top. \u201cDiscard changes\u201d undoes the import.' }
    : { ok: true, text: 'The backup is the same as your current settings, so nothing changed.' };
  renderAll(true);
}

function renderBackup(el) {
  const fileInput = h('input', { type: 'file', accept: '.json,application/json', class: 'hidden', 'aria-label': 'Backup file',
    onchange: () => { const f = fileInput.files && fileInput.files[0]; fileInput.value = ''; if (f) importBackupFile(f); } });
  el.append(settingsCard('Export',
    'The file is plain JSON. It holds all presets (with their advanced options), groups with their daily budgets, timeline schedules, reminders, the daily reset time, restriction lock, text size and time format. ' +
    'It does not hold your usage history or your password.',
    h('p', { class: 'hint' }, 'Save everything you have set up to one file, for a backup or to use on another computer.'),
    h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: exportBackup }, 'Export to file'))));
  el.append(settingsCard('Import',
    'Pick a file made by Export. You choose what to load (presets and groups, schedules, reminders, general settings); each part replaces the current one. ' +
    'Nothing is saved until you press \u201cSave changes\u201d, and the restriction lock and password protection apply as usual. Schedules are attached to groups by id, then by group name.',
    h('p', { class: 'hint' }, 'Load a backup file. You see what is in it first, and nothing is saved until you confirm with \u201cSave changes\u201d.'),
    h('div', { class: 'actions' }, h('button', { onclick: () => fileInput.click() }, 'Import from file\u2026'), fileInput)));
  if (backupMsg) el.append(h('div', { class: backupMsg.ok ? 'save-msg ok backup-msg' : 'error backup-msg', role: backupMsg.ok ? 'status' : 'alert' }, backupMsg.text));
}

// ------------------------------------------------------------------ security

let protectSwitchingChoice = true; // option chosen before turning protection on

async function refreshAuth() {
  const info = await UI.auth('status');
  if (info.ok) authInfo = info;
  return info;
}

async function lockNow() {
  await UI.auth('lock');
  await refreshAuth();
  setLocked(true);
}

function setLocked(v) {
  if (locked === v) return;
  locked = v;
  const d = document.querySelector('.dlg-overlay'); // an open dialog must not survive locking
  if (v && d) d.remove();
  renderAll(true);
}

function renderSecurity(el) {
  const a = authInfo || { enabled: !!(state.security && state.security.enabled), protectSwitching: true };
  const limitsTip = 'The password stops changes made through this Control Panel and the toolbar popup. It is not a defence against someone who can ' +
    'remove the extension, open the browser profile or use developer tools. The password itself is never stored: only a salted ' +
    'PBKDF2-SHA-256 hash of it is kept. If you forget it, removing and reinstalling the extension resets everything.';
  const applied = h('div', { class: 'hint' }, 'Changes on this page take effect immediately; they are not part of Save.');
  const switchTip = 'When on, the Control Panel (presets, groups, timeline, budgets, settings) opens only after entering the password. The toolbar popup keeps showing the current group, preset and remaining time.';

  if (!a.enabled) {
    const sw = h('input', { type: 'checkbox', checked: protectSwitchingChoice, onchange: (e) => { protectSwitchingChoice = e.target.checked; } });
    el.append(settingsCard('Password protection is off', switchTip,
      h('div', { class: 'opt set-row' }, h('label', {}, sw, 'Also require the password to switch groups and presets in the toolbar popup')),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: enableProtection }, 'Turn on password protection…'))),
    settingsCard('What it protects', limitsTip, applied));
    return;
  }
  el.append(settingsCard('Password protection is on',
    'This page is unlocked' + (a.expiresAt ? ' (relocks after 15 idle minutes, when this page is closed or the browser restarts)' : '') + '.',
    h('div', { class: 'opt set-row' }, h('label', {}, h('input', { type: 'checkbox', checked: a.protectSwitching, onchange: async (e) => {
      const res = await UI.auth('setOptions', { protectSwitching: e.target.checked });
      if (!res.ok) { e.target.checked = !e.target.checked; if (!res.locked) showError(res.error); return; }
      authInfo = res; showError('');
    } }), 'Also require the password to switch groups and presets in the toolbar popup')),
    h('div', { class: 'actions' },
      h('button', { onclick: lockNow }, 'Lock now'),
      h('button', { onclick: changePassword }, 'Change password…'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'danger', onclick: disableProtection }, 'Turn off…'))),
  settingsCard('What it protects', limitsTip, applied));
}

const minLen = () => (authInfo && authInfo.minLength) || 4;

async function enableProtection() {
  const done = await UI.dialog({
    title: 'Turn on password protection',
    message: 'Choose a password with at least ' + minLen() + ' characters. You will need it to open the Control Panel.',
    password: [{ id: 'pw', label: 'New password', autocomplete: 'new-password' }, { id: 'pw2', label: 'Repeat the password', autocomplete: 'new-password' }],
    confirmText: 'Turn on',
    onConfirm: async (v) => {
      if (v.pw !== v.pw2) return 'The two passwords are not the same.';
      const res = await UI.auth('enable', { password: v.pw, protectSwitching: protectSwitchingChoice });
      if (!res.ok) return res.error;
      authInfo = res;
      return null;
    }
  });
  if (done) { setNotice('Password protection is on.'); renderAll(true); }
}

async function changePassword() {
  const done = await UI.dialog({
    title: 'Change password',
    password: [{ id: 'cur', label: 'Current password', autocomplete: 'current-password' },
      { id: 'pw', label: 'New password', autocomplete: 'new-password' }, { id: 'pw2', label: 'Repeat the new password', autocomplete: 'new-password' }],
    confirmText: 'Change password',
    onConfirm: async (v) => {
      if (v.pw !== v.pw2) return 'The two new passwords are not the same.';
      const res = await UI.auth('change', { currentPassword: v.cur, newPassword: v.pw });
      if (res.locked) return null; // the lock screen takes over
      if (!res.ok) return res.error;
      authInfo = res;
      return null;
    }
  });
  if (done && !locked) { setNotice('Password changed. Other unlocked pages were locked.'); renderAll(true); }
}

async function disableProtection() {
  const done = await UI.dialog({
    title: 'Turn off password protection?',
    message: 'Anyone using this browser will be able to change the extension\'s settings again. Enter the current password to confirm.',
    password: [{ id: 'cur', label: 'Current password', autocomplete: 'current-password' }],
    confirmText: 'Turn off', danger: true,
    onConfirm: async (v) => {
      const res = await UI.auth('disable', { password: v.cur });
      if (res.locked) return null;
      if (!res.ok) return res.error;
      authInfo = res;
      return null;
    }
  });
  if (done && !locked) { setNotice('Password protection is off.'); renderAll(true); }
}

function renderLockScreen() {
  const pw = h('input', { type: 'password', placeholder: 'Password', 'aria-label': 'Password', autocomplete: 'current-password', maxLength: 256 });
  const err = h('div', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'primary' }, 'Unlock');
  const unlock = async () => {
    if (!pw.value) { err.textContent = 'Enter your password.'; return; }
    btn.disabled = true; err.textContent = '';
    const res = await UI.auth('unlock', { password: pw.value });
    pw.value = '';
    btn.disabled = false;
    if (!res.ok) { err.textContent = res.error; pw.focus(); return; }
    authInfo = res;
    try { state = await UI.getState(); } catch (e) { /* keep the last state */ }
    if (!isDirty()) loadDraft(); else UI.applyTextSize(draft.textSize);
    setLocked(false);
  };
  btn.addEventListener('click', unlock);
  pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
  contentEl.replaceChildren(h('div', { class: 'lockscreen' },
    h('h2', {}, '\u{1F512} Control Panel locked'),
    h('div', { class: 'hint' }, 'Settings are password-protected. Enter the password to view or change presets, groups, the timeline and other settings. ' +
      'The toolbar popup still shows what is active and how much time is left.'),
    h('div', { class: 'row' }, pw, btn), err));
  pw.focus();
}

// ------------------------------------------------------------------ main

function renderTabs() {
  const pages = dirtyPages();
  tabsEl.replaceChildren(...TABS.map(([id, label]) =>
    h('button', { class: (id === tab ? 'on ' : '') + (pages.includes(id) ? 'dirty' : ''), 'data-id': id,
      title: pages.includes(id) ? 'This page has unsaved changes' : '',
      onclick: () => { tab = id; addMenu = null; notice = null; backupMsg = null; showError(''); renderAll(true); } },
      label, h('span', { class: 'mark', 'aria-label': 'unsaved changes' }, '●'))));
}

// Parts of the live state that change what the pages show without being edits of the draft.
function liveKey() {
  return JSON.stringify([configOf(state), state.activeGroupId, state.userGroupId,
    state.groupOrder.map((id) => state.groups[id].activePresetId), state.profiles]);
}

// force=false (heartbeat refresh): only the Overview numbers are redrawn, unless the stored
// configuration or the active group/preset really changed. The draft is never touched here.
function renderAll(force) {
  if (!state) return;
  const status = E.computeStatus(state, Date.now());
  const key = liveKey();
  if (locked) {
    if (!force) return; // never rebuild the lock screen while the user is typing
    lastLiveKey = null;
    document.getElementById('main').classList.remove('wide');
    tabsEl.replaceChildren();
    tabsEl.classList.add('hidden');
    showError('');
    renderLockScreen();
    updateBar();
    return;
  }
  tabsEl.classList.remove('hidden');
  if (!force && tab === 'timeline') drawReminderFeed(); // in place: never disturbs an open editor
  if (!force && tab !== 'overview' && key === lastLiveKey) return;
  if (!force && tab === 'overview' && document.querySelector('.dlg-overlay')) return; // don't rebuild under an open dialog
  lastLiveKey = key;
  const scrollY = window.scrollY;
  document.getElementById('main').classList.toggle('wide', tab === 'timeline');
  renderTabs();
  contentEl.replaceChildren(...pageHeader(tab));
  if (notice) contentEl.append(h('div', { class: 'save-msg ok notice', role: 'status', style: 'text-align:left;white-space:normal;margin:0 0 12px' }, notice));
  ({ overview: renderOverview, presets: renderPresets, groups: renderGroups, timeline: renderTimeline, settings: renderSettings, profiles: renderProfiles, backup: renderBackup, security: renderSecurity })[tab](contentEl, status);
  updateBar();
  window.scrollTo(0, scrollY); // a rebuild must not jump the page
}

UI.onStateChange((next) => {
  const wasEnabled = !!(state && state.security && state.security.enabled);
  state = next;
  if (!draft) loadDraft();
  else if (!isDirty() && !saving) loadDraft(); // nothing pending: follow changes made elsewhere
  const enabled = !!(state.security && state.security.enabled);
  if (enabled !== wasEnabled) {
    // protection was switched on or off (possibly in another tab): re-check this page's access
    refreshAuth().then((info) => { if (info.ok) setLocked(info.enabled && !info.unlocked); renderAll(true); });
    return;
  }
  renderAll(false);
});
// Any request refused as "locked" (idle timeout, password changed elsewhere...) shows the lock screen.
UI.onLocked(() => { refreshAuth().finally(() => setLocked(true)); });
setInterval(() => renderAll(false), 5000);
// Notice an expired unlock even while the page is only being looked at.
setInterval(async () => {
  if (locked || !authInfo || !authInfo.enabled) return;
  const info = await refreshAuth();
  if (info.ok && info.enabled && !info.unlocked) setLocked(true);
}, 30000);
// Activity keeps the unlock alive (at most one refresh per minute).
let lastTouch = 0;
['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => {
  if (locked || !authInfo || !authInfo.enabled || Date.now() - lastTouch < 60000) return;
  lastTouch = Date.now();
  UI.auth('status', { touch: true }).then((info) => { if (info.ok) authInfo = info; });
}, { capture: true, passive: true }));

(async () => {
  state = await UI.getState();
  loadDraft();
  const info = await refreshAuth();
  locked = !!(info.ok ? info.enabled && !info.unlocked : state.security && state.security.enabled);
  renderAll(true);
})();
