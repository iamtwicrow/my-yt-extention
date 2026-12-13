// ======================================================================
// TubeDiscipline - FACTORY DEFAULTS
//
// This is the ONE file that decides what a fresh install (and the "Restore add-on
// defaults" button) looks like. Edit it, run `node build.js`, and the new .xpi has your
// defaults. Nothing else in the code needs to change.
//
// Easiest way to make your own defaults:
//   1. Set the extension up the way you like it (Control Panel).
//   2. Control Panel -> Setups -> "Export as add-on defaults" downloads a ready-made
//      defaults.js. Replace THIS file with it, then run `node build.js`.
//
// What you can change here
//   settings   text size, time format, daily reset time, restriction lock
//   presets    a preset = a list of YouTube things to hide ("on"). Anything not listed stays visible.
//   groups     a group = a set of presets (+ optional daily time budget and a destination group)
//   schedules  optional timeline rules (block / allow) for groups
//   reminders  optional reminders: a message at a set time, or every N minutes
//   startGroup the group a brand-new user starts in
//
// Rules (build.js checks all of them and tells you what is wrong):
//   - ids are short and unique: letters, digits, _ - . :   (they never change once published,
//     so that "restore defaults" reconnects with the user's usage history)
//   - names are unique (not case-sensitive) and at most 40 characters
//   - every name in "on" must be one of the option names listed at the bottom of this file
//   - a group needs at least one preset; a group with budgetMinutes needs a destinationGroup
// ======================================================================
(function (root) {
  'use strict';

  // ---- Building blocks (plain lists, reused below so each preset stays short).
  // Interface clutter that never helps you watch or find anything.
  const LESS_CLUTTER = ['hideCountryCode', 'hideSearchIcon', 'hideMoreFromYT', 'hideAboutLegal', 'hideReportHistory', 'hideTopBarBlur'];

  // Casual Use: normal YouTube, minus everything built to keep you scrolling.
  const CLEAN_CASUAL = LESS_CLUTTER.concat(['hideShorts', 'hideEndScreenCards', 'hideMixes', 'hideExplore',
    'hideMerch', 'hideEventTickets', 'hideFundraiser']);
  const SHORTS_FREE = CLEAN_CASUAL.concat(['hideAllShorts']);
  const MINIMAL_HEADER = LESS_CLUTTER.concat(['hideNotifications', 'hideNotificationBell', 'hideYouTubeLogo', 'hideCategoryBar',
    'hideShorts', 'hideEndScreenCards']);

  // Productivity Focus: Subscriptions and Search, no Home. Each preset contains the previous one.
  const SUBSCRIPTION_FOCUS = LESS_CLUTTER.concat(['hideHomeFeed', 'redirectToSubscriptions', 'hideHomeShortsNav', 'hideRecommended', 'hideEndScreenCards',
    'hideShorts', 'hideAllShorts', 'hideMixes', 'hideExplore', 'hideCategoryBar']);
  const FOCUS_NO_NOTIFICATIONS = SUBSCRIPTION_FOCUS.concat(['hideNotifications', 'hideNotificationBell', 'blockNotifications']);
  const DEEP_FOCUS = FOCUS_NO_NOTIFICATIONS.concat(['hideComments', 'hideLiveChat', 'hideMerch', 'hideEventTickets', 'hideFundraiser',
    'hideViewCount', 'hideLikeInfo']);

  const DEFAULTS = {
    // ---- General settings
    settings: {
      textSize: 'default',          // 'small' | 'default' | 'large' | 'xlarge'
      timeFormat: '24h',            // '24h' | '12h'
      resetTime: '00:00',           // when daily budgets refill, "HH:MM" (24-hour)
      lockWhileRestricted: true     // refuse changes that would unlock a blocked group
    },

    // ---- Presets (shown in this order)
    presets: [
      { id: 'p_clean_casual',          name: 'Clean Casual',                 on: CLEAN_CASUAL },
      { id: 'p_shorts_free',           name: 'Shorts-Free',                  on: SHORTS_FREE },
      { id: 'p_minimal_header',        name: 'Minimal Header',               on: MINIMAL_HEADER },
      { id: 'p_subscription_focus',    name: 'Subscription Focus',           on: SUBSCRIPTION_FOCUS },
      { id: 'p_focus_no_notifications', name: 'Focus \u2013 No Notifications', on: FOCUS_NO_NOTIFICATIONS },
      { id: 'p_deepfocus',             name: 'Deep Focus',                   on: DEEP_FOCUS }
    ],

    // ---- Groups (shown in this order). "presets" lists preset ids; the first one starts active.
    //      budgetMinutes: null = no daily limit, or a number of minutes per day.
    //      destinationGroup: the group id used when the budget runs out (required with a budget).
    groups: [
      {
        id: 'g_casual', name: 'Casual Use',
        description: 'Everyday YouTube with unnecessary clutter removed. Presets: Clean Casual, Shorts-Free and Minimal Header. Nothing is time-limited.',
        presets: ['p_clean_casual', 'p_shorts_free', 'p_minimal_header'],
        budgetMinutes: null, destinationGroup: null
      },
      {
        id: 'g_focus', name: 'Productivity Focus',
        description: 'Built around Subscriptions and Search, without the Home feed. Presets: Subscription Focus, Focus \u2013 No Notifications and Deep Focus, each stricter than the last.',
        presets: ['p_subscription_focus', 'p_focus_no_notifications', 'p_deepfocus'],
        budgetMinutes: null, destinationGroup: null
      }
    ],

    // ---- Timeline schedules (none by default). Example:
    // { id: 's_night', name: 'No YouTube at night', enabled: true, effect: 'block',   // or 'override'
    //   days: [0, 1, 2, 3, 4, 5, 6], start: '23:00', end: '06:00', groups: ['g_casual'] }
    schedules: [],

    // ---- Reminders (none by default). Two kinds. Examples:
    // A message at a set time, on chosen days (or once: date: '2026-12-31' and days: []):
    // { id: 'r_bedtime', name: 'Bedtime', enabled: true, kind: 'time', message: 'Time to wind down.',
    //   time: '22:30', date: null, days: [0, 1, 2, 3, 4, 5, 6] }
    // A message every N minutes (1-1440) during a time window (start === end means all day):
    // { id: 'r_break', name: 'Take a break', enabled: true, kind: 'interval', message: 'Stand up and stretch.',
    //   everyMinutes: 25, days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', onlyWhileWatching: true }
    reminders: [],

    // ---- The group a brand-new user starts in
    startGroup: 'g_casual'
  };

  // ======================================================================
  // Valid option names for "on" (label shown in the Control Panel):
//   alwaysTheaterMode       Always Open In Theater Mode
//   hideHomeFeed            Hide Home Feed
//   redirectToSubscriptions Redirect To Subscriptions
//   hideVideoSidebar        Hide Video Sidebar
//   hideRecommended         Hide Recommended
//   hideLiveChat            Hide Live Chat
//   hidePlaylist            Hide Playlist
//   hideFundraiser          Hide Fundraiser
//   hideEndScreenCards      Hide End Screen Cards
//   hideShorts              Hide Shorts
//   hideComments            Hide Comments
//   hideProfilePhotos       Hide Profile Photos
//   hideMixes               Hide Mixes
//   hideMerch               Hide Merch
//   hideEventTickets        Hide Event Tickets
//   hideVideoInfo           Hide Video Info
//   hideButtonsBar          Hide Buttons Bar
//   hideChannel             Hide Channel
//   hideDescription         Hide Description
//   hideTopHeader           Hide Top Header
//   hideNotifications       Hide Notification Button
//   hideExplore             Hide Explore
//   hideMoreFromYT          Hide More from YouTube
//   hideSubscriptions       Hide Subscriptions
//   blockNotifications      Block Notifications
//   hideCountryCode         Hide Country Code
//   hideYouTubeLogo         Hide YouTube Logo
//   hideHomeShortsNav       Hide Home and Shorts Sections
//   hideYouSection          Hide You Section
//   hideReportHistory       Hide Report History
//   hideAboutLegal          Hide About and Legal Sections
//   hideVoiceSearch         Hide Voice Search
//   hideNotificationBell    Hide Notification Bell Icon
//   hideSearchBar           Hide Search Bar
//   hideSearchIcon          Hide Search Bar Icon
//   hideCategoryBar         Hide Category Bar
//   hideTopBarBlur          Hide Blurred Top Bar
//   hideChannelLogo         Hide Channel Logo
//   hideChannelName         Hide Channel Name
//   hideViewCount           Hide View Count
//   hideVideoTitle          Hide Video Title
//   hideVideoThumbnail      Hide Video Thumbnail
//   hideLikeInfo            Hide Like Information
//   hideAllShorts           Hide All Shorts
  // ======================================================================

  root.UnhookDefaults = DEFAULTS;
  if (typeof module !== 'undefined' && module.exports) module.exports = DEFAULTS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
