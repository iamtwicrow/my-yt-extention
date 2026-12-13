// Reports whether this YouTube tab is actually being used. The background merges the
// reports of all tabs (interval union) so overlapping time is only counted once.
//
// A tab counts as active when:
//   - a video is playing (also when the tab is in the background: it is being consumed), or
//   - the tab is visible, its window is focused and the user interacted in the last 2 minutes.
// Hidden/paused tabs, unfocused tabs and idle tabs are not counted.
(() => {
  const browserAPI = globalThis.browser || globalThis.chrome;
  const BEAT_MS = 5000;
  const IDLE_MS = 120000;

  let lastInteraction = Date.now();
  let lastSentActive = false;

  function videoPlaying() {
    return Array.from(document.querySelectorAll('video.html5-main-video'))
      .some((v) => !v.paused && !v.ended && v.readyState > 2);
  }

  function isActive() {
    if (videoPlaying()) return true;
    return document.visibilityState === 'visible' && document.hasFocus() && Date.now() - lastInteraction < IDLE_MS;
  }

  function beat() {
    const active = isActive();
    // Nothing to tell the background while inactive, except the moment activity stops.
    if (!active && !lastSentActive) return;
    lastSentActive = active;
    try {
      const p = browserAPI.runtime.sendMessage({ type: 'beat', active });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {
      // extension was reloaded/updated: this orphaned script just stops reporting
    }
  }

  const touch = () => { lastInteraction = Date.now(); };
  ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach((ev) => {
    window.addEventListener(ev, touch, { passive: true, capture: true });
  });

  // state transitions are reported immediately so start/stop is accurate
  ['visibilitychange', 'focus', 'blur'].forEach((ev) => window.addEventListener(ev, beat));
  ['play', 'pause', 'ended'].forEach((ev) => document.addEventListener(ev, beat, true)); // media events don't bubble
  window.addEventListener('pagehide', () => { lastInteraction = 0; beat(); });

  setInterval(beat, BEAT_MS);
  beat();
})();
