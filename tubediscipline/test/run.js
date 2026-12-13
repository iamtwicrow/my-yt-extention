// node --test test/      (or: npm test)
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const E = require(path.join(ROOT, 'engine.js'));
const B = require(path.join(ROOT, 'backup.js'));
const D = require(path.join(ROOT, 'defaults.js'));
const { build, readZip } = require(path.join(ROOT, 'build.js'));

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const fresh = () => E.createDefaultState(NOW);
const run = (st, op, args) => E.applyOp(st, op, args || {}, NOW);

test('shipped defaults.js is valid', () => {
  assert.deepEqual(E.validateDefaults(D), []);
  const c = E.defaultConfig();
  assert.equal(c.presetOrder.length, D.presets.length);
  assert.equal(c.groupOrder.length, D.groups.length);
  c.presetOrder.forEach((id) => assert.ok(Object.values(c.presets[id].settings).some(Boolean), id + ' has no option on'));
});

test('validateDefaults reports mistakes in plain words', () => {
  const bad = structuredClone(D);
  bad.presets[0].on.push('hideEverything');
  bad.presets[1].name = bad.presets[0].name;
  bad.groups[0].presets = ['nope'];
  bad.groups[1].budgetMinutes = 30;
  bad.settings.resetTime = '25:99';
  bad.startGroup = 'zzz';
  const errs = E.validateDefaults(bad).join('\n');
  for (const part of ['hideEverything', 'used twice', 'preset id "nope"', 'needs a destinationGroup', 'resetTime', 'startGroup']) assert.match(errs, new RegExp(part));
});

test('a fresh install starts from defaults.js', () => {
  const st = fresh();
  assert.deepEqual(st.groupOrder, D.groups.map((g) => g.id));
  assert.equal(st.userGroupId, D.startGroup);
  assert.deepEqual(st.profiles, { order: [], items: {}, defaultId: null, activeId: null, activeKey: null });
});

test('old states are upgraded with an empty setups list', () => {
  const st = fresh(); delete st.profiles;
  assert.equal(E.upgradeState(st), true);
  assert.deepEqual(st.profiles.order, []);
});

test('save, rename, copy, delete setups', () => {
  const st = fresh();
  const dad = run(st, 'saveProfile', { name: 'Dad' });
  assert.equal(st.profiles.activeId, dad);
  assert.throws(() => run(st, 'saveProfile', { name: ' dad ' }), /already exists/);
  assert.throws(() => run(st, 'saveProfile', { name: '   ' }), /cannot be empty/);
  run(st, 'renameProfile', { id: dad, name: 'Father' });
  const copy = run(st, 'duplicateProfile', { id: dad });
  assert.equal(st.profiles.items[copy].name, 'Copy of Father');
  const a = st.profiles.items[dad].config, b = st.profiles.items[copy].config;
  assert.notDeepEqual(a.groupOrder, b.groupOrder, 'a copy gets new group ids (separate daily time)');
  assert.equal(b.groupOrder.length, a.groupOrder.length);
  b.groupOrder.forEach((g) => b.groups[g].presetIds.forEach((p) => assert.ok(b.presets[p], 'copy keeps its preset links')));
  run(st, 'setDefaultProfile', { id: dad });
  run(st, 'deleteProfile', { id: dad });
  assert.equal(st.profiles.defaultId, null);
  assert.equal(st.profiles.activeId, null);
  assert.equal(st.profiles.order.length, 1);
});

test('the number of setups is limited', () => {
  const st = fresh();
  for (let i = 0; i < E.MAX_PROFILES; i++) run(st, 'saveProfile', { name: 'S' + i });
  assert.throws(() => run(st, 'saveProfile', { name: 'one too many' }), /at most/);
});

