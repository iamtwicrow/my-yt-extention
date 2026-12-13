// Chrome/Firefox compatibility
const browserAPI = globalThis.browser || globalThis.chrome;

// Single stylesheet for all hiding rules
let styleElement = null;
let addedRedirectToSubscriptionsEventListener = false;

function redirectToSubscriptionsClickHandler(event) {
  if (!event.target.closest('a[href="/"]')) return; // the target is often a child of the actual anchor, so we check if it has a parent that matches this
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return; // prevents redirecting the current page when opening the link in a new tab/window

  window.location.assign('https://www.youtube.com/feed/subscriptions');
  event.stopImmediatePropagation(); // so YouTube's own event listener won't fire
  event.preventDefault(); // so we don't actually navigate
}

function applyStyles(settings) {
  const path = window.location.pathname;
  setNotificationFlag(settings.blockNotifications === true);

  const rules = [];

  // Redirect homepage to subscriptions
  if (settings.redirectToSubscriptions) {
    if (path === '/' || path === '/feed/trending') {
      window.location.replace('https://www.youtube.com/feed/subscriptions');
      return;
    }

    // Since YouTube seems to do client side routing,
    // so the declarativeNetRequest is not enough
    // because upon clicking a link to the homepage
    // it tries to render it before a response is complete
    // some elements seems to be added after the DOMContentLoaded (e.g. the "Home" button)
    // so we listen to any clicks and check if it links to /
    if (!addedRedirectToSubscriptionsEventListener) {
      addedRedirectToSubscriptionsEventListener = true;
      document.body.addEventListener('click', redirectToSubscriptionsClickHandler, { capture: true }); // capture ensures this event fires before YouTube's
    }
  } else if (addedRedirectToSubscriptionsEventListener) {
    // redirectToSubscriptions was enabled, but now it's off, so we need to remove the event listener
    addedRedirectToSubscriptionsEventListener = false;
    document.body.removeEventListener('click', redirectToSubscriptionsClickHandler, { capture: true });
  }

  // (re)create the stylesheet if YouTube ever dropped it from <head>
  if (!styleElement || !styleElement.isConnected) {
    styleElement = document.createElement('style');
    styleElement.id = 'unhook-styles';
    document.head.appendChild(styleElement);
  }
  
  if (settings.hideHomeFeed && path === '/') rules.push('ytd-rich-grid-renderer { display: none !important; }');
  if (settings.hideVideoSidebar) {
    rules.push('#secondary { display: none !important; }');
    // YouTube reserves room for the sidebar in the main column (video info, description,
    // comments). With the sidebar gone that room stays empty, so let the column fill it.
    videoSidebarFillCss('ytd-watch-flexy:not([fullscreen])').forEach((r) => rules.push(r));
  }
  if (settings.hideRecommended) {
    rules.push('#related { display: none !important; }');
    // Recommended is the only thing in the sidebar on most videos. Close the empty column too,
    // unless live chat or a playlist is still using it.
    const idle = 'ytd-watch-flexy:not([fullscreen]):not([playlist]):not(:has(ytd-live-chat-frame))';
    rules.push(idle + ' #secondary { display: none !important; }');
    videoSidebarFillCss(idle).forEach((r) => rules.push(r));
    // live chat / playlist keep the sidebar, but the content under the player still fills its column
    belowFillCss('ytd-watch-flexy:not([fullscreen])').forEach((r) => rules.push(r));
  }
  if (settings.hideLiveChat) rules.push('#chat-container { display: none !important; }');
  if (settings.hidePlaylist) rules.push('#playlist { display: none !important; }');
  if (settings.hideFundraiser) rules.push('#donation-shelf { display: none !important; }');
  
  if (settings.hideEndScreenCards) rules.push('.ytp-fullscreen-grid, .ytp-ce-element { display: none !important; }');
  if (settings.hideShorts) rules.push('a#endpoint[title="Shorts"], ytd-shorts, grid-shelf-view-model, ytd-rich-shelf-renderer { display: none !important; }')

  if (settings.hideComments) {
    rules.push('.ytd-comments { display: none !important; }');
    // the section itself, the teaser that opens comments in narrow layouts, and the comments side panel
    ['ytd-comments', 'ytd-comments-entry-point-header-renderer', 'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-comments-section"]']
      .forEach((sel) => rules.push(sel + ' { display: none !important; }'));
  }
  if (settings.hideProfilePhotos) rules.push('#author-thumbnail { display: none !important; }');

  if (settings.hideMixes) rules.push('yt-lockup-view-model:has(a[href*="list=RDMM"]), ytd-playlist-renderer:has(a[href*="list=RDMM"]) { display: none !important; }');
  if (settings.hideMerch) rules.push('ytd-merch-shelf-renderer { display: none !important; }');
  if (settings.hideEventTickets) rules.push('ytd-ticket-shelf-renderer { display: none !important; }');

  if (settings.hideVideoInfo) rules.push('ytd-watch-metadata { display: none !important; }');
  if (settings.hideButtonsBar) rules.push('#actions { display: none !important; }');
  if (settings.hideChannel) rules.push('#owner { display: none !important; }');
  if (settings.hideDescription) rules.push('#description { display: none !important; }');

  if (settings.hideTopHeader) rules.push('#masthead-container { display: none !important; }');
  if (settings.hideNotifications) rules.push('ytd-notification-topbar-button-renderer { display: none !important; }');
  if (settings.blockNotifications) rules.push(NOTIFICATION_CSS);

  // there is no unique id for the explore section but "Music" is inside of this section so we can find only sections with music
  if (settings.hideExplore) rules.push('ytd-guide-section-renderer:has(a[title="Music"]) { display: none !important; }');

  // same as hideExplore but instead we find only sections with YouTube Premium
  if (settings.hideMoreFromYT) rules.push('ytd-guide-section-renderer:has(a[title="YouTube Premium"]) { display: none !important; }');

  // same as hideExplore but instead we only find sections with Subscriptions
  if (settings.hideSubscriptions) {
    // the not is because sometimes youtube puts subscriptions in a section with all the other links, so we don't want to hide that but instead we want to rely on the second rule
    rules.push('ytd-guide-section-renderer:has(a#endpoint[title="Subscriptions"]):not(:has(a#endpoint[title="Home"])) { display: none !important; }');
    rules.push('a#endpoint[title="Subscriptions"] { display: none !important; }');
    if (path === '/feed/subscriptions') {
      rules.push('ytd-rich-grid-renderer { display: none !important; }');
    }
  }

  // Advanced interface settings (the other four, Explore / More from YouTube / Subscriptions /
  // Notification icon, are the existing rules above). These depend only on the active
  // preset's saved values, never on whether the Control Panel shows its Advanced section.
  ADVANCED_RULES.forEach((r) => { if (settings[r.key]) rules.push(r.css); });
  if (settings.hideTopBarBlur === true || settings.hideCategoryBar === true) rules.push(SIDEBAR_FIX_CSS.join('\n'));

  styleElement.textContent = rules.join('\n');
  syncTheaterMode(settings.alwaysTheaterMode === true);
  topBar.blurOff = settings.hideTopBarBlur === true;
  topBar.guard = settings.hideTopBarBlur === true || settings.hideCategoryBar === true;
  updateTopBarSync();
}

