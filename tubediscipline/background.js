// Background controller. The single owner of the extension state (storage.local["ng_state"]).
//
// - every mutation (UI operation, YouTube heartbeat, alarm, startup) goes through
//   `mutate()`, which serialises work, runs the rules in engine.js, persists the new state
//   and then writes the active preset's settings to the flat storage keys that unhook.js
//   and sync_rulesets.js already consume;
// - all timing uses alarms (event pages / service workers may be suspended at any time),
//   state is persisted on every change so nothing depends on in-memory variables;
// - the optional password protection (security.js) gates every configuration change: the
//   check happens here, so it holds no matter which page sends the request.
// - the toolbar icon shows the active group's remaining daily budget as a health bar (icon_meter.js);
// - reminders (engine.js decides which are due) are shown as a desktop notification when the
//   optional "notifications" permission was granted, and always as a banner in open YouTube tabs.
(function () {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const E = globalThis.UnhookEngine;
  const S = globalThis.UnhookSecurity;
  const KEY = E.STATE_KEY;
  const AUTH_KEY = 'ng_auth';         // password hash + salt; only ever read by this file
  const SESSION_KEY = 'ng_sessions';  // storage.session: digests of unlock tokens -> expiry
  const TICK_ALARM = 'ng_tick';
  const WAKE_ALARM = 'ng_wake';
  const REMINDER_ALARM = 'ng_reminder';
  const SESSION_IDLE_MS = 15 * 60000; // an unlocked page relocks after 15 idle minutes
  const FREE_ATTEMPTS = 5;            // wrong passwords before a growing wait is enforced
  const LOCKED_MSG = 'Settings are locked. Enter your password to make changes.';

  let cache = null;
  let queue = Promise.resolve();

  async function load() {
    if (cache) return cache;
    const stored = await api.storage.local.get([KEY, AUTH_KEY].concat(E.TOGGLES));
    let state = stored[KEY];
    let dirty = false;
    if (!state || state.v !== E.VERSION) {
      // A completely fresh install (no state and no settings from older versions) gets the
      // ready-to-use default groups. Older installs keep their settings as before. This only
      // happens while there is no state yet, so the defaults are never recreated later.
      const fresh = !state && !E.TOGGLES.some((k) => k in stored);
      state = fresh ? E.createDefaultState(Date.now()) : E.createInitialState(stored, Date.now());
      dirty = true;
    } else if (E.upgradeState(state)) {
      dirty = true; // fields added in later versions, nothing removed
    }
    if (applySecurityFlags(state, stored[AUTH_KEY])) dirty = true;
    if (dirty) await api.storage.local.set({ [KEY]: state });
    cache = state;
    return state;
  }

  // The state carries public flags only (is protection on?) so the pages can show it.
  function applySecurityFlags(state, auth) {
    const flags = { enabled: authEnabled(auth), protectSwitching: !auth || auth.protectSwitching !== false };
    if (state.security && state.security.enabled === flags.enabled && state.security.protectSwitching === flags.protectSwitching) return false;
    state.security = flags;
    return true;
  }

  // Runs fn(workingCopy, now) atomically. If fn throws, nothing is persisted.
  function mutate(fn) {
    const run = async () => {
      const now = Date.now();
      const state = structuredClone(await load());
      const result = await fn(state, now);
      E.reevaluate(state, now);
      await persist(state, now);
      return result;
    };
    const p = queue.then(run);
    queue = p.catch(() => {});
    return p;
  }

  async function persist(state, now) {
    const settings = E.effectiveSettings(state);
    const json = JSON.stringify(settings);
    const out = { [KEY]: state };
    if (state.lastApplied !== json) {
      // The flat keys are what the content script and the redirect ruleset read.
      Object.assign(out, settings);
      state.lastApplied = json;
    }
    await api.storage.local.set(out);
    cache = state;
    // Toolbar icon: a health bar of the active group's daily budget (icon_meter.js).
    if (globalThis.TubeIconMeter) globalThis.TubeIconMeter.update(api, E, state, now);
    await scheduleWake(state, now);
  }

  async function scheduleWake(state, now) {
    const status = E.computeStatus(state, now);
    if (isFinite(status.nextWakeAt)) {
      api.alarms.create(WAKE_ALARM, { when: Math.max(status.nextWakeAt + 250, now + 1000) });
    } else {
      api.alarms.clear(WAKE_ALARM);
    }
    // The next reminder gets its own alarm (the 1-minute tick is only the safety net).
    if (status.nextReminder) api.alarms.create(REMINDER_ALARM, { when: Math.max(status.nextReminder.at + 250, now + 1000) });
    else api.alarms.clear(REMINDER_ALARM);
  }

  async function ensureTick() {
    const existing = await api.alarms.get(TICK_ALARM);
    if (!existing) api.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
  }

  // Re-run all rules (schedule boundaries, daily reset, startup...). Safe to call any time.
  function reevaluateNow() {
    return mutate(() => {});
  }

  // ------------------------------------------------------------------ reminders

  // Re-runs the rules and shows every reminder that is due. The bookkeeping (what was already
  // shown) is updated inside the same atomic mutation, so a reminder is never shown twice.
  function checkReminders() {
    return mutate((state, now) => E.collectDueReminders(state, now))
      .then((due) => showReminders(due))
      .catch(() => {});
  }

  async function canNotify() {
    try { return !!(api.permissions && await api.permissions.contains({ permissions: ['notifications'] }) && api.notifications); }
    catch (e) { return false; }
  }

  // items: [{ id, name, message, at, late }]
  async function showReminders(items, opts) {
    if (!items || !items.length) return { notified: false, tabs: 0 };
    const state = await load();
    const fmt = (state.ui && state.ui.timeFormat) || E.DEFAULT_TIME_FORMAT;
    const clock = (ms) => { const d = new Date(ms); return E.formatMinutes(d.getHours() * 60 + d.getMinutes(), fmt); };
    const shown = items.map((x) => ({ id: x.id, name: x.name, message: x.message,
      note: opts && opts.test ? 'Test' : x.late ? 'Was due at ' + clock(x.at) : clock(x.at) }));
    let notified = false;
    if (await canNotify()) {
      for (const x of shown) {
        try {
          await api.notifications.create('td-reminder-' + x.id + '-' + Date.now(), {
            type: 'basic', iconUrl: api.runtime.getURL('icons/unhook_96.png'),
            title: x.name + ' \u00b7 ' + x.note, message: x.message
          });
          notified = true;
        } catch (e) { /* notifications turned off in the system: the YouTube banner still shows it */ }
      }
    }
    // Banner in every YouTube tab (tabs without the content script just refuse the message).
    let tabs = 0;
    try {
      const all = await api.tabs.query({});
      await Promise.all(all.map((t) => Promise.resolve(api.tabs.sendMessage(t.id, { type: 'td-reminder', items: shown }))
        .then((r) => { if (r && r.ok) tabs++; }, () => {})));
    } catch (e) { /* no tabs API: nothing else to do */ }
    return { notified, tabs };
  }

  // ------------------------------------------------------------------ password protection

  const authEnabled = (a) => !!(a && a.password);
  let authQueue = Promise.resolve();
  // Serialises everything that reads/writes the auth record or the sessions.
  function authSerial(fn) {
    const p = authQueue.then(fn);
    authQueue = p.catch(() => {});
    return p;
  }

  async function loadAuth() {
    const a = (await api.storage.local.get(AUTH_KEY))[AUTH_KEY];
    return a && typeof a === 'object' ? a : { password: null, protectSwitching: true, failures: 0, lockoutUntil: 0 };
  }
  async function saveAuth(a) {
    await api.storage.local.set({ [AUTH_KEY]: a });
    await mutate((state) => { applySecurityFlags(state, a); });
  }

  // storage.session lives in memory only, so a browser restart always relocks. Without it
  // (very old browsers) sessions live in this script and also end when it is unloaded.
  const sessionArea = api.storage && api.storage.session;
  let memSessions = {};
  async function getSessions() {
    const now = Date.now();
    const all = sessionArea ? ((await sessionArea.get(SESSION_KEY))[SESSION_KEY] || {}) : memSessions;
    const live = {};
    Object.keys(all).forEach((d) => { if (all[d] > now) live[d] = all[d]; });
    return live;
  }
  async function setSessions(m) {
    if (sessionArea) await sessionArea.set({ [SESSION_KEY]: m }); else memSessions = m;
  }
  async function openSession() {
    const token = S.newToken();
    const m = await getSessions();
    const expiresAt = Date.now() + SESSION_IDLE_MS;
    m[await S.tokenDigest(token)] = expiresAt;
    await setSessions(m);
    return { token, expiresAt };
  }
  // Returns the (extended) expiry if the token is valid, else 0.
  async function touchSession(token) {
    if (typeof token !== 'string' || !token) return 0;
    const d = await S.tokenDigest(token);
    const m = await getSessions();
    if (!m[d]) return 0;
    m[d] = Date.now() + SESSION_IDLE_MS;
    await setSessions(m);
    return m[d];
  }
  async function closeSessions(keepToken) {
    const m = {};
    if (keepToken) {
      const d = await S.tokenDigest(keepToken);
      const cur = await getSessions();
      if (cur[d]) m[d] = Date.now() + SESSION_IDLE_MS;
    }
    await setSessions(m);
  }

  // Checks a password with a growing wait after repeated failures (kept across restarts).
  async function checkPassword(a, password) {
    const now = Date.now();
    if (a.lockoutUntil > now) {
      return { ok: false, error: 'Too many wrong passwords. Try again in ' + Math.ceil((a.lockoutUntil - now) / 1000) + ' s.', lockoutUntil: a.lockoutUntil };
    }
    const good = await S.verifyPassword(password, a.password);
    if (good) {
      if (a.failures || a.lockoutUntil) { a.failures = 0; a.lockoutUntil = 0; await saveAuth(a); }
      return { ok: true };
    }
    a.failures = (a.failures || 0) + 1;
    a.lockoutUntil = a.failures >= FREE_ATTEMPTS ? Date.now() + Math.min(15 * 60000, 30000 * Math.pow(2, a.failures - FREE_ATTEMPTS)) : 0;
    await saveAuth(a);
    return { ok: false, error: 'Wrong password.', lockoutUntil: a.lockoutUntil || 0 };
  }

  // May this request change the configuration? Without protection: always.
  // Switching group/preset only needs the password if the user asked for that.
  function mayRun(opName, token) {
    return authSerial(async () => {
      const a = await loadAuth();
      if (!authEnabled(a)) return true;
      if (E.UI_OPS.has(opName)) return true; // showing/hiding the tutorial changes no setting
      if (E.SWITCH_OPS.has(opName) && a.protectSwitching === false) return true;
      return (await touchSession(token)) > 0;
    });
  }

  function authMessage(msg) {
    return authSerial(async () => {
      const a = await loadAuth();
      const enabled = authEnabled(a);
      const status = async (extra) => {
        const d = typeof msg.token === 'string' && msg.token ? await S.tokenDigest(msg.token) : null;
        const exp = d ? (await getSessions())[d] || 0 : 0;
        return Object.assign({ ok: true, enabled: authEnabled(a), protectSwitching: a.protectSwitching !== false,
          unlocked: !authEnabled(a) || exp > 0, expiresAt: exp || null, lockoutUntil: a.lockoutUntil > Date.now() ? a.lockoutUntil : 0,
          minLength: S.MIN_LENGTH }, extra || {});
      };
      const unlockedNow = async () => enabled && (await touchSession(msg.token)) > 0;

      switch (msg.type) {
        case 'auth.status':
          if (msg.touch && enabled) await touchSession(msg.token); // page activity keeps it unlocked
          return status();

        case 'auth.unlock': {
          if (!enabled) return status();
          const r = await checkPassword(a, msg.password);
          if (!r.ok) return r;
          const sess = await openSession();
          return Object.assign(await status(), { unlocked: true, token: sess.token, expiresAt: sess.expiresAt });
        }

        case 'auth.lock':
          if (typeof msg.token === 'string' && msg.token) {
            const d = await S.tokenDigest(msg.token);
            const m = await getSessions();
            delete m[d];
            await setSessions(m);
          }
          return Object.assign(await status(), { unlocked: !enabled });

        case 'auth.enable': {
          if (enabled) return { ok: false, error: 'Password protection is already on.' };
          const problem = S.checkNewPassword(msg.password);
          if (problem) return { ok: false, error: problem };
          a.password = await S.hashPassword(msg.password);
          a.protectSwitching = msg.protectSwitching !== false;
          a.failures = 0; a.lockoutUntil = 0;
          await closeSessions(null);
          await saveAuth(a);
          const sess = await openSession(); // the page that enabled it stays unlocked
          return Object.assign(await status(), { unlocked: true, token: sess.token, expiresAt: sess.expiresAt });
        }

        case 'auth.change': {
          if (!enabled) return { ok: false, error: 'Password protection is off.' };
          if (!(await unlockedNow())) return { ok: false, locked: true, error: LOCKED_MSG };
          const r = await checkPassword(a, msg.currentPassword);
          if (!r.ok) return Object.assign(r, { error: r.error === 'Wrong password.' ? 'The current password is wrong.' : r.error });
          const problem = S.checkNewPassword(msg.newPassword);
          if (problem) return { ok: false, error: problem };
          a.password = await S.hashPassword(msg.newPassword); // fresh salt
          await saveAuth(a);
          await closeSessions(msg.token); // every other unlocked page must use the new password
          return status();
        }

        case 'auth.disable': {
          if (!enabled) return status();
          if (!(await unlockedNow())) return { ok: false, locked: true, error: LOCKED_MSG };
          const r = await checkPassword(a, msg.password);
          if (!r.ok) return r;
          a.password = null; a.failures = 0; a.lockoutUntil = 0;
          await saveAuth(a);
          await closeSessions(null);
          return status({ unlocked: true });
        }

        case 'auth.setOptions': {
          if (enabled && !(await unlockedNow())) return { ok: false, locked: true, error: LOCKED_MSG };
          a.protectSwitching = msg.protectSwitching !== false;
          await saveAuth(a);
          return status();
        }
        default:
          return { ok: false, error: 'Unknown message.' };
      }
    });
  }

  // Configuration and password requests must come from the extension's own pages, never
  // from a content script running inside a web page.
  function fromExtensionPage(sender) {
    if (!sender || !sender.url || !api.runtime.getURL) return true;
    return sender.url.startsWith(api.runtime.getURL(''));
  }

  async function onMessage(msg, sender) {
    if (msg && typeof msg.type === 'string' && msg.type.startsWith('auth.')) {
      if (!fromExtensionPage(sender)) return { ok: false, error: 'Not allowed.' };
      try { return await authMessage(msg); }
      catch (e) { return { ok: false, error: 'Password check failed: ' + (e && e.message ? e.message : 'unknown error') }; }
    }
    switch (msg && msg.type) {
      case 'getState':
        await reevaluateNow();
        return { ok: true, state: await load() };
      case 'op':
        if (!fromExtensionPage(sender)) return { ok: false, error: 'Not allowed.' };
        if (!(await mayRun(msg.op, msg.token))) return { ok: false, locked: true, error: LOCKED_MSG };
        try {
          const result = await mutate((state, now) => E.applyOp(state, msg.op, msg.args || {}, now));
          return { ok: true, result };
        } catch (e) {
          return { ok: false, error: e.message };
        }
      case 'reminderTest': {
        // "Test" button of the Control Panel: shows one reminder right now, changes nothing.
        if (!fromExtensionPage(sender)) return { ok: false, error: 'Not allowed.' };
        let r;
        try { r = E.cleanReminder(msg.reminder); } catch (e) { return { ok: false, error: e.message }; }
        const res = await showReminders([{ id: r.id, name: r.name, message: r.message, at: Date.now(), late: false }], { test: true });
        return Object.assign({ ok: true }, res);
      }
      case 'beat': {
        const tabId = sender && sender.tab && sender.tab.id;
        if (tabId == null) return { ok: false };
        await mutate((state, now) => E.recordBeat(state, tabId, !!msg.active, now));
        return { ok: true };
      }
      default:
        return { ok: false, error: 'Unknown message.' };
    }
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    onMessage(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true; // async response (works in both Firefox and Chrome)
  });

  api.tabs.onRemoved.addListener((tabId) => {
    mutate((state) => { delete state.tracker.tabs[tabId]; }).catch(() => {});
  });

  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === TICK_ALARM || alarm.name === WAKE_ALARM || alarm.name === REMINDER_ALARM) checkReminders();
  });

  // Clicking a reminder notification just closes it.
  if (api.notifications && api.notifications.onClicked) {
    api.notifications.onClicked.addListener((id) => { if (String(id).startsWith('td-reminder-')) api.notifications.clear(id); });
  }

  api.runtime.onInstalled.addListener((details) => {
    ensureTick();
    reevaluateNow().catch(() => {});
    // First run: open the Control Panel, which greets the user with the starting-group choice.
    if (details && details.reason === 'install' && api.runtime.openOptionsPage) {
      load().then((state) => { if (state.onboarding) api.runtime.openOptionsPage(); }).catch(() => {});
    }
  });

  // A browser start invalidates all tab ids and the time that passed while the browser
  // was closed must not be credited. Usage counters themselves stay (persisted), so a
  // restart can never refill a budget.
  api.runtime.onStartup.addListener(() => {
    ensureTick();
    mutate((state) => { E.resetTracker(state); }).then(checkReminders, () => {});
  });

  // Event page / service worker wake-up: make sure alarms exist, rules are fresh and no
  // reminder that fell due while the script was asleep is missed.
  ensureTick();
  checkReminders();
})();
