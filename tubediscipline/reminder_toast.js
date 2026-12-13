// Shows reminders (sent by background.js) as a small banner on YouTube pages.
//
// - The banner lives in a closed shadow root, so YouTube's styles can't change it and the
//   hide rules of unhook.js never touch it.
// - A reminder that arrives while this tab is in the background waits until the tab is shown
//   (for up to 10 minutes), so it is not "shown" to nobody.
// - In fullscreen the banner moves into the fullscreen element so it stays visible.
// - Each reminder replaces its own older banner; at most 4 banners are stacked.
(() => {
  const browserAPI = globalThis.browser || globalThis.chrome;
  if (!browserAPI || !browserAPI.runtime || !browserAPI.runtime.onMessage) return;

  const MAX_BANNERS = 4;
  const WAIT_HIDDEN_MS = 10 * 60000;
  let host = null, root = null, list = null;
  let pending = [];

  const CSS = `
    :host { all: initial; }
    .list { position: fixed; top: 64px; right: 16px; z-index: 2147483647; display: flex; flex-direction: column; gap: 8px;
      width: min(360px, calc(100vw - 32px)); font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .b { background: #1f1f1f; color: #fff; border: 1px solid #444; border-left: 4px solid #6c5ce7; padding: 10px 12px;
      box-shadow: 0 6px 20px rgba(0,0,0,.45); display: grid; grid-template-columns: 1fr auto; gap: 2px 10px; }
    .t { font-weight: 600; color: #a99dff; overflow-wrap: anywhere; }
    .n { grid-column: 1; color: #aaa; font-size: 12px; }
    .m { grid-column: 1 / 3; margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; }
    button { grid-column: 2; grid-row: 1 / 3; align-self: start; background: transparent; color: #ccc; border: 1px solid #555;
      font: inherit; cursor: pointer; padding: 2px 10px; }
    button:hover { background: #333; color: #fff; }
    button:focus-visible { outline: 1px solid #6c5ce7; outline-offset: 1px; }
  `;

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('tubediscipline-reminders');
    root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    list = document.createElement('div');
    list.className = 'list';
    list.setAttribute('role', 'region');
    list.setAttribute('aria-label', 'TubeDiscipline reminders');
    root.append(style, list);
    place();
  }

  // Inside the fullscreen element while there is one (otherwise it would be hidden).
  function place() {
    if (!host) return;
    const parent = document.fullscreenElement || document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  }

  function show(item) {
    ensureHost();
    list.querySelectorAll('.b').forEach((b) => { if (b.dataset.id === item.id) b.remove(); });
    const b = document.createElement('div');
    b.className = 'b';
    b.dataset.id = item.id;
    b.setAttribute('role', 'alert');
    const t = document.createElement('div'); t.className = 't'; t.textContent = item.name;
    const n = document.createElement('div'); n.className = 'n'; n.textContent = 'Reminder \u00b7 ' + item.note;
    const m = document.createElement('div'); m.className = 'm'; m.textContent = item.message;
    const x = document.createElement('button');
    x.type = 'button'; x.textContent = 'OK'; x.title = 'Close this reminder';
    x.addEventListener('click', () => { b.remove(); if (!list.children.length) host.remove(); });
    b.append(t, x, n, m);
    list.prepend(b);
    while (list.children.length > MAX_BANNERS) list.lastChild.remove();
  }

  function flush() {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    const due = pending.filter((p) => now - p.received <= WAIT_HIDDEN_MS);
    pending = [];
    due.forEach((p) => show(p.item));
  }

  browserAPI.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'td-reminder' || !Array.isArray(msg.items)) return undefined;
    const now = Date.now();
    msg.items.forEach((item) => {
      if (!item || typeof item.message !== 'string') return;
      pending = pending.filter((p) => p.item.id !== item.id);
      pending.push({ item: { id: String(item.id), name: String(item.name || 'Reminder'), message: item.message, note: String(item.note || '') }, received: now });
    });
    flush();
    return Promise.resolve({ ok: true });
  });

  document.addEventListener('visibilitychange', flush);
  document.addEventListener('fullscreenchange', place);
})();
