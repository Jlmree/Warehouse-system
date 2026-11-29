'use strict';
// Browser-demo: de echte server (src/) draait hier in de pagina, met SQLite in het geheugen.
window.WMS_DEMO = true;

const initSqlJs = require('sql.js/dist/sql-asm.js');
const sqlite = require('./shims/sqlite');
const express = require('./shims/express');
const { seed } = require('./seed');

// Verhoog DEMO_VERSION als de voorbeelddata verandert: oude opgeslagen demo's beginnen dan opnieuw.
const DEMO_VERSION = 8;
const DB_KEY = `wms.demo.db.v${DEMO_VERSION}`;
const COOKIE_KEY = `wms.demo.cookie.v${DEMO_VERSION}`;

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch { /* geen opslag */ } },
};

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

window.WMS_DEMO_RESET = () => {
  store.del(DB_KEY);
  store.del(COOKIE_KEY);
  location.reload();
};

(async () => {
  for (const old of ['wms.demo.db', 'wms.demo.cookie', ...[1, 2, 3, 4, 5, 6, 7].flatMap((v) => [`wms.demo.db.v${v}`, `wms.demo.cookie.v${v}`])]) store.del(old);
  const SQL = await initSqlJs();
  let saved = null;
  const raw = store.get(DB_KEY);
  if (raw) { try { saved = fromB64(raw); } catch { saved = null; } }
  sqlite.setup(SQL, saved);

  const { open } = require('../src/db');
  const { createApp } = require('../src/app');
  const db = open(':memory:');
  const app = createApp(db);

  // Database na wijzigingen bewaren in deze browser.
  let saveTimer = null;
  const persist = () => { store.set(DB_KEY, toB64(db.export())); };
  sqlite.onWrite(() => { clearTimeout(saveTimer); saveTimer = setTimeout(persist, 400); });

  let cookie = store.get(COOKIE_KEY) || '';
  window.WMS_FETCH = async (url, init = {}) => {
    const u = new URL(url, 'http://demo.local');
    const query = {};
    u.searchParams.forEach((v, k) => { query[k] = v; });
    const reqHeaders = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    let body;
    if (init.body !== undefined) {
      if (typeof init.body === 'string') body = JSON.parse(init.body);
      else body = new Uint8Array(init.body instanceof ArrayBuffer ? init.body : await init.body.arrayBuffer());
    }
    const r = await express.dispatch(app, {
      method: (init.method || 'GET').toUpperCase(), path: u.pathname, query,
      headers: { ...reqHeaders, cookie }, body,
    });
    const setCookie = r.headers['set-cookie'];
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      cookie = /Max-Age=0/.test(setCookie) ? '' : pair;
      store.set(COOKIE_KEY, cookie);
    }
    const headers = { ...r.headers };
    delete headers['set-cookie'];
    delete headers['content-disposition'];
    return new Response(r.body ?? '', { status: r.status, headers });
  };

  if (!saved) {
    try { await seed(window.WMS_FETCH); } catch (e) { console.error('Voorbeelddata mislukt', e); }
    persist();
  }

  const start = () => window.WMS_RENDER ? window.WMS_RENDER() : setTimeout(start, 20);
  start();
})().catch((e) => {
  console.error(e);
  const m = document.getElementById('main');
  if (m) m.textContent = 'De demo kon niet starten: ' + (e && e.message);
});
