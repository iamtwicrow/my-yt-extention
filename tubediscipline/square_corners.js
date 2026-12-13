// TubeDiscipline - square corners.
// Removes every rounded corner (border-radius: 0) on YouTube only or on every website,
// depending on the "Square corners" choice in the Control Panel (Settings). The rule itself is
// square_corners.css (injected by the browser, immune to a site's Content-Security-Policy); this
// script only switches it on by putting one attribute on <html>. The choice reaches it as the
// flat storage key `squareCorners` ('off' | 'youtube' | 'all'), written by background.js. It
// reads that one key and nothing else, and follows changes live: no page reload needed.
(function () {
  'use strict';
  const api = globalThis.browser || globalThis.chrome;
  const ATTR = 'data-tubediscipline-square';
  const isYouTube = location.hostname === 'www.youtube.com';
  let mode = 'off';

  const wanted = () => mode === 'all' || (mode === 'youtube' && isYouTube);
  function apply() {
    const root = document.documentElement;
    if (!root) return;
    if (wanted()) { if (!root.hasAttribute(ATTR)) root.setAttribute(ATTR, ''); }
    else if (root.hasAttribute(ATTR)) root.removeAttribute(ATTR);
  }

  // A site's script may rebuild <html> attributes: put ours back (cheap: attributes of <html> only).
  new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: [ATTR] });

  const read = (v) => (v === 'all' || v === 'youtube' ? v : 'off');
  api.storage.local.get('squareCorners').then((r) => { mode = read(r && r.squareCorners); apply(); }).catch(() => {});
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.squareCorners) { mode = read(changes.squareCorners.newValue); apply(); }
  });
})();
