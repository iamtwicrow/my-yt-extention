// Export / import of the configuration: presets, groups, schedules (timeline), reminders and general settings.
//
// Pure (no browser APIs), like engine.js: it is loaded by the Control Panel and by the Node tests.
//   createBackup(config, meta)     -> plain object, ready for JSON.stringify
//   parseBackup(text)              -> validated + sanitised content of a backup file (throws Error
//                                     with a user-facing message if the file is unusable)
//   applyImport(draft, parsed, choose) -> { draft, notes, summary }: a NEW draft with the chosen
//                                     parts replaced. The caller's draft is never modified.
//
// Nothing here is trusted: a backup file is user input. parseBackup() rebuilds every value from
// scratch (known settings only, bounded lengths and counts, valid times, safe ids), so whatever
// is imported is something the Control Panel could have produced itself. It still goes through
// the normal draft -> Save -> `saveConfig` path, which validates again, honours the restriction
// lock and needs the password when protection is on.
//
// What a backup does NOT contain: usage history / today's time, password protection, and the
// live choice of active group and preset. Those are not configuration.
(function (root) {
  'use strict';

  const E = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
    ? require('./engine.js') : root.UnhookEngine;

  const FORMAT = 'unhook-ng-backup';
  const FORMAT_VERSION = 1;
  const MAX_CHARS = 2 * 1024 * 1024; // a real backup is a few KB; this only stops absurd files
  const MAX_PRESETS = 200, MAX_GROUPS = 100, MAX_SCHEDULES = 500, MAX_REMINDERS = E.MAX_REMINDERS;
  const NAME_MAX = 40;               // same limits as engine.js (names are cut there too)

  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const pad2 = (n) => String(n).padStart(2, '0');
  function fail(msg) { throw new Error(msg); }

  // ---------------------------------------------------------------- export

  // `config` has the shape of the Control Panel draft (options.js configOf()).
  function createBackup(config, meta) {
    const m = meta || {};
    const presets = config.presetOrder.map((id) => {
      const p = config.presets[id];
      return { id, name: p.name, on: E.TOGGLES.filter((k) => p.settings && p.settings[k] === true) };
    });
    const groups = config.groupOrder.map((id) => {
      const g = config.groups[id];
      return { id, name: g.name, presetIds: g.presetIds.slice(), budgetMs: g.budgetMs == null ? null : g.budgetMs, destinationGroupId: g.destinationGroupId || null };
    });
    const schedules = config.schedules.map((s) => ({
      id: s.id, name: s.name, enabled: s.enabled !== false, effect: s.effect,
      days: s.days.slice(), start: s.start, end: s.end, groupIds: s.groupIds.slice()
    }));
    return {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      app: 'TubeDiscipline',
      appVersion: m.appVersion || null,
      exportedAt: new Date(m.now != null ? m.now : Date.now()).toISOString(),
      presets, groups, schedules,
      reminders: (config.reminders || []).map((r) => Object.assign({}, r, { days: (r.days || []).slice() }, r.groupIds ? { groupIds: r.groupIds.slice() } : {})),
      general: {
        resetTime: config.resetTime,
        lockWhileRestricted: config.lockWhileRestricted !== false,
        textSize: config.textSize,
        timeFormat: config.timeFormat,
        squareCorners: config.squareCorners || E.DEFAULT_SQUARE,
        showAdvanced: !!config.showAdvanced
      }
    };
  }

  // ---------------------------------------------------------------- add-on defaults file
  // Turns a configuration (Control Panel shape, see engine.js configOf) into the text of a
  // complete defaults.js, ready to replace the one in the source folder. Every preset lists its
  // options explicitly, one per line with the label as a comment, so it is easy to edit by hand.
  // meta: { setupName, appVersion, now }
  function defaultsFileText(config, meta) {
    const m = meta || {};
    const labels = {};
    E.TOGGLE_DEFS.forEach((t) => { labels[t.key] = t.label; });
    E.ADVANCED_DEFS.forEach((t) => { labels[t.key] = t.label; });
    const q = (v) => JSON.stringify(v);
    const when = new Date(m.now != null ? m.now : Date.now()).toISOString().slice(0, 10);
    const budget = (g) => (g.budgetMs == null ? 'null' : String(Math.round(g.budgetMs / 600) / 100));

    const presets = config.presetOrder.map((id) => {
      const p = config.presets[id];
      const on = E.TOGGLES.filter((k) => p.settings && p.settings[k] === true);
      const lines = on.length ? on.map((k, i) => '        ' + q(k) + (i < on.length - 1 ? ',' : '') + ' // ' + labels[k]).join('\n') : '';
      return '      {\n        id: ' + q(id) + ', name: ' + q(p.name) + ',\n        on: [' + (lines ? '\n' + lines + '\n        ' : '') + ']\n      }';
    });
    const groups = config.groupOrder.map((id) => {
      const g = config.groups[id];
      return '      {\n        id: ' + q(id) + ', name: ' + q(g.name) + ',\n        description: ' + q('') + ',\n' +
        '        presets: ' + q(g.presetIds) + ',\n' +
        '        budgetMinutes: ' + budget(g) + ', destinationGroup: ' + q(g.destinationGroupId || null) + '\n      }';
    });
    const schedules = (config.schedules || []).map((s) =>
      '      { id: ' + q(s.id) + ', name: ' + q(s.name) + ', enabled: ' + (s.enabled !== false) + ', effect: ' + q(s.effect) +
      ', days: ' + q(s.days) + ', start: ' + q(s.start) + ', end: ' + q(s.end) + ', groups: ' + q(s.groupIds) + ' }');
    const reminders = (config.reminders || []).map((r) => '      ' + JSON.stringify(r).replace(/,"/g, ', "').replace(/^\{/, '{ ').replace(/\}$/, ' }'));
    const keyList = E.TOGGLES.map((k) => '//   ' + k.padEnd(24) + labels[k]).join('\n');

    return [
      '// ======================================================================',
      '// TubeDiscipline - FACTORY DEFAULTS',
      '// Exported on ' + when + (m.setupName ? ' from the setup "' + String(m.setupName).replace(/[\r\n]+/g, ' ') + '"' : '') + (m.appVersion ? ' (TubeDiscipline ' + m.appVersion + ')' : '') + '.',
      '//',
      '// Put this file in the source folder as defaults.js (replace the old one), then run',
      '//   node build.js',
      '// to build an .xpi whose fresh installs and "Restore add-on defaults" use this setup.',
      '// Edit it freely: ids stay unique, names stay unique (max 40 characters), and every name in',
      '// "on" must be one of the option names listed at the bottom. build.js checks all of it.',
      '// ======================================================================',
      '(function (root) {',
      "  'use strict';",
      '',
      '  const DEFAULTS = {',
      '    settings: {',
      '      textSize: ' + q(config.textSize) + ',            // \'small\' | \'default\' | \'large\' | \'xlarge\'',
      '      timeFormat: ' + q(config.timeFormat) + ',          // \'24h\' | \'12h\'',
      '      resetTime: ' + q(config.resetTime) + ',           // when daily budgets refill',
      '      lockWhileRestricted: ' + (config.lockWhileRestricted !== false),
      '    },',
      '',
      '    presets: [',
      presets.join(',\n'),
      '    ],',
      '',
      '    groups: [',
      groups.join(',\n'),
      '    ],',
      '',
      '    schedules: [' + (schedules.length ? '\n' + schedules.join(',\n') + '\n    ' : '') + '],',
      '',
      '    reminders: [' + (reminders.length ? '\n' + reminders.join(',\n') + '\n    ' : '') + '],',
      '',
      '    startGroup: ' + q(config.groupOrder[0]),
      '  };',
      '',
      '  // ======================================================================',
      '  // Valid option names for "on" (label shown in the Control Panel):',
      keyList.split('\n').map((l) => '  ' + l).join('\n'),
      '  // ======================================================================',
      '',
      '  root.UnhookDefaults = DEFAULTS;',
      "  if (typeof module !== 'undefined' && module.exports) module.exports = DEFAULTS;",
      "})(typeof globalThis !== 'undefined' ? globalThis : this);",
      ''
    ].join('\n');
  }

  // tubediscipline-backup-2026-12-11.json (local date)
  function backupFileName(now) {
    const d = new Date(now != null ? now : Date.now());
    return 'tubediscipline-backup-' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + '.json';
  }

  // ---------------------------------------------------------------- import: parsing

  function newId(prefix, used) {
    let id;
    do {
      id = prefix + '_' + ((root.crypto && root.crypto.randomUUID) ? root.crypto.randomUUID().replace(/-/g, '').slice(0, 10) : Math.random().toString(36).slice(2, 12));
    } while (used.has(id));
    return id;
  }
  // Ids become object keys: only plain, short ids, and never a name Object.prototype already has
  // ("__proto__", "constructor", "toString"...).
  function validId(v) {
    return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(v) && !(v in Object.prototype);
  }
  function cleanText(v) {
    return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, NAME_MAX).trim();
  }
  // Names must be unique (case-insensitive) within presets and within groups.
  function uniqueName(name, taken) {
    let n = name, i = 2;
    while (taken.has(n.toLowerCase())) { const suffix = ' ' + i++; n = name.slice(0, NAME_MAX - suffix.length) + suffix; }
    taken.add(n.toLowerCase());
    return n;
  }
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

  function parseBackup(text) {
    if (typeof text !== 'string') fail('The file could not be read.');
    if (text.length > MAX_CHARS) fail('That file is far too large to be a TubeDiscipline backup.');
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch (e) { fail('This file is not valid JSON, so it is not a TubeDiscipline backup.'); }
    if (!isObj(data) || data.format !== FORMAT) fail('This is not a TubeDiscipline backup file. Use a file created with "Export" on this page.');
    if (!Number.isInteger(data.formatVersion) || data.formatVersion < 1) fail('The backup file has no valid version number.');
    if (data.formatVersion > FORMAT_VERSION) fail('This backup was made by a newer version of TubeDiscipline. Update the extension and try again.');

    const warnings = [];
    const knownToggles = new Set(E.TOGGLES);

    // ---- presets
    const presets = [];
    const presetIds = new Set();
    const presetNames = new Set();
    let unknownOptions = 0, renamed = 0;
    if (data.presets !== undefined && !Array.isArray(data.presets)) fail('The presets in this backup are damaged.');
    (Array.isArray(data.presets) ? data.presets : []).slice(0, MAX_PRESETS).forEach((p, i) => {
      if (!isObj(p)) return;
      let id = validId(p.id) ? p.id : null;
      if (id && presetIds.has(id)) return; // duplicate id: keep the first
      if (!id) id = newId('p', presetIds);
      presetIds.add(id);
      const wanted = cleanText(p.name) || 'Preset ' + (i + 1);
      const name = uniqueName(wanted, presetNames);
      if (name !== wanted) renamed++;
      const on = [];
      (Array.isArray(p.on) ? p.on : []).forEach((k) => {
        if (typeof k === 'string' && knownToggles.has(k)) { if (!on.includes(k)) on.push(k); } else unknownOptions++;
      });
      presets.push({ id, name, on });
    });
    if (Array.isArray(data.presets) && data.presets.length > MAX_PRESETS) warnings.push('Only the first ' + MAX_PRESETS + ' presets were read.');

    // ---- groups
    const groups = [];
    const groupNames = {}; // every group named in the file (kept or not): used to match schedules by name
    const groupIds = new Set();
    const groupNameSet = new Set();
    if (data.groups !== undefined && !Array.isArray(data.groups)) fail('The groups in this backup are damaged.');
    (Array.isArray(data.groups) ? data.groups : []).slice(0, MAX_GROUPS).forEach((g, i) => {
      if (!isObj(g)) return;
      const rawName = cleanText(g.name);
      if (validId(g.id) && rawName && !own(groupNames, g.id)) groupNames[g.id] = rawName;
      let id = validId(g.id) ? g.id : null;
      if (id && groupIds.has(id)) return;
      const wanted = rawName || 'Group ' + (i + 1);
      const ids = [];
      (Array.isArray(g.presetIds) ? g.presetIds : []).forEach((pid) => { if (presetIds.has(pid) && !ids.includes(pid)) ids.push(pid); });
      if (!ids.length) { warnings.push('Group "' + wanted + '" was skipped: none of its presets are in the backup.'); return; }
      if (!id) id = newId('g', groupIds);
      groupIds.add(id);
      const name = uniqueName(wanted, groupNameSet);
      if (name !== wanted) renamed++;
      let budgetMs = null;
      if (g.budgetMs !== null && g.budgetMs !== undefined) {
        if (typeof g.budgetMs === 'number' && isFinite(g.budgetMs) && g.budgetMs >= 0) budgetMs = Math.round(g.budgetMs);
        else warnings.push('The daily budget of group "' + name + '" is not valid and was left out.');
      }
      groups.push({ id, name, presetIds: ids, budgetMs, destinationGroupId: validId(g.destinationGroupId) ? g.destinationGroupId : null });
    });
    // destination groups can only point at kept groups, and a budget needs one
    groups.forEach((g) => {
      if (g.destinationGroupId && (g.destinationGroupId === g.id || !groupIds.has(g.destinationGroupId))) g.destinationGroupId = null;
      if (g.budgetMs != null && !g.destinationGroupId) {
        g.budgetMs = null;
        warnings.push('The daily budget of group "' + g.name + '" was left out because its destination group is missing.');
      }
    });
    if (Array.isArray(data.groups) && data.groups.length > MAX_GROUPS) warnings.push('Only the first ' + MAX_GROUPS + ' groups were read.');

    const hasLibrary = presets.length > 0 && groups.length > 0;
    if ((Array.isArray(data.presets) && data.presets.length) || (Array.isArray(data.groups) && data.groups.length)) {
      if (!hasLibrary) warnings.push('The presets and groups in this file are not usable, so they can\'t be imported.');
    }
    // presets that no kept group uses are still imported (a preset may exist without a group)
    if (unknownOptions) warnings.push(plural(unknownOptions, 'option') + ' in the presets ' + (unknownOptions === 1 ? 'is' : 'are') + ' unknown to this version and ' + (unknownOptions === 1 ? 'was' : 'were') + ' skipped (is the backup from a newer version?).');
    if (renamed) warnings.push(plural(renamed, 'name') + ' ' + (renamed === 1 ? 'was' : 'were') + ' changed because names must be unique.');

    // ---- schedules
    const schedules = [];
    const scheduleIds = new Set();
    let badSchedules = 0;
    if (data.schedules !== undefined && !Array.isArray(data.schedules)) fail('The schedules in this backup are damaged.');
    (Array.isArray(data.schedules) ? data.schedules : []).slice(0, MAX_SCHEDULES).forEach((s) => {
      if (!isObj(s)) { badSchedules++; return; }
      if (s.effect !== 'block' && s.effect !== 'override') { badSchedules++; return; }
      const days = Array.from(new Set((Array.isArray(s.days) ? s.days : []).map(Number))).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
      const sm = E.parseHM(s.start), em = E.parseHM(s.end);
      const gids = Array.from(new Set((Array.isArray(s.groupIds) ? s.groupIds : []).filter(validId)));
      if (!days.length || sm == null || em == null || !gids.length) { badSchedules++; return; }
      let id = validId(s.id) ? s.id : null;
      if (id && scheduleIds.has(id)) id = null;
      if (!id) id = newId('s', scheduleIds);
      scheduleIds.add(id);
      schedules.push({
        id, name: cleanText(s.name) || (s.effect === 'block' ? 'Block' : 'Allow'),
        enabled: s.enabled !== false, effect: s.effect, days,
        start: pad2(Math.floor(sm / 60)) + ':' + pad2(sm % 60), end: pad2(Math.floor(em / 60)) + ':' + pad2(em % 60),
        groupIds: gids
      });
    });
    if (badSchedules) warnings.push(plural(badSchedules, 'schedule') + ' in the file ' + (badSchedules === 1 ? 'is' : 'are') + ' incomplete or invalid and ' + (badSchedules === 1 ? 'was' : 'were') + ' skipped.');
    if (Array.isArray(data.schedules) && data.schedules.length > MAX_SCHEDULES) warnings.push('Only the first ' + MAX_SCHEDULES + ' schedules were read.');
    const hasSchedules = Array.isArray(data.schedules) && schedules.length > 0;

    // ---- reminders (files from before 2.4 have none)
    const reminders = [];
    const reminderIds = new Set();
    let badReminders = 0;
    if (data.reminders !== undefined && !Array.isArray(data.reminders)) fail('The reminders in this backup are damaged.');
    (Array.isArray(data.reminders) ? data.reminders : []).slice(0, MAX_REMINDERS).forEach((r) => {
      let x;
      try { x = E.cleanReminder(isObj(r) ? Object.assign({}, r, { id: validId(r.id) ? r.id : undefined }) : r); }
      catch (e) { badReminders++; return; }
      if (reminderIds.has(x.id)) x.id = newId('r', reminderIds);
      reminderIds.add(x.id);
      reminders.push(x);
    });
    if (badReminders) warnings.push(plural(badReminders, 'reminder') + ' in the file ' + (badReminders === 1 ? 'is' : 'are') + ' incomplete or invalid and ' + (badReminders === 1 ? 'was' : 'were') + ' skipped.');
    if (Array.isArray(data.reminders) && data.reminders.length > MAX_REMINDERS) warnings.push('Only the first ' + MAX_REMINDERS + ' reminders were read.');
    const hasReminders = reminders.length > 0;

    // ---- general settings: each value is only taken if valid
    const general = {};
    if (isObj(data.general)) {
      const g = data.general;
      const ignored = [];
      if (g.resetTime !== undefined) {
        const m = E.parseHM(g.resetTime);
        if (m != null && m < 1440) general.resetTime = pad2(Math.floor(m / 60)) + ':' + pad2(m % 60); else ignored.push('daily reset time');
      }
      if (g.lockWhileRestricted !== undefined) { if (typeof g.lockWhileRestricted === 'boolean') general.lockWhileRestricted = g.lockWhileRestricted; else ignored.push('restriction lock'); }
      if (g.textSize !== undefined) { if (E.TEXT_SIZE_KEYS.includes(g.textSize)) general.textSize = g.textSize; else ignored.push('text size'); }
      if (g.timeFormat !== undefined) { if (E.TIME_FORMAT_KEYS.includes(g.timeFormat)) general.timeFormat = g.timeFormat; else ignored.push('time format'); }
      if (g.squareCorners !== undefined) { if (E.SQUARE_KEYS.includes(g.squareCorners)) general.squareCorners = g.squareCorners; else ignored.push('square corners'); }
      if (g.showAdvanced !== undefined) { if (typeof g.showAdvanced === 'boolean') general.showAdvanced = g.showAdvanced; else ignored.push('show advanced settings'); }
      if (ignored.length) warnings.push('Invalid values were ignored: ' + ignored.join(', ') + '.');
    }
    const hasGeneral = Object.keys(general).length > 0;

    if (!hasLibrary && !hasSchedules && !hasGeneral && !hasReminders) fail('This backup does not contain anything that can be imported.');

    let exportedAt = null;
    if (typeof data.exportedAt === 'string' && !isNaN(Date.parse(data.exportedAt))) exportedAt = data.exportedAt;
    return {
      meta: { exportedAt, appVersion: typeof data.appVersion === 'string' ? data.appVersion.slice(0, 20) : null },
      presets: hasLibrary ? presets : [], groups: hasLibrary ? groups : [],
      schedules: hasSchedules ? schedules : [], groupNames,
      reminders,
      general,
      has: { library: hasLibrary, schedules: hasSchedules, reminders: hasReminders, general: hasGeneral },
      warnings
    };
  }

  // ---------------------------------------------------------------- import: applying

  // `choose` = { library, schedules, reminders, general } booleans (parts not in the file are ignored).
  // Returns a new draft; `draft` itself is not touched, so the caller can preview with it.
  function applyImport(draft, parsed, choose) {
    const want = {
      library: !!(choose && choose.library) && parsed.has.library,
      schedules: !!(choose && choose.schedules) && parsed.has.schedules,
      reminders: !!(choose && choose.reminders) && !!parsed.has.reminders,
      general: !!(choose && choose.general) && parsed.has.general
    };
    if (!want.library && !want.schedules && !want.reminders && !want.general) fail('Nothing is selected to import.');
    const next = structuredClone(draft);
    const notes = [];
    const oldNames = {};
    draft.groupOrder.forEach((id) => { oldNames[id] = draft.groups[id].name; });

    if (want.library) {
      next.presets = {}; next.presetOrder = [];
      parsed.presets.forEach((p) => {
        const settings = {};
        p.on.forEach((k) => { settings[k] = true; });
        next.presets[p.id] = { id: p.id, name: p.name, settings: E.normalizeSettings(settings) };
        next.presetOrder.push(p.id);
      });
      next.groups = {}; next.groupOrder = [];
      parsed.groups.forEach((g) => {
        next.groups[g.id] = { id: g.id, name: g.name, presetIds: g.presetIds.slice(), budgetMs: g.budgetMs, destinationGroupId: g.destinationGroupId };
        next.groupOrder.push(g.id);
      });
    }

    // Schedules point at groups. Whatever the schedules come from (the file, or the ones already
    // in the draft while the groups are being replaced), each group reference is matched by id
    // first, then by group name. A schedule left with no group can't exist and is dropped.
    const source = want.schedules ? parsed.schedules : next.schedules;
    const names = want.schedules ? parsed.groupNames : oldNames;
    const byName = {};
    next.groupOrder.forEach((id) => { byName[next.groups[id].name.toLowerCase()] = id; });
    let dropped = 0, byNameCount = 0;
    const kept = [];
    source.forEach((s) => {
      const ids = [];
      s.groupIds.forEach((gid) => {
        let target = null;
        if (own(next.groups, gid)) target = gid;
        else if (own(names, gid) && own(byName, names[gid].toLowerCase())) { target = byName[names[gid].toLowerCase()]; byNameCount++; }
        if (target && !ids.includes(target)) ids.push(target);
      });
      if (!ids.length) { dropped++; return; }
      kept.push(Object.assign({}, s, { days: s.days.slice(), groupIds: ids }));
    });
    if (want.schedules || want.library) next.schedules = kept;
    if (dropped) {
      notes.push(want.schedules
        ? plural(dropped, 'schedule') + ' in the file ' + (dropped === 1 ? 'refers' : 'refer') + ' only to groups that don\'t exist here and will not be imported. Import "Presets and groups" too to bring those groups along.'
        : plural(dropped, 'current schedule') + ' will be removed because ' + (dropped === 1 ? 'its' : 'their') + ' groups are not in the imported groups.');
    }
    if (byNameCount && want.schedules && !want.library) notes.push('Some schedules were attached to your groups that have the same name as the groups in the file.');

    // Reminders may belong to groups: the file's list replaces the current one, and a reminder keeps
    // only the groups that exist after the import (none left = it speaks for every group).
    if (want.reminders) next.reminders = parsed.reminders.map((r) => Object.assign({}, r, { days: r.days.slice() }, r.groupIds ? { groupIds: r.groupIds.slice() } : {}));
    next.reminders = (next.reminders || []).map((r) => E.pruneReminderGroups(r, next.groups));

    if (want.general) Object.keys(parsed.general).forEach((k) => { next[k] = parsed.general[k]; });

    return {
      draft: next, notes,
      summary: {
        presets: want.library ? parsed.presets.length : 0,
        groups: want.library ? parsed.groups.length : 0,
        schedules: want.schedules ? kept.length : 0,
        reminders: want.reminders ? parsed.reminders.length : 0,
        general: want.general,
        droppedSchedules: dropped
      }
    };
  }

  const api = { FORMAT, FORMAT_VERSION, createBackup, backupFileName, parseBackup, applyImport, defaultsFileText };
  root.UnhookBackup = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