// The page settings this script reads (the same keys as TOGGLE_DEFS in engine.js; a test
// checks they match). Only these are requested, so extension bookkeeping such as the
// password record is never loaded into a web page's content script.
const SETTING_KEYS = [
  'alwaysTheaterMode', 'hideHomeFeed', 'redirectToSubscriptions', 'hideVideoSidebar', 'hideRecommended', 'hideLiveChat',
  'hidePlaylist', 'hideFundraiser', 'hideEndScreenCards', 'hideShorts', 'hideComments', 'hideProfilePhotos',
  'hideMixes', 'hideMerch', 'hideEventTickets', 'hideVideoInfo', 'hideButtonsBar', 'hideChannel',
  'hideDescription', 'hideTopHeader', 'hideNotifications', 'hideExplore', 'hideMoreFromYT', 'hideSubscriptions',
  'blockNotifications',
  'hideCountryCode', 'hideYouTubeLogo', 'hideHomeShortsNav', 'hideYouSection', 'hideReportHistory', 'hideAboutLegal',
  'hideVoiceSearch', 'hideNotificationBell', 'hideSearchBar', 'hideSearchIcon', 'hideCategoryBar', 'hideTopBarBlur',
  'hideChannelLogo', 'hideChannelName', 'hideViewCount', 'hideVideoTitle', 'hideVideoThumbnail', 'hideLikeInfo', 'hideAllShorts'
];