test('using a setup replaces the configuration; the copy can be customized separately', () => {
  const st = fresh();
  const mine = run(st, 'saveProfile', { name: 'Mine' });
  const bro = run(st, 'duplicateProfile', { id: mine, name: 'Brother' });
  run(st, 'applyProfile', { id: bro });
  assert.equal(st.profiles.activeId, bro);
  assert.equal(E.configKey(st), st.profiles.activeKey);
  // customize the brother's setup: rename a group and store it
  const cfg = E.configOf(st); const gid = cfg.groupOrder[0]; cfg.groups[gid].name = 'Brother casual';
  run(st, 'saveConfig', { config: cfg });
  assert.notEqual(E.configKey(st), st.profiles.activeKey, 'edits make the setup show as modified');
  run(st, 'saveProfile', { id: bro });
  assert.equal(E.configKey(st), st.profiles.activeKey);
  run(st, 'applyProfile', { id: mine });
  assert.deepEqual(st.groupOrder.map((g) => st.groups[g].name), D.groups.map((g) => g.name), 'my setup is untouched');
  assert.ok(st.groups[st.userGroupId], 'the chosen group still exists');
});

test('restore my default / restore add-on defaults', () => {
  const st = fresh();
  const mine = run(st, 'saveProfile', { name: 'Mine' });
  run(st, 'setDefaultProfile', { id: mine });
  const cfg = E.configOf(st); cfg.groups[cfg.groupOrder[0]].name = 'Changed'; cfg.textSize = 'large';
  run(st, 'saveConfig', { config: cfg });
  run(st, 'applyProfile', { id: st.profiles.defaultId });
  assert.equal(st.groups[st.groupOrder[0]].name, D.groups[0].name);
  assert.equal(st.ui.textSize, 'default');
  run(st, 'restoreDefaults');
  assert.deepEqual(st.groupOrder, D.groups.map((g) => g.id));
  assert.equal(st.profiles.defaultId, mine, 'saved setups survive Restore defaults');
  assert.equal(st.profiles.activeId, null);
});

test('usage history survives switching setups', () => {
  const st = fresh();
  st.usage.perGroup[D.groups[0].id] = 12345;
  const s = run(st, 'saveProfile', { name: 'A' });
  run(st, 'applyProfile', { id: s });
  assert.equal(st.usage.perGroup[D.groups[0].id], 12345);
});

