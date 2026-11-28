'use strict';
// Alleen voor de browser-demo: wachtwoorden blijven in de eigen browser, dus een simpele hash volstaat.
const { Buffer } = require('buffer');

exports.randomBytes = (n) => {
  const b = Buffer.alloc(n);
  globalThis.crypto.getRandomValues(b);
  return b;
};

exports.scryptSync = (password, salt, len) => {
  const input = String(password) + '|' + Buffer.from(salt).toString('hex');
  const out = Buffer.alloc(len);
  let h = 0x811c9dc5;
  for (let round = 0; round < 2000; round++) {
    for (let i = 0; i < input.length; i++) { h ^= input.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    h ^= round; h = Math.imul(h, 0x01000193) >>> 0;
    out[round % len] ^= h & 0xff;
  }
  return out;
};

exports.timingSafeEqual = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
