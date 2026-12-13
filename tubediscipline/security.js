// Password protection primitives (loaded by the background only).
//
// Passwords are never stored. A password is turned into a PBKDF2-HMAC-SHA-256 hash with a
// random 16-byte salt that is unique to that password; only {salt, hash, iterations} is
// kept (storage.local["ng_auth"], read and written by background.js alone). Unlocking
// returns a random session token; only a SHA-256 digest of that token is remembered,
// in storage.session (memory only: every browser restart locks the Control Panel again).
//
// This protects the configuration against changes made through the normal extension
// interface. It is not a defence against someone who can open the browser profile,
// the extension's storage or developer tools: they can remove the extension or its data.
(function (root) {
  'use strict';

  const ALG = 'PBKDF2-SHA256';
  const ITERATIONS = 600000;   // OWASP 2023 recommendation for PBKDF2-HMAC-SHA-256
  const SALT_BYTES = 16;
  const HASH_BITS = 256;
  const MIN_LENGTH = 4;
  const MAX_LENGTH = 256;

  const subtle = () => {
    const c = root.crypto;
    if (!c || !c.subtle || !c.getRandomValues) throw new Error('Secure cryptography is not available.');
    return c.subtle;
  };

  function toB64(bytes) {
    let s = '';
    bytes.forEach((b) => { s += String.fromCharCode(b); });
    return btoa(s);
  }
  function fromB64(str) {
    const s = atob(str);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function toHex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  function randomBytes(n) {
    const b = new Uint8Array(n);
    root.crypto.getRandomValues(b);
    return b;
  }

  // Constant-time comparison (the length of a hash is not secret).
  function equalBytes(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  // Returns a user-facing problem with a new password, or null if it is acceptable.
  function checkNewPassword(pw) {
    if (typeof pw !== 'string' || pw.length < MIN_LENGTH) return 'The password must have at least ' + MIN_LENGTH + ' characters.';
    if (pw.length > MAX_LENGTH) return 'The password is too long (at most ' + MAX_LENGTH + ' characters).';
    if (!pw.trim()) return 'The password cannot consist of spaces only.';
    return null;
  }

  async function derive(password, salt, iterations) {
    const s = subtle();
    const key = await s.importKey('raw', new TextEncoder().encode(String(password).normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
    const bits = await s.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, HASH_BITS);
    return new Uint8Array(bits);
  }

  // -> { alg, iterations, salt, hash } (salt/hash base64). Never contains the password.
  async function hashPassword(password, iterations) {
    const it = iterations || ITERATIONS;
    const salt = randomBytes(SALT_BYTES);
    const hash = await derive(password, salt, it);
    return { alg: ALG, iterations: it, salt: toB64(salt), hash: toB64(hash) };
  }

  async function verifyPassword(password, record) {
    if (!record || record.alg !== ALG || !record.salt || !record.hash) return false;
    if (typeof password !== 'string' || password.length > MAX_LENGTH) return false;
    const actual = await derive(password, fromB64(record.salt), record.iterations);
    return equalBytes(actual, fromB64(record.hash));
  }

  function newToken() { return toHex(randomBytes(32)); }

  async function tokenDigest(token) {
    const d = await subtle().digest('SHA-256', new TextEncoder().encode(String(token)));
    return toHex(new Uint8Array(d));
  }

  const api = { ALG, ITERATIONS, MIN_LENGTH, MAX_LENGTH, checkNewPassword, hashPassword, verifyPassword, newToken, tokenDigest, equalBytes };
  root.UnhookSecurity = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
