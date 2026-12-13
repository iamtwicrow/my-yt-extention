// Runs in YouTube's own page context ("world": "MAIN", document_start) because only there can
// the page's Notification API be wrapped. It has no extension access: unhook.js (isolated
// world) sets data-unhook-block-notifications="1" on <html> while the active preset has
// "Block Notifications" on, and this script checks that flag at the moment of each call,
// so switching presets takes effect immediately without reloading the tab.
//
// While blocked, on www.youtube.com only:
//   - Notification.requestPermission() shows no prompt and reports the current permission
//     ("default" stays "default": nothing is denied or saved in Firefox's site permissions);
//   - new Notification(...) and registration.showNotification(...) display nothing.
// Notifications pushed by YouTube's service worker while no YouTube tab is open are outside
// any extension's reach: Firefox's own site permission controls those.
(() => {
  'use strict';
  const N = window.Notification;
  if (typeof N !== 'function' || N.__unhookGuarded) return;
  const blocked = () => document.documentElement && document.documentElement.getAttribute('data-unhook-block-notifications') === '1';

  const silent = () => {
    const t = new EventTarget();
    t.close = () => {};
    return t;
  };
  const origRequest = N.requestPermission;
  const request = function requestPermission(cb) {
    if (!blocked()) return origRequest.apply(N, arguments);
    const p = Promise.resolve(N.permission === 'denied' ? 'denied' : N.permission === 'granted' ? 'granted' : 'default');
    if (typeof cb === 'function') p.then(cb);
    return p;
  };
  const Guarded = new Proxy(N, {
    construct(target, args, newTarget) {
      return blocked() ? silent() : Reflect.construct(target, args, newTarget === Guarded ? target : newTarget);
    },
    get(target, prop) {
      if (prop === 'requestPermission') return request;
      if (prop === '__unhookGuarded') return true;
      return Reflect.get(target, prop, target);
    }
  });
  try {
    Object.defineProperty(window, 'Notification', { value: Guarded, writable: true, configurable: true });
  } catch (e) { return; }

  const SWR = window.ServiceWorkerRegistration;
  if (SWR && SWR.prototype && typeof SWR.prototype.showNotification === 'function') {
    const origShow = SWR.prototype.showNotification;
    SWR.prototype.showNotification = function showNotification() {
      return blocked() ? Promise.resolve() : origShow.apply(this, arguments);
    };
  }
})();