// Advanced interface settings. Each key hides exactly one thing and has its own selectors, so
// settings never overlap or share a rule. One CSS rule per selector: a selector this browser
// doesn't understand (or one YouTube no longer matches) can't void the others. Plain
// stylesheet rules also keep working when YouTube rebuilds its masthead / guide / feed, so no
// MutationObserver is needed; a selector that matches nothing simply does nothing.
// Selectors prefer link targets (href) over visible text so they work in every language.
const hideCss = (selectors) => selectors.map((sel) => sel + ' { display: none !important; }').join('\n');
const ADVANCED_RULES = [
  { key: 'hideCountryCode', css: hideCss(['ytd-topbar-logo-renderer #country-code', 'ytd-masthead #country-code']) },

  // Only the picture goes (opacity), never the link: the logo's anchor keeps its size and its
  // href="/", so clicking where it was still opens YouTube Home. The country code is a
  // separate element and is controlled by its own setting.
  { key: 'hideYouTubeLogo', css: [
    'ytd-masthead ytd-topbar-logo-renderer #logo-icon',
    'ytd-masthead ytd-topbar-logo-renderer ytd-logo',
    'ytd-masthead ytd-topbar-logo-renderer ytd-yoodle-renderer',
    'ytd-masthead ytd-topbar-logo-renderer a#logo > yt-icon'
  ].map((sel) => sel + ' { opacity: 0 !important; }').join('\n') },

  // Home and Shorts entries (side menu and slim menu). Only the entries themselves.
  { key: 'hideHomeShortsNav', css: hideCss([
    'ytd-guide-entry-renderer:has(a#endpoint[href="/"])',
    'ytd-guide-entry-renderer:has(a#endpoint[href^="/shorts"])',
    'ytd-guide-entry-renderer:has(a#endpoint[title="Home"])',
    'ytd-guide-entry-renderer:has(a#endpoint[title="Shorts"])',
    'ytd-mini-guide-entry-renderer:has(a#endpoint[href="/"])',
    'ytd-mini-guide-entry-renderer:has(a#endpoint[href^="/shorts"])',
    'ytd-mini-guide-entry-renderer[aria-label="Home"]',
    'ytd-mini-guide-entry-renderer[aria-label="Shorts"]'
  ]) },

  // "You": History, Your channel, Playlists, Watch later... The section is only hidden when it
  // is not the one holding Home (YouTube sometimes merges sections); the single entries that
  // are recognisable are hidden either way.
  { key: 'hideYouSection', css: hideCss([
    'ytd-guide-collapsible-section-entry-renderer:has(a#endpoint[href="/feed/history"])',
    'ytd-guide-section-renderer:has(a#endpoint[href="/feed/history"]):not(:has(a#endpoint[href="/"])):not(:has(a#endpoint[href="/feed/subscriptions"]))',
    'ytd-guide-entry-renderer:has(a#endpoint[href="/feed/history"])',
    'ytd-guide-entry-renderer:has(a#endpoint[href="/feed/you"])',
    'ytd-guide-entry-renderer:has(a#endpoint[href="/feed/playlists"])',
    'ytd-guide-entry-renderer:has(a#endpoint[href="/playlist?list=WL"])',
    'ytd-guide-entry-renderer:has(a#endpoint[href="/playlist?list=LL"])',
    'ytd-mini-guide-entry-renderer:has(a#endpoint[href="/feed/you"])',
    'ytd-mini-guide-entry-renderer[aria-label="You"]'
  ]) },

  { key: 'hideReportHistory', css: hideCss([
    'ytd-guide-entry-renderer:has(a#endpoint[href*="/reporthistory"])',
    'ytd-guide-entry-renderer:has(a#endpoint[title="Report history"])'
  ]) },

  // About / Press / Copyright / Terms / Privacy... at the bottom of the side menu.
  { key: 'hideAboutLegal', css: hideCss([
    'ytd-guide-renderer #footer',
    'ytd-guide-renderer #footer-links',
    'ytd-guide-links-primary-renderer',
    'ytd-guide-links-secondary-renderer'
  ]) },

  { key: 'hideVoiceSearch', css: hideCss(['ytd-masthead #voice-search-button']) },

  // Only the bell picture and its red count badge (opacity, like the YouTube logo). The button
  // itself keeps its place and stays clickable, so the notification list still opens from where
  // the bell was. "Hide Notification Button" (hideNotifications) and "Block Notifications" remove the
  // whole button instead; nothing here touches the notifications themselves.
  { key: 'hideNotificationBell', css: [
    'ytd-masthead ytd-notification-topbar-button-renderer yt-icon',
    'ytd-masthead ytd-notification-topbar-button-renderer yt-icon-badge-shape',
    'ytd-masthead ytd-notification-topbar-button-renderer .yt-spec-icon-badge-shape__icon',
    'ytd-masthead ytd-notification-topbar-button-renderer .yt-spec-icon-badge-shape__badge',
    'ytd-masthead ytd-notification-topbar-button-renderer #notification-count',
    'ytd-masthead ytd-notification-topbar-button-renderer svg'
  ].map((sel) => sel + ' { opacity: 0 !important; }').join('\n') },

  // The search bar (text field) and its search icon are separate controls with separate
  // settings; both leave the search form itself in place so searching keeps working with
  // whichever part is still visible.
  { key: 'hideSearchBar', css: hideCss([
    'ytd-masthead ytd-searchbox #search-input',
    'ytd-masthead ytd-searchbox #container',
    'ytd-masthead yt-searchbox .ytSearchboxComponentInputBox'
  ]) },
  // Without the button the field would end in a square, open edge, so its right side is rounded
  // and closed to match the left (best effort: a selector YouTube no longer uses does nothing).
  { key: 'hideSearchIcon', css: hideCss([
    'ytd-masthead ytd-searchbox #search-icon-legacy',
    'ytd-masthead yt-searchbox .ytSearchboxComponentSearchButton'
  ]) + '\n' + [
    'ytd-masthead ytd-searchbox #container',
    'ytd-masthead yt-searchbox .ytSearchboxComponentInputBox'
  ].map((sel) => sel + ' { border-radius: 40px !important; border-right: 1px solid var(--ytd-searchbox-border-color, var(--yt-spec-10-percent-layer)) !important; }').join('\n') },

  // The row of filter chips (All, Gaming, Podcasts...) on the feeds. Hiding the chip bar alone
  // leaves the top bar too tall: YouTube draws the translucent "frosted glass" behind the top
  // bar as a separate element (#frosted-glass, a child of ytd-app) and, while chips are
  // present, gives it the class "with-chipbar" and a height of top bar + chip bar. So the glass
  // is also brought back to the top bar's own height. YouTube's own variable is used (it
  // follows YouTube's layout and the text-size/density it sets); 56px is only the fallback if
  // the variable were ever missing. The page content already flows without the chip bar.
  { key: 'hideCategoryBar', css: hideCss(['ytd-feed-filter-chip-bar-renderer']) + '\n' +
    '#frosted-glass.with-chipbar { height: var(--ytd-toolbar-height, var(--ytd-masthead-height, 56px)) !important; }' },

  // Blurred top bar. YouTube's blur is a backdrop-filter on #frosted-glass (behind the top bar,
  // never on the bar's text and icons), plus the chip bar's own wrapper while chips are shown.
  // The setting stores "remove the blur" (hideTopBarBlur): with it off YouTube's own blur is
  // untouched. The glass is translucent and only looks right *because* of the blur, so with
  // the blur removed the same elements get a solid background in the page's own color
  // (--unhook-bar-bg, kept in step with YouTube's light/dark theme by syncTopBar below; if it is
  // not set yet, YouTube's own theme variable); otherwise the feed would show through the bar. Independent of the category bar: this only touches
  // backdrop-filter and background, the category rule above only display and height.
  { key: 'hideTopBarBlur', css: [
    '#frosted-glass', '#frosted-glass::before', '#frosted-glass::after',
    'ytd-masthead', 'ytd-masthead #background', '#masthead-container', 'ytd-feed-filter-chip-bar-renderer #chips-wrapper'
  ].map((sel) => sel + ' { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }').concat([
    '#frosted-glass',
    'ytd-masthead[frosted-glass-mode="without-chipbar"] #background',
    'ytd-feed-filter-chip-bar-renderer[frosted-glass-mode="with-chipbar"] #chips-wrapper'
  ].map((sel) => sel + ' { background: var(--unhook-bar-bg, var(--yt-spec-base-background)) !important; }')).join('\n') },

  // ---- Video content. Each setting hides only its own element (display: none, so the
  // neighbours reflow into the freed space) and never a container that also holds something
  // else. Two generations of YouTube markup exist side by side (the old ytd-*-renderer
  // elements and the newer yt-lockup-view-model cards), so each setting lists both. Selectors
  // are tied to the video card types (not to bare ids like #video-title, which YouTube reuses
  // elsewhere) and use link targets (href) instead of visible text, so they work in any language.
  // Plain stylesheet rules: they apply to cards YouTube adds later, on navigation and on
  // re-render, without any MutationObserver.
  { key: 'hideChannelLogo', css: hideCss([
    'yt-lockup-view-model .yt-lockup-metadata-view-model__avatar',
    'yt-lockup-view-model .yt-lockup-metadata-view-model-wiz__avatar',
    'ytd-rich-grid-media #avatar-container',
    'ytd-rich-grid-media #avatar',
    'ytd-video-renderer #channel-thumbnail',
    'ytd-compact-video-renderer #channel-thumbnail',
    'ytd-grid-video-renderer #avatar',
    'ytd-watch-metadata ytd-video-owner-renderer #avatar',
    'ytd-watch-metadata ytd-video-owner-renderer > a.yt-simple-endpoint:has(yt-img-shadow)'
  ]) },

  { key: 'hideChannelName', css: hideCss([
    // newer cards: the metadata row that links to a channel (the views / date row has no link)
    'yt-lockup-view-model .yt-content-metadata-view-model__metadata-row:has(a[href^="/@"])',
    'yt-lockup-view-model .yt-content-metadata-view-model__metadata-row:has(a[href^="/channel/"])',
    'yt-lockup-view-model .yt-content-metadata-view-model__metadata-row:has(a[href^="/c/"])',
    'yt-lockup-view-model .yt-content-metadata-view-model__metadata-row:has(a[href^="/user/"])',
    'ytd-rich-grid-media ytd-channel-name',
    'ytd-video-renderer ytd-channel-name',
    'ytd-compact-video-renderer ytd-channel-name',
    'ytd-grid-video-renderer ytd-channel-name',
    'ytd-watch-metadata ytd-video-owner-renderer ytd-channel-name'
  ]) },

  // The first text of the metadata line is the view count (the date follows it), so it is found
  // by position, not by the word "views". The delimiter after it goes with it.
  { key: 'hideViewCount', css: hideCss([
    'yt-lockup-view-model .yt-content-metadata-view-model__metadata-row:not(:has(a)) > .yt-content-metadata-view-model__metadata-text:first-of-type',
    'yt-lockup-view-model .yt-content-metadata-view-model__metadata-row:not(:has(a)) > .yt-content-metadata-view-model__metadata-text:first-of-type + .yt-content-metadata-view-model__delimiter',
    'ytd-video-meta-block #metadata-line > span.inline-metadata-item:first-of-type',
    'ytd-video-meta-block #metadata-line > span.inline-metadata-item:first-of-type + span.inline-metadata-item::before',
    'ytd-watch-info-text #view-count',
    'ytd-watch-metadata #info-container #view-count',
    'ytd-video-view-count-renderer'
  ]) },

  { key: 'hideVideoTitle', css: hideCss([
    'yt-lockup-view-model .yt-lockup-metadata-view-model__title',
    'yt-lockup-view-model .yt-lockup-metadata-view-model-wiz__title',
    'ytd-rich-grid-media #video-title-link',
    'ytd-rich-grid-media #video-title',
    'ytd-video-renderer #video-title',
    'ytd-compact-video-renderer #video-title',
    'ytd-grid-video-renderer #video-title',
    'ytd-watch-metadata #title h1'
  ]) },

  { key: 'hideVideoThumbnail', css: hideCss([
    'yt-lockup-view-model .yt-lockup-view-model__content-image',
    'yt-lockup-view-model .yt-lockup-view-model-wiz__content-image',
    'ytd-rich-grid-media ytd-thumbnail',
    'ytd-video-renderer ytd-thumbnail',
    'ytd-compact-video-renderer ytd-thumbnail',
    'ytd-grid-video-renderer ytd-thumbnail',
    'ytd-rich-item-renderer ytd-thumbnail'
  ]) },

  // The like half of the like/dislike pair (button and count). Dislike and the other buttons stay.
  { key: 'hideLikeInfo', css: hideCss([
    'ytd-watch-metadata like-button-view-model',
    'ytd-watch-metadata ytd-segmented-like-dislike-button-renderer #segmented-like-button',
    'ytd-watch-metadata ytd-segmented-like-dislike-button-renderer ytd-toggle-button-renderer:first-of-type',
    'ytd-watch-metadata segmented-like-dislike-button-view-model .yt-spec-button-shape-next--segmented-start'
  ]) },

  // Shorts beyond what "Hide Shorts" covers: single Shorts cards (found by their /shorts/ link, so
  // any language), the Shorts shelf of search results, channel Shorts tabs and the Shorts entry of
  // the menus. The Home entry is deliberately not touched (that is "Home and Shorts Sections").
  { key: 'hideAllShorts', css: hideCss([
    'ytd-reel-shelf-renderer',
    'ytd-rich-section-renderer:has(ytd-reel-shelf-renderer)',
    'ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts])',
    'ytd-rich-shelf-renderer[is-shorts]',
    'ytd-reel-item-renderer',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
    'ytd-rich-item-renderer:has(a[href^="/shorts/"])',
    'ytd-video-renderer:has(a[href^="/shorts/"])',
    'ytd-grid-video-renderer:has(a[href^="/shorts/"])',
    'ytd-compact-video-renderer:has(a[href^="/shorts/"])',
    'ytd-playlist-video-renderer:has(a[href^="/shorts/"])',
    'yt-lockup-view-model:has(a[href^="/shorts/"])',
    'yt-tab-shape[tab-title="Shorts"]',
    'tp-yt-paper-tab:has(a[href$="/shorts"])',
    'ytd-guide-entry-renderer:has(a#endpoint[href^="/shorts"])',
    'ytd-guide-entry-renderer:has(a#endpoint[title="Shorts"])',
    'ytd-mini-guide-entry-renderer:has(a#endpoint[href^="/shorts"])',
    'ytd-mini-guide-entry-renderer[aria-label="Shorts"]'
  ]) }
];

