// Toolbar icon "health bar".
//
// The icon is the round TubeDiscipline logo: a dark disc with a play button inside and a
// ring around its edge. While the ACTIVE group has a daily time budget, the ring is the
// health bar: it starts full and drains in 100 small steps (back towards the top of the icon) as the budget is
// used up, and its colour runs smoothly from green (plenty of time) through yellow and
// orange to red (almost out). When the budget is spent only the dark track of the ring is
// left. The tooltip says how much time is left in words. Groups without a budget show the
// normal blue logo files (icons/unhook*.png, drawn by this same code with draw(ctx, size)).
//
// background.js calls TubeIconMeter.update(...) after every state change (a YouTube tab
// reports activity every few seconds). The icon is only redrawn when what it shows has
// actually changed, so this costs next to nothing.
//
// The drawing works in a 128 x 128 design space and is scaled to 16 / 32 / 48 px, so the
// browser can pick the right size for normal and high-DPI screens.
(function (root) {
  'use strict';

  const SIZES = [16, 32, 48];
  const STEPS = 100;
  const RING = { cx: 64, cy: 64, r: 55, width: 14 };   // the ring sits on the edge of the disc (design space 128)
  const COLORS = { track: '#334155', trackEmpty: '#6b2f33' };
  const LOGO_FRAC = 1;                                  // the plain logo's ring is full: nothing drains
  const DEFAULT_ICONS = { 16: 'icons/unhook_16.png', 32: 'icons/unhook.png', 48: 'icons/unhook_48.png' };
  const BASE_TITLE = 'TubeDiscipline';

  // ---------------------------------------------------------------- pure part (tested)

  // "1 h 5 min", "23 min", "less than a minute"
  function formatLeft(ms) {
    const min = Math.ceil(Math.max(0, ms) / 60000);
    if (min <= 0) return 'none';
    if (ms < 60000) return 'less than a minute';
    if (min < 60) return min + ' min';
    const h = Math.floor(min / 60), m = min % 60;
    return h + ' h' + (m ? ' ' + m + ' min' : '');
  }

  function hslHex(h, sat, lig) {
    const k = (n) => (n + h / 30) % 12;
    const a = sat * Math.min(lig, 1 - lig);
    const ch = (n) => Math.round(255 * (lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
    return '#' + [ch(0), ch(8), ch(4)].map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  // Green (full) -> yellow -> orange -> red (empty), one smooth ramp. The full end is the soft
  // green of the Control Panel (#6fcf7f); the colours get a little deeper towards red so that
  // "almost out" still reads clearly.
  function colorFor(frac) {
    const f = Math.min(1, Math.max(0, frac));
    return hslHex(129 * f, 0.6 - 0.08 * f, 0.52 + 0.11 * f);
  }

  // The plain logo (a group without a budget) is blue: a hue the green-to-red ramp never uses,
  // so the two are never mistaken for each other.
  const LOGO_COLOR = hslHex(212, 0.6, 0.58);

  // What the icon should show for this state, or null when the active group has no budget.
  // `engine` is UnhookEngine (groupStatus is the single source of truth for "time left").
  function meterInfo(engine, state, now) {
    const gid = state && state.activeGroupId;
    if (!gid || !state.groups || !state.groups[gid]) return null;
    const st = engine.groupStatus(state, gid, now);
    if (!st.limited || !(st.budgetMs > 0)) return null;
    const exact = Math.min(1, Math.max(0, st.remainingMs / st.budgetMs));
    // The ring drains in 100 steps of 1 % each (every step is a slightly different icon and colour;
    // the icon is only redrawn when the step changes, so this stays cheap);
    // any time left shows at least one step, only a used-up budget shows an empty ring.
    const frac = Math.ceil(exact * STEPS) / STEPS;
    const left = st.remainingMs;
    return {
      groupId: gid, groupName: st.name, frac, color: colorFor(frac),
      remainingMs: left, budgetMs: st.budgetMs,
      title: BASE_TITLE + ' \u00b7 ' + st.name + ': ' + (left > 0 ? formatLeft(left) + ' left of ' + formatLeft(st.budgetMs) : 'daily budget used up')
    };
  }

  // Everything that changes how the icon looks or what the tooltip says.
  function iconKey(info) {
    if (!info) return 'plain';
    return [info.groupId, Math.round(info.frac * STEPS), info.title].join('|');
  }

  // ---------------------------------------------------------------- drawing

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
  }

  // Draws the round logo on a square canvas context of `size` px. `frac` is how much of the
  // ring is filled (0..1), `color` its colour. Used for the health bar and, with the defaults,
  // for the plain logo.
  function draw(ctx, size, frac, color) {
    if (frac == null) frac = LOGO_FRAC;
    ctx.save();
    ctx.clearRect(0, 0, size, size);
    ctx.scale(size / 128, size / 128);

    // dark disc (the whole icon is a circle, nothing outside it)
    const g = ctx.createLinearGradient(0, 0, 128, 128);
    g.addColorStop(0, '#1e293b');
    g.addColorStop(1, '#0f172a');
    ctx.beginPath();
    ctx.arc(64, 64, 64, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();

    // ring: dark track, then the part that is left (starts at the top, runs clockwise)
    ctx.lineWidth = RING.width;
    ctx.strokeStyle = frac > 0 ? COLORS.track : COLORS.trackEmpty;
    ctx.beginPath();
    ctx.arc(RING.cx, RING.cy, RING.r, 0, Math.PI * 2);
    ctx.stroke();
    if (frac > 0) {
      ctx.strokeStyle = color || LOGO_COLOR;
      ctx.lineCap = frac >= 1 ? 'butt' : 'round';
      ctx.beginPath();
      const top = -Math.PI / 2;
      ctx.arc(RING.cx, RING.cy, RING.r, top, top + Math.PI * 2 * Math.min(1, frac));
      ctx.stroke();
    }

    // play button, scaled up to fill the disc
    ctx.translate(64, 64);
    ctx.scale(1.5, 1.5);
    ctx.translate(-66, -64);
    ctx.beginPath();
    ctx.moveTo(54, 44); ctx.lineTo(54, 84);
    ctx.quadraticCurveTo(54, 88, 58, 85.8);
    ctx.lineTo(87, 66.2);
    ctx.quadraticCurveTo(90, 64, 87, 61.8);
    ctx.lineTo(58, 42.2);
    ctx.quadraticCurveTo(54, 40, 54, 44);
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.restore();
  }

  function defaultCanvas(size) {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(size, size);
    if (typeof document !== 'undefined' && document.createElement) {
      const c = document.createElement('canvas');
      c.width = size; c.height = size;
      return c;
    }
    return null;
  }

  // { 16: ImageData, 32: ImageData, 48: ImageData }, or null if this environment can't draw.
  function render(info, makeCanvas) {
    const make = makeCanvas || defaultCanvas;
    const out = {};
    for (const size of SIZES) {
      const canvas = make(size);
      const ctx = canvas && canvas.getContext && canvas.getContext('2d');
      if (!ctx) return null;
      draw(ctx, size, info.frac, info.color);
      out[size] = ctx.getImageData(0, 0, size, size);
    }
    return out;
  }

  // ---------------------------------------------------------------- browser part

  let lastKey = null;

  // Never throws: the icon is a nicety and must never get in the way of the real work.
  function update(api, engine, state, now) {
    try {
      const action = api && (api.action || api.browserAction);
      if (!action || !action.setIcon) return;
      const info = meterInfo(engine, state, now);
      const key = iconKey(info);
      if (key === lastKey) return;

      let icon;
      if (info) {
        const imageData = render(info);
        if (!imageData) return;            // can't draw here: keep whatever icon is showing
        icon = { imageData };
      } else {
        icon = { path: DEFAULT_ICONS };
      }
      lastKey = key;                        // set first so a slow promise can't cause repeats
      const failed = () => { if (lastKey === key) lastKey = null; };
      const p = action.setIcon(icon);
      if (p && p.catch) p.catch(failed);
      if (action.setTitle) {
        const t = action.setTitle({ title: info ? info.title : BASE_TITLE });
        if (t && t.catch) t.catch(() => {});
      }
    } catch (e) {
      lastKey = null;                       // try again on the next state change
    }
  }

  const api = { SIZES, COLORS, RING, LOGO_FRAC, LOGO_COLOR, formatLeft, colorFor, meterInfo, iconKey, draw, render, update };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TubeIconMeter = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