test('applying a setup respects the restriction lock', () => {
  const st = fresh();
  const open = run(st, 'saveProfile', { name: 'Open' });
  // a daily schedule that blocks the first group around the clock
  const g0 = st.groupOrder[0];
  run(st, 'saveSchedule', { schedule: { name: 'Always', effect: 'block', days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', groupIds: [g0] } });
  assert.throws(() => run(st, 'applyProfile', { id: open }), /restricted|Changes that would unlock/);
});

test('storing and renaming setups is allowed while a group is restricted', () => {
  const st = fresh();
  const g0 = st.groupOrder[0];
  run(st, 'saveSchedule', { schedule: { name: 'Always', effect: 'block', days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', groupIds: [g0] } });
  const id = run(st, 'saveProfile', { name: 'While blocked' });
  run(st, 'renameProfile', { id, name: 'Still fine' });
});

test('exported defaults.js round-trips', () => {
  const st = fresh();
  const cfg = E.configOf(st);
  cfg.groups[cfg.groupOrder[0]].budgetMs = 45 * 60000; cfg.groups[cfg.groupOrder[0]].destinationGroupId = cfg.groupOrder[1];
  cfg.presets[cfg.presetOrder[0]].name = 'It\'s "mine"';
  cfg.schedules = [{ id: 's_x', name: 'Night', enabled: true, effect: 'block', days: [1, 2], start: '22:00', end: '06:00', groupIds: [cfg.groupOrder[0]] }];
  const text = B.defaultsFileText(cfg, { setupName: 'Test\nname', now: NOW });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-')), 'defaults.js');
  fs.writeFileSync(file, text);
  const d = require(file);
  assert.deepEqual(E.validateDefaults(d), []);
  assert.equal(d.groups[0].budgetMinutes, 45);
  assert.equal(d.presets[0].name, 'It\'s "mine"');
  assert.equal(d.schedules[0].groups[0], cfg.groupOrder[0]);
  const back = d.presets.map((p) => p.on.slice().sort().join());
  const orig = cfg.presetOrder.map((id) => E.TOGGLES.filter((k) => cfg.presets[id].settings[k]).sort().join());
  assert.deepEqual(back, orig);
});

test('backup export/import still works with the default configuration', () => {
  const cfg = E.configOf(fresh());
  const parsed = B.parseBackup(JSON.stringify(B.createBackup(cfg, { now: NOW })));
  const res = B.applyImport(cfg, parsed, { library: true, schedules: true, general: true });
  assert.equal(res.draft.groupOrder.length, cfg.groupOrder.length);
});

test('build writes a verified, loadable package', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'td-out-'));
  const r = build({ outDir: out });
  const entries = readZip(fs.readFileSync(r.outFile));
  const names = entries.map((e) => e.name);
  assert.equal(names[0], 'manifest.json');
  for (const f of ['defaults.js', 'engine.js', 'options.html', 'popup.html', 'background.js', 'reminder_toast.js', 'icons/unhook_48.png']) assert.ok(names.includes(f), f + ' missing');
  for (const f of ['build.js', 'package.json', 'README.md', 'test/run.js']) assert.ok(!names.includes(f), f + ' must not be packed');
  assert.ok(!names.some((n) => n.endsWith('.xpi') || n.endsWith('.zip')));
  const m = JSON.parse(entries[0].data.toString());
  assert.equal(path.basename(r.outFile), 'tubediscipline-' + m.version + '.xpi');
});

// ---------------------------------------------------------------- reminders (2.4)
// Local wall-clock times (the engine works in the user's time zone).
const at = (y, mo, d, hh, mi) => new Date(y, mo - 1, d, hh, mi || 0).getTime();
const MIN = 60000;

test('cleanReminder checks and normalises both kinds', () => {
  const t = E.cleanReminder({ kind: 'time', message: '  Homework  ', time: '7:05', date: null, days: [5, 1, 1, 9] });
  assert.deepEqual(t, { id: t.id, name: 'Reminder', enabled: true, kind: 'time', message: 'Homework', time: '07:05', date: null, days: [1, 5] });
  const once = E.cleanReminder({ kind: 'time', message: 'x', time: '10:00', date: '2026-12-31', days: [1] });
  assert.deepEqual(once.days, []);
  const iv = E.cleanReminder({ kind: 'interval', message: 'Stretch', everyMinutes: 25, days: [1], start: '09:00', end: '17:00', extra: 1 });
  assert.equal(iv.name, 'Every 25 min');
  assert.equal(iv.onlyWhileWatching, false);
  assert.ok(!('extra' in iv));
  assert.throws(() => E.cleanReminder({ kind: 'time', message: '', time: '10:00', days: [1] }), /message/);
  assert.throws(() => E.cleanReminder({ kind: 'time', message: 'x', time: '10:00', days: [] }), /date or at least one day/);
  assert.throws(() => E.cleanReminder({ kind: 'time', message: 'x', time: '10:00', date: '2026-02-30' }), /valid date/);
  assert.throws(() => E.cleanReminder({ kind: 'interval', message: 'x', everyMinutes: 0, days: [1], start: '00:00', end: '00:00' }), /interval/);
  assert.throws(() => E.cleanReminder({ kind: 'interval', message: 'x', everyMinutes: 2.5, days: [1], start: '00:00', end: '00:00' }), /whole number/);
  assert.throws(() => E.cleanReminder({ kind: 'nope', message: 'x' }), /type/);
});

test('time reminders: next occurrence, once and on days', () => {
  const daily = E.cleanReminder({ kind: 'time', message: 'x', time: '14:30', days: [0, 1, 2, 3, 4, 5, 6] });
  assert.equal(E.reminderNextAfter(daily, at(2026, 12, 11, 9)), at(2026, 12, 11, 14, 30));
  assert.equal(E.reminderNextAfter(daily, at(2026, 12, 11, 14, 30)), at(2026, 12, 12, 14, 30));
  const fri = new Date(2026, 11, 11).getDay();
  const weekly = E.cleanReminder({ kind: 'time', message: 'x', time: '08:00', days: [fri] });
  assert.equal(E.reminderNextAfter(weekly, at(2026, 12, 11, 9)), at(2026, 12, 18, 8));
  const once = E.cleanReminder({ kind: 'time', message: 'x', time: '20:00', date: '2026-12-11' });
  assert.equal(E.reminderNextAfter(once, at(2026, 12, 11, 9)), at(2026, 12, 11, 20));
  assert.equal(E.reminderNextAfter(once, at(2026, 12, 11, 21)), null);
});

test('interval reminders count from the window start', () => {
  const iv = E.cleanReminder({ kind: 'interval', message: 'x', everyMinutes: 25, days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '10:00' });
  assert.equal(E.reminderNextAfter(iv, at(2026, 12, 11, 8)), at(2026, 12, 11, 9, 25));
  assert.equal(E.reminderNextAfter(iv, at(2026, 12, 11, 9, 25)), at(2026, 12, 11, 9, 50));
  assert.equal(E.reminderNextAfter(iv, at(2026, 12, 11, 9, 50)), at(2026, 12, 12, 9, 25)); // 10:15 is past the window
  assert.equal(E.reminderLastIn(iv, at(2026, 12, 11, 9), at(2026, 12, 11, 9, 55)), at(2026, 12, 11, 9, 50));
  assert.equal(E.reminderLastIn(iv, at(2026, 12, 11, 9, 50), at(2026, 12, 11, 9, 55)), null);
  const allDay = E.cleanReminder({ kind: 'interval', message: 'x', everyMinutes: 30, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00' });
  assert.equal(E.reminderNextAfter(allDay, at(2026, 12, 11, 13, 10)), at(2026, 12, 11, 13, 30));
  const night = E.cleanReminder({ kind: 'interval', message: 'x', everyMinutes: 60, days: [new Date(2026, 11, 11).getDay()], start: '23:00', end: '02:00' });
  assert.equal(E.reminderNextAfter(night, at(2026, 12, 12, 0, 30)), at(2026, 12, 12, 1)); // runs past midnight
});

test('due reminders are shown once, never for the past, and skipped when stale', () => {
  const st = fresh();
  const t0 = at(2026, 12, 11, 9);
  run(st, 'saveConfig', { config: Object.assign(E.configOf(st), { reminders: [
    { id: 'r_a', kind: 'interval', message: 'Break', everyMinutes: 25, days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
    { id: 'r_b', kind: 'time', message: 'Done for today', time: '09:30', date: '2026-12-11' },
    { id: 'r_c', kind: 'time', message: 'Old', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] }
  ] }) });
  assert.deepEqual(E.collectDueReminders(st, t0), []); // first check only records the baseline
  assert.deepEqual(E.collectDueReminders(st, t0 + 20 * MIN), []);
  const a = E.collectDueReminders(st, t0 + 25 * MIN + 300);
  assert.deepEqual(a.map((x) => x.id), ['r_a']);
  assert.deepEqual(E.collectDueReminders(st, t0 + 26 * MIN), []); // not twice
  assert.deepEqual(E.collectDueReminders(st, t0 + 30 * MIN).map((x) => x.id), ['r_b']);
  assert.equal(st.reminderFeed.length, 2);
  assert.equal(st.reminderFeed[0].id, 'r_b');
  // The browser was closed for hours: the stale repeating ones are skipped.
  assert.deepEqual(E.collectDueReminders(st, at(2026, 12, 11, 15, 5)), []);
});

test('a one-time reminder missed while the browser was closed is still shown, marked late', () => {
  const st = fresh();
  st.reminders = [E.cleanReminder({ id: 'r_once', kind: 'time', message: 'Call mum', time: '12:00', date: '2026-12-11' })];
  E.collectDueReminders(st, at(2026, 12, 11, 10));
  const due = E.collectDueReminders(st, at(2026, 12, 11, 18));
  assert.equal(due.length, 1);
  assert.equal(due[0].late, true);
});

test('"only while YouTube is in use" skips messages when nothing is being watched', () => {
  const st = fresh();
  st.reminders = [E.cleanReminder({ id: 'r_w', kind: 'interval', message: 'x', everyMinutes: 10, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', onlyWhileWatching: true })];
  const t0 = at(2026, 12, 11, 9);
  E.collectDueReminders(st, t0);
  assert.equal(E.collectDueReminders(st, t0 + 10 * MIN).length, 0);
  E.recordBeat(st, 7, true, t0 + 20 * MIN - 2000);
  assert.equal(E.collectDueReminders(st, t0 + 20 * MIN).length, 1);
});

test('disabled reminders stay silent and status shows the next one', () => {
  const st = fresh();
  const t0 = at(2026, 12, 11, 9);
  st.reminders = [E.cleanReminder({ id: 'r_x', kind: 'time', message: 'x', time: '09:05', days: [0, 1, 2, 3, 4, 5, 6] })];
  assert.equal(E.computeStatus(st, t0).nextReminder.at, at(2026, 12, 11, 9, 5));
  st.reminders[0].enabled = false;
  assert.equal(E.computeStatus(st, t0).nextReminder, null);
  E.collectDueReminders(st, t0);
  assert.equal(E.collectDueReminders(st, t0 + 6 * MIN).length, 0);
});

test('saveConfig validates reminders; setups without reminders keep the current ones', () => {
  const st = fresh();
  const cfg = E.configOf(st);
  assert.throws(() => run(st, 'saveConfig', { config: Object.assign({}, cfg, { reminders: [{ kind: 'time', message: '', time: '10:00', days: [1] }] }) }), /message/);
  run(st, 'saveConfig', { config: Object.assign({}, cfg, { reminders: [{ id: 'r_1', kind: 'time', message: 'Hi', time: '10:00', days: [1] }] }) });
  assert.equal(st.reminders.length, 1);
  const old = E.configOf(st); delete old.reminders; // a setup saved by 2.3
  run(st, 'saveConfig', { config: old });
  assert.equal(st.reminders.length, 1);
  run(st, 'restoreDefaults');
  assert.deepEqual(st.reminders, []);
});

test('a 2.3 state is upgraded and its active setup still matches', () => {
  const st = fresh();
  run(st, 'saveProfile', { name: 'Me' });
  delete st.reminders; delete st.reminderState; delete st.reminderFeed;
  const k = JSON.parse(st.profiles.activeKey); delete k.reminders; st.profiles.activeKey = JSON.stringify(k);
  assert.equal(E.upgradeState(st), true);
  assert.deepEqual(st.reminders, []);
  assert.equal(st.profiles.activeKey, E.configKey(st));
});

test('reminders travel through backups, copies and exported defaults', () => {
  const st = fresh();
  const rem = [
    { id: 'r_t', name: 'Bed', kind: 'time', message: 'Wind down,\n"now"', time: '22:30', date: null, days: [0, 6] },
    { id: 'r_i', name: 'Break', kind: 'interval', message: 'Stretch', everyMinutes: 25, days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', onlyWhileWatching: true }
  ];
  run(st, 'saveConfig', { config: Object.assign(E.configOf(st), { reminders: rem }) });
  const cfg = E.configOf(st);
  const parsed = B.parseBackup(JSON.stringify(B.createBackup(cfg, { now: NOW })));
  assert.equal(parsed.has.reminders, true);
  const res = B.applyImport(Object.assign(E.configOf(fresh())), parsed, { reminders: true });
  assert.deepEqual(res.draft.reminders, cfg.reminders);
  assert.equal(res.summary.reminders, 2);
  const old = B.parseBackup(JSON.stringify(Object.assign(B.createBackup(cfg, { now: NOW }), { reminders: undefined })));
  assert.equal(old.has.reminders, false);

  const pid = run(st, 'saveProfile', { name: 'Me' });
  const copy = run(st, 'duplicateProfile', { id: pid });
  assert.notEqual(st.profiles.items[copy].config.reminders[0].id, 'r_t');

  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'td-')), 'defaults.js');
  fs.writeFileSync(file, B.defaultsFileText(cfg, { now: NOW }));
  const d = require(file);
  assert.deepEqual(E.validateDefaults(d), []);
  assert.deepEqual(d.reminders.map(E.cleanReminder), cfg.reminders);
});

test('a reminder saved just before it is due still fires', () => {
  const st = fresh();
  const t0 = at(2026, 12, 11, 9, 0) + 30000;
  E.applyOp(st, 'saveConfig', { config: Object.assign(E.configOf(st), { reminders: [{ id: 'r_s', kind: 'time', message: 'Now', time: '09:01', days: [0, 1, 2, 3, 4, 5, 6] }] }) }, t0);
  assert.deepEqual(E.collectDueReminders(st, at(2026, 12, 11, 9, 1) + 250).map((x) => x.id), ['r_s']);
});

// ---------------------------------------------------------------- popup reminders (2.5)
test('addReminder makes a one-time reminder from the popup and refuses the past', () => {
  const st = fresh();
  const soon = new Date(NOW + 30 * 60000);
  const hm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const res = run(st, 'addReminder', { message: ' Stand up ', date: E.dateString(soon.getTime()), time: hm(soon) });
  assert.equal(st.reminders.length, 1);
  const r = st.reminders[0];
  assert.equal(r.kind, 'time'); assert.equal(r.message, 'Stand up'); assert.ok(r.date); assert.deepEqual(r.days, []);
  assert.equal(res.id, r.id);
  assert.ok(res.at > NOW && res.at <= NOW + 31 * 60000);
  assert.equal(E.computeStatus(st, NOW).nextReminder.id, r.id);
  assert.throws(() => run(st, 'addReminder', { message: 'x', date: E.dateString(NOW - 86400000), time: '10:00' }), /future/);
  assert.throws(() => run(st, 'addReminder', { message: '', date: E.dateString(soon.getTime()), time: hm(soon) }), /message/);
  assert.equal(st.reminders.length, 1);
});

test('a reminder from the popup fires once, is tidied away later, and can be deleted', () => {
  const st = fresh();
  const at = new Date(NOW + 10 * 60000);
  const hm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const { id } = run(st, 'addReminder', { message: 'Call mum', date: E.dateString(at.getTime()), time: hm(at) });
  assert.deepEqual(E.collectDueReminders(st, NOW + 5 * 60000), []);
  const due = E.collectDueReminders(st, NOW + 12 * 60000);
  assert.deepEqual(due.map((x) => x.id), [id]);
  assert.deepEqual(E.collectDueReminders(st, NOW + 13 * 60000), []);
  // adding another one much later removes the finished one
  const later = new Date(NOW + 3 * 3600000);
  E.applyOp(st, 'addReminder', { message: 'Next', date: E.dateString(later.getTime()), time: hm(later) }, NOW + 20 * 60000);
  assert.deepEqual(st.reminders.map((x) => x.message), ['Next']);
  const nid = st.reminders[0].id;
  run(st, 'deleteReminder', { id: nid });
  assert.equal(st.reminders.length, 0);
  assert.throws(() => run(st, 'deleteReminder', { id: nid }), /no longer exists/);
});

test('adding a reminder needs no password, deleting one does', () => {
  assert.ok(E.UI_OPS.has('addReminder'));
  assert.ok(!E.UI_OPS.has('deleteReminder'));
});

test('the Reminders tab is gone: reminders are made by dragging on the Timeline page', () => {
  const src = fs.readFileSync(path.join(ROOT, 'options.js'), 'utf8');
  assert.ok(!/\['reminders', 'Reminders'/.test(src));
  assert.match(src, /function setType/);
  assert.ok(!/'New schedule'|'New reminder'/.test(src));
  const popup = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  assert.match(popup, /id="addRem"/);
});

test('reminders belong to groups: they speak only while one of their groups is active', () => {
  const st = fresh();
  const [g1, g2] = st.groupOrder;
  st.activeGroupId = g1;
  st.reminders = [
    E.cleanReminder({ id: 'r_a', kind: 'interval', message: 'a', everyMinutes: 10, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', groupIds: [g1] }),
    E.cleanReminder({ id: 'r_b', kind: 'interval', message: 'b', everyMinutes: 10, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00', groupIds: [g2] }),
    E.cleanReminder({ id: 'r_c', kind: 'interval', message: 'c', everyMinutes: 10, days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '00:00' })
  ];
  assert.deepEqual(st.reminders[0].groupIds, [g1]);
  assert.equal(st.reminders[2].groupIds, undefined);
  const t0 = at(2026, 12, 11, 9);
  E.collectDueReminders(st, t0);
  const due = E.collectDueReminders(st, t0 + 10 * MIN + 500).map((x) => x.id).sort();
  assert.deepEqual(due, ['r_a', 'r_c']);
  assert.equal(E.computeStatus(st, t0 + 11 * MIN).nextReminder.id === 'r_b', false);
  // unknown groups are dropped on save; a reminder left with none speaks for every group
  const cfg = E.configOf(st);
  cfg.reminders = [Object.assign({}, st.reminders[0], { groupIds: ['gone'] })];
  E.applyOp(st, 'saveConfig', { config: cfg }, t0);
  assert.equal(st.reminders[0].groupIds, undefined);
});

// ---------------------------------------------------------------- toolbar icon health bar

const Meter = require(path.join(ROOT, 'icon_meter.js'));

// A state whose active group has a 60 minute budget; `used` minutes already spent today.
function budgeted(used) {
  const st = fresh();
  const [g1, g2] = st.groupOrder;
  run(st, 'updateGroup', { id: g1, destinationGroupId: g2, budgetMs: 60 * MIN });
  run(st, 'switchGroup', { groupId: g1 });
  st.usage.perGroup[g1] = used * MIN;
  E.reevaluate(st, NOW);
  return { st, g1, g2 };
}

test('icon meter: no bar for a group without a budget', () => {
  const st = fresh();
  assert.equal(Meter.meterInfo(E, st, NOW), null);
  assert.equal(Meter.iconKey(null), 'plain');
});

test('icon meter: the ring follows the remaining budget', () => {
  const info = (used) => Meter.meterInfo(E, budgeted(used).st, NOW);
  assert.equal(info(0).frac, 1);
  assert.equal(info(15).frac, 0.75);
  assert.equal(info(30).frac, 0.5);
  assert.equal(info(45).frac, 0.25);
  assert.ok(info(59.9).frac > 0, 'any time left shows at least a sliver of ring');
  assert.match(info(45).title, /15 min left of 1 h/);
});

test('icon meter: the ring colour runs from green (full) through yellow to red (empty)', () => {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [r1, g1] = rgb(Meter.colorFor(1));
  const [r0, g0] = rgb(Meter.colorFor(0));
  const [rm, gm] = rgb(Meter.colorFor(0.5));
  assert.ok(g1 > 180 && g1 - r1 > 60, 'full is green');
  assert.ok(r0 > 180 && g0 < 110, 'empty is red');
  assert.ok(rm > 180 && gm > 180, 'half is yellow');
  // red keeps rising and green keeps falling while the time shrinks (the start colour is a
  // slightly teal green, so allow a few units of wobble in the first step)
  let prev = rgb(Meter.colorFor(1));
  for (let f = 0.95; f >= 0; f -= 0.05) {
    const c = rgb(Meter.colorFor(f));
    assert.ok(c[0] >= prev[0] - 6 && c[1] <= prev[1] + 6, 'monotonic at ' + f.toFixed(2));
    prev = c;
  }
  assert.ok(rgb(Meter.colorFor(0))[0] > rgb(Meter.colorFor(1))[0] + 60, 'overall: more red when empty');
  assert.ok(rgb(Meter.colorFor(0))[1] < rgb(Meter.colorFor(1))[1] - 60, 'overall: less green when empty');
  const { st } = budgeted(10);
  assert.equal(Meter.meterInfo(E, st, NOW).color, Meter.colorFor(Meter.meterInfo(E, st, NOW).frac));
});

test('icon meter: the plain logo has its own colour, never one of the health-bar colours', () => {
  const hue = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return ((h * 60) + 360) % 360;
  };
  assert.ok(hue(Meter.LOGO_COLOR) > 180 && hue(Meter.LOGO_COLOR) < 260, 'plain logo is blue');
  for (let f = 0; f <= 1.001; f += 0.05) assert.ok(hue(Meter.colorFor(f)) <= 131, 'health bar stays in green..red');
  assert.equal(Meter.LOGO_FRAC, 1);
});

test('icon meter: a used-up budget that is still active (timeline override) shows an empty ring', () => {
  const { st, g1 } = budgeted(60);
  st.activeGroupId = g1; // what an "allow" schedule does: the group stays usable
  const i = Meter.meterInfo(E, st, NOW);
  assert.equal(i.frac, 0);
  assert.match(i.title, /used up/);
});

test('icon meter: when the budget runs out the destination group (no budget) gets the plain icon', () => {
  const { st, g2 } = budgeted(60);
  assert.equal(st.activeGroupId, g2);
  assert.equal(Meter.meterInfo(E, st, NOW), null);
});

test('icon meter: formatLeft is readable', () => {
  assert.equal(Meter.formatLeft(30 * 1000), 'less than a minute');
  assert.equal(Meter.formatLeft(61 * 1000), '2 min');
  assert.equal(Meter.formatLeft(60 * MIN), '1 h');
  assert.equal(Meter.formatLeft(95 * MIN), '1 h 35 min');
});

test('icon meter: update() redraws only when the picture changes and never throws', () => {
  const calls = { icon: [], title: [] };
  const api = { action: {
    setIcon: (x) => { calls.icon.push(x); return Promise.resolve(); },
    setTitle: (x) => { calls.title.push(x); return Promise.resolve(); }
  } };
  // minimal fake canvas so the test runs without a browser
  globalThis.OffscreenCanvas = class { constructor(w, h) { this.w = w; this.h = h; }
    getContext() { return new Proxy({}, { get: (t, k) => k === 'getImageData' ? (x, y, w, h) => ({ width: w, height: h }) : k === 'createLinearGradient' ? () => ({ addColorStop() {} }) : () => {}, set: () => true }); } };
  try {
    const { st } = budgeted(0);
    Meter.update(api, E, st, NOW);
    assert.equal(calls.icon.length, 1);
    assert.deepEqual(Object.keys(calls.icon[0].imageData).map(Number), Meter.SIZES);
    Meter.update(api, E, st, NOW);              // nothing changed
    assert.equal(calls.icon.length, 1);
    st.usage.perGroup[st.activeGroupId] = 30 * MIN;
    Meter.update(api, E, st, NOW);              // half used
    assert.equal(calls.icon.length, 2);
    Meter.update(api, E, fresh(), NOW);         // unlimited group: back to the normal logo
    assert.equal(calls.icon.length, 3);
    assert.ok(calls.icon[2].path && calls.icon[2].path[16]);
    assert.equal(calls.title[2].title, 'TubeDiscipline');
    assert.doesNotThrow(() => Meter.update({}, E, st, NOW));
    assert.doesNotThrow(() => Meter.update({ action: { setIcon() { throw new Error('x'); } } }, E, budgeted(5).st, NOW));
  } finally { delete globalThis.OffscreenCanvas; }
});

test('square corners: saved, validated, published to the flat keys, backed up', () => {
  const st = fresh();
  assert.equal(st.ui.squareCorners, 'off', 'off by default');
  assert.equal(E.effectiveSettings(st).squareCorners, 'off');
  const cfg = E.configOf(st); cfg.squareCorners = 'all';
  run(st, 'saveConfig', { config: cfg });
  assert.equal(st.ui.squareCorners, 'all');
  assert.equal(E.effectiveSettings(st).squareCorners, 'all', 'the content script reads this flat key');
  const bad = E.configOf(st); bad.squareCorners = 'round';
  assert.throws(() => run(st, 'saveConfig', { config: bad }), /square corners/i);
  assert.equal(st.ui.squareCorners, 'all', 'a refused save changes nothing');
  // a state saved by an older version gets the default added
  const old = fresh(); delete old.ui.squareCorners; E.upgradeState(old);
  assert.equal(old.ui.squareCorners, 'off');
  // not part of any preset: switching presets never touches it
  run(st, 'restoreDefaults');
  assert.equal(st.ui.squareCorners, 'off', 'restore defaults turns it off again');
});

test('square corners: content script is registered for every site and its file exists', () => {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  const cs = m.content_scripts.find((c) => c.js.includes('square_corners.js'));
  assert.ok(cs && cs.matches.includes('*://*/*') && cs.run_at === 'document_start');
  assert.deepEqual(cs.css, ['square_corners.css'], 'the rule is a browser-injected stylesheet (not blocked by a site\'s CSP)');
  assert.ok(m.host_permissions.includes('*://*/*'));
});

test('theater mode setting: off by default, stored per preset, read by the content script', () => {
  assert.equal(E.normalizeSettings({}).alwaysTheaterMode, false);
  assert.equal(E.normalizeSettings({ alwaysTheaterMode: true }).alwaysTheaterMode, true);
  assert.ok(E.TOGGLE_DEFS.some((d) => d.key === 'alwaysTheaterMode' && d.hint));
  assert.ok(fs.readFileSync(path.join(ROOT, 'unhook.js'), 'utf8').includes("'alwaysTheaterMode'"));
});

test('status card shows the percentage of the daily budget left', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ui.js'), 'utf8');
  assert.ok(/left \(' \+ leftPct \+ '%\)/.test(src));
});