// YouTube's in-page notification UI: the bell (with its unread badge), the notification menu
// it opens, and the promo/notification banners and pop-up bars YouTube pushes into pages.
// Action confirmations ("Saved to Watch later" toasts) are left alone: they are not
// distractions but feedback on what the user just did.
const NOTIFICATION_CSS = [
  'ytd-notification-topbar-button-renderer',
  'ytd-multi-page-menu-renderer[menu-style="multi-page-menu-style-type-notifications"]',
  'tp-yt-iron-dropdown:has(ytd-notification-renderer)',
  'iron-dropdown:has(ytd-notification-renderer)',
  'ytd-mealbar-promo-renderer',
  'yt-mealbar-promo-renderer',
  'tp-yt-paper-dialog:has(> ytd-mealbar-promo-renderer)',
  'tp-yt-paper-dialog:has(> yt-mealbar-promo-renderer)',
  'ytd-banner-promo-renderer',
  'ytd-statement-banner-renderer',
  'ytd-primetime-promo-renderer'
].map((sel) => sel + ' { display: none !important; }').join('\n'); // one rule per selector: an unsupported selector can't void the others

// Tells notify_guard.js (page context) whether to block the browser Notification API.
function setNotificationFlag(on) {
  const root = document.documentElement;
  if (!root) return;
  if (on) root.setAttribute('data-unhook-block-notifications', '1');
  else root.removeAttribute('data-unhook-block-notifications');
}

