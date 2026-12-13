// Helpers shared by popup.js and options.js. All rule logic comes from engine.js;
// this file only talks to the background and renders the status.
const UI = (() => {
  const api = globalThis.browser || globalThis.chrome;
  const E = globalThis.UnhookEngine;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v === undefined || v === null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k in el && k !== 'list') el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    });
    children.flat().forEach((c) => {
      if (c === null || c === undefined || c === false) return;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    });
    return el;
  }

  async function send(msg) {
    const res = await api.runtime.sendMessage(msg);
    if (!res) throw new Error('No response from the extension background.');
    return res;
  }

  // ---- password protection
  // The unlock token lives only in this page's memory: closing or reloading the page,
  // locking, 15 idle minutes or a browser restart all require the password again.
  let token = null;
  const lockListeners = [];
  function setToken(t) { token = t || null; }
  function hasToken() { return !!token; }
  function onLocked(cb) { lockListeners.push(cb); }

  // A reply to a request sent with a token that has since been replaced (e.g. a status check
  // racing with "enable" or "unlock") says nothing about the current token: ask again.
  async function auth(type, args, retried) {
    try {
      const sent = token;
      const res = await send(Object.assign({ type: 'auth.' + type, token: sent }, args || {}));
      if (token !== sent && !res.token && !retried && (type === 'status' || res.locked)) return auth(type, args, true);
      if (res.token) token = res.token;
      if (res.ok && res.enabled && !res.unlocked) token = null;
      if (res.locked) { token = null; lockListeners.forEach((f) => f()); }
      return res;
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // Returns {ok, result, error, locked}; never throws, so callers can just show `error`.
  async function op(name, args, retried) {
    try {
      const sent = token;
      const res = await send({ type: 'op', op: name, args, token: sent });
      if (res.locked && token && token !== sent && !retried) return op(name, args, true); // unlocked meanwhile
      if (res.locked) { token = null; lockListeners.forEach((f) => f()); }
      return res;
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // ---- text size
  // Applied as data-text-size on <html>; ui.css scales everything from the root font size.
  // A copy in this extension's localStorage lets a page use the right size before the
  // state has arrived from the background (no flash of the wrong size).
  const TS_CACHE = 'ng_text_size';
  function applyTextSize(size) {
    const s = E.TEXT_SIZE_KEYS.includes(size) ? size : E.DEFAULT_TEXT_SIZE;
    document.documentElement.setAttribute('data-text-size', s);
    try { localStorage.setItem(TS_CACHE, s); } catch (e) { /* storage disabled: no cache */ }
    return s;
  }
  try { applyTextSize(localStorage.getItem(TS_CACHE)); } catch (e) { applyTextSize(null); }
  const remPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 14;

  // ---- in-page dialog (scales with the text size, unlike window.confirm)
  // opts: { title, message, confirmText, cancelText, danger, text: [{ id, label, value, maxLength }],
  //         password: [{ id, label, autocomplete }],
  //         onConfirm(values) -> error string | null (async allowed; the dialog stays open on error) }
  // Resolves to the entered values (object) on confirm, or null on cancel.
  function dialog(opts) {
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const errEl = h('div', { class: 'error', role: 'alert' });
      const textInputs = (opts.text || []).map((f) => h('label', { class: 'dlg-field' }, h('span', {}, f.label),
        h('input', { type: 'text', 'data-id': f.id, value: f.value || '', autocomplete: 'off', maxLength: f.maxLength || 40, spellcheck: 'false' })));
      const inputs = textInputs.concat((opts.password || []).map((f) => h('label', { class: 'dlg-field' }, h('span', {}, f.label),
        h('input', { type: 'password', 'data-id': f.id, autocomplete: f.autocomplete || 'off', maxLength: 256 }))));
      const okBtn = h('button', { class: opts.danger ? 'danger-fill' : 'primary' }, opts.confirmText || 'OK');
      const cancelBtn = h('button', {}, opts.cancelText || 'Cancel');
      const message = [].concat(opts.message || []).map((m) => (typeof m === 'string' ? h('p', {}, m) : m));
      const box = h('div', { class: 'dlg', role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title || 'Dialog' },
        opts.title ? h('h3', { class: 'dlg-title' }, opts.title) : null, message, inputs, errEl,
        h('div', { class: 'dlg-actions' }, cancelBtn, okBtn));
      const overlay = h('div', { class: 'dlg-overlay' }, box);
      let busy = false;
      const close = (val) => {
        overlay.remove();
        document.removeEventListener('keydown', onKey, true);
        if (prevFocus && prevFocus.focus) prevFocus.focus();
        resolve(val);
      };
      const values = () => {
        const v = {};
        box.querySelectorAll('input[data-id]').forEach((i) => { v[i.dataset.id] = i.value; });
        return v;
      };
      const confirmNow = async () => {
        if (busy) return;
        const v = values();
        if (opts.onConfirm) {
          busy = true; okBtn.disabled = cancelBtn.disabled = true; errEl.textContent = '';
          let err = null;
          try { err = await opts.onConfirm(v); } catch (e) { err = e.message; }
          busy = false; okBtn.disabled = cancelBtn.disabled = false;
          if (err) { errEl.textContent = err; return; }
        }
        // passwords are handled in onConfirm and dropped here; they are never handed back
        box.querySelectorAll('input[type="password"]').forEach((i) => { i.value = ''; });
        close(opts.password ? {} : v);
      };
      function onKey(e) {
        if (e.key === 'Escape' && !busy) { e.preventDefault(); e.stopPropagation(); close(null); }
        else if (e.key === 'Enter' && !busy && (e.target.tagName === 'INPUT' || e.target === okBtn)) { e.preventDefault(); confirmNow(); }
        else if (e.key === 'Tab') { // keep focus inside the dialog
          const f = Array.from(box.querySelectorAll('input, button')).filter((x) => !x.disabled);
          if (!f.length) return;
          const i = f.indexOf(document.activeElement);
          if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
          else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
        }
      }
      okBtn.addEventListener('click', confirmNow);
      cancelBtn.addEventListener('click', () => { if (!busy) close(null); });
      overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay && !busy) close(null); });
      document.addEventListener('keydown', onKey, true);
      document.body.append(overlay);
      (box.querySelector('input') || okBtn).focus();
    });
  }
  const confirmDialog = (message, opts) => dialog(Object.assign({ message }, opts || {})).then((v) => v !== null);


  // ---- info tooltips
  // tip(text) returns a small (i) button. The text shows in one shared floating bubble
  // (position: fixed on <body>, so no scrolling or overflow:hidden container can clip it):
  // on mouse hover, on keyboard focus, and on tap/click (touch devices have no hover).
  // A tapped bubble stays until the next tap elsewhere, Escape, scroll or resize.
  let tipEl = null, tipAnchor = null, tipPinned = false, tipSeq = 0;
  function tipHide() {
    if (tipEl) tipEl.classList.add('hidden');
    if (tipAnchor) tipAnchor.removeAttribute('aria-describedby');
    tipAnchor = null; tipPinned = false;
  }
  function tipShow(anchor, text, pinned) {
    if (!tipEl) {
      tipEl = h('div', { class: 'tip-bubble hidden', role: 'tooltip', id: 'ng-tip' });
      document.body.append(tipEl);
      const off = (e) => { if (tipAnchor && !(e.target.closest && e.target.closest('.info-tip'))) tipHide(); };
      document.addEventListener('pointerdown', off, true);
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && tipAnchor) tipHide(); }, true);
      window.addEventListener('scroll', tipHide, true);
      window.addEventListener('resize', tipHide);
    }
    if (tipAnchor && tipAnchor !== anchor) tipAnchor.removeAttribute('aria-describedby');
    tipAnchor = anchor; tipPinned = !!pinned;
    tipEl.textContent = text;
    tipEl.classList.remove('hidden');
    anchor.setAttribute('aria-describedby', 'ng-tip');
    const r = anchor.getBoundingClientRect(), b = tipEl.getBoundingClientRect(), m = 8;
    const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    let top = r.bottom + 6;
    if (top + b.height > vh - m && r.top - 6 - b.height >= m) top = r.top - 6 - b.height; // flip above
    top = Math.max(m, Math.min(top, vh - b.height - m));
    const left = Math.max(m, Math.min(r.left + r.width / 2 - b.width / 2, vw - b.width - m));
    tipEl.style.top = top + 'px'; tipEl.style.left = left + 'px';
  }
  function tip(text, name) {
    const btn = h('button', { type: 'button', class: 'info-tip', 'aria-label': (name ? name + ': ' : 'Info: ') + text }, 'ⓘ');
    btn.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse' && !tipPinned) tipShow(btn, text, false); });
    btn.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !tipPinned) tipHide(); });
    btn.addEventListener('focus', () => { if (btn.matches(':focus-visible') && !tipPinned) tipShow(btn, text, false); });
    btn.addEventListener('blur', () => { if (tipAnchor === btn) tipHide(); });
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      if (tipAnchor === btn && tipPinned) tipHide(); else tipShow(btn, text, true);
    });
    return btn;
  }

  async function getState() {
    const res = await send({ type: 'getState' });
    return res.state;
  }

  function onStateChange(cb) {
    api.storage.onChanged.addListener((changes) => { if (changes[E.STATE_KEY]) cb(changes[E.STATE_KEY].newValue); });
  }

  function fmtDuration(ms) {
    if (ms == null) return 'no limit';
    const totalMin = Math.floor(ms / 60000);
    const h = Math.floor(totalMin / 60), m = totalMin % 60;
    if (h && m) return h + 'h ' + m + 'm';
    if (h) return h + 'h';
    if (m) return m + 'm';
    return ms > 0 ? '<1m' : '0m';
  }

  // Clock times follow the user's time format once a page knows it (see setTimeFormat).
  let timeFormat = null;
  function setTimeFormat(f) { timeFormat = E.TIME_FORMAT_KEYS.includes(f) ? f : null; }
  function fmtTime(ms) {
    const d = new Date(ms);
    if (timeFormat) return E.formatMinutes(d.getHours() * 60 + d.getMinutes(), timeFormat);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // Time picker for a stored "HH:MM" value, shown in the chosen format. Hour, minute and
  // (12-hour) AM/PM are separate menus, so every value is valid and unambiguous; the picker
  // converts back and only ever reports a 24-hour "HH:MM". el.setValue(hm) updates it.
  function timePicker(value, fmt, onChange, label) {
    const twelve = fmt === '12h';
    const pad = (n) => String(n).padStart(2, '0');
    const hourSel = h('select', { 'aria-label': (label || 'Time') + ' hour', class: 'tp-h' });
    const minSel = h('select', { 'aria-label': (label || 'Time') + ' minutes', class: 'tp-m' });
    const perSel = twelve ? h('select', { 'aria-label': (label || 'Time') + ' AM or PM', class: 'tp-p' }, h('option', { value: 'AM' }, 'AM'), h('option', { value: 'PM' }, 'PM')) : null;
    const hours = twelve ? [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : Array.from({ length: 24 }, (_, i) => i);
    hourSel.append(...hours.map((x) => h('option', { value: x }, twelve ? String(x) : pad(x))));
    const fill = (minute) => {
      const mins = Array.from({ length: 12 }, (_, i) => i * 5);
      if (!mins.includes(minute)) mins.push(minute); // keep unusual minutes (e.g. 07) selectable
      minSel.replaceChildren(...mins.sort((a, b) => a - b).map((x) => h('option', { value: x }, pad(x))));
    };
    const el = h('span', { class: 'timepicker', role: 'group', 'aria-label': label || 'Time' }, hourSel, h('span', { class: 'tp-sep' }, ':'), minSel, perSel);
    el.setValue = (hm) => {
      const m = E.parseHM(hm);
      if (m == null) return;
      const p = E.timeParts(m, fmt);
      fill(p.minute);
      hourSel.value = String(p.hour); minSel.value = String(p.minute);
      if (perSel) perSel.value = p.period;
    };
    const emit = () => {
      const out = E.partsToHM(+hourSel.value, +minSel.value, perSel ? perSel.value : null);
      if (out) onChange(out);
    };
    [hourSel, minSel, perSel].forEach((x) => { if (x) x.addEventListener('change', emit); });
    el.setValue(value);
    return el;
  }

  function fmtWhen(ms, now) {
    if (ms == null) return 'later';
    const sameDay = new Date(ms).toDateString() === new Date(now).toDateString();
    return sameDay ? fmtTime(ms) : new Date(ms).toLocaleDateString([], { weekday: 'short' }) + ' ' + fmtTime(ms);
  }

  // Explains in one line why a group is (not) available.
  function groupNote(g, now) {
    if (g.blocked) return 'Blocked by "' + g.blockedBy.join('", "') + '"' + (g.blockedUntil ? ' until ' + fmtWhen(g.blockedUntil, now) : '');
    if (g.override) return 'Budget ignored by "' + g.overrideBy.join('", "') + '"' + (g.overrideUntil ? ' until ' + fmtWhen(g.overrideUntil, now) : '');
    if (g.exhausted) return 'Daily budget used up';
    return null;
  }

  function renderStatus(el, state, status, opts) {
    const now = status.now;
    const ag = status.groups[status.activeGroupId];
    const preset = state.presets[status.activePresetId];
    el.replaceChildren();
    const card = h('div', { class: 'status' });
    if (!(opts && opts.hideTitle)) card.append(h('div', { class: 'row' }, h('span', { class: 'big' }, ag.name), h('span', { class: 'muted' }, 'Preset: ' + (preset ? preset.name : '-'))));

    if (ag.limited) {
      // Same look as the toolbar icon ring: starts full and drains as time is used, coloured
      // green -> yellow -> orange -> red with the icon's own colour ramp (TubeIconMeter.colorFor).
      const leftFrac = ag.budgetMs ? Math.max(0, Math.min(1, Math.ceil((ag.remainingMs / ag.budgetMs) * 100) / 100)) : 0;
      const fill = ag.exhausted ? 0 : leftFrac;
      const color = (typeof TubeIconMeter !== 'undefined' && TubeIconMeter.colorFor) ? TubeIconMeter.colorFor(fill) : '#4caf50';
      card.append(h('div', { class: 'bar' + (ag.exhausted ? ' out' : '') },
        h('div', { style: 'width:' + (fill * 100) + '%;background:' + color })));
      // Share of the daily budget still unused. Rounded up, so 0% only shows when nothing is left.
      const leftPct = ag.budgetMs ? Math.max(0, Math.min(100, Math.ceil((ag.remainingMs / ag.budgetMs) * 100))) : 0;
      card.append(h('div', { class: 'row muted' },
        h('span', {}, 'Used ' + fmtDuration(ag.usedMs) + ' of ' + fmtDuration(ag.budgetMs)),
        h('span', {}, ag.exhausted ? 'Over budget (0% left)' : fmtDuration(ag.remainingMs) + ' left (' + leftPct + '%)')));
      card.append(h('div', { class: 'row muted' }, h('span', {}, 'Resets ' + fmtWhen(status.nextResetAt, now)),
        status.nextGroupOnExpiry ? h('span', {}, 'Then \u2192 ' + status.groups[status.nextGroupOnExpiry].name) : null));
    } else {
      card.append(h('div', { class: 'muted' }, 'No daily budget \u00b7 used today ' + fmtDuration(ag.usedMs)));
    }

    const chips = h('div', {});
    chips.append(h('span', { class: 'chip ' + (ag.blocked ? 'bad' : 'good') }, ag.blocked ? 'Timeline: blocked' : 'Timeline: allowed'));
    if (ag.override) chips.append(h('span', { class: 'chip info' }, 'Budget override active'));
    if (status.forced) chips.append(h('span', { class: 'chip bad' }, 'Switched automatically'));
    card.append(chips);

    if (status.forced) {
      const want = status.groups[status.userGroupId];
      if (want) card.append(h('div', { class: 'muted' }, want.name + ': ' + (groupNote(want, now) || 'unavailable') + '. Returns automatically when available.'));
    }
    if (status.degraded) card.append(h('div', { class: 'error' }, 'No group is available right now. Check your timeline schedules.'));
    if (status.nextReminder) card.append(h('div', { class: 'muted' }, '\u23F0 Next reminder: ' + status.nextReminder.name + ' \u00b7 ' + fmtWhen(status.nextReminder.at, now)));
    el.append(card);
  }

  return { api, E, h, send, op, auth, setTimeFormat, timePicker, setToken, hasToken, onLocked, applyTextSize, remPx, tip, dialog, confirmDialog, getState, onStateChange, fmtDuration, fmtTime, fmtWhen, groupNote, renderStatus };
})();
