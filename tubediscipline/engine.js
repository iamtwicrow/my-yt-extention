// Central state + rule engine for presets, groups, budgets and the custom timeline.
//
// This file is deliberately pure (no browser APIs, no timers): every function takes
// the state and the current time as arguments. It is loaded by the background script
// (which owns and mutates the state), by the popup/options pages (read-only status
// computation) and by the Node tests. All rule decisions live here and nowhere else.
(function (root) {
  'use strict';

  const VERSION = 1;
  const STATE_KEY = 'ng_state';
  const BEAT_MS = 5000; // how often a YouTube tab reports activity
  const GAP_MAX_MS = 15000; // a tab silent for longer than this is not credited for the gap
  const HISTORY_DAYS = 14;
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  // Single source of truth for the per-preset settings (and the popup/options checkboxes).
  // `key` is also the flat storage.local key that unhook.js / sync_rulesets.js read.
  const TOGGLE_DEFS = [
    { key: 'alwaysTheaterMode', label: 'Always Open In Theater Mode',
      hint: 'Switches the video page to Theater mode (the wide player) each time you open a video. It happens once per video, so you can still switch back for that video. Not available in narrow windows, where YouTube has no Theater mode.' },
    { key: 'hideHomeFeed', label: 'Hide Home Feed', hint: 'Hides the video grid on the Home page. The side menu and the search bar stay.' },
    { key: 'redirectToSubscriptions', label: 'Redirect To Subscriptions', sub: true, hint: 'Opens your Subscriptions feed instead of Home or Trending, including when you click the YouTube logo or the Home button. Ctrl, Shift, Alt or Cmd clicks still open normally.' },
    { key: 'hideVideoSidebar', label: 'Hide Video Sidebar', hint: 'Hides the whole column beside the video: recommended videos, live chat and the playlist. The information under the player widens to fill the space.' },
    { key: 'hideRecommended', label: 'Hide Recommended', sub: true, hint: 'Hides only the recommended videos beside the video. Live chat and the playlist stay, and the column closes when nothing else is in it.' },
    { key: 'hideLiveChat', label: 'Hide Live Chat', sub: true, hint: 'Hides the live chat box beside live streams and chat replays.' },
    { key: 'hidePlaylist', label: 'Hide Playlist', sub: true, hint: 'Hides the playlist panel beside the video when you play from a playlist.' },
    { key: 'hideFundraiser', label: 'Hide Fundraiser', sub: true, hint: 'Hides the donation box shown under some videos and streams.' },
    { key: 'hideEndScreenCards', label: 'Hide End Screen Cards', hint: 'Hides the suggested-video cards and tiles that appear over the player near the end of a video.' },
    { key: 'hideShorts', label: 'Hide Shorts', hint: 'Hides the Shorts menu entry, the Shorts player and the shelves in feeds where Shorts usually appear. Single Shorts mixed into video lists need \"Hide All Shorts\" (advanced).' },
    { key: 'hideComments', label: 'Hide Comments', hint: 'Hides the comment section under videos, the comments preview on narrow layouts and the comments side panel.' },
    { key: 'hideProfilePhotos', label: 'Hide Profile Photos', sub: true, hint: 'Hides the round profile pictures next to comments.' },
    { key: 'hideMixes', label: 'Hide Mixes', hint: 'Hides \"My Mix\" playlists in feeds and search results.' },
    { key: 'hideMerch', label: 'Hide Merch', hint: 'Hides the merchandise shelf under videos.' },
    { key: 'hideEventTickets', label: 'Hide Event Tickets', hint: 'Hides the concert and event ticket shelf under videos.' },
    { key: 'hideVideoInfo', label: 'Hide Video Info', hint: 'Hides everything under the player: title, channel row, buttons and description. The video and the comments stay.' },
    { key: 'hideButtonsBar', label: 'Hide Buttons Bar', sub: true, hint: 'Hides the row of buttons under the video (like, share, save and others).' },
    { key: 'hideChannel', label: 'Hide Channel', sub: true, hint: 'Hides the channel row under the video: channel logo, name, subscriber count and Subscribe button.' },
    { key: 'hideDescription', label: 'Hide Description', sub: true, hint: 'Hides the description box under the video.' },
    { key: 'hideTopHeader', label: 'Hide Top Header', hint: 'Hides the whole bar across the top of YouTube, including the logo, the search bar and the buttons.' },
    { key: 'hideNotifications', label: 'Hide Notification Button', sub: true, hint: 'Removes the whole bell button from the top bar, so the notification list cannot be opened from there. Notifications keep arriving. To keep the button and hide only the bell picture, use \"Hide Notification Bell Icon\" (advanced).' },
    { key: 'hideExplore', label: 'Hide Explore', hint: 'Hides the side menu section that holds Music and the other Explore entries.' },
    { key: 'hideMoreFromYT', label: 'Hide More from YouTube', hint: 'Hides the side menu section with YouTube Premium and other YouTube products.' },
    { key: 'hideSubscriptions', label: 'Hide Subscriptions', hint: 'Hides the Subscriptions entry in the side menu and the video grid on the Subscriptions page. Together with \"Redirect To Subscriptions\" you would land on an empty page.' },
    { key: 'blockNotifications', label: 'Block Notifications', hint: 'The strongest option: removes the bell button and its menu, hides YouTube\'s in-page notification banners, and stops YouTube from asking for or showing desktop notifications. Other websites are not affected.' }
  ];
  const BASE_TOGGLES = TOGGLE_DEFS.map((t) => t.key);

  // Advanced YouTube interface settings (options in the Control Panel's Advanced
  // section). They are stored per preset exactly like the settings above, with the same
  // polarity: the stored key is a "hide" flag, absent/false = the element is shown. That is
  // why presets saved by earlier versions need no migration (everything stays visible) and
  // why a new preset starts with normal YouTube. The Control Panel shows them like every other
  // option: a checked box means the element is hidden (its hideX flag is true).
  // Options that were only a second, inverted view of an everyday setting (same stored key,
  // same CSS rule: Explore, More from YouTube, Subscriptions, Notification bell) are not
  // listed here; they live in TOGGLE_DEFS only. Their saved values are the same keys, so
  // nothing needed migrating.
  // Whether the Advanced section is *visible* in the Control Panel is a separate UI flag
  // (state.ui.showAdvanced); it never influences which of these settings are applied.
  const ADVANCED_GROUPS = [
    { id: 'nav', label: 'YouTube navigation and branding' },
    { id: 'search', label: 'Search and navigation controls' },
    { id: 'content', label: 'Video content (feeds, search results, video pages)' }
  ];
  const ADVANCED_DEFS = [
    { group: 'nav', key: 'hideCountryCode', label: 'Hide Country Code', hint: 'Hides the country code next to the YouTube logo (for example \"US\").' },
    { group: 'nav', key: 'hideYouTubeLogo', label: 'Hide YouTube Logo', hint: 'Hides the YouTube logo picture. Its place stays clickable and still opens YouTube Home.' },
    { group: 'nav', key: 'hideHomeShortsNav', label: 'Hide Home and Shorts Sections', hint: 'Hides the Home and Shorts entries in the side menu and the slim menu. Shorts videos on pages are controlled by \"Hide Shorts\".' },
    { group: 'nav', key: 'hideYouSection', label: 'Hide You Section', hint: 'Hides the \"You\" section of the side menu: History, Your channel, Playlists, Watch later and similar.' },
    { group: 'nav', key: 'hideReportHistory', label: 'Hide Report History', hint: 'Hides the \"Report history\" entry of the side menu.' },
    { group: 'nav', key: 'hideAboutLegal', label: 'Hide About and Legal Sections', hint: 'Hides the About, Press, Copyright, Terms, Privacy and similar links at the bottom of the side menu.' },
    { group: 'search', key: 'hideVoiceSearch', label: 'Hide Voice Search', hint: 'Hides the microphone button next to the search bar.' },
    { group: 'search', key: 'hideNotificationBell', label: 'Hide Notification Bell Icon', hint: 'Hides only the bell picture and its red count. The button keeps its place, stays clickable and still opens the notification list. If \"Hide Notification Button\" or \"Block Notifications\" is on, the whole button is removed instead.' },
    { group: 'search', key: 'hideSearchBar', label: 'Hide Search Bar', hint: 'Hides the text field of the main search. Independent of \"Hide Search Bar Icon\".' },
    { group: 'search', key: 'hideSearchIcon', label: 'Hide Search Bar Icon', hint: 'Hides the magnifier button of the main search. Independent of \"Hide Search Bar\".' },
    { group: 'search', key: 'hideCategoryBar', label: 'Hide Category Bar', hint: 'Hides the row of filter chips under the top bar (All, Gaming, Podcasts...). The top bar then shrinks to just the search and navigation row.' },
    { group: 'search', key: 'hideTopBarBlur', label: 'Hide Blurred Top Bar', hint: 'Hides only the frosted-glass blur behind the top bar. The bar gets a solid background in YouTube\'s own page color (light or dark theme) instead. Independent of \"Hide Category Bar\".' },
    { group: 'content', key: 'hideChannelLogo', label: 'Hide Channel Logo', hint: 'Hides the channel\'s round profile picture next to videos in feeds, search results, related videos and on the video page. The text next to it moves into its place.' },
    { group: 'content', key: 'hideChannelName', label: 'Hide Channel Name', hint: 'Hides the channel name under video titles and in the video page\'s channel row. The channel logo, Subscribe button and subscriber count stay.' },
    { group: 'content', key: 'hideViewCount', label: 'Hide View Count', hint: 'Hides the \"N views\" and \"N watching\" text of videos in feeds, search results and on the video page. The upload date stays.' },
    { group: 'content', key: 'hideVideoTitle', label: 'Hide Video Title', hint: 'Hides the title of videos in feeds, search results and related videos, and the title on the video page. Everything else of the video stays.' },
    { group: 'content', key: 'hideVideoThumbnail', label: 'Hide Video Thumbnail', hint: 'Hides the preview picture of videos in feeds, search results and related videos. Titles and channel details move up into its place. The video player is not affected.' },
    { group: 'content', key: 'hideLikeInfo', label: 'Hide Like Information', hint: 'Hides the like button with its like count on the video page. The dislike, share and other buttons stay.' },
    { group: 'content', key: 'hideAllShorts', label: 'Hide All Shorts', hint: 'Goes further than \"Hide Shorts\": also hides single Shorts videos mixed into feeds, search results, related videos and channel pages, the Shorts shelf in search results, the Shorts tab of channels and the Shorts entry of the slim menu. Home and every other entry stay.' }
  ];
  const ADVANCED_NEW_KEYS = ADVANCED_DEFS.map((d) => d.key);
  // Every per-preset setting, in the order the content script reads them.
  const TOGGLES = BASE_TOGGLES.concat(ADVANCED_NEW_KEYS);

  // Interface text size (Control Panel + popup). 'default' is slightly larger than the
  // historical 13px UI; 'small' reproduces the original size.
  const TEXT_SIZES = [
    { key: 'small', label: 'Small' },
    { key: 'default', label: 'Default' },
    { key: 'large', label: 'Large' },
    { key: 'xlarge', label: 'Extra Large' }
  ];
  const TEXT_SIZE_KEYS = TEXT_SIZES.map((t) => t.key);
  const DEFAULT_TEXT_SIZE = 'default';

  // Timeline time display. Purely presentational: schedules are always stored as 24-hour
  // "HH:MM" strings and evaluated as minutes since midnight, whatever is shown.
  const TIME_FORMATS = [
    { key: '24h', label: '24-hour', example: '15:00' },
    { key: '12h', label: '12-hour (AM/PM)', example: '3:00 PM' }
  ];
  const TIME_FORMAT_KEYS = TIME_FORMATS.map((t) => t.key);
  const DEFAULT_TIME_FORMAT = '24h';

  // Square corners: removes all rounded corners (border-radius: 0) on YouTube only or on every
  // website. A general setting (like the text size), not part of a preset. square_corners.js
  // applies it; background.js publishes the active value as the flat storage key `squareCorners`.
  const SQUARE_MODES = [
    { key: 'off', label: 'Off' },
    { key: 'youtube', label: 'YouTube only' },
    { key: 'all', label: 'All websites' }
  ];
  const SQUARE_KEYS = SQUARE_MODES.map((m) => m.key);
  const DEFAULT_SQUARE = 'off';

  // ---------------------------------------------------------------- default configuration
  // The ready-to-use groups/presets for fresh installs and for "Restore add-on defaults" are NOT
  // written here: they live in defaults.js (loaded before this file), so they can be changed or
  // replaced without touching any code. validateDefaults() checks such a file; build.js runs it.
  const D = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
    ? require('./defaults.js') : root.UnhookDefaults;
  if (!D) throw new Error('defaults.js must be loaded before engine.js.');

  const on = (keys) => { const o = {}; (keys || []).forEach((k) => { o[k] = true; }); return o; };

  // What the 1.8/1.9 "Deep Focus" looked like. Only upgradeState() needs it, to recognise a
  // preset saved by those versions that was never edited. Not used for any new configuration.
  const LEGACY_CASUAL = ['hideMerch', 'hideEventTickets', 'hideFundraiser'];
  const LEGACY_FOCUS = LEGACY_CASUAL.concat(['hideHomeFeed', 'hideRecommended', 'hideShorts', 'hideComments', 'hideEndScreenCards',
    'hideMixes', 'hideLiveChat', 'hideNotifications', 'hideExplore', 'hideMoreFromYT']);
  const LEGACY_DEEP_FOCUS_V1 = LEGACY_FOCUS.concat(['hideVideoSidebar', 'hidePlaylist', 'hideProfilePhotos', 'hideButtonsBar']);
  const LEGACY_DEEP_FOCUS = LEGACY_DEEP_FOCUS_V1.concat(['blockNotifications']);

  // The Deep Focus preset id the 1.8/1.9 migration looks for (upgradeState only).
  const LEGACY_DEEP_FOCUS_ID = 'p_deepfocus';

  const DEFAULT_GROUP_IDS = D.groups.map((g) => g.id);
  const DEFAULT_GROUP_INFO = {};
  D.groups.forEach((g) => { DEFAULT_GROUP_INFO[g.id] = g.description || ''; });
  // The group a brand-new user (or Restore add-on defaults) starts in.
  const START_GROUP_ID = D.groups.some((g) => g.id === D.startGroup) ? D.startGroup : D.groups[0].id;

  const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

  // Checks a defaults object (see defaults.js). Returns a list of plain-English problems;
  // an empty list means the file is good.
  function validateDefaults(d) {
    const errs = [];
    const bad = (m) => errs.push(m);
    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    if (!isObj(d)) return ['defaults.js must define an object.'];

    const s = d.settings;
    if (!isObj(s)) bad('"settings" is missing.');
    else {
      if (!TEXT_SIZE_KEYS.includes(s.textSize)) bad('settings.textSize must be one of: ' + TEXT_SIZE_KEYS.join(', ') + '.');
      if (!TIME_FORMAT_KEYS.includes(s.timeFormat)) bad('settings.timeFormat must be one of: ' + TIME_FORMAT_KEYS.join(', ') + '.');
      const m = parseHM(s.resetTime);
      if (m == null || m >= 1440) bad('settings.resetTime must look like "00:00" (24-hour).');
      if (typeof s.lockWhileRestricted !== 'boolean') bad('settings.lockWhileRestricted must be true or false.');
    }

    const presetIds = new Set(), presetNames = new Set();
    if (!Array.isArray(d.presets) || !d.presets.length) bad('"presets" must list at least one preset.');
    else d.presets.forEach((p, i) => {
      const at = 'Preset #' + (i + 1) + (p && p.name ? ' "' + p.name + '"' : '');
      if (!isObj(p)) { bad(at + ' is not an object.'); return; }
      if (typeof p.id !== 'string' || !ID_PATTERN.test(p.id)) bad(at + ': the id must be 1-64 letters, digits or _ - . :');
      else if (presetIds.has(p.id)) bad(at + ': the id "' + p.id + '" is used twice.'); else presetIds.add(p.id);
      const n = String(p.name == null ? '' : p.name).trim();
      if (!n || n.length > 40) bad(at + ': the name must be 1-40 characters.');
      else if (presetNames.has(n.toLowerCase())) bad(at + ': the name "' + n + '" is used twice.'); else presetNames.add(n.toLowerCase());
      if (!Array.isArray(p.on)) bad(at + ': "on" must be a list of option names.');
      else {
        const unknown = p.on.filter((k) => !TOGGLES.includes(k));
        if (unknown.length) bad(at + ': unknown option name(s): ' + unknown.join(', ') + ' (see the list at the bottom of defaults.js).');
        if (new Set(p.on).size !== p.on.length) bad(at + ': an option is listed twice.');
      }
    });

    const groupIds = new Set(), groupNames = new Set();
    const groups = Array.isArray(d.groups) ? d.groups : [];
    if (!groups.length) bad('"groups" must list at least one group.');
    groups.forEach((g) => { if (isObj(g) && typeof g.id === 'string') groupIds.add(g.id); });
    const seenGroups = new Set();
    groups.forEach((g, i) => {
      const at = 'Group #' + (i + 1) + (g && g.name ? ' "' + g.name + '"' : '');
      if (!isObj(g)) { bad(at + ' is not an object.'); return; }
      if (typeof g.id !== 'string' || !ID_PATTERN.test(g.id)) bad(at + ': the id must be 1-64 letters, digits or _ - . :');
      else if (seenGroups.has(g.id)) bad(at + ': the id "' + g.id + '" is used twice.'); else seenGroups.add(g.id);
      const n = String(g.name == null ? '' : g.name).trim();
      if (!n || n.length > 40) bad(at + ': the name must be 1-40 characters.');
      else if (groupNames.has(n.toLowerCase())) bad(at + ': the name "' + n + '" is used twice.'); else groupNames.add(n.toLowerCase());
      if (!Array.isArray(g.presets) || !g.presets.length) bad(at + ': "presets" must list at least one preset id.');
      else g.presets.forEach((id) => { if (!presetIds.has(id)) bad(at + ': preset id "' + id + '" does not exist.'); });
      if (g.budgetMinutes != null && (typeof g.budgetMinutes !== 'number' || !isFinite(g.budgetMinutes) || g.budgetMinutes < 0)) bad(at + ': budgetMinutes must be null or a number of minutes.');
      if (g.destinationGroup != null && (!groupIds.has(g.destinationGroup) || g.destinationGroup === g.id)) bad(at + ': destinationGroup must be the id of a different group.');
      if (g.budgetMinutes != null && g.destinationGroup == null) bad(at + ': a group with a budget needs a destinationGroup.');
    });
    if (d.startGroup != null && !groupIds.has(d.startGroup)) bad('startGroup "' + d.startGroup + '" is not a group id.');

    const schedIds = new Set();
    if (d.schedules !== undefined && !Array.isArray(d.schedules)) bad('"schedules" must be a list.');
    (Array.isArray(d.schedules) ? d.schedules : []).forEach((x, i) => {
      const at = 'Schedule #' + (i + 1) + (x && x.name ? ' "' + x.name + '"' : '');
      if (!isObj(x)) { bad(at + ' is not an object.'); return; }
      if (typeof x.id !== 'string' || !ID_PATTERN.test(x.id)) bad(at + ': the id must be 1-64 letters, digits or _ - . :');
      else if (schedIds.has(x.id)) bad(at + ': the id "' + x.id + '" is used twice.'); else schedIds.add(x.id);
      if (x.effect !== 'block' && x.effect !== 'override') bad(at + ': effect must be "block" or "override".');
      if (!Array.isArray(x.days) || !x.days.length || x.days.some((n) => !Number.isInteger(n) || n < 0 || n > 6)) bad(at + ': days must be numbers 0 (Sunday) to 6 (Saturday).');
      if (parseHM(x.start) == null || parseHM(x.end) == null) bad(at + ': start and end must look like "09:00".');
      if (!Array.isArray(x.groups) || !x.groups.length || x.groups.some((id) => !groupIds.has(id))) bad(at + ': groups must list existing group ids.');
    });

    const remIds = new Set();
    if (d.reminders !== undefined && !Array.isArray(d.reminders)) bad('"reminders" must be a list.');
    (Array.isArray(d.reminders) ? d.reminders : []).forEach((x, i) => {
      const at = 'Reminder #' + (i + 1) + (x && x.name ? ' "' + x.name + '"' : '');
      if (!isObj(x)) { bad(at + ' is not an object.'); return; }
      if (typeof x.id !== 'string' || !ID_PATTERN.test(x.id)) bad(at + ': the id must be 1-64 letters, digits or _ - . :');
      else if (remIds.has(x.id)) bad(at + ': the id "' + x.id + '" is used twice.'); else remIds.add(x.id);
      try { cleanReminder(x); } catch (e) { bad(at + ': ' + e.message); }
    });
    return errs;
  }

  function defaultConfig() {
    const presets = {};
    D.presets.forEach((p) => { presets[p.id] = { id: p.id, name: p.name, settings: normalizeSettings(on(p.on)) }; });
    const groups = {};
    D.groups.forEach((g) => {
      const presetIds = (g.presets || []).filter((id) => presets[id]);
      groups[g.id] = {
        id: g.id, name: g.name, presetIds, activePresetId: presetIds[0],
        budgetMs: g.budgetMinutes == null ? null : Math.round(g.budgetMinutes * 60000),
        destinationGroupId: g.destinationGroup || null
      };
    });
    const st = D.settings || {};
    return {
      presets,
      presetOrder: D.presets.map((p) => p.id),
      groups,
      groupOrder: D.groups.map((g) => g.id),
      schedules: (D.schedules || []).map((x) => ({
        id: x.id, name: String(x.name || '').trim().slice(0, 40) || (x.effect === 'block' ? 'Block' : 'Allow'),
        enabled: x.enabled !== false, effect: x.effect, days: x.days.slice(), start: x.start, end: x.end, groupIds: x.groups.slice()
      })),
      resetTime: parseHM(st.resetTime) != null && parseHM(st.resetTime) < 1440 ? st.resetTime : '00:00',
      lockWhileRestricted: st.lockWhileRestricted !== false,
      reminders: (D.reminders || []).map(cleanReminder),
      ui: {
        textSize: TEXT_SIZE_KEYS.includes(st.textSize) ? st.textSize : DEFAULT_TEXT_SIZE,
        timeFormat: TIME_FORMAT_KEYS.includes(st.timeFormat) ? st.timeFormat : DEFAULT_TIME_FORMAT,
        squareCorners: DEFAULT_SQUARE
      }
    };
  }

  // ---------------------------------------------------------------- time display / input
  const pad2 = (n) => String(n).padStart(2, '0');

  // Minutes since midnight -> display text. 1440 (end of day) shows as 24:00 / 12:00 AM.
  // opts.compact drops ":00" in 12-hour mode ("6 AM"), for narrow axis labels.
  function formatMinutes(min, fmt, opts) {
    const end = min >= 1440;
    const m = ((Math.round(min) % 1440) + 1440) % 1440;
    const h = Math.floor(m / 60), mi = m % 60;
    if (fmt === '12h') {
      const h12 = h % 12 || 12;
      const ap = h < 12 ? 'AM' : 'PM';
      return (opts && opts.compact && mi === 0 ? String(h12) : h12 + ':' + pad2(mi)) + ' ' + ap;
    }
    return end ? '24:00' : pad2(h) + ':' + pad2(mi);
  }

  // Stored "HH:MM" -> display text (unparseable values are shown unchanged).
  function formatHM(str, fmt) {
    const m = parseHM(str);
    return m == null ? String(str) : formatMinutes(m, fmt);
  }

  // Minutes -> the parts a time picker shows: { hour, minute, period } with hour 1-12 and
  // period 'AM'/'PM' in 12-hour mode, hour 0-23 and period null in 24-hour mode.
  function timeParts(min, fmt) {
    const m = ((Math.round(min) % 1440) + 1440) % 1440;
    const h = Math.floor(m / 60), mi = m % 60;
    return fmt === '12h' ? { hour: h % 12 || 12, minute: mi, period: h < 12 ? 'AM' : 'PM' } : { hour: h, minute: mi, period: null };
  }

  // Picker parts -> stored "HH:MM" (or null if invalid).
  function partsToHM(hour, minute, period) {
    let h = Number(hour), mi = Number(minute);
    if (!Number.isInteger(h) || !Number.isInteger(mi) || mi < 0 || mi > 59) return null;
    if (period === 'AM' || period === 'PM') {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (period === 'PM' ? 12 : 0);
    } else if (h < 0 || h > 23) return null;
    return pad2(h) + ':' + pad2(mi);
  }

  // Typed text in either format -> stored "HH:MM", or null. Accepts "18:30", "6:30 PM",
  // "6pm", "6:30p.m.", "12 am", "0630".
  function parseTimeText(text) {
    const t = String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
    let m = /^(\d{1,2})(?::?(\d{2}))? ?([ap])\.? ?m?\.?$/.exec(t);
    if (m) return partsToHM(+m[1], m[2] ? +m[2] : 0, m[3] === 'a' ? 'AM' : 'PM');
    m = /^(\d{1,2}):(\d{2})$/.exec(t) || /^(\d{2})(\d{2})$/.exec(t);
    if (m) return partsToHM(+m[1], +m[2], null);
    return null;
  }

  // ---------------------------------------------------------------- time helpers
  // All wall-clock maths goes through the local Date constructor so that the user's
  // timezone and DST transitions are handled by the platform.

  function parseHM(s) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
    if (!m) return null;
    const h = +m[1], mi = +m[2];
    if (mi > 59 || h > 24 || (h === 24 && mi !== 0)) return null;
    return h * 60 + mi;
  }

  function localMidnight(ms, dayOffset) {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + (dayOffset || 0));
  }

  // Wall-clock time `minutes` after local midnight of the date of `dayDate`.
  function atMinutes(dayDate, minutes) {
    return new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), Math.floor(minutes / 60), minutes % 60, 0, 0).getTime();
  }

  function nextBoundary(after, resetTime) {
    const m = parseHM(resetTime) % 1440;
    let c = atMinutes(localMidnight(after, 0), m);
    if (c <= after) c = atMinutes(localMidnight(after, 1), m);
    return c;
  }

  function periodStartFor(now, resetTime) {
    const m = parseHM(resetTime) % 1440;
    let c = atMinutes(localMidnight(now, 0), m);
    if (c > now) c = atMinutes(localMidnight(now, -1), m);
    return c;
  }

  function uid(prefix) {
    const r = (root.crypto && root.crypto.randomUUID) ? root.crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
    return prefix + '_' + r;
  }

  function normalizeSettings(settings) {
    const out = {};
    TOGGLES.forEach((k) => { out[k] = !!(settings && settings[k] === true); });
    return out;
  }

  // ---------------------------------------------------------------- saved setups ("profiles")
  // A setup is a named snapshot of the whole configuration (presets, groups, budgets, schedules,
  // reset time, lock, text size, time format). Several people can share one browser, each with
  // their own setup; "my default" is the setup "Restore my default" goes back to. Usage history,
  // password protection and the live group/preset choice are not part of a setup.
  const MAX_PROFILES = 20;

  function emptyProfiles() { return { order: [], items: {}, defaultId: null, activeId: null, activeKey: null }; }
  function validProfiles(p) {
    return !!p && typeof p === 'object' && Array.isArray(p.order) && p.items && typeof p.items === 'object' &&
      p.order.every((id) => p.items[id] && typeof p.items[id].name === 'string' && p.items[id].config);
  }

  // The configuration part of a state, in the shape the Control Panel edits and saveConfig takes.
  function configOf(s) {
    const groups = {};
    s.groupOrder.forEach((id) => {
      const g = s.groups[id];
      groups[id] = { id: g.id, name: g.name, presetIds: g.presetIds.slice(), budgetMs: g.budgetMs, destinationGroupId: g.destinationGroupId };
    });
    return structuredClone({
      presets: s.presets, presetOrder: s.presetOrder, groups, groupOrder: s.groupOrder,
      schedules: s.schedules, resetTime: s.resetTime, lockWhileRestricted: s.lockWhileRestricted,
      textSize: (s.ui && s.ui.textSize) || DEFAULT_TEXT_SIZE,
      timeFormat: (s.ui && s.ui.timeFormat) || DEFAULT_TIME_FORMAT,
      squareCorners: (s.ui && SQUARE_KEYS.includes(s.ui.squareCorners)) ? s.ui.squareCorners : DEFAULT_SQUARE,
      showAdvanced: !!(s.ui && s.ui.showAdvanced === true),
      reminders: Array.isArray(s.reminders) ? s.reminders : []
    });
  }
  const configKey = (s) => JSON.stringify(configOf(s));

  // ---------------------------------------------------------------- state creation / migration

  // Migration: an existing install only has flat toggle keys in storage. They become the
  // first preset (inside the first group) so nothing changes for existing users.
  function createInitialState(flat, now) {
    const pid = uid('p');
    const gid = uid('g');
    return {
      v: VERSION,
      presets: { [pid]: { id: pid, name: 'Default', settings: normalizeSettings(flat) } },
      presetOrder: [pid],
      groups: { [gid]: { id: gid, name: 'Default', presetIds: [pid], activePresetId: pid, budgetMs: null, destinationGroupId: null } },
      groupOrder: [gid],
      userGroupId: gid,
      activeGroupId: gid,
      resetTime: '00:00',
      lockWhileRestricted: true,
      schedules: [],
      reminders: [],
      reminderState: {},
      reminderFeed: [],
      usage: { periodStart: periodStartFor(now, '00:00'), nextResetAt: nextBoundary(now, '00:00'), perGroup: {}, history: [] },
      tracker: { coveredUntil: 0, tabs: {} },
      lastApplied: null,
      ui: { textSize: DEFAULT_TEXT_SIZE, timeFormat: DEFAULT_TIME_FORMAT, squareCorners: DEFAULT_SQUARE, showAdvanced: false },
      security: { enabled: false, protectSwitching: true },
      profiles: emptyProfiles(),
      onboarding: false
    };
  }

  // Fresh install (no previous settings at all): the two ready-to-use default groups.
  // `onboarding` makes the popup / Control Panel offer the choice of starting group once.
  function createDefaultState(now) {
    const c = defaultConfig();
    return {
      v: VERSION,
      presets: c.presets, presetOrder: c.presetOrder,
      groups: c.groups, groupOrder: c.groupOrder,
      userGroupId: START_GROUP_ID,
      activeGroupId: START_GROUP_ID,
      resetTime: c.resetTime,
      lockWhileRestricted: c.lockWhileRestricted,
      schedules: c.schedules,
      reminders: c.reminders,
      reminderState: Object.fromEntries(c.reminders.map((r) => [r.id, { lastAt: now }])),
      reminderFeed: [],
      usage: { periodStart: periodStartFor(now, c.resetTime), nextResetAt: nextBoundary(now, c.resetTime), perGroup: {}, history: [] },
      tracker: { coveredUntil: 0, tabs: {} },
      lastApplied: null,
      ui: Object.assign({}, c.ui, { showAdvanced: false }),
      security: { enabled: false, protectSwitching: true },
      profiles: emptyProfiles(),
      onboarding: true
    };
  }

  // Adds fields introduced after the state format was first released. Purely additive:
  // nothing existing is changed or removed. Returns true if anything was added.
  function upgradeState(state) {
    let changed = false;
    if (!state.ui || typeof state.ui !== 'object') { state.ui = {}; changed = true; }
    if (!TEXT_SIZE_KEYS.includes(state.ui.textSize)) { state.ui.textSize = DEFAULT_TEXT_SIZE; changed = true; }
    if (!TIME_FORMAT_KEYS.includes(state.ui.timeFormat)) { state.ui.timeFormat = DEFAULT_TIME_FORMAT; changed = true; }
    if (!SQUARE_KEYS.includes(state.ui.squareCorners)) { state.ui.squareCorners = DEFAULT_SQUARE; changed = true; }
    // Whether the Control Panel shows the Advanced section (display only, see ADVANCED_DEFS).
    if (typeof state.ui.showAdvanced !== 'boolean') { state.ui.showAdvanced = false; changed = true; }
    // The default "Deep Focus" preset gained notification blocking. Turn it on only for a
    // Deep Focus that is still exactly as shipped (saved before the setting existed); a
    // preset the user changed is never touched.
    const deep = state.presets && state.presets[LEGACY_DEEP_FOCUS_ID];
    if (deep && deep.settings && !('blockNotifications' in deep.settings)) {
      const shipped = normalizeSettings(on(LEGACY_DEEP_FOCUS_V1));
      if (BASE_TOGGLES.every((k) => k === 'blockNotifications' || (deep.settings[k] === true) === shipped[k])) {
        deep.settings = normalizeSettings(on(LEGACY_DEEP_FOCUS));
        changed = true;
      }
    }
    if (!state.security || typeof state.security !== 'object') { state.security = { enabled: false, protectSwitching: true }; changed = true; }
    if (!validProfiles(state.profiles)) { state.profiles = emptyProfiles(); changed = true; }
    if (typeof state.onboarding !== 'boolean') { state.onboarding = false; changed = true; } // existing users are not onboarded again
    // Reminders (2.4). The active setup's fingerprint gains the (empty) reminder list too, so a
    // setup that was unchanged before the update still shows as unchanged.
    if (!Array.isArray(state.reminders)) {
      state.reminders = [];
      changed = true;
      const P = state.profiles;
      if (P && typeof P.activeKey === 'string') {
        try { const k = JSON.parse(P.activeKey); if (k && typeof k === 'object' && !('reminders' in k)) { k.reminders = []; P.activeKey = JSON.stringify(k); } }
        catch (e) { /* unreadable fingerprint: the setup just shows as changed */ }
      }
    }
    if (!state.reminderState || typeof state.reminderState !== 'object' || Array.isArray(state.reminderState)) { state.reminderState = {}; changed = true; }
    if (!Array.isArray(state.reminderFeed)) { state.reminderFeed = []; changed = true; }
    return changed;
  }

  // ---------------------------------------------------------------- timeline

  // Concrete [start, end) intervals (epoch ms) of a schedule around `now`. A schedule
  // belongs to the day it starts on: 22:00-02:00 on Mon runs Mon 22:00 -> Tue 02:00.
  // start === end means "all day".
  function occurrences(s, now) {
    const sm = parseHM(s.start), em = parseHM(s.end);
    if (sm == null || em == null) return [];
    const out = [];
    for (let off = -1; off <= 8; off++) {
      const d = localMidnight(now, off);
      if (!s.days.includes(d.getDay())) continue;
      let st, en;
      if (sm === em) { st = atMinutes(d, 0); en = atMinutes(localMidnight(now, off + 1), 0); }
      else {
        st = atMinutes(d, sm);
        en = em > sm ? atMinutes(d, em) : atMinutes(localMidnight(now, off + 1), em);
      }
      out.push([st, en]);
    }
    return out;
  }

  function isScheduleActive(s, now) {
    return !!s.enabled && occurrences(s, now).some(([st, en]) => st <= now && now < en);
  }

  // Conflict resolution (explicit and predictable): schedules never "vote".
  //   - ANY active block schedule for a group blocks it (block always beats override).
  //   - otherwise ANY active override schedule overrides the budget.
  //   - schedules of the same kind simply union.
  function timelineFor(state, gid, now) {
    const blockedBy = [], overrideBy = [];
    state.schedules.forEach((s) => {
      if (!s.groupIds.includes(gid) || !isScheduleActive(s, now)) return;
      (s.effect === 'block' ? blockedBy : overrideBy).push(s);
    });
    return { blockedBy, overrideBy, blocked: blockedBy.length > 0, override: overrideBy.length > 0 && blockedBy.length === 0 };
  }

  function boundaryTimes(state, now, limit) {
    const set = new Set();
    state.schedules.forEach((s) => {
      if (!s.enabled) return;
      occurrences(s, now).forEach(([st, en]) => { if (st > now) set.add(st); if (en > now) set.add(en); });
    });
    return Array.from(set).sort((a, b) => a - b).slice(0, limit || 200);
  }

  // First boundary at which `key` ('blocked' | 'override') is no longer true for the group.
  function timelineEndsAt(state, gid, now, key) {
    for (const t of boundaryTimes(state, now, 200)) {
      if (!timelineFor(state, gid, t)[key]) return t;
    }
    return null;
  }

  // ---------------------------------------------------------------- timeline view helpers
  // Pure helpers used by the visual timeline editor (options page). They never change the
  // rules above, they only describe the same schedules per weekday so conflicts can be shown.

  // Normalised minute range of a schedule: start/end in minutes, `end` may be <= `start`
  // (crossing midnight). "start === end" (all day) is returned as 0..1440 and an end of
  // 00:00 after a later start is returned as 1440.
  function virtualRange(s) {
    const sm = parseHM(s.start), em = parseHM(s.end);
    if (sm == null || em == null) return null;
    if (sm === em) return { sm: 0, em: 1440, crossing: false, allDay: true };
    if (em === 0) return { sm, em: 1440, crossing: false, allDay: false };
    return { sm, em, crossing: em < sm, allDay: false };
  }

  // Pieces of schedule `s` that are visible on weekday `day` (0 = Sunday), in minutes since
  // local midnight. A schedule crossing midnight yields a 'head' on its start day and a
  // 'tail' on the following day. kind: 'full' | 'head' | 'tail'.
  function daySegments(s, day) {
    const r = virtualRange(s);
    if (!r) return [];
    const out = [];
    if ((s.days || []).includes(day)) {
      if (!r.crossing) out.push({ from: r.sm, to: r.em, kind: 'full', allDay: r.allDay });
      else out.push({ from: r.sm, to: 1440, kind: 'head', allDay: false });
    }
    if (r.crossing && (s.days || []).includes((day + 6) % 7)) out.push({ from: 0, to: r.em, kind: 'tail', allDay: false });
    return out;
  }

  // What the timeline does to one group over one weekday: a list of non-overlapping
  // { from, to, state } pieces covering 0..1440. state: 'blocked' | 'override' | 'free'.
  // A block always beats an override, exactly like timelineFor().
  function dayStates(schedules, groupId, day) {
    const segs = [];
    schedules.forEach((s) => {
      if (s.enabled === false || !(s.groupIds || []).includes(groupId)) return;
      daySegments(s, day).forEach((g) => segs.push({ from: g.from, to: g.to, effect: s.effect }));
    });
    const cuts = new Set([0, 1440]);
    segs.forEach((g) => { cuts.add(g.from); cuts.add(g.to); });
    const pts = Array.from(cuts).sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const from = pts[i], to = pts[i + 1];
      const cover = segs.filter((g) => g.from <= from && g.to >= to);
      const state = cover.some((g) => g.effect === 'block') ? 'blocked' : cover.length ? 'override' : 'free';
      const last = out[out.length - 1];
      if (last && last.state === state) last.to = to; else out.push({ from, to, state });
    }
    return out;
  }

  // Overlaps between enabled schedules that apply to the same group, across the whole week.
  //   kind 'conflict': a block overlaps an allow (the block wins, the allow does nothing there)
  //   kind 'overlap' : two schedules with the same effect overlap (harmless, but redundant)
  // Returns [{ groupId, a, b, kind, items: [{ day, from, to }] }] with a/b schedule ids.
  function findConflicts(schedules) {
    const live = schedules.filter((s) => s.enabled !== false);
    const found = new Map();
    for (let day = 0; day < 7; day++) {
      const segs = [];
      live.forEach((s) => daySegments(s, day).forEach((g) => (s.groupIds || []).forEach((gid) => segs.push({ s, gid, from: g.from, to: g.to }))));
      for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) {
          const x = segs[i], y = segs[j];
          if (x.gid !== y.gid || x.s.id === y.s.id) continue;
          const from = Math.max(x.from, y.from), to = Math.min(x.to, y.to);
          if (from >= to) continue;
          const [a, b] = x.s.id < y.s.id ? [x.s, y.s] : [y.s, x.s];
          const key = x.gid + '|' + a.id + '|' + b.id;
          if (!found.has(key)) found.set(key, { groupId: x.gid, a: a.id, b: b.id, kind: a.effect === b.effect ? 'overlap' : 'conflict', items: [] });
          const item = found.get(key).items;
          if (!item.some((t) => t.day === day && t.from === from && t.to === to)) item.push({ day, from, to });
        }
      }
    }
    return Array.from(found.values());
  }


  // ---------------------------------------------------------------- reminders
  // Two kinds, both part of the configuration (saved with the universal Save, kept in setups,
  // backups and defaults.js) and both purely informational: they never change which group or
  // preset is active, so the restriction lock does not care about them.
  //   kind 'time'     : a message at a clock time, once on a date ("date") or on chosen weekdays.
  //   kind 'interval' : a repeating message every `everyMinutes` minutes inside a daily time
  //                     window (days + start/end like a timeline schedule; start === end = all
  //                     day). Counting starts at the window start, so with 09:00-17:00 every 25
  //                     minutes the messages come at 09:25, 09:50, 10:15 ... Optionally only while
  //                     YouTube is actually being used.
  // Runtime bookkeeping (when each reminder was last checked, the recent messages) lives in
  // state.reminderState / state.reminderFeed and is never part of the configuration.
  const REMINDER_KINDS = ['time', 'interval'];
  const MAX_REMINDERS = 100;
  const REMINDER_MESSAGE_MAX = 300;
  const REMINDER_EVERY_MIN = 1, REMINDER_EVERY_MAX = 1440;
  const REMINDER_GRACE_MS = 3 * 60000;   // a repeating reminder more than this late is skipped
  const REMINDER_LOOKBACK_MS = 8 * 86400000;
  const REMINDER_FEED_MAX = 20;
  const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

  // "YYYY-MM-DD" -> local midnight Date, or null.
  function parseDate(s) {
    const m = DATE_PATTERN.exec(String(s || ''));
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null;
  }
  function dateString(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  // Validates and normalises one reminder. Throws a user-facing Error when it can't be used.
  // The result only has the fields of its kind, always in the same order.
  function cleanReminder(r) {
    if (!r || typeof r !== 'object') fail('A reminder is damaged.');
    const kind = r.kind;
    if (!REMINDER_KINDS.includes(kind)) fail('Choose a reminder type.');
    const id = typeof r.id === 'string' && ID_PATTERN.test(r.id) && !(r.id in Object.prototype) ? r.id : uid('r');
    const message = String(r.message == null ? '' : r.message).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, REMINDER_MESSAGE_MAX).trim();
    const label = String(r.name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40).trim();
    if (!message) fail(label ? 'Reminder "' + label + '" has no message yet. Write the message it should show.' : 'A reminder has no message yet. Write the message it should show.');
    const days = Array.from(new Set((Array.isArray(r.days) ? r.days : []).map(Number))).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
    const enabled = r.enabled !== false;
    // Which groups the reminder belongs to. It only speaks while one of them is the active group.
    // No groups (the default, and how reminders from before 2.5 are) = every group.
    const groupIds = Array.from(new Set((Array.isArray(r.groupIds) ? r.groupIds : []).filter((g) => typeof g === 'string' && ID_PATTERN.test(g) && !(g in Object.prototype))));
    const withGroups = (x) => (groupIds.length ? Object.assign(x, { groupIds }) : x);
    if (kind === 'time') {
      const tm = parseHM(r.time);
      if (tm == null || tm >= 1440) fail('Reminder "' + (label || 'Reminder') + '": enter a valid time.');
      let date = null;
      if (r.date != null && r.date !== '') {
        if (!parseDate(r.date)) fail('Reminder "' + (label || 'Reminder') + '": enter a valid date.');
        date = String(r.date);
      } else if (!days.length) fail('Reminder "' + (label || 'Reminder') + '": choose a date or at least one day.');
      return withGroups({ id, name: label || 'Reminder', enabled, kind, message, time: pad2(Math.floor(tm / 60)) + ':' + pad2(tm % 60), date, days: date ? [] : days });
    }
    const every = Number(r.everyMinutes);
    if (!Number.isInteger(every) || every < REMINDER_EVERY_MIN || every > REMINDER_EVERY_MAX) {
      fail('Repeating message "' + (label || 'Untitled') + '": the interval must be a whole number of minutes from ' + REMINDER_EVERY_MIN + ' to ' + REMINDER_EVERY_MAX + '.');
    }
    if (!days.length) fail('Repeating message "' + (label || 'Untitled') + '": choose at least one day.');
    const sm = parseHM(r.start), em = parseHM(r.end);
    if (sm == null || em == null || sm >= 1440 || em > 1440) fail('Repeating message "' + (label || 'Untitled') + '": enter valid start and end times.');
    const hm = (m) => pad2(Math.floor((m % 1440) / 60)) + ':' + pad2(m % 60);
    return withGroups({ id, name: label || 'Every ' + every + ' min', enabled, kind, message, everyMinutes: every, days,
      start: hm(sm), end: em === 1440 ? '00:00' : hm(em), onlyWhileWatching: r.onlyWhileWatching === true });
  }

  // Concrete [start, end] window (epoch ms) of an interval reminder that starts on the local day
  // `day`, or null if it doesn't run that day. Same rules as the timeline: equal times = all
  // day, an end earlier than the start runs into the next day.
  function reminderWindow(r, day) {
    if (!r.days.includes(day.getDay())) return null;
    const sm = parseHM(r.start), em = parseHM(r.end);
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
    if (sm === em) return [atMinutes(day, 0), atMinutes(next, 0)];
    return [atMinutes(day, sm), em > sm ? atMinutes(day, em) : atMinutes(next, em)];
  }

  // The first moment after `after` at which reminder `r` speaks, or null (none within 8 days,
  // or a one-time reminder that is over). Ignores `enabled`.
  function reminderNextAfter(r, after) {
    if (r.kind === 'time') {
      const tm = parseHM(r.time);
      if (r.date) {
        const d = parseDate(r.date);
        const t = d ? atMinutes(d, tm) : null;
        return t != null && t > after ? t : null;
      }
      for (let off = 0; off <= 8; off++) {
        const d = localMidnight(after, off);
        if (!r.days.includes(d.getDay())) continue;
        const t = atMinutes(d, tm);
        if (t > after) return t;
      }
      return null;
    }
    const step = r.everyMinutes * 60000;
    for (let off = -1; off <= 8; off++) {
      const w = reminderWindow(r, localMidnight(after, off));
      if (!w || w[1] <= after) continue;
      const k = Math.max(1, Math.floor((after - w[0]) / step) + 1);
      const t = w[0] + k * step;
      if (t <= w[1]) return t;
    }
    return null;
  }

  // The latest moment t with from < t <= to at which reminder `r` speaks, or null.
  function reminderLastIn(r, from, to) {
    if (to <= from) return null;
    if (r.kind === 'time') {
      const tm = parseHM(r.time);
      if (r.date) {
        const d = parseDate(r.date);
        const t = d ? atMinutes(d, tm) : null;
        return t != null && t > from && t <= to ? t : null;
      }
      for (let off = 0; off >= -8; off--) {
        const d = localMidnight(to, off);
        if (!r.days.includes(d.getDay())) continue;
        const t = atMinutes(d, tm);
        if (t <= to) return t > from ? t : null;
      }
      return null;
    }
    const step = r.everyMinutes * 60000;
    for (let off = 0; off >= -9; off--) {
      const w = reminderWindow(r, localMidnight(to, off));
      if (!w || w[0] >= to) continue;
      const k = Math.floor((Math.min(w[1], to) - w[0]) / step);
      if (k < 1) { if (w[0] <= from) return null; continue; }
      const t = w[0] + k * step;
      return t > from ? t : null;
    }
    return null;
  }

  // After the reminder list was replaced: a new or changed reminder starts counting from `now`,
  // so it never fires for a moment that passed before it was saved (and does fire for the first
  // moment after it, however soon). Unchanged reminders keep their bookkeeping.
  function baselineReminders(state, oldList, now) {
    if (!state.reminderState || typeof state.reminderState !== 'object') state.reminderState = {};
    const before = {};
    (oldList || []).forEach((r) => { before[r.id] = JSON.stringify(r); });
    (state.reminders || []).forEach((r) => {
      if (before[r.id] !== JSON.stringify(r) || !state.reminderState[r.id]) state.reminderState[r.id] = { lastAt: now };
    });
  }

  // Removes references to groups that no longer exist. A reminder left with none speaks for
  // every group (it is never silently lost).
  function pruneReminderGroups(r, groups) {
    if (!r.groupIds || !r.groupIds.length) return r;
    const ids = r.groupIds.filter((g) => Object.prototype.hasOwnProperty.call(groups, g));
    const out = Object.assign({}, r);
    if (ids.length) out.groupIds = ids; else delete out.groupIds;
    return out;
  }
  const speaksFor = (r, gid) => !r.groupIds || !r.groupIds.length || r.groupIds.includes(gid);

  // The enabled reminder that speaks next: { id, name, at } or null.
  function nextReminder(state, now, gid) {
    let best = null;
    (state.reminders || []).forEach((r) => {
      if (r.enabled === false || (gid && !speaksFor(r, gid))) return;
      const t = reminderNextAfter(r, now);
      if (t != null && (!best || t < best.at)) best = { id: r.id, name: r.name, at: t };
    });
    return best;
  }

  // Is YouTube being used right now (a tab reported activity recently)?
  function isWatching(state, now) {
    const tabs = (state.tracker && state.tracker.tabs) || {};
    return Object.keys(tabs).some((id) => tabs[id].a && now - tabs[id].t <= GAP_MAX_MS);
  }

  // A one-time reminder whose moment has passed AND was already checked after that moment
  // (shown, or disabled): nothing is left to do for it. One that was missed while the browser
  // was closed is not finished: it is still shown when the browser starts.
  function isFinishedOnce(state, r, now) {
    if (r.kind !== 'time' || !r.date) return false;
    const d = parseDate(r.date), tm = parseHM(r.time);
    if (!d || tm == null) return false;
    const at = atMinutes(d, tm);
    const rec = state.reminderState && state.reminderState[r.id];
    return at <= now && !!rec && typeof rec.lastAt === 'number' && rec.lastAt >= at;
  }

  // Which reminders are due now. Updates the bookkeeping in `state` (a working copy) and returns
  // [{ id, name, message, at, late }] to show. A reminder is checked over the time since its last
  // check, so nothing is shown twice and a reminder added or edited now never fires for a time
  // that already passed. After the browser was closed: a one-time reminder is still shown (marked
  // late), a repeating one that is more than a few minutes late is skipped.
  function collectDueReminders(state, now) {
    if (!state.reminderState || typeof state.reminderState !== 'object') state.reminderState = {};
    if (!Array.isArray(state.reminderFeed)) state.reminderFeed = [];
    const rs = state.reminderState;
    const watching = isWatching(state, now);
    const gid = state.activeGroupId;
    const out = [];
    const ids = new Set();
    (state.reminders || []).forEach((r) => {
      ids.add(r.id);
      const rec = rs[r.id];
      if (!rec || typeof rec.lastAt !== 'number' || rec.lastAt > now) { rs[r.id] = { lastAt: now }; return; }
      const from = Math.max(rec.lastAt, now - REMINDER_LOOKBACK_MS);
      rec.lastAt = now;
      if (r.enabled === false) return;
      const t = reminderLastIn(r, from, now);
      if (t == null) return;
      const late = now - t > REMINDER_GRACE_MS;
      if (late && !(r.kind === 'time' && r.date)) return;
      if (r.kind === 'interval' && r.onlyWhileWatching && !watching) return;
      if (!speaksFor(r, gid)) return; // belongs to other groups: not the active one now
      out.push({ id: r.id, name: r.name, message: r.message, at: t, late });
    });
    Object.keys(rs).forEach((id) => { if (!ids.has(id)) delete rs[id]; });
    out.forEach((x) => state.reminderFeed.unshift({ id: x.id, name: x.name, message: x.message, at: x.at, shownAt: now }));
    if (state.reminderFeed.length > REMINDER_FEED_MAX) state.reminderFeed.length = REMINDER_FEED_MAX;
    return out;
  }

  // ---------------------------------------------------------------- group availability + rules

  function groupStatus(state, gid, now) {
    const g = state.groups[gid];
    const tl = timelineFor(state, gid, now);
    const limited = g.budgetMs != null;
    const usedMs = state.usage.perGroup[gid] || 0;
    const exhausted = limited && usedMs >= g.budgetMs;
    const blocked = tl.blocked;
    const override = tl.override;
    const available = !blocked && (!exhausted || override);
    let reason = null;
    if (blocked) reason = 'blocked by timeline';
    else if (exhausted && !override) reason = 'daily budget used up';
    return {
      id: gid, name: g.name, limited, budgetMs: g.budgetMs, usedMs,
      remainingMs: limited ? Math.max(0, g.budgetMs - usedMs) : null,
      exhausted, blocked, override, available, reason,
      blockedBy: tl.blockedBy.map((s) => s.name),
      overrideBy: tl.overrideBy.map((s) => s.name),
      blockedUntil: blocked ? timelineEndsAt(state, gid, now, 'blocked') : null,
      overrideUntil: override ? timelineEndsAt(state, gid, now, 'override') : null
    };
  }

  // Which group must be active. Starts from the group the user wants (userGroupId) and
  // follows destination groups while the current candidate is unavailable. `excluded`
  // lets callers simulate "what if this group were exhausted".
  function resolve(state, now, startId, excluded) {
    const ex = excluded || new Set();
    const avail = (id) => !!state.groups[id] && !ex.has(id) && groupStatus(state, id, now).available;
    let g = startId === undefined ? state.userGroupId : startId;
    if (g != null && !state.groups[g]) g = state.groupOrder[0];
    const seen = [];
    while (g && !seen.includes(g)) {
      if (avail(g)) return { groupId: g, degraded: false };
      seen.push(g);
      g = state.groups[g].destinationGroupId;
    }
    for (const id of state.groupOrder) if (avail(id)) return { groupId: id, degraded: false };
    // Nothing is available at all (e.g. every group blocked): configuration problem.
    // Some group must stay active so settings keep applying; prefer the destination.
    return { groupId: seen.length > 1 ? seen[1] : seen[0] || null, degraded: true };
  }

  function rollPeriod(state, now) {
    const u = state.usage;
    if (now < u.nextResetAt) return false;
    u.history.unshift({ start: u.periodStart, perGroup: u.perGroup });
    u.history.length = Math.min(u.history.length, HISTORY_DAYS);
    u.periodStart = Math.max(u.nextResetAt, periodStartFor(now, state.resetTime));
    u.perGroup = {};
    u.nextResetAt = nextBoundary(now, state.resetTime);
    return true;
  }

  // Re-run every rule. Called after ANY change: heartbeat, schedule boundary alarm, reset,
  // startup, group switch, configuration edit. Returns true if the active group changed.
  function reevaluate(state, now) {
    rollPeriod(state, now);
    if (!state.groups[state.userGroupId]) state.userGroupId = state.groupOrder[0];
    const prev = state.activeGroupId;
    state.activeGroupId = resolve(state, now).groupId;
    const g = state.groups[state.activeGroupId];
    if (!g.presetIds.includes(g.activePresetId)) g.activePresetId = g.presetIds[0];
    return prev !== state.activeGroupId;
  }

  function effectiveSettings(state) {
    const g = state.groups[state.activeGroupId];
    // The active preset's settings plus the general square-corners choice: background.js writes
    // all of it to the flat storage keys, which is how square_corners.js learns about it.
    const out = normalizeSettings(state.presets[g.activePresetId].settings);
    out.squareCorners = SQUARE_KEYS.includes(state.ui && state.ui.squareCorners) ? state.ui.squareCorners : DEFAULT_SQUARE;
    return out;
  }

  function computeStatus(state, now) {
    const groups = {};
    state.groupOrder.forEach((id) => { groups[id] = groupStatus(state, id, now); });
    const active = state.groups[state.activeGroupId];
    const res = resolve(state, now);
    let nextGroupOnExpiry = null;
    if (active && active.budgetMs != null) {
      const r = resolve(state, now, active.destinationGroupId, new Set([state.activeGroupId]));
      if (r.groupId && r.groupId !== state.activeGroupId) nextGroupOnExpiry = r.groupId;
    }
    const nextTimeline = boundaryTimes(state, now, 1)[0] || null;
    return {
      now,
      activeGroupId: state.activeGroupId,
      activePresetId: active ? active.activePresetId : null,
      userGroupId: state.userGroupId,
      forced: state.activeGroupId !== state.userGroupId,
      degraded: res.degraded,
      groups,
      nextGroupOnExpiry,
      nextTimelineChangeAt: nextTimeline,
      nextResetAt: state.usage.nextResetAt,
      anyRestriction: Object.values(groups).some((g) => !g.available),
      nextReminder: nextReminder(state, now, state.activeGroupId),
      // The next moment the rules need re-checking without any user/tab activity.
      nextWakeAt: Math.min(state.usage.nextResetAt, nextTimeline == null ? Infinity : nextTimeline)
    };
  }

  // ---------------------------------------------------------------- usage tracking

  function credit(state, s, e) {
    const gid = state.activeGroupId;
    let cur = s;
    while (cur < e) {
      if (cur >= state.usage.nextResetAt) rollPeriod(state, cur);
      const end = Math.min(e, state.usage.nextResetAt);
      state.usage.perGroup[gid] = (state.usage.perGroup[gid] || 0) + (end - cur);
      cur = end;
    }
  }

  // A tab reports "I am active / not active" at `now`. If its previous report was active
  // (and recent) the interval since then is claimed. Claims from several tabs are merged
  // with `coveredUntil`, so overlapping time is only counted once (interval union).
  function recordBeat(state, tabId, active, now) {
    const tr = state.tracker;
    const rec = tr.tabs[tabId];
    if (rec && rec.a && now >= rec.t && now - rec.t <= GAP_MAX_MS) {
      const start = Math.max(rec.t, tr.coveredUntil);
      if (now > start) credit(state, start, now);
      if (now > tr.coveredUntil) tr.coveredUntil = now;
    }
    if (active) tr.tabs[tabId] = { t: now, a: true };
    else delete tr.tabs[tabId];
    Object.keys(tr.tabs).forEach((id) => { if (now - tr.tabs[id].t > 3600000) delete tr.tabs[id]; });
  }

  function resetTracker(state) {
    state.tracker = { coveredUntil: 0, tabs: {} };
  }

  // ---------------------------------------------------------------- operations (all mutations)

  function fail(msg) { throw new Error(msg); }

  function cleanName(name, what, map, exceptId) {
    const n = String(name == null ? '' : name).trim().slice(0, 40);
    if (!n) fail(what + ' name cannot be empty.');
    for (const id of Object.keys(map)) {
      if (id !== exceptId && map[id].name.toLowerCase() === n.toLowerCase()) fail('A ' + what.toLowerCase() + ' named "' + n + '" already exists.');
    }
    return n;
  }

  function cleanProfileName(state, name, exceptId) {
    const n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 40).trim();
    if (!n) fail('Setup name cannot be empty.');
    const items = state.profiles.items;
    for (const id of state.profiles.order) {
      if (id !== exceptId && items[id].name.toLowerCase() === n.toLowerCase()) fail('A setup named "' + n + '" already exists.');
    }
    return n;
  }
  function freeProfileName(state, base) {
    const taken = new Set(state.profiles.order.map((id) => state.profiles.items[id].name.toLowerCase()));
    let n = String(base).slice(0, 40), i = 2;
    while (taken.has(n.toLowerCase())) { const suffix = ' ' + i++; n = String(base).slice(0, 40 - suffix.length) + suffix; }
    return n;
  }
  function getProfile(state, id) { return (state.profiles && state.profiles.items[id]) || fail('Setup not found.'); }

  // A copy of a configuration in which every preset, group and schedule has a fresh id.
  function remapConfigIds(cfg) {
    const c = structuredClone(cfg);
    const pm = {}, gm = {};
    c.presetOrder.forEach((id) => { pm[id] = uid('p'); });
    c.groupOrder.forEach((id) => { gm[id] = uid('g'); });
    const presets = {}, groups = {};
    c.presetOrder.forEach((id) => { presets[pm[id]] = Object.assign({}, c.presets[id], { id: pm[id] }); });
    c.groupOrder.forEach((id) => {
      const g = c.groups[id];
      groups[gm[id]] = Object.assign({}, g, { id: gm[id], presetIds: g.presetIds.map((p) => pm[p]).filter(Boolean),
        destinationGroupId: g.destinationGroupId && gm[g.destinationGroupId] ? gm[g.destinationGroupId] : null });
    });
    c.presets = presets; c.presetOrder = c.presetOrder.map((id) => pm[id]);
    c.groups = groups; c.groupOrder = c.groupOrder.map((id) => gm[id]);
    c.schedules = (c.schedules || []).map((x) => Object.assign({}, x, { id: uid('s'), groupIds: x.groupIds.map((g) => gm[g]).filter(Boolean) }));
    if (Array.isArray(c.reminders)) c.reminders = c.reminders.map((x) => Object.assign({}, x, { id: uid('r') }));
    return c;
  }

  function getPreset(state, id) { return state.presets[id] || fail('Preset not found.'); }
  function getGroup(state, id) { return state.groups[id] || fail('Group not found.'); }

  function newPreset(state, name, settings, groupId) {
    const id = uid('p');
    state.presets[id] = { id, name: cleanName(name, 'Preset', state.presets), settings: normalizeSettings(settings) };
    state.presetOrder.push(id);
    if (groupId) getGroup(state, groupId).presetIds.push(id);
    return id;
  }

  function cleanSchedule(state, s) {
    const days = Array.from(new Set((s.days || []).map(Number))).filter((d) => d >= 0 && d <= 6).sort();
    if (!days.length) fail('Select at least one day.');
    const groupIds = (s.groupIds || []).filter((id) => state.groups[id]);
    if (!groupIds.length) fail('Select at least one group.');
    if (parseHM(s.start) == null || parseHM(s.end) == null) fail('Enter valid start and end times.');
    if (s.effect !== 'block' && s.effect !== 'override') fail('Choose block or allow.');
    return {
      id: s.id || uid('s'),
      name: String(s.name || '').trim().slice(0, 40) || (s.effect === 'block' ? 'Block' : 'Allow'),
      enabled: s.enabled !== false,
      days, groupIds,
      start: String(s.start), end: String(s.end),
      effect: s.effect
    };
  }

  // `guarded` ops are configuration edits subject to the restriction lock.
  const OPS = {
    // ---- presets
    setSetting(state, { key, value }) {
      if (!TOGGLES.includes(key)) fail('Unknown setting.');
      const g = state.groups[state.activeGroupId];
      getPreset(state, g.activePresetId).settings[key] = !!value;
    },
    updatePresetSettings(state, { id, settings }) {
      getPreset(state, id).settings = normalizeSettings(settings);
    },
    createPreset(state, { name, copyFrom, groupId }) {
      const src = copyFrom ? getPreset(state, copyFrom).settings : {};
      return newPreset(state, name, src, groupId);
    },
    renamePreset(state, { id, name }) {
      getPreset(state, id).name = cleanName(name, 'Preset', state.presets, id);
    },
    duplicatePreset(state, { id }) {
      const p = getPreset(state, id);
      let name = p.name + ' copy', i = 2;
      while (Object.values(state.presets).some((x) => x.name.toLowerCase() === name.toLowerCase())) name = p.name + ' copy ' + i++;
      const nid = newPreset(state, name, p.settings);
      Object.values(state.groups).forEach((g) => { if (g.presetIds.includes(id)) g.presetIds.push(nid); });
      return nid;
    },
    deletePreset(state, { id }) {
      const p = getPreset(state, id);
      const blocker = Object.values(state.groups).find((g) => g.presetIds.includes(id) && g.presetIds.length === 1);
      if (blocker) fail('"' + p.name + '" is the only preset in group "' + blocker.name + '". Add another preset to that group first.');
      Object.values(state.groups).forEach((g) => {
        g.presetIds = g.presetIds.filter((x) => x !== id);
        if (g.activePresetId === id) g.activePresetId = g.presetIds[0];
      });
      delete state.presets[id];
      state.presetOrder = state.presetOrder.filter((x) => x !== id);
    },
    switchPreset(state, { presetId }, now) {
      const g = state.groups[state.activeGroupId];
      if (!g.presetIds.includes(presetId)) fail('That preset is not in the active group.');
      if (!groupStatus(state, g.id, now).available) fail('The active group is currently restricted.');
      g.activePresetId = presetId;
    },

    // ---- groups
    createGroup(state, { name, presetIds }) {
      const cleaned = cleanName(name, 'Group', state.groups);
      const id = uid('g');
      let ids = (presetIds || []).filter((p) => state.presets[p]);
      state.groups[id] = { id, name: cleaned, presetIds: ids, activePresetId: ids[0] || null, budgetMs: null, destinationGroupId: null };
      state.groupOrder.push(id);
      if (!ids.length) {
        const cur = state.groups[state.activeGroupId];
        // The starter preset is named after the preset it copies, never after the group,
        // so a group name can't be mistaken for a preset in the UI.
        const src = state.presets[cur.activePresetId];
        let pname = src.name + ' copy', n = 2;
        while (Object.values(state.presets).some((x) => x.name.toLowerCase() === pname.toLowerCase())) pname = src.name + ' copy ' + n++;
        const pid = newPreset(state, pname, src.settings, id);
        state.groups[id].activePresetId = pid;
      }
      return id;
    },
    updateGroup(state, args) {
      const g = getGroup(state, args.id);
      if (args.name !== undefined) g.name = cleanName(args.name, 'Group', state.groups, g.id);
      if (args.destinationGroupId !== undefined) {
        const d = args.destinationGroupId || null;
        if (d && (!state.groups[d] || d === g.id)) fail('Choose a different group as the destination.');
        g.destinationGroupId = d;
      }
      if (args.budgetMs !== undefined) {
        const b = args.budgetMs;
        if (b !== null && (typeof b !== 'number' || !isFinite(b) || b < 0)) fail('Invalid budget.');
        g.budgetMs = b === null ? null : Math.round(b);
      }
      if (g.budgetMs != null && !g.destinationGroupId) fail('Choose a destination group for when "' + g.name + '" runs out of time.');
    },
    setGroupPresets(state, { id, presetIds }) {
      const g = getGroup(state, id);
      const ids = state.presetOrder.filter((p) => presetIds.includes(p));
      if (!ids.length) fail('A group needs at least one preset.');
      g.presetIds = ids;
      if (!ids.includes(g.activePresetId)) g.activePresetId = ids[0];
    },
    deleteGroup(state, { id }) {
      getGroup(state, id);
      if (state.groupOrder.length <= 1) fail('You need at least one group.');
      delete state.groups[id];
      state.groupOrder = state.groupOrder.filter((x) => x !== id);
      Object.values(state.groups).forEach((g) => { if (g.destinationGroupId === id) g.destinationGroupId = null; });
      state.schedules.forEach((s) => { s.groupIds = s.groupIds.filter((x) => x !== id); });
      state.schedules = state.schedules.filter((s) => s.groupIds.length);
      if (state.userGroupId === id) state.userGroupId = state.groupOrder[0];
      // A budget without destination is not enforceable any more: drop the budget rather than keep a dead rule.
      Object.values(state.groups).forEach((g) => { if (g.budgetMs != null && !g.destinationGroupId) g.budgetMs = null; });
    },
    switchGroup(state, { groupId }, now) {
      const g = getGroup(state, groupId);
      if (!groupStatus(state, groupId, now).available) fail('"' + g.name + '" is not available right now.');
      state.userGroupId = groupId;
    },

    // ---- timeline
    saveSchedule(state, { schedule }) {
      const clean = cleanSchedule(state, schedule);
      const i = state.schedules.findIndex((s) => s.id === clean.id);
      if (i >= 0) state.schedules[i] = clean; else state.schedules.push(clean);
      return clean.id;
    },
    deleteSchedule(state, { id }) {
      state.schedules = state.schedules.filter((s) => s.id !== id);
    },
    setScheduleEnabled(state, { id, enabled }) {
      const s = state.schedules.find((x) => x.id === id) || fail('Schedule not found.');
      s.enabled = !!enabled;
    },

    // ---- whole configuration in one step (used by the Control Panel's universal Save)
    // Replaces presets, groups, schedules, reset time and the lock with the given draft.
    // Everything is validated before anything is kept, so a rejected save changes nothing
    // (the caller discards the working copy when this throws). Live selections that are not
    // part of the draft (which preset a group currently uses, which group the user chose)
    // and all usage counters are preserved.
    saveConfig(state, { config }, now) {
      const c = config || {};
      const presetOrder = Array.from(new Set(c.presetOrder || []));
      const groupOrder = Array.from(new Set(c.groupOrder || []));
      if (!presetOrder.length) fail('You need at least one preset.');
      if (!groupOrder.length) fail('You need at least one group.');

      const presets = {};
      presetOrder.forEach((id) => {
        const p = (c.presets || {})[id] || fail('Preset not found.');
        presets[id] = { id, name: cleanName(p.name, 'Preset', presets), settings: normalizeSettings(p.settings) };
      });

      const groups = {};
      groupOrder.forEach((id) => {
        const g = (c.groups || {})[id] || fail('Group not found.');
        const name = cleanName(g.name, 'Group', groups);
        const ids = presetOrder.filter((pid) => (g.presetIds || []).includes(pid));
        if (!ids.length) fail('Group \"' + name + '\" needs at least one preset.');
        const old = state.groups[id];
        groups[id] = {
          id, name, presetIds: ids,
          activePresetId: old && ids.includes(old.activePresetId) ? old.activePresetId : ids[0],
          budgetMs: null, destinationGroupId: null
        };
      });
      groupOrder.forEach((id) => {
        const g = c.groups[id], out = groups[id];
        const d = g.destinationGroupId || null;
        if (d && (!groups[d] || d === id)) fail('Choose a different group as the destination for \"' + out.name + '\".');
        out.destinationGroupId = d;
        const b = g.budgetMs === undefined ? null : g.budgetMs;
        if (b !== null && (typeof b !== 'number' || !isFinite(b) || b < 0)) fail('Invalid budget for \"' + out.name + '\".');
        out.budgetMs = b === null ? null : Math.round(b);
        if (out.budgetMs != null && !d) fail('Choose a destination group for when \"' + out.name + '\" runs out of time.');
      });

      if (parseHM(c.resetTime) == null || parseHM(c.resetTime) >= 1440) fail('Enter a valid reset time.');
      if (c.textSize !== undefined && !TEXT_SIZE_KEYS.includes(c.textSize)) fail('Unknown text size.');
      if (c.timeFormat !== undefined && !TIME_FORMAT_KEYS.includes(c.timeFormat)) fail('Unknown time format.');
      if (c.squareCorners !== undefined && !SQUARE_KEYS.includes(c.squareCorners)) fail('Unknown square corners option.');
      if (c.showAdvanced !== undefined && typeof c.showAdvanced !== 'boolean') fail('Invalid advanced settings option.');
      if (c.lockWhileRestricted === false && state.lockWhileRestricted && computeStatus(state, now).anyRestriction) {
        fail('This lock can\'t be turned off while a group is restricted.');
      }
      // Reminders: absent (e.g. a setup saved before 2.4) = keep the current ones.
      let reminders = null;
      if (c.reminders !== undefined) {
        if (!Array.isArray(c.reminders)) fail('The reminders are damaged.');
        if (c.reminders.length > MAX_REMINDERS) fail('You can have at most ' + MAX_REMINDERS + ' reminders.');
        const seen = new Set();
        reminders = c.reminders.map((r) => {
          const x = cleanReminder(r);
          if (seen.has(x.id)) x.id = uid('r');
          seen.add(x.id);
          return x;
        });
      }

      state.presets = presets; state.presetOrder = presetOrder;
      state.groups = groups; state.groupOrder = groupOrder;
      state.schedules = (c.schedules || []).map((s) => cleanSchedule(state, s));
      state.lockWhileRestricted = c.lockWhileRestricted !== false;
      if (reminders) { const old = state.reminders; state.reminders = reminders; baselineReminders(state, old, now); }
      state.reminders = (state.reminders || []).map((r) => pruneReminderGroups(r, groups));
      if (c.textSize !== undefined) state.ui = Object.assign({}, state.ui, { textSize: c.textSize });
      if (c.timeFormat !== undefined) state.ui = Object.assign({}, state.ui, { timeFormat: c.timeFormat });
      if (c.squareCorners !== undefined) state.ui = Object.assign({}, state.ui, { squareCorners: c.squareCorners });
      // Visibility of the Advanced section only: no preset setting is read, changed or reset here.
      if (c.showAdvanced !== undefined) state.ui = Object.assign({}, state.ui, { showAdvanced: c.showAdvanced });
      if (c.resetTime !== state.resetTime) OPS.setResetTime(state, { time: c.resetTime }, now);
      if (!state.groups[state.userGroupId]) state.userGroupId = groupOrder[0];
    },

    // ---- saved setups
    // Storing, renaming, copying and deleting setups changes no live configuration, so the
    // restriction lock does not apply to them (but the password does, like every non-switch op).
    // Using a setup (applyProfile) replaces the live configuration and IS subject to the lock.
    saveProfile(state, { id, name }, now) {
      const P = state.profiles, cfg = configOf(state);
      if (id) {
        const p = getProfile(state, id);
        if (name !== undefined && name !== p.name) p.name = cleanProfileName(state, name, id);
        p.config = cfg; p.updatedAt = now;
        P.activeId = id; P.activeKey = JSON.stringify(cfg);
        return id;
      }
      if (P.order.length >= MAX_PROFILES) fail('You can keep at most ' + MAX_PROFILES + ' setups. Delete one first.');
      const p = { id: uid('u'), name: cleanProfileName(state, name), config: cfg, createdAt: now, updatedAt: now };
      P.items[p.id] = p; P.order.push(p.id);
      P.activeId = p.id; P.activeKey = JSON.stringify(cfg);
      return p.id;
    },
    renameProfile(state, { id, name }) {
      getProfile(state, id).name = cleanProfileName(state, name, id);
    },
    // A copy gets NEW ids for its presets, groups and schedules: its daily time counters are then
    // separate from the original's (two people can each have their own budget).
    duplicateProfile(state, { id, name }, now) {
      const P = state.profiles, src = getProfile(state, id);
      if (P.order.length >= MAX_PROFILES) fail('You can keep at most ' + MAX_PROFILES + ' setups. Delete one first.');
      const p = { id: uid('u'), name: cleanProfileName(state, name || freeProfileName(state, 'Copy of ' + src.name)), config: remapConfigIds(src.config), createdAt: now, updatedAt: now };
      P.items[p.id] = p; P.order.push(p.id);
      return p.id;
    },
    deleteProfile(state, { id }) {
      const P = state.profiles;
      getProfile(state, id);
      delete P.items[id];
      P.order = P.order.filter((x) => x !== id);
      if (P.defaultId === id) P.defaultId = null;
      if (P.activeId === id) { P.activeId = null; P.activeKey = null; }
    },
    setDefaultProfile(state, { id }) {
      if (id) getProfile(state, id);
      state.profiles.defaultId = id || null;
    },
    applyProfile(state, { id }, now) {
      const p = getProfile(state, id);
      OPS.saveConfig(state, { config: structuredClone(p.config) }, now);
      state.profiles.activeId = id;
      state.profiles.activeKey = configKey(state);
    },

    // ---- defaults
    // Replaces the configuration (presets, groups, schedules, reset time, lock, text size)
    // with the original defaults, even if they were renamed or deleted. Usage counters and
    // history, the tracker and the password protection are left alone. Subject to the
    // restriction lock like every other configuration change (see applyOp).
    restoreDefaults(state, args, now) {
      const c = defaultConfig();
      state.presets = c.presets; state.presetOrder = c.presetOrder;
      state.groups = c.groups; state.groupOrder = c.groupOrder;
      state.schedules = c.schedules;
      const oldReminders = state.reminders;
      state.reminders = c.reminders;
      baselineReminders(state, oldReminders, now);
      state.lockWhileRestricted = c.lockWhileRestricted;
      state.ui = Object.assign({}, state.ui, c.ui);
      // A reset time change can't bring the next reset forward (no budget refill).
      OPS.setResetTime(state, { time: c.resetTime }, now);
      state.userGroupId = START_GROUP_ID;
      // Not any saved setup any more (the saved setups themselves are kept).
      if (state.profiles) { state.profiles.activeId = null; state.profiles.activeKey = null; }
      // The tutorial is left as it is: once dismissed it only comes back when asked for.
    },
    // First run: the user picks the group to start with (or keeps the current one).
    completeOnboarding(state, { groupId }, now) {
      if (groupId) OPS.switchGroup(state, { groupId }, now);
      state.onboarding = false;
    },
    // The tutorial (popup + Control Panel overview). `onboarding` = tutorial visible.
    dismissTutorial(state) { state.onboarding = false; },
    // Empties the list of recently shown reminders (display only).
    clearReminderFeed(state) { state.reminderFeed = []; },
    // One-time reminder made from the toolbar popup: { message, date: 'YYYY-MM-DD', time: 'HH:MM' }.
    // It must lie in the future. Finished one-time reminders are tidied away while adding.
    // (Repeating reminders are made in the Control Panel, on the Timeline page.)
    addReminder(state, { message, date, time, name }, now) {
      const r = cleanReminder({ kind: 'time', message, name, date: date || dateString(now), time, days: [] });
      if (reminderNextAfter(r, now) == null) fail('Pick a time in the future.');
      const old = state.reminders || [];
      const kept = old.filter((x) => !isFinishedOnce(state, x, now));
      if (kept.length >= MAX_REMINDERS) fail('You can have at most ' + MAX_REMINDERS + ' reminders. Delete one first.');
      r.id = uid('r');
      state.reminders = kept.concat(r);
      baselineReminders(state, old, now);
      return { id: r.id, at: reminderNextAfter(r, now) };
    },
    // Deletes one reminder by id (the popup's list of upcoming one-time reminders).
    deleteReminder(state, { id }, now) {
      const old = state.reminders || [];
      if (!old.some((x) => x.id === id)) fail('That reminder no longer exists.');
      state.reminders = old.filter((x) => x.id !== id);
      baselineReminders(state, old, now);
    },
    showTutorial(state) { state.onboarding = true; },

    // ---- general
    setResetTime(state, { time }, now) {
      const m = parseHM(time);
      if (m == null || m >= 1440) fail('Enter a valid reset time.');
      state.resetTime = time;
      // A reset time change can postpone the next reset but never bring it forward,
      // otherwise changing it would be a way to refill a spent budget.
      state.usage.nextResetAt = Math.max(state.usage.nextResetAt, nextBoundary(now, time));
    },
    setLock(state, { value }) {
      state.lockWhileRestricted = !!value;
    }
  };
  const UNGUARDED = new Set(['saveProfile', 'renameProfile', 'duplicateProfile', 'deleteProfile', 'setDefaultProfile', 'switchPreset', 'switchGroup', 'completeOnboarding', 'dismissTutorial', 'showTutorial', 'clearReminderFeed', 'addReminder', 'deleteReminder', 'setSetting', 'updatePresetSettings', 'createPreset', 'renamePreset', 'duplicatePreset', 'setResetTime']);

  // Operations that only change which group/preset is in use, never the configuration.
  const SWITCH_OPS = new Set(['switchPreset', 'switchGroup', 'completeOnboarding']);
  // Operations that only show/hide help, clear a display list or add a one-time reminder
  // (a message can't unlock or weaken anything). They never need the password.
  // Deleting a reminder is a normal change and does need it.
  const UI_OPS = new Set(['dismissTutorial', 'showTutorial', 'clearReminderFeed', 'addReminder']);

  // Runs one operation on `state` (a working copy owned by the caller). Throws an Error
  // with a user-facing message to reject; the caller then discards the copy.
  function applyOp(state, name, args, now) {
    const op = OPS[name];
    if (!op) fail('Unknown operation.');
    const lockOn = state.lockWhileRestricted;
    const before = lockOn && !UNGUARDED.has(name) ? computeStatus(state, now) : null;
    if (name === 'setLock' && !args.value && computeStatus(state, now).anyRestriction) {
      fail('This lock can\'t be turned off while a group is restricted.');
    }
    const result = op(state, args || {}, now);
    reevaluate(state, now);
    if (before) {
      const after = computeStatus(state, now);
      for (const id of Object.keys(before.groups)) {
        const b = before.groups[id], a = after.groups[id];
        if (!b.available && !a) fail('"' + b.name + '" is restricted right now and can\'t be deleted until it is available.');
        if (!b.available && a.available) fail('"' + b.name + '" is restricted right now (' + b.reason + '). Changes that would unlock it are not allowed until the restriction ends.');
      }
      if (before.anyRestriction && before.forced && after.activeGroupId !== before.activeGroupId) {
        fail('That change would switch the active group while a restriction is in force.');
      }
    }
    return result;
  }

  const api = {
    VERSION, STATE_KEY, BEAT_MS, GAP_MAX_MS, TOGGLE_DEFS, BASE_TOGGLES, ADVANCED_GROUPS, ADVANCED_DEFS, TOGGLES, DAY_NAMES,
    SQUARE_MODES, SQUARE_KEYS, DEFAULT_SQUARE,
    TEXT_SIZES, TEXT_SIZE_KEYS, DEFAULT_TEXT_SIZE, DEFAULT_GROUP_IDS, START_GROUP_ID, DEFAULT_GROUP_INFO, MAX_PROFILES, validateDefaults, configOf, configKey, SWITCH_OPS, UI_OPS,
    TIME_FORMATS, TIME_FORMAT_KEYS, DEFAULT_TIME_FORMAT, formatMinutes, formatHM, timeParts, partsToHM, parseTimeText,
    parseHM, nextBoundary, periodStartFor, normalizeSettings,
    defaultConfig, createInitialState, createDefaultState, upgradeState, occurrences, isScheduleActive, timelineFor, boundaryTimes,
    virtualRange, daySegments, dayStates, findConflicts,
    groupStatus, resolve, rollPeriod, reevaluate, effectiveSettings, computeStatus,
    credit, recordBeat, resetTracker, applyOp, OPS,
    REMINDER_KINDS, MAX_REMINDERS, REMINDER_MESSAGE_MAX, REMINDER_EVERY_MIN, REMINDER_EVERY_MAX, REMINDER_GRACE_MS,
    cleanReminder, pruneReminderGroups, parseDate, dateString, isFinishedOnce, reminderNextAfter, reminderLastIn, nextReminder, isWatching, collectDueReminders
  };
  root.UnhookEngine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