// ---- Top bar: theme and sidebar position
// Both only run while a setting that changes the top bar is on (blur removed / category bar
// hidden); otherwise YouTube's own layout is left completely alone and nothing is observed.
const topBar = { blurOff: false, guard: false, themeObserver: null, sizeObserver: null, observedBar: null, timer: null, frame: null };

// YouTube marks its dark theme with a `dark` attribute on <html> (also when it follows the
// device theme), so that attribute is the indicator; it is the same one YouTube's own theme
// variables are keyed on.
function isDarkTheme() {
  const root = document.documentElement;
  const app = document.querySelector('ytd-app');
  return !!(root && root.hasAttribute('dark')) || !!(app && app.hasAttribute('dark'));
}

// The color the top bar must blend into: the page's own background in the active theme. It is
// read from YouTube's theme variable; if that is missing, from the background the page really
// paints; only if neither exists, YouTube's stock light/dark page color for the active theme.
function resolveBarBackground(dark) {
  const root = document.documentElement;
  const v = getComputedStyle(root).getPropertyValue('--yt-spec-base-background').trim();
  if (v) return v;
  const solid = (c) => c && c !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(c);
  for (const el of [document.querySelector('ytd-app'), document.body, root]) {
    if (!el) continue;
    const c = getComputedStyle(el).backgroundColor;
    if (solid(c)) return c;
  }
  return dark ? '#0f0f0f' : '#ffffff';
}

