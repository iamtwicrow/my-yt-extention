#!/usr/bin/env node
// Builds the Firefox extension package (.xpi) from this folder.
//
//   node build.js            checks everything, then writes  <name>-<version>.xpi  next to this file
//   node build.js --check    only runs the checks (nothing is written)
//   node build.js --out DIR  writes the .xpi into DIR instead
//
// No npm install needed: it only uses what ships with Node.js (version 18 or newer).
//
// What it does
//   1. Validates defaults.js (names, ids, option names, groups, budgets, schedules).
//   2. Checks that every file the manifest and the HTML pages point to exists.
//   3. Packs the extension files into a zip (the .xpi) with manifest.json at the top level.
//      Build tools, tests, the README and old builds are left out automatically.
//   4. Reads the finished .xpi back and verifies every file byte for byte.
//
// An .xpi built here is UNSIGNED. Release Firefox only installs signed add-ons: upload the .xpi
// to https://addons.mozilla.org/developers/ to get it signed (free), or test it unsigned via
// about:debugging -> "This Firefox" -> "Load Temporary Add-on", or in Firefox Developer Edition /
// Nightly with xpinstall.signatures.required set to false.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = __dirname;

// Never packed into the extension.
const EXCLUDE_DIRS = new Set(['node_modules', 'test', 'tests', 'dist', 'build', 'docs', 'scripts']);
const EXCLUDE_FILES = new Set(['build.js', 'build.bat', 'build.sh', 'package.json', 'package-lock.json', 'README.md', 'CHANGELOG.md', '.gitignore', '.gitattributes', '.DS_Store', 'Thumbs.db']);
const EXCLUDE_EXT = new Set(['.xpi', '.zip', '.map', '.log', '.bak', '.orig', '.tmp']);

class BuildError extends Error {}

// ------------------------------------------------------------------ checks

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8')); }
  catch (e) { throw new BuildError(file + ' is missing or not valid JSON: ' + e.message); }
}

function checkDefaults() {
  let defaults, engine;
  try { defaults = require(path.join(ROOT, 'defaults.js')); }
  catch (e) { throw new BuildError('defaults.js could not be loaded: ' + e.message); }
  try { engine = require(path.join(ROOT, 'engine.js')); }
  catch (e) { throw new BuildError('engine.js could not be loaded: ' + e.message); }
  const problems = engine.validateDefaults(defaults);
  if (problems.length) throw new BuildError('defaults.js has ' + problems.length + ' problem' + (problems.length === 1 ? '' : 's') + ':\n  - ' + problems.join('\n  - '));
  const c = engine.defaultConfig();
  return { presets: c.presetOrder.length, groups: c.groupOrder.length, schedules: c.schedules.length };
}

// Every file the extension itself points to.
function referencedFiles(manifest) {
  const refs = new Set();
  const add = (f) => { if (typeof f === 'string' && f && !/^[a-z]+:/i.test(f)) refs.add(f.replace(/^\.?\//, '')); };
  add('manifest.json');
  Object.values(manifest.icons || {}).forEach(add);
  const action = manifest.action || manifest.browser_action || {};
  add(action.default_popup);
  if (typeof action.default_icon === 'string') add(action.default_icon);
  else Object.values(action.default_icon || {}).forEach(add);
  const bg = manifest.background || {};
  add(bg.service_worker); add(bg.page); (bg.scripts || []).forEach(add);
  (manifest.content_scripts || []).forEach((cs) => { (cs.js || []).forEach(add); (cs.css || []).forEach(add); });
  const opt = manifest.options_ui || manifest.options_page;
  add(typeof opt === 'string' ? opt : opt && opt.page);
  ((manifest.declarative_net_request || {}).rule_resources || []).forEach((r) => add(r.path));
  ((manifest.web_accessible_resources || []).forEach((w) => (typeof w === 'string' ? add(w) : (w.resources || []).forEach(add))));
  // scripts and stylesheets the HTML pages load
  [...refs].filter((f) => f.endsWith('.html')).forEach((page) => {
    const full = path.join(ROOT, page);
    if (!fs.existsSync(full)) return;
    const html = fs.readFileSync(full, 'utf8');
    for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) add(m[1]);
    for (const m of html.matchAll(/<link[^>]+href=["']([^"']+\.css)["']/gi)) add(m[1]);
  });
  return refs;
}

// Files that go into the package, as forward-slash paths relative to ROOT.
function collectFiles(outDirAbs) {
  const out = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || EXCLUDE_DIRS.has(ent.name) || full === outDirAbs) continue;
        walk(full);
      } else if (ent.isFile()) {
        if (ent.name.startsWith('.') || EXCLUDE_FILES.has(ent.name) || EXCLUDE_EXT.has(path.extname(ent.name).toLowerCase())) continue;
        out.push(rel);
      }
    }
  })(ROOT);
  out.sort((a, b) => (a === 'manifest.json' ? -1 : b === 'manifest.json' ? 1 : a < b ? -1 : a > b ? 1 : 0));
  return out;
}