function syncTheme() {
  const root = document.documentElement;
  if (!root) return;
  if (!topBar.blurOff) { root.style.removeProperty('--unhook-bar-bg'); root.removeAttribute('data-unhook-theme'); return; }
  const dark = isDarkTheme();
  root.setAttribute('data-unhook-theme', dark ? 'dark' : 'light');
  root.style.setProperty('--unhook-bar-bg', resolveBarBackground(dark));
}

// The left sidebar is positioned by YouTube from its own top bar height. Whenever its scrolling
// area would start above the bottom edge of the (really measured) top bar, it is moved down by
// exactly the overlap and shortened by the same amount, so nothing in it can sit behind the bar.
// Nothing is applied while there is no overlap. Measured, not hardcoded: it follows the bar's
// real height at any size, text size or layout.
const GUIDE_TARGETS = [
  { sel: 'ytd-guide-renderer #guide-inner-content', shift: '--unhook-guide-shift', pad: '--unhook-guide-pad' },
  { sel: 'ytd-mini-guide-renderer', shift: '--unhook-mini-shift' }
];
const GUIDE_VARS = ['--unhook-bar-bottom'].concat(GUIDE_TARGETS.map((t) => t.shift), ['--unhook-guide-pad']);

function syncSidebar() {
  const root = document.documentElement;
  if (!root) return;
  const clear = () => { root.removeAttribute('data-unhook-guide-fix'); root.removeAttribute('data-unhook-guide-pad'); GUIDE_VARS.forEach((n) => root.style.removeProperty(n)); };
  if (!topBar.guard) { clear(); return; }
  clear(); // measure the natural position, without our own correction
  const bar = document.querySelector('#masthead-container');
  const br = bar ? bar.getBoundingClientRect() : null;
  const bottom = br && br.width > 0 && br.height > 0 && getComputedStyle(bar).display !== 'none' ? br.bottom : 0;
  if (bottom <= 0) return;
  let fix = false;
  GUIDE_TARGETS.forEach((t) => {
    const el = document.querySelector(t.sel);
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return; // not rendered
    const shift = Math.max(0, Math.ceil(bottom - r.top));
    if (!shift) return;
    root.style.setProperty(t.shift, shift + 'px');
    if (t.pad) { // keep the list where it was if YouTube already pads it: only the clipping edge moves
      const pad = parseFloat(getComputedStyle(el).paddingTop) || 0;
      if (pad > 0) { root.style.setProperty(t.pad, Math.max(0, pad - shift) + 'px'); root.setAttribute('data-unhook-guide-pad', ''); }
    }
    fix = true;
  });
  if (fix) { root.style.setProperty('--unhook-bar-bottom', bottom + 'px'); root.setAttribute('data-unhook-guide-fix', ''); }
}