// ------------------------------------------------------------------ zip writer (store / deflate)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

function makeZip(entries, when) {
  const { time, date } = dosDateTime(when);
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    let method = 0, body = e.data;
    if (e.data.length > 64) { const d = zlib.deflateRawSync(e.data, { level: 9 }); if (d.length < e.data.length) { method = 8; body = d; } }
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42); // 38 = external attributes, 42 = local header offset
    centrals.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const cdSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// Reads a zip back (central directory) and returns [{ name, data }]; throws if anything is off.
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new BuildError('Self-check failed: not a zip file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new BuildError('Self-check failed: damaged central directory.');
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    const lstart = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(lstart, lstart + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    if (data.length !== usize || crc32(data) !== crc) throw new BuildError('Self-check failed: ' + name + ' does not match.');
    out.push({ name, data });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

// ------------------------------------------------------------------ build

function build(opts) {
  const o = opts || {};
  const log = o.log || (() => {});
  const manifest = readJson('manifest.json');
  if (!manifest.name || !manifest.version) throw new BuildError('manifest.json needs "name" and "version".');
  if (manifest.manifest_version !== 3 && manifest.manifest_version !== 2) throw new BuildError('manifest.json: unexpected manifest_version.');

  const counts = checkDefaults();
  log('defaults.js ok: ' + counts.presets + ' presets, ' + counts.groups + ' groups, ' + counts.schedules + ' schedules');

  const missing = [...referencedFiles(manifest)].filter((f) => !fs.existsSync(path.join(ROOT, f)));
  if (missing.length) throw new BuildError('Files named by manifest.json / the HTML pages are missing:\n  - ' + missing.join('\n  - '));

  const outDir = path.resolve(o.outDir || ROOT);
  const files = collectFiles(outDir === ROOT ? null : outDir);
  const refs = referencedFiles(manifest);
  const unused = files.filter((f) => !refs.has(f) && f !== 'LICENSE' && f !== 'LICENSE.md' && f !== 'LICENSE.txt');
  if (unused.length) log('note: packed but not referenced by the manifest or the pages: ' + unused.join(', '));
  if (!files.includes('manifest.json')) throw new BuildError('manifest.json is not in the package.');
  log('files: ' + files.length);

  if (o.checkOnly) return { checkOnly: true, files };

  const slug = String(manifest.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'extension';
  const outFile = path.join(outDir, slug + '-' + manifest.version + '.xpi');
  const entries = files.map((f) => ({ name: f, data: fs.readFileSync(path.join(ROOT, f)) }));
  const zip = makeZip(entries, new Date());

  // self-check: read the package back and compare every file with the source
  const back = readZip(zip);
  if (back.length !== entries.length) throw new BuildError('Self-check failed: file count differs.');
  back.forEach((b, i) => { if (b.name !== entries[i].name || !b.data.equals(entries[i].data)) throw new BuildError('Self-check failed: ' + b.name); });
  if (back[0].name !== 'manifest.json') throw new BuildError('Self-check failed: manifest.json must come first.');

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outFile, zip);
  return { outFile, size: zip.length, files, version: manifest.version, name: manifest.name };
}

module.exports = { build, makeZip, readZip, crc32, BuildError };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node build.js [--check] [--out DIR]\n\n  (no option)  validate, then write <name>-<version>.xpi into this folder\n  --check      only run the checks\n  --out DIR    write the .xpi into DIR');
    process.exit(0);
  }
  const oi = args.indexOf('--out');
  try {
    const r = build({ checkOnly: args.includes('--check'), outDir: oi >= 0 ? args[oi + 1] : null, log: (m) => console.log(m) });
    if (r.checkOnly) console.log('All checks passed. (--check: no file written)');
    else console.log('\nBuilt ' + path.relative(process.cwd(), r.outFile) + '  (' + (r.size / 1024).toFixed(1) + ' KB, ' + r.files.length + ' files, ' + r.name + ' ' + r.version + ')');
  } catch (e) {
    console.error('\nBuild failed: ' + (e instanceof BuildError ? e.message : e.stack || e));
    process.exit(1);
  }
}