function videoSidebarFillCss(w) {
  return [
    // YouTube sizes the main column from these two variables (sidebar width), so zero them
    w + ' { --ytd-watch-flexy-sidebar-width: 0px !important; --ytd-watch-flexy-sidebar-min-width: 0px !important; }',
    w + ' #columns { max-width: none !important; }',
    w + ' #primary.ytd-watch-flexy { flex: 1 1 0% !important; width: auto !important; max-width: none !important; min-width: 0 !important; margin-right: 0 !important; }',
  ].concat(belowFillCss(w));
}

// The area under the player (title, description, live chat teaser, comments) fills whatever
// width its column has, whether or not the sidebar next to it is still in use.
function belowFillCss(w) {
  return [
    w + ' #primary-inner.ytd-watch-flexy, ' + w + ' #below.ytd-watch-flexy, ' + w + ' ytd-watch-metadata, ' + w + ' ytd-comments { max-width: none !important; width: 100% !important; box-sizing: border-box; }',
    // The blocks inside the column keep their own width caps (live streams: the description box and
    // the "Live chat" teaser stop short of the column edge), so lift those as well.
    w + ' #below.ytd-watch-flexy > *, ' + w + ' ytd-watch-metadata > *, ' + w + ' ytd-watch-metadata #bottom-row, ' + w + ' ytd-watch-metadata #description, ' + w + ' ytd-watch-metadata #description-inner, ' + w + ' ytd-watch-metadata #description-inline-expander, ' + w + ' ytd-live-chat-teaser, ' + w + ' #teaser-carousel { max-width: none !important; box-sizing: border-box; }',
    w + ' #below.ytd-watch-flexy > *, ' + w + ' ytd-watch-metadata #bottom-row, ' + w + ' ytd-watch-metadata #description { width: 100% !important; }'
  ];
}

const SIDEBAR_FIX_CSS = [
  'html[data-unhook-guide-fix] ytd-guide-renderer #guide-inner-content { margin-top: var(--unhook-guide-shift, 0px) !important; max-height: calc(100vh - var(--unhook-bar-bottom, 0px)) !important; }',
  'html[data-unhook-guide-pad] ytd-guide-renderer #guide-inner-content { padding-top: var(--unhook-guide-pad, 0px) !important; }',
  'html[data-unhook-guide-fix] ytd-mini-guide-renderer { margin-top: var(--unhook-mini-shift, 0px) !important; }'
];

function unhookSyncTopBar() { syncTheme(); syncSidebar(); }

// One re-measure now (next frame) and one after YouTube has rendered the new page.
function scheduleTopBarSync() {
  if (!topBar.blurOff && !topBar.guard) return;
  if (topBar.frame == null) {
    const run = () => { topBar.frame = null; unhookSyncTopBar(); };
    topBar.frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 16);
  }
  clearTimeout(topBar.timer);
  topBar.timer = setTimeout(unhookSyncTopBar, 400);
}

function updateTopBarSync() {
  const root = document.documentElement;
  if (!root) return;
  // theme: a single attributes-only observer on <html> (no subtree, no text), only while needed
  if (topBar.blurOff && !topBar.themeObserver && typeof MutationObserver === 'function') {
    topBar.themeObserver = new MutationObserver(syncTheme);
    topBar.themeObserver.observe(root, { attributes: true, attributeFilter: ['dark'] });
  } else if (!topBar.blurOff && topBar.themeObserver) {
    topBar.themeObserver.disconnect(); topBar.themeObserver = null;
  }
  // size: follow the top bar's own height changes (text size, density, hidden controls)
  const bar = topBar.guard ? document.querySelector('#masthead-container') : null;
  if (typeof ResizeObserver === 'function') {
    if (bar && bar !== topBar.observedBar) {
      if (topBar.sizeObserver) topBar.sizeObserver.disconnect();
      topBar.sizeObserver = new ResizeObserver(scheduleTopBarSync);
      topBar.sizeObserver.observe(bar);
      topBar.observedBar = bar;
    } else if (!bar && topBar.sizeObserver) {
      topBar.sizeObserver.disconnect(); topBar.sizeObserver = null; topBar.observedBar = null;
    }
  }
  unhookSyncTopBar();
  scheduleTopBarSync();
}

// ---- Always open videos in Theater mode
// YouTube switches modes with the player's own Theater button, so that is what is pressed: once
// per video, after the player has shown its button and had a moment to restore the mode you last
// used. Nothing is pressed when the page is already in Theater mode, in fullscreen, or in a
// narrow window (no button). Switching back to the normal view later in the same video sticks.
const theater = { on: false, timer: null, tries: 0, doneFor: null, seenAt: 0 };
const THEATER_TICK_MS = 300, THEATER_MAX_TRIES = 50, THEATER_SETTLE_MS = 800;

function theaterTick() {
  theater.tries += 1;
  const stop = () => { clearInterval(theater.timer); theater.timer = null; };
  const id = location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null;
  if (!theater.on || !id || theater.doneFor === id || theater.tries > THEATER_MAX_TRIES) { stop(); return; }
  const flexy = document.querySelector('ytd-watch-flexy');
  if (!flexy) return;
  if (flexy.hasAttribute('theater')) { theater.doneFor = id; stop(); return; }
  if (flexy.hasAttribute('fullscreen')) return;
  const btn = document.querySelector('#movie_player .ytp-size-button');
  if (!btn || !(btn.offsetWidth || btn.offsetHeight)) { theater.seenAt = 0; return; }
  if (!theater.seenAt) { theater.seenAt = Date.now(); return; }
  if (Date.now() - theater.seenAt < THEATER_SETTLE_MS) return;
  theater.doneFor = id;
  btn.click();
  stop();
}

function startTheaterWatch() {
  if (!theater.on) return;
  theater.tries = 0; theater.seenAt = 0;
  if (!theater.timer) theater.timer = setInterval(theaterTick, THEATER_TICK_MS);
}

function syncTheaterMode(on) {
  const was = theater.on;
  theater.on = on;
  if (on && !was) { theater.doneFor = null; startTheaterWatch(); }
  else if (on && !theater.timer) startTheaterWatch(); // a navigation: look at the new page
  else if (!on && theater.timer) { clearInterval(theater.timer); theater.timer = null; }
}

async function main() {
  // Chrome/Firefox compatibility
  const settings = await browserAPI.storage.local.get(SETTING_KEYS);
  applyStyles(settings);
}

// Content scripts run after DOM is ready by default, so call main directly
main();

// Listen for storage changes and reapply all settings.
// Keys starting with "ng_" hold preset/budget bookkeeping (written every few seconds
// while watching), they never affect the page, so they are ignored here.
browserAPI.storage.onChanged.addListener((changes) => {
  if (Object.keys(changes).some((key) => SETTING_KEYS.includes(key))) main();
});

document.body.addEventListener("yt-navigate-start", function(event) {
  main();
});

// Re-measure after YouTube finishes a navigation and when the window changes size.
document.body.addEventListener('yt-navigate-finish', scheduleTopBarSync);
document.body.addEventListener('yt-navigate-finish', startTheaterWatch);
window.addEventListener('resize', scheduleTopBarSync);
