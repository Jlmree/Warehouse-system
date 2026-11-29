'use strict';
/* Magazijnbeheer — frontend zonder build-stap. */

// ================================================================ hulpfuncties
const $ = (sel, root = document) => root.querySelector(sel);
// In de browser-demo draait de server in de pagina zelf (zie demo/).
const DEMO = !!window.WMS_DEMO;
const doFetch = (url, init) => (window.WMS_FETCH || fetch)(url, init);
const main = () => $('#main');

/** Maak een DOM-element: h('div', {class: 'x', onclick: fn}, 'tekst', kind, ...) */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs != null && attrs !== false && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (k) => {
    if (k == null || k === false) return;
    if (Array.isArray(k)) k.forEach(add);
    else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  };
  kids.forEach(add);
  return el;
}

/** Vervang de inhoud van een element; arrays en null worden netjes afgehandeld. */
function put(el, ...kids) {
  el.replaceChildren();
  kids.flat(Infinity).forEach((k) => { if (k != null && k !== false) el.append(k instanceof Node ? k : String(k)); });
  return el;
}

async function api(method, url, body, opts = {}) {
  if (url === '/login') opts = { ...opts, allow401: true };
  const init = { method, headers: {} };
  if (body instanceof Blob || body instanceof ArrayBuffer) { init.body = body; init.headers['Content-Type'] = 'application/octet-stream'; }
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  const r = await doFetch('/api' + url, init);
  let data = null;
  try { data = await r.json(); } catch { /* geen json */ }
  if (r.status === 401 && !opts.allow401) { state.user = null; go('#/login'); throw new Error('Niet ingelogd'); }
  if (!r.ok) throw new Error(data?.error || `Fout ${r.status}`);
  return data;
}
const GET = (u) => api('GET', u);
const POST = (u, b) => api('POST', u, b ?? {});
const PUT = (u, b) => api('PUT', u, b);
const DEL = (u) => api('DELETE', u);

/** Open of download een bestand dat de server maakt (PDF, Excel). */
async function openFile(url, filename) {
  if (!DEMO) {
    if (filename.endsWith('.pdf')) window.open(url, '_blank');
    else location.href = url;
    return;
  }
  try {
    const r = await doFetch(url, { method: 'GET', headers: {} });
    if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `Fout ${r.status}`);
    const blob = await r.blob();
    const downloads = await window.claude?.use?.('downloads');
    if (!downloads) { toast('Downloaden is hier niet beschikbaar', 'err'); return; }
    await downloads.save({ filename, data: blob });
  } catch (e) {
    if (e?.code === 'declined') return;
    toast(e?.message || 'Downloaden mislukt', 'err');
  }
}

let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 5000 : 2800);
}

function feedback(ok = true) {
  try { navigator.vibrate?.(ok ? 60 : [80, 60, 80]); } catch { /* geen trilfunctie */ }
  try {
    const ctx = feedback.ctx || (feedback.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.value = ok ? 1250 : 300; g.gain.value = 0.06;
    o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (ok ? 0.08 : 0.25));
  } catch { /* geen geluid */ }
}

const fmtDate = (s) => s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('nl-NL', { dateStyle: 'short', timeStyle: 'short' }) : '';
const store = {
  get(k, d) { try { const v = localStorage.getItem('wms.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('wms.' + k, JSON.stringify(v)); } catch { /* geen opslag */ } },
};
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const can = (role) => {
  const order = ['lezer', 'gebruiker', 'beheerder', 'admin'];
  return state.user && order.indexOf(state.user.role) >= order.indexOf(role);
};
const MOVE_LABEL = { ontvangst: 'Ontvangst', verplaatsing: 'Verplaatst', uitgifte: 'Uitgifte', telling: 'Telling', correctie: 'Correctie', import: 'Import', retour: 'Retour' };
const ROLE_LABEL = { admin: 'Admin (alles)', beheerder: 'Beheerder (artikelen, locaties, import)', gebruiker: 'Gebruiker (scannen en mutaties)', lezer: 'Lezer (alleen kijken)' };
// Force elements: sets materiaal die bij elkaar horen. Id 0 = geen force element.
let FES = null;
async function loadFes(force) {
  if (!FES || force) FES = (await GET('/force-elements')).rows;
  return FES;
}
let RECIPIENTS = null;
async function loadRecipients(force) {
  if (!RECIPIENTS || force) RECIPIENTS = (await GET('/recipients')).rows;
  return RECIPIENTS;
}
/** Mag locaties beheren: magazijnbeheerder of beheerder van een force element (de server bewaakt welke). */
const canLoc = () => can('beheerder') || !!state.user?.managedFes?.length;
const isBoss = () => can('beheerder');
const ONDERWEG = 'Onderweg';
const isOnderwegPath = (p) => p === ONDERWEG || String(p || '').startsWith(ONDERWEG + ' ›');
/** Force elements van deze gebruiker (beheerder van, of beperkt tot). Leeg = geen eigen force element. */
const myFes = () => [...new Set([...(state.user?.managedFes || []), ...(state.user?.fes || [])])];
/** Mag direct tellen (voorraad meteen aanpassen): magazijnbeheerder of beheerder van een force element. */
const canDirectCount = () => isBoss() || !!state.user?.managedFes?.length;
/** Mag materiaal op "Onderweg" voor dit force element ontvangen. */
const mayReceive = (feId) => isBoss() || (state.user?.managedFes || []).includes(feId) || !FES?.find((f) => f.id === feId)?.manager_id;

const KIND_ICON = { 'force element': '◫', persoon: '👤', ploeg: '👥', eenheid: '🎖️', overig: '•' };
const feNameOf = (id) => (id ? FES?.find((f) => f.id === Number(id))?.name || `FE #${id}` : '');
/** Mag de ingelogde gebruiker in dit force element werken? (null = geen beperking) */
const canFe = (id) => !state.user?.fes || state.user.fes.includes(Number(id));
const feBadge = (name, extra = '') => h('span', { class: `badge fe ${extra}` }, name || 'geen FE');
/** Force elements waarin de gebruiker mag boeken, als opties voor een keuzelijst. */
function feOptions() {
  const list = (FES || []).filter((f) => canFe(f.id)).map((f) => ({ value: f.id, label: f.name }));
  if (!state.user?.fes) list.push({ value: 0, label: '(geen force element)' });
  return list;
}

const TYPE_ICON = { ruimte: '🏠', stelling: '🗄️', plank: '▤', palletbox: '📦', kast: '🚪', vak: '▫️', overig: '📍' };

// ================================================================ dialoog
function dialog(title, body, buttons) {
  const d = $('#dialog');
  put(d, h('div', { class: 'dh' }, title), h('div', { class: 'db' }, body), h('div', { class: 'df' }, buttons));
  if (!d.open) d.showModal();
  return d;
}
const closeDialog = () => { const d = $('#dialog'); if (d.open) d.close(); d.replaceChildren(); };

function confirmDialog(title, text, okText = 'OK') {
  return new Promise((resolve) => {
    const d = $('#dialog');
    let settled = false;
    // Een 'close' van een vorig venster komt pas later binnen; alleen echt sluiten telt.
    const onClose = () => { if (!d.open) done(false); };
    const done = (v) => {
      if (settled) return;
      settled = true;
      d.removeEventListener('close', onClose);
      closeDialog();
      resolve(v);
    };
    dialog(title, h('p', text), [h('button', { onclick: () => done(false) }, 'Annuleren'), h('button', { class: 'primary', onclick: () => done(true) }, okText)]);
    d.addEventListener('close', onClose);
  });
}

/** Formulier in een dialoog. fields: [{name, label, type, value, options, required}] */
function formDialog(title, fields, onSave, saveText = 'Opslaan') {
  const inputs = {};
  const body = h('div', { class: 'stack' }, fields.map((f) => {
    let el;
    if (f.type === 'select') {
      el = h('select', { name: f.name }, f.options.map((o) => h('option', { value: o.value, selected: String(o.value) === String(f.value ?? '') }, o.label)));
    } else if (f.type === 'checkbox') {
      el = h('input', { type: 'checkbox', name: f.name, checked: !!f.value });
      inputs[f.name] = el;
      return h('label', { class: 'cb' }, el, f.label);
    } else if (f.type === 'checks') {
      const boxes = f.options.map((o) => h('input', { type: 'checkbox', value: o.value, checked: (f.value || []).map(String).includes(String(o.value)) }));
      inputs[f.name] = { type: 'checks', get value() { return boxes.filter((b) => b.checked).map((b) => Number(b.value)); } };
      return h('div', { class: 'f' }, h('span', { class: 'small muted' }, f.label),
        h('div', { class: 'row', style: 'gap:4px 14px' }, f.options.map((o, i) => h('label', { class: 'cb' }, boxes[i], o.label))));
    } else if (f.type === 'textarea') {
      el = h('textarea', { name: f.name, placeholder: f.placeholder || '' }, f.value ?? '');
    } else {
      el = h('input', { name: f.name, type: f.type || 'text', value: f.value ?? '', placeholder: f.placeholder || '', required: f.required, min: f.min, inputmode: f.inputmode, autocomplete: f.autocomplete || 'off' });
    }
    inputs[f.name] = el;
    return h('label', { class: 'f' }, h('span', f.label), el, f.hint ? h('div', { class: 'hint small' }, f.hint) : null);
  }));
  const err = h('div', { class: 'notice err', hidden: true });
  body.append(err);
  const save = async () => {
    const vals = {};
    for (const [k, el] of Object.entries(inputs)) vals[k] = el.type === 'checkbox' ? el.checked : el.value;
    try { await onSave(vals); closeDialog(); } catch (e) { err.hidden = false; err.textContent = e.message; }
  };
  dialog(title, h('form', { onsubmit: (e) => { e.preventDefault(); save(); } }, body, h('button', { type: 'submit', hidden: true })),
    [h('button', { onclick: closeDialog }, 'Annuleren'), h('button', { class: 'primary', onclick: save }, saveText)]);
  setTimeout(() => Object.values(inputs)[0]?.focus(), 50);
}

// ================================================================ QR-codes op het scherm
const qrCache = new Map();
/** Toon de QR-code van een code (A00001, L00002, S00003) als afbeelding. */
function qrBox(code, size = 120) {
  const box = h('div', { class: 'qr', style: `width:${size}px;height:${size}px`, title: code });
  const load = qrCache.get(code) || doFetch('/api/qr/' + encodeURIComponent(code), { method: 'GET', headers: {} })
    .then((r) => (r.ok ? r.text() : ''));
  qrCache.set(code, load);
  load.then((svg) => {
    if (!svg.trim().startsWith('<svg')) return;
    const img = new Image();
    img.alt = `QR-code ${code}`;
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    put(box, img);
  }).catch(() => {});
  return box;
}

function qrCard(code, title, sub) {
  return h('div', { class: 'qrcard' }, qrBox(code, 132), h('div', { class: 'qrtext' },
    h('div', { class: 'mono', style: 'font-weight:700' }, code), h('div', { class: 'small' }, title), sub ? h('div', { class: 'muted small' }, sub) : null));
}

// ================================================================ labels
let labelFormats = null;
async function labelDialog(type, query, count) {
  labelFormats ||= await GET('/labels/formats');
  const saved = store.get('labelopts', { format: 'a4-65', width: 50, height: 25, copies: 1, skip: 0, border: false });
  const fmt = h('select', labelFormats.map((f) => h('option', { value: f.id, selected: f.id === saved.format }, f.name)));
  const w = h('input', { type: 'number', value: saved.width, min: 15, max: 150, inputmode: 'numeric' });
  const hh = h('input', { type: 'number', value: saved.height, min: 8, max: 150, inputmode: 'numeric' });
  const skip = h('input', { type: 'number', value: 0, min: 0, inputmode: 'numeric' });
  const copies = h('input', { type: 'number', value: saved.copies, min: 1, max: 50, inputmode: 'numeric' });
  const border = h('input', { type: 'checkbox', checked: saved.border });
  const rollBox = h('div', { class: 'formgrid' }, h('label', { class: 'f' }, h('span', 'Breedte (mm)'), w), h('label', { class: 'f' }, h('span', 'Hoogte (mm)'), hh));
  const sheetBox = h('label', { class: 'f' }, h('span', 'Al gebruikte labels op het eerste vel overslaan'), skip);
  const sync = () => { rollBox.hidden = fmt.value !== 'roll'; sheetBox.hidden = fmt.value === 'roll'; };
  fmt.addEventListener('change', sync); sync();
  const open = () => {
    const o = { format: fmt.value, width: +w.value, height: +hh.value, copies: +copies.value || 1, border: border.checked };
    store.set('labelopts', o);
    const p = new URLSearchParams({ type, ...query, format: o.format, copies: o.copies, skip: skip.value || 0, width: o.width, height: o.height, border: o.border ? 1 : 0 });
    closeDialog();
    openFile('/api/labels?' + p.toString(), `labels-${type}.pdf`);
  };
  dialog(`QR-labels printen${count ? ` (${count})` : ''}`, h('div', { class: 'stack' },
    h('label', { class: 'f' }, h('span', 'Formaat'), fmt), rollBox, sheetBox,
    h('label', { class: 'f' }, h('span', 'Aantal kopieën per label'), copies),
    h('label', { class: 'cb' }, border, 'Kaderlijnen tekenen (voor een proefprint op gewoon papier)'),
    h('p', { class: 'hint' }, 'Print de PDF op 100% / "werkelijke grootte", niet "passend maken".')),
  [h('button', { onclick: closeDialog }, 'Annuleren'), h('button', { class: 'primary', onclick: open }, 'PDF openen')]);
}

// ================================================================ camera / scanner
const scanner = {
  qr: null, running: false, onCode: null, last: '', lastAt: 0,
  async start(elId, onCode) {
    this.onCode = onCode;
    if (this.running) return;
    if (!window.Html5Qrcode) throw new Error('Scanner niet geladen');
    this.qr = new Html5Qrcode(elId, { verbose: false });
    await this.qr.start({ facingMode: 'environment' }, { fps: 10, qrbox: (w, hgt) => { const s = Math.floor(Math.min(w, hgt) * 0.7); return { width: s, height: s }; } },
      (text) => {
        // Zelfde code die in beeld blijft telt één keer. Haal hem even weg (1 s) om hem opnieuw te scannen,
        // bijvoorbeeld bij een telling waar je hetzelfde artikel vaker scant.
        const now = Date.now();
        const same = text === this.last && now - this.lastAt < 1000;
        this.last = text; this.lastAt = now;
        if (!same) this.onCode?.(text);
      }, () => {});
    this.running = true;
  },
  async stop() {
    if (this.qr && this.running) { try { await this.qr.stop(); this.qr.clear(); } catch { /* al gestopt */ } }
    this.running = false; this.qr = null;
  },
  async scanFile(file) {
    const tmpId = 'qr-file-tmp';
    let el = document.getElementById(tmpId);
    if (!el) { el = h('div', { id: tmpId, style: 'display:none' }); document.body.append(el); }
    const q = new Html5Qrcode(tmpId, { verbose: false });
    try { return await q.scanFile(file, false); } finally { try { q.clear(); } catch { /* */ } }
  },
};

// Losse USB/Bluetooth-scanner: die "typt" snel en sluit af met Enter.
// Buiten een invoerveld vangen we dat op en sturen het naar de scanpagina.
(() => {
  let buf = ''; let lastT = 0;
  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
    if ($('#dialog').open) return;
    const now = performance.now();
    // Sneltoets: / springt naar het zoek- of scanveld van de pagina (of opent Scannen)
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && now - lastT > 80) {
      e.preventDefault();
      const f = $('main .scanbox input') || $('main input[type=search]');
      if (f) { f.focus(); f.select?.(); } else go('#/scan');
      return;
    }
    if (now - lastT > 80) buf = '';
    lastT = now;
    if (e.key === 'Enter') {
      if (buf.length >= 3) { e.preventDefault(); handleGlobalScan(buf); }
      buf = '';
    } else if (e.key.length === 1) buf += e.key;
  });
})();

function handleGlobalScan(code) {
  if (curHash().startsWith('#/telling/') && countPage.onScan) countPage.onScan(code);
  else if (curHash().startsWith('#/scan') && scanPage.onScan) scanPage.onScan(code);
  else { scanPage.pending = code; go('#/scan'); }
}

// ================================================================ router
const state = { user: null };
const routes = [];
const route = (re, fn) => routes.push([re, fn]);
let demoRoute = '#/';
const curHash = () => (DEMO ? demoRoute : location.hash || '#/');
const go = (hash) => {
  if (DEMO) { demoRoute = hash; window.scrollTo(0, 0); render(); }
  else if (location.hash === hash) render();
  else location.hash = hash;
};
// In de demo navigeren we zonder de adresbalk te wijzigen.
if (DEMO) {
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href^="#"]');
    if (!a || e.defaultPrevented) return;
    e.preventDefault();
    go(a.getAttribute('href'));
  });
}

// Breed scherm (zelfde grens als in style.css). Bij het wisselen tekenen we de pagina opnieuw.
const wideMq = window.matchMedia('(min-width: 1100px)');
const isWide = () => wideMq.matches;
wideMq.addEventListener?.('change', () => { if (state.user && curHash().startsWith('#/locatie')) render(); });

const NAV = [
  { href: '#/', label: 'Overzicht', ic: '🏠', group: 'Werk' },
  { href: '#/scan', label: 'Scannen', ic: '⌖', cls: 'scan', group: 'Werk' },
  { href: '#/tellingen', label: 'Tellingen', ic: '📋', desktop: true, group: 'Werk' },
  { href: '#/artikelen', label: 'Artikelen', ic: '🔎', group: 'Voorraad' },
  { href: '#/locaties', label: 'Locaties', ic: '🗄️', group: 'Voorraad' },
  { href: '#/fe', label: 'Force elements', ic: '◫', desktop: true, group: 'Voorraad' },
  { href: '#/ontvangers', label: 'Ontvangers', ic: '🙋', desktop: true, group: 'Voorraad' },
  { href: '#/historie', label: 'Historie', ic: '🕘', desktop: true, group: 'Voorraad' },
  { href: '#/qr', label: 'QR-codes', ic: '▦', desktop: true, group: 'Beheer' },
  { href: '#/import', label: 'Import/export', ic: '⇅', desktop: true, role: 'lezer', group: 'Beheer' },
  { href: '#/gebruikers', label: 'Gebruikers', ic: '👥', desktop: true, role: 'admin', group: 'Beheer' },
  { href: '#/meer', label: 'Meer', ic: '☰', mobile: true },
];

function renderNav() {
  const cur = curHash();
  const prefix = { '#/artikelen': ['#/artikel/'], '#/locaties': ['#/locatie/'], '#/ontvangers': ['#/ontvanger/'], '#/tellingen': ['#/telling/'] };
  const active = (href) => (href === '#/' ? cur === '#/' || cur === ''
    : cur.startsWith(href) || (prefix[href] || []).some((p) => cur.startsWith(p))) ? 'active' : '';
  const items = NAV.filter((n) => !n.role || can(n.role));
  // Op een breed scherm staat het menu links, in groepen; daaronder bovenin op één of twee regels.
  const side = [];
  let group = null;
  for (const n of items.filter((x) => !x.mobile)) {
    if (n.group !== group) { group = n.group; side.push(h('div', { class: 'navgroup' }, group)); }
    side.push(h('a', { href: n.href, class: active(n.href) }, h('span', { class: 'ic' }, n.ic), h('span', n.label)));
  }
  side.push(h('div', { class: 'navtip' }, h('kbd', '/'), ' zoeken of scannen'));
  put($('#mainnav'), ...side);
  put($('#bottomnav'), ...items.filter((n) => !n.desktop).map((n) =>
    h('a', { href: n.href, class: `${n.cls || ''} ${active(n.href)}` }, h('span', { class: 'ic' }, n.ic), n.label)));
  $('#me').textContent = `👤 ${state.user.display_name || state.user.username}`;
}

// Eén weergave tegelijk; wie tijdens het laden wegklikt, krijgt daarna de nieuwste pagina.
let rendering = false;
let renderAgain = false;
async function render() {
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  try {
    do { renderAgain = false; await renderOnce(); } while (renderAgain);
  } finally {
    rendering = false;
  }
}

async function renderOnce() {
  const hash = curHash();
  await scanner.stop(); // elke pagina maakt zijn eigen camerabeeld; zet hem daar weer aan als hij aan stond
  countPage.onScan = null;
  closeDialog();
  if (!state.user && hash !== '#/login') {
    try { state.user = await api('GET', '/me', undefined, { allow401: true }); } catch { state.user = null; }
    if (!state.user) return go('#/login');
  }
  const logged = !!state.user && hash !== '#/login';
  $('#topbar').hidden = !logged; $('#bottomnav').hidden = !logged;
  document.body.classList.toggle('withnav', logged);
  if (logged) renderNav();
  for (const [re, fn] of routes) {
    const m = hash.match(re);
    if (m) {
      try { await fn(...m.slice(1)); } catch (e) { if (e.message !== 'Niet ingelogd') put(main(), h('div', { class: 'notice err' }, e.message)); }
      return;
    }
  }
  put(main(), h('p', 'Pagina niet gevonden.'));
}
if (!DEMO) {
  window.addEventListener('hashchange', render);
  window.addEventListener('DOMContentLoaded', render);
}
window.WMS_RENDER = render;

// ================================================================ inloggen
route(/^#\/login$/, async () => {
  const { needsSetup } = await GET('/setup-status');
  const user = h('input', { autocomplete: 'username', required: true, autocapitalize: 'none' });
  const pass = h('input', { type: 'password', autocomplete: needsSetup ? 'new-password' : 'current-password', required: true });
  const err = h('div', { class: 'notice err', hidden: true });
  const submit = async (e) => {
    e.preventDefault();
    try {
      await POST(needsSetup ? '/setup' : '/login', { username: user.value, password: pass.value });
      state.user = await GET('/me');
      go(needsSetup ? '#/locaties' : '#/');
    } catch (x) { err.hidden = false; err.textContent = x.message; }
  };
  put(main(), h('div', { class: 'login card' },
    h('h1', needsSetup ? 'Welkom! Maak de eerste beheerder aan' : '📦 Magazijn — inloggen'),
    needsSetup ? h('p', { class: 'muted' }, 'Dit account krijgt alle rechten. Daarna kun je andere gebruikers toevoegen.') : null,
    h('form', { class: 'stack', onsubmit: submit },
      h('label', { class: 'f' }, h('span', 'Gebruikersnaam'), user),
      h('label', { class: 'f' }, h('span', needsSetup ? 'Wachtwoord (minstens 8 tekens)' : 'Wachtwoord'), pass),
      err, h('button', { class: 'primary big', type: 'submit', style: 'width:100%' }, needsSetup ? 'Account aanmaken' : 'Inloggen'))));
  user.focus();
});

// ================================================================ overzicht
function movementLine(m, { showArticle = true } = {}) {
  const where = m.type === 'verplaatsing' ? `${m.from} → ${m.to}` : (m.to || m.from || '');
  const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
  const qty = m.type === 'telling' ? (m.serial_item_id && !m.quantity ? '↔ 1' : signed(m.quantity))
    : m.type === 'uitgifte' ? `−${m.quantity}` : m.type === 'verplaatsing' ? `↔ ${m.quantity}` : `+${m.quantity}`;
  const kind = { uitgifte: 'warn', ontvangst: 'ok', retour: 'ok', import: 'ok', correctie: 'err' }[m.type] || '';
  return h('a', { href: m.article_id ? `#/artikel/${m.article_id}` : '#/historie' },
    h('div', { class: 'main' },
      h('div', { class: 't' }, showArticle ? `${m.article_number || ''} ${m.article_name || ''}` : where || '—', m.serial_number ? h('span', { class: 'muted' }, ` · SN ${m.serial_number}`) : null),
      h('div', { class: 's' }, h('span', { class: `badge ${kind}` }, MOVE_LABEL[m.type] || m.type), ' ',
        m.fe || m.to_fe != null ? [feBadge(m.to_fe != null ? `${m.fe || 'geen'} → ${m.to_fe}` : m.fe), ' '] : null,
        showArticle ? where : '', m.note ? ` · ${m.note}` : '', ` · ${m.username || '?'} · ${fmtDate(m.created_at)}`)),
    h('div', { class: 'q' }, qty));
}

/** Materiaal dat andere force elements naar mij sturen (plek "Onderweg"), met knop Ontvangen. */
async function incomingCard() {
  const locs = await loadLocations(true);
  const out = locs.find((l) => l.path === ONDERWEG);
  if (!out) return null;
  const det = await GET(`/locations/${out.id}`);
  const mine = (x) => mayReceive(x.fe_id) && (isBoss() || (state.user.managedFes || []).includes(x.fe_id));
  const bulk = det.bulk.filter(mine); const sers = det.serials.filter(mine);
  if (!bulk.length && !sers.length) return null;
  const n = bulk.reduce((t, b) => t + b.quantity, 0) + sers.length;
  return [h('h2', `📥 Te ontvangen (${n})`),
    h('p', { class: 'small muted', style: 'margin-top:-6px' }, 'Uitgegeven door een ander force element. Ontvang het op een eigen plek, of wijs het af: dan gaat het terug naar de afzender.'),
    h('div', { class: 'card tight list' },
      bulk.map((b) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { class: 't' }, b.name), h('div', { class: 's' }, `${b.article_number} `, feBadge(b.fe))),
        h('b', b.quantity), h('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, h('button', { onclick: () => rejectDialog(b) }, 'Afwijzen'), h('button', { class: 'primary', onclick: () => receiveDialog(b, out.id) }, 'Ontvangen')))),
      sers.map((x) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { class: 't' }, x.name), h('div', { class: 's' }, `${x.article_number} · SN ${x.serial_number} `, feBadge(x.fe))),
        h('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, h('button', { onclick: () => rejectDialog(x) }, 'Afwijzen'), h('button', { class: 'primary', onclick: () => receiveDialog(x, out.id) }, 'Ontvangen')))))];
}

function receiveDialog(item, outId) {
  let target = null;
  const qty = item.serial_number ? null : h('input', { type: 'number', min: 1, max: item.quantity, value: item.quantity, inputmode: 'numeric' });
  const chosen = h('div', { class: 'small' });
  const note = h('input', { maxlength: 500, placeholder: 'Optioneel, bijv. 1 lamp beschadigd' });
  const pick = locationSelect((l) => { target = l; chosen.textContent = `Naar: ${l.path}`; }, { exclude: outId });
  const ok = async () => {
    if (!target) { toast('Kies eerst een plek', 'err'); return; }
    if (qty && (+qty.value < 1 || +qty.value > item.quantity)) { toast(`Kies 1 tot en met ${item.quantity}`, 'err'); return; }
    try {
      if (item.serial_number) await POST('/actions/move', { serialItemId: item.id, toLocationId: target.id, note: note.value });
      else await POST('/actions/move', { articleId: item.article_id, fromLocationId: outId, feId: item.fe_id, toLocationId: target.id, quantity: +qty.value, note: note.value });
      closeDialog(); toast('Ontvangen', 'ok'); render();
    } catch (e) { toast(e.message, 'err'); }
  };
  dialog(`Ontvangen: ${item.name}`, h('div', { class: 'stack' },
    h('p', { class: 'small muted', style: 'margin:0' }, `${item.article_number}${item.serial_number ? ` · SN ${item.serial_number}` : ''} · voor ${item.fe}`),
    qty ? h('label', { class: 'f' }, h('span', 'Aantal'), qty) : null,
    h('div', { class: 'f' }, h('span', 'Op welke plek leg je het neer?'), pick), chosen,
    h('label', { class: 'f' }, h('span', 'Opmerking'), note)),
  [h('button', { onclick: closeDialog }, 'Annuleren'), h('button', { class: 'primary', onclick: ok }, 'Ontvangen')]);
}

function rejectDialog(item) {
  const qty = item.serial_number ? null : h('input', { type: 'number', min: 1, max: item.quantity, value: item.quantity, inputmode: 'numeric' });
  const note = h('input', { maxlength: 500, placeholder: 'Optioneel, bijv. niet besteld' });
  const ok = async () => {
    if (qty && (+qty.value < 1 || +qty.value > item.quantity)) { toast(`Kies 1 tot en met ${item.quantity}`, 'err'); return; }
    try {
      const body = item.serial_number ? { serialItemId: item.id, note: note.value } : { articleId: item.article_id, feId: item.fe_id, quantity: +qty.value, note: note.value };
      await POST('/actions/reject', body);
      allLocations = null; closeDialog(); toast('Afgewezen: terug naar de afzender', 'ok'); render();
    } catch (e) { toast(e.message, 'err'); }
  };
  dialog(`Afwijzen: ${item.name}`, h('div', { class: 'stack' },
    h('p', { class: 'small muted', style: 'margin:0' }, `${item.article_number}${item.serial_number ? ` · SN ${item.serial_number}` : ''} · voor ${item.fe}`),
    h('p', { class: 'small', style: 'margin:0' }, 'Het gaat terug naar het force element dat het stuurde, op de plek waar het vandaan kwam.'),
    qty ? h('label', { class: 'f' }, h('span', 'Aantal'), qty) : null,
    h('label', { class: 'f' }, h('span', 'Opmerking'), note)),
  [h('button', { onclick: closeDialog }, 'Annuleren'), h('button', { class: 'danger', onclick: ok }, 'Afwijzen')]);
}

route(/^#\/?$/, async () => {
  const [d, fes] = await Promise.all([GET('/dashboard'), loadFes(true)]);
  const c = d.counts;
  const incoming = can('gebruiker') ? await incomingCard() : null;
  const mine = myFes();
  const ownFirst = (x, y) => (mine.includes(y.fe_id ?? y.id) ? 1 : 0) - (mine.includes(x.fe_id ?? x.id) ? 1 : 0);
  // Afgewezen zendingen: tot je op Gezien tikt (per apparaat)
  const seen = store.get('rejseen', 0);
  const rejected = (d.rejected || []).filter((m) => m.id > seen);
  const rejectedCard = rejected.length ? [h('div', { class: 'row' }, h('h2', { class: 'grow' }, `↩️ Afgewezen (${rejected.length})`),
      h('button', { class: 'link', onclick: () => { store.set('rejseen', Math.max(...rejected.map((m) => m.id))); render(); } }, 'Gezien')),
    h('div', { class: 'card tight list' }, rejected.map((m) => h('a', { href: `#/artikel/${m.article_id}` },
      h('div', { class: 'main' }, h('div', { class: 't' }, `${m.name}${m.serial_number ? ` · SN ${m.serial_number}` : ''}`),
        h('div', { class: 's' }, `${m.by_fe} wees af · terug naar ${m.to_fe} op ${m.location}`, m.note.replace(/^Afgewezen/, '') ? ` · ${m.note.replace(/^Afgewezen( — )?/, '')}` : '', ` · ${fmtDate(m.created_at)}`)),
      h('div', { class: 'q' }, m.quantity))))] : null;
  const belowNorm = (d.belowNorm || []).slice().sort(ownFirst);
  const mineFes = fes.filter((f) => mine.includes(f.id));
  const myCard = mineFes.length && !isBoss() ? [h('h2', mineFes.length === 1 ? `◫ Mijn force element: ${mineFes[0].name}` : '◫ Mijn force elements'),
    h('div', { class: 'grid' }, mineFes.map((f) => {
      const under = belowNorm.filter((x) => x.fe_id === f.id).length;
      return h('a', { class: 'tile', href: `#/artikelen`, onclick: () => store.set('artfe', String(f.id)), style: 'text-decoration:none;color:inherit' },
        h('div', { class: 'n' }, f.units), h('div', { class: 'l' }, `${f.name} · stuks`, under ? h('div', h('span', { class: 'badge err' }, `${under} onder norm`)) : null,
          f.incoming ? h('div', h('span', { class: 'badge warn' }, `${f.incoming} onderweg`)) : null));
    }))] : null;
  const tiles = h('div', { class: 'grid' },
    h('a', { class: 'tile', href: '#/artikelen', style: 'text-decoration:none;color:inherit' }, h('div', { class: 'n' }, c.articles), h('div', { class: 'l' }, 'artikelen')),
    h('div', { class: 'tile' }, h('div', { class: 'n' }, c.bulkUnits + c.serialsInStock), h('div', { class: 'l' }, 'stuks op voorraad', c.onderweg ? ` (waarvan ${c.onderweg} onderweg)` : '')),
    h('div', { class: 'tile' }, h('div', { class: 'n' }, c.serialsIssued), h('div', { class: 'l' }, 'stuks met serienummer uitgegeven')),
    h('a', { class: 'tile', href: '#/locaties', style: 'text-decoration:none;color:inherit' }, h('div', { class: 'n' }, c.locations), h('div', { class: 'l' }, 'locaties')));
  const todo = [incoming, rejectedCard,
    belowNorm.length ? [h('h2', `Onder de norm (${belowNorm.length})`),
      h('div', { class: 'card tight list' }, belowNorm.slice(0, 50).map((x) => h('a', { href: `#/artikel/${x.article_id}` },
        h('div', { class: 'main' }, h('div', { class: 't' }, `${x.article_number} · ${x.name}`), h('div', { class: 's' }, feBadge(x.fe, mine.includes(x.fe_id) ? 'err' : ''))),
        h('div', { class: 'q' }, h('span', { class: 'badge err' }, `${x.have} / ${x.norm}`)))))] : null,
    h('h2', `Onder minimum totaal (${d.low.length})`),
    d.low.length ? h('div', { class: 'card tight list' }, d.low.map((a) => h('a', { href: `#/artikel/${a.id}` },
      h('div', { class: 'main' }, h('div', { class: 't' }, `${a.article_number} · ${a.name}`), h('div', { class: 's' }, a.unit || '')),
      h('div', { class: 'q' }, h('span', { class: 'badge err' }, `${a.total} / ${a.min_stock}`)))))
      : h('p', { class: 'muted' }, c.articles ? 'Alles is boven het minimum. Stel bij een artikel een minimum in om hier meldingen te krijgen.' : 'Nog geen artikelen. Begin met locaties aanmaken en daarna een Excel-import.')];
  put(main(),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Overzicht'), h('a', { class: 'btn primary', href: '#/scan' }, '⌖ Scannen')),
    myCard,
    h('div', { class: 'cols' },
      // Links: wat je moet doen. Rechts: de stand en wat er gebeurd is.
      h('div', todo),
      h('div',
        h('h2', 'Voorraad'), tiles,
        fes.length ? [h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Force elements'), h('a', { href: '#/fe', class: 'small' }, 'Vergelijken →')),
          h('div', { class: 'grid' }, fes.slice().sort(ownFirst).map((f) => h('a', { class: 'tile', href: '#/fe', style: 'text-decoration:none;color:inherit' },
            h('div', { class: 'n' }, f.units), h('div', { class: 'l' }, `${f.name} · ${f.articles} artikelen`))))] : null,
        h('h2', 'Laatste mutaties'),
        d.recent.length ? h('div', { class: 'card tight list' }, d.recent.map((m) => movementLine(m))) : h('p', { class: 'muted' }, 'Nog geen mutaties.'),
        h('p', h('a', { href: '#/historie' }, 'Alle historie →')))),
  );
});

route(/^#\/meer$/, async () => {
  put(main(), h('h1', 'Meer'), h('div', { class: 'card tight list' },
    h('a', { href: '#/fe' }, h('div', { class: 'main t' }, '◫ Force elements vergelijken')),
    h('a', { href: '#/ontvangers' }, h('div', { class: 'main t' }, '🙋 Ontvangers (aan wie je uitgeeft)')),
    h('a', { href: '#/qr' }, h('div', { class: 'main t' }, '▦ QR-codes bekijken en printen')),
    h('a', { href: '#/tellingen' }, h('div', { class: 'main t' }, '📋 Tellingen (telronde met scannen en Excel)')),
    h('a', { href: '#/historie' }, h('div', { class: 'main t' }, '🕘 Historie')),
    h('a', { href: '#/import' }, h('div', { class: 'main t' }, '⇅ Excel import / export')),
    can('admin') ? h('a', { href: '#/gebruikers' }, h('div', { class: 'main t' }, '👥 Gebruikers')) : null,
    h('a', { href: '#/account' }, h('div', { class: 'main t' }, `👤 Account (${state.user.username})`))));
});

/** Kaart van een ontvanger: wat heeft die nu in bezit. */
function recipientCard(r, { header = true } = {}) {
  const totals = r.totals || []; const serials = r.serials || [];
  return h('div', { class: 'card' },
    header ? [h('div', { class: 'row' }, h('div', { class: 'grow', style: 'font-weight:700;font-size:1.1rem' }, `${KIND_ICON[r.kind] || ''} ${r.name}`), r.active ? null : h('span', { class: 'badge' }, 'inactief')),
      h('div', { class: 'muted small' }, r.kind, ' · ', h('span', { class: 'mono' }, r.code), r.notes ? ` · ${r.notes}` : '')] : null,
    serials.length ? [h('h3', { style: 'margin:12px 0 4px;font-size:.95rem' }, `In bezit met serienummer (${serials.length})`),
      h('div', { class: 'list', style: 'margin:0 -14px' }, serials.map((x) => h('a', { class: 'item', href: `#/artikel/${x.article_id}` },
        h('div', { class: 'main' }, h('div', { class: 't' }, x.name), h('div', { class: 's' }, `${x.article_number} · SN ${x.serial_number} `, x.fe ? feBadge(x.fe) : null)))))] : null,
    totals.length ? [h('h3', { style: 'margin:12px 0 4px;font-size:.95rem' }, 'Uitgegeven zonder serienummer (totaal)'),
      h('div', { class: 'list', style: 'margin:0 -14px -14px' }, totals.map((x) => h('a', { class: 'item', href: `#/artikel/${x.article_id}` },
        h('div', { class: 'main' }, h('div', { class: 't' }, x.name), h('div', { class: 's' }, `${x.article_number} · laatst ${fmtDate(x.last)}`)), h('b', `${x.quantity} ${x.unit || ''}`))))] : null,
    !serials.length && !totals.length ? h('p', { class: 'muted', style: 'margin-bottom:0' }, 'Nog niets uitgegeven.') : null);
}

// ================================================================ scannen + mutaties
let allLocations = null;
async function loadLocations(force) {
  if (!allLocations || force) allLocations = (await GET('/locations')).rows;
  return allLocations;
}

/** Keuzelijst met alle locaties, gegroepeerd per stelling/kast, plus zoeken op naam. */
function locationSelect(onPick, { exclude, only } = {}) {
  const sel = h('select', { 'aria-label': 'Kies een locatie' });
  const input = h('input', { type: 'search', placeholder: 'Zoek op naam, bijv. "B plank 2"…' });
  const draw = async () => {
    const locs = (await loadLocations()).filter((l) => l.id !== exclude && (!only || only.has(l.id)) && !isOnderwegPath(l.path));
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = locs.filter((l) => words.every((w) => l.path.toLowerCase().includes(w) || l.code.toLowerCase() === w));
    const groups = new Map();
    for (const l of hits) { const top = l.path.split(' › ')[0]; if (!groups.has(top)) groups.set(top, []); groups.get(top).push(l); }
    // Eigen force element eerst: stellingen/kasten waar materiaal van mijn force element ligt
    const mine = new Set(myFes());
    const own = (ls) => mine.size && ls.some((l) => (l.fes || []).some((f) => mine.has(f)));
    const sorted = [...groups].sort(([, x], [, y]) => (own(y) ? 1 : 0) - (own(x) ? 1 : 0));
    put(sel, h('option', { value: '' }, hits.length ? `— kies een locatie (${hits.length}) —` : '— geen locatie gevonden —'),
      sorted.map(([top, ls]) => h('optgroup', { label: own(ls) ? `★ ${top} (${mine.size === 1 ? feNameOf([...mine][0]) : 'eigen'})` : top }, ls.map((l) => h('option', { value: l.id }, `${TYPE_ICON[l.type] || ''} ${l.path}`)))));
    if (hits.length === 1 && words.length) sel.value = String(hits[0].id);
  };
  sel.addEventListener('change', async () => {
    const l = (await loadLocations()).find((x) => String(x.id) === sel.value);
    if (l) onPick(l);
  });
  input.addEventListener('input', debounce(draw, 120));
  input.addEventListener('keydown', async (e) => { if (e.key === 'Enter' && sel.value) { e.preventDefault(); sel.dispatchEvent(new Event('change')); } });
  draw();
  return h('div', { class: 'locpick' }, sel, input);
}

const scanPage = { onScan: null, pending: null, pendingAction: null, retourFrom: null };
const countPage = { onScan: null };

route(/^#\/scan$/, async () => {
  await Promise.all([loadLocations(true), loadFes(true), loadRecipients(true)]);
  const flow = { stage: 'start' }; // start | article | location | action
  const codeInput = h('input', { placeholder: 'Scan of typ een code…', autocomplete: 'off', autocapitalize: 'characters', enterkeyhint: 'go' });
  const camBtn = h('button', { type: 'button' }, '📷 Camera');
  const photoInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const photoBtn = h('button', { type: 'button', onclick: () => photoInput.click() }, '🖼️ Foto');
  const reader = h('div', { id: 'reader' });
  const panel = h('div');
  const secure = window.isSecureContext && !DEMO;

  const setCam = async (on) => {
    try {
      if (on) { await scanner.start('reader', (c) => scanPage.onScan(c)); store.set('cam', true); }
      else { await scanner.stop(); store.set('cam', false); }
    } catch (e) { toast('Camera kon niet starten: ' + (e?.message || e), 'err'); store.set('cam', false); }
    camBtn.textContent = scanner.running ? '⏹ Camera uit' : '📷 Camera';
  };
  camBtn.addEventListener('click', () => setCam(!scanner.running));
  photoInput.addEventListener('change', async () => {
    const f = photoInput.files[0]; photoInput.value = '';
    if (!f) return;
    try { scanPage.onScan(await scanner.scanFile(f)); } catch { feedback(false); toast('Geen QR-code gevonden op de foto', 'err'); }
  });

  const focusInput = () => { if (!('ontouchstart' in window)) codeInput.focus(); };
  codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const v = codeInput.value.trim(); codeInput.value = ''; if (v) scanPage.onScan(v); }
  });

  // ---------- weergave
  const expectText = () => ({
    start: 'Scan een artikel, serienummer of locatie.',
    location: flow.locPrompt || 'Scan de locatie.',
    serial: 'Scan of kies het serienummer.',
  }[flow.expect || 'start'] || 'Scan een code.');

  function reset(msg) {
    Object.keys(flow).forEach((k) => delete flow[k]);
    flow.stage = 'start';
    draw();
    if (msg) toast(msg, 'ok');
  }

  function articleCard(a) {
    return h('div', { class: 'card' },
      h('div', { class: 'row' },
        h('div', { class: 'grow' },
          h('div', { style: 'font-weight:700;font-size:1.1rem' }, a.name),
          h('div', { class: 'muted small' }, `${a.article_number} · `, h('span', { class: 'mono' }, a.code))),
        h('div', { class: 'right' }, h('div', { style: 'font-size:1.4rem;font-weight:700' }, a.total), h('div', { class: 'muted small' }, a.unit || 'st'))),
      a.min_stock > 0 && a.total < a.min_stock ? h('div', { class: 'notice err small' }, `Onder minimum (${a.min_stock})`) : null,
      a.perFe.length > 1 ? h('div', { class: 'row small', style: 'margin-top:6px;gap:4px' }, a.perFe.map((f) => feBadge(`${f.fe || 'geen FE'}: ${f.quantity}`))) : null,
      a.stock.length ? h('div', { class: 'small', style: 'margin-top:8px' }, a.stock.map((s) => h('div', { class: 'row' }, h('span', { class: 'grow' }, `📍 ${s.location} `, feBadge(s.fe)), h('b', s.quantity))))
        : h('div', { class: 'muted small', style: 'margin-top:8px' }, 'Niets op voorraad.'),
      h('div', { class: 'small', style: 'margin-top:6px' }, h('a', { href: `#/artikel/${a.id}` }, 'Details en historie →')));
  }

  function draw() {
    put(panel);
    flow.qtyCheck = null; flow.okBtn = null;
    if (flow.stage === 'start') {
      panel.append(h('p', { class: 'hint' }, expectText()));
      if (DEMO) panel.append(h('div', { class: 'notice small' }, 'In deze demo werkt de live camera niet. Tik op "Foto" om een QR-label te fotograferen, of typ een code, bijvoorbeeld A00001 (artikel), L00002 (locatie) of P00001 (ontvanger).'));
      else if (!secure) panel.append(h('div', { class: 'notice small' }, 'De live camera werkt alleen via https://. Gebruik de knop "Foto", een losse scanner, of open de app via het https-adres (zie handleiding).'));
      flow.expect = 'start';
      return;
    }
    if (flow.stage === 'location') return drawLocation();
    if (flow.stage === 'recipient') return drawRecipient();
    if (flow.presetRecipient && flow.article) {
      panel.append(h('div', { class: 'notice ok small row' },
        h('span', { class: 'grow' }, `🙋 Je geeft uit aan ${flow.presetRecipient.name}. Scan het volgende artikel of tik op Uitgeven.`),
        h('button', { class: 'link', onclick: () => { flow.presetRecipient = null; draw(); } }, 'Loslaten')));
    }
    if (flow.presetLocation && flow.article) {
      panel.append(h('div', { class: 'notice ok small row' },
        h('span', { class: 'grow' }, `📍 Je werkt op ${flow.presetLocation.path}${flow.presetFe != null ? ` (${feNameOf(flow.presetFe) || 'geen force element'})` : ''}. Die wordt voorgesteld bij de volgende actie.`),
        h('button', { class: 'link', onclick: () => { flow.presetLocation = null; flow.presetFe = null; draw(); } }, 'Loslaten')));
    }
    if (flow.article) panel.append(articleCard(flow.article));
    if (!flow.action) {
      flow.expect = 'start';
      const a = flow.article;
      if (flow.serialId) {
        const s = a.serials.find((x) => x.id === flow.serialId);
        panel.append(h('div', { class: 'notice ok' }, `Serienummer ${s.serial_number}: `, s.status === 'op_voorraad' ? [`op ${s.location} `, feBadge(s.fe)] : s.status.replace('_', ' ') + (s.issued_to ? ` aan ${s.issued_to}` : '')));
      }
      if (!can('gebruiker')) { panel.append(h('p', { class: 'muted' }, 'Je hebt alleen leesrechten.')); return; }
      panel.append(h('div', { class: 'actions' },
        h('button', { class: 'big', onclick: () => startAction('ontvangst') }, '⬇️ Ontvangen'),
        h('button', { class: 'big', onclick: () => startAction('verplaatsing') }, '↔️ Verplaatsen'),
        h('button', { class: 'big', onclick: () => startAction('uitgifte') }, '⬆️ Uitgeven'),
        !a.serial_tracked && a.outstanding?.length ? h('button', { class: 'big', onclick: () => startAction('retour') }, '↩️ Retour') : null,
        a.serial_tracked || !canDirectCount() ? null : h('button', { class: 'big', onclick: () => startAction('telling') }, '🔢 Tellen')),
      !a.serial_tracked && !canDirectCount() ? h('p', { class: 'hint center small' }, 'Tellen doe je via ', h('a', { href: '#/tellingen' }, 'Tellingen'), '; de beheerder verwerkt de verschillen.') : '',
      a.serial_tracked && a.serials.some((x) => x.status === 'uitgegeven') ? h('p', { class: 'hint center small' }, 'Komt een uitgegeven stuk terug? Kies Ontvangen en scan het serienummer: dan komt het retour.') : '',
      h('p', { class: 'hint center' }, 'Of scan een ander artikel.'),
      h('div', { class: 'center' }, h('button', { class: 'link', onclick: () => reset() }, 'Opnieuw beginnen')));
      return;
    }
    drawAction();
  }

  function drawRecipient() {
    const r = flow.recipient;
    panel.append(recipientCard(r),
      h('p', { class: 'hint' }, `Scan nu een artikel of serienummer om het aan ${r.name} uit te geven.`),
      h('div', { class: 'row' }, h('a', { class: 'btn', href: `#/ontvanger/${r.id}` }, 'Ontvanger openen'), h('button', { class: 'link', onclick: () => reset() }, 'Opnieuw beginnen')));
    flow.expect = 'start';
  }

  function drawLocation() {
    const l = flow.location;
    const total = l.bulk.reduce((n, b) => n + b.quantity, 0) + l.serials.length;
    panel.append(h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'grow', style: 'font-weight:700;font-size:1.1rem' }, `${TYPE_ICON[l.type] || ''} ${l.name}`), h('b', `${total} st`)),
      h('div', { class: 'muted small' }, l.path, ' · ', h('span', { class: 'mono' }, l.code)),
      l.perFe.length > 1 ? h('div', { class: 'row small', style: 'margin-top:6px;gap:4px' }, l.perFe.map((f) => feBadge(`${f.fe || 'geen FE'}: ${f.quantity}`))) : null,
      l.bulk.length || l.serials.length ? h('div', { class: 'list', style: 'margin:8px -14px -14px' },
        l.bulk.map((b) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { class: 't' }, b.name), h('div', { class: 's' }, b.article_number, ' ', feBadge(b.fe), b.location_id !== l.id ? ` 📍 ${b.location.slice(l.path.length + 3)}` : '')), h('div', { class: 'q' }, b.quantity),
          can('gebruiker') ? h('button', { onclick: () => pickArticleFromLocation(b.article_id, null, b.location_id, b.fe_id) }, 'Kies') : null)),
        l.serials.map((s) => h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { class: 't' }, s.name), h('div', { class: 's' }, `${s.article_number} · SN ${s.serial_number} `, feBadge(s.fe), s.location_id !== l.id ? ` 📍 ${s.location.slice(l.path.length + 3)}` : '')), h('div', { class: 'q' }, '1'),
          can('gebruiker') ? h('button', { onclick: () => pickArticleFromLocation(s.article_id, s.id, s.location_id, s.fe_id) }, 'Kies') : null)))
        : h('p', { class: 'muted' }, 'Deze locatie is leeg.')));
    panel.append(h('p', { class: 'hint' }, 'Scan een artikel om het hier te ontvangen, of kies een artikel hierboven.'),
      h('div', { class: 'row' }, h('a', { class: 'btn', href: `#/locatie/${l.id}` }, 'Locatie openen'), h('button', { class: 'link', onclick: () => reset() }, 'Opnieuw beginnen')));
    flow.expect = 'start';
  }

  async function pickArticleFromLocation(articleId, serialId, locId, feId) {
    const a = (await GET(`/articles/${articleId}`));
    const loc = locId && locId !== flow.location.id
      ? { id: locId, path: (allLocations || []).find((x) => x.id === locId)?.path || flow.location.path }
      : flow.location;
    reset();
    flow.stage = 'article'; flow.article = a; flow.serialId = serialId || null; flow.presetLocation = loc; flow.presetFe = feId ?? null;
    draw();
  }

  // ---------- acties
  /** Voorraadregels (locatie + force element) waarin de gebruiker mag werken. */
  const myStock = (a) => a.stock.filter((s) => (s.location === ONDERWEG ? mayReceive(s.fe_id) : canFe(s.fe_id)));
  const fromOf = (s) => ({ id: s.location_id, path: s.location, fe_id: s.fe_id, fe: s.fe, quantity: s.quantity });
  // Force element als ontvanger: dan wordt het voorraad van dat force element (eerst op "Onderweg")
  const targetFe = () => {
    const r = (RECIPIENTS || []).find((x) => x.kind === 'force element' && x.name.toLowerCase() === String(flow.issuedTo || '').toLowerCase());
    return r ? (FES || []).find((f) => f.name.toLowerCase() === r.name.toLowerCase())?.id ?? null : null;
  };

  /** Beste voorstel voor het force element bij ontvangen/tellen. */
  function defaultFe(a, locId) {
    const opts = feOptions().map((o) => o.value);
    if (flow.presetFe != null && opts.includes(flow.presetFe)) return flow.presetFe;
    if (locId != null) {
      const here = myStock(a).filter((s) => s.location_id === locId);
      if (here.length === 1) return here[0].fe_id;
    }
    const mine = [...new Set(myStock(a).map((s) => s.fe_id))];
    if (mine.length === 1) return mine[0];
    if (opts.length === 1) return opts[0];
    const last = store.get('lastfe', null);
    return last != null && opts.includes(last) ? last : null;
  }

  function startAction(action) {
    const a = flow.article;
    flow.action = action;
    flow.from = flow.to = null; flow.qty = null; flow.fe = null; flow.toFe = undefined; flow.fromLoc = null;
    if (action === 'uitgifte' && flow.presetRecipient && !flow.issuedTo) flow.issuedTo = flow.presetRecipient.name;
    const scannedSn = flow.serialId ? a.serials.find((x) => x.id === flow.serialId) : null;
    if (scannedSn && !canFe(scannedSn.fe_id) && action !== 'ontvangst') toast(`SN ${scannedSn.serial_number} hoort bij ${scannedSn.fe}; daarin mag je niet werken`, 'err');
    flow.serials = scannedSn && canFe(scannedSn.fe_id) ? [scannedSn.id] : [];
    const preset = flow.presetLocation;
    if (action === 'retour') {
      const list = a.outstanding || [];
      const want = scanPage.retourFrom || flow.presetRecipient?.name;
      scanPage.retourFrom = null;
      flow.retourFrom = (want && list.find((o) => o.name.toLowerCase() === String(want).toLowerCase())) || (list.length === 1 ? list[0] : null);
      if (preset) flow.to = preset;
      flow.fe = flow.retourFrom ? flow.retourFrom.fe_id : null;
    } else if (action === 'ontvangst' || action === 'telling') {
      if (preset) flow.to = preset;
      flow.fe = defaultFe(a, flow.to?.id);
    } else if (!a.serial_tracked) {
      const mine = myStock(a);
      const atPreset = preset ? mine.filter((s) => s.location_id === preset.id && (flow.presetFe == null || s.fe_id === flow.presetFe)) : [];
      if (atPreset.length === 1) flow.from = fromOf(atPreset[0]);
      else if (atPreset.length > 1) flow.fromLoc = preset.id;
      else if (mine.length === 1) flow.from = fromOf(mine[0]);
    }
    draw();
  }

  function stepEl(n, status, title, content) {
    return h('div', { class: `step ${status}` }, h('div', { class: 'num' }, status === 'done' ? '✓' : n), h('div', { class: 'body' }, h('div', { style: 'font-weight:600' }, title), content));
  }

  function drawAction() {
    const a = flow.article;
    const act = flow.action;
    const box = h('div', { class: 'card' });
    const title = { ontvangst: '⬇️ Ontvangen', verplaatsing: '↔️ Verplaatsen', uitgifte: '⬆️ Uitgeven', telling: '🔢 Tellen', retour: '↩️ Retour' }[act];
    box.append(h('div', { class: 'row' }, h('h2', { class: 'grow', style: 'margin:0' }, title), h('button', { class: 'link', onclick: () => { flow.action = null; draw(); } }, 'Annuleren')));
    let n = 1;
    let ready = true;
    flow.expect = 'start';

    const locStep = (key, label, prompt, exclude) => {
      const val = flow[key];
      if (val) {
        box.append(stepEl(n++, 'done', `${label.replace(/\?$/, '')}: ${val.path}`, h('button', { class: 'link', onclick: () => { flow[key] = null; draw(); } }, 'wijzigen')));
        return true;
      }
      if (ready) {
        flow.expect = 'location'; flow.expectKey = key; flow.locPrompt = prompt;
        box.append(stepEl(n++, 'cur', label, h('div', h('div', { class: 'hint' }, `${prompt} Of kies hieronder.`), locationSelect((l) => { flow[key] = l; draw(); }, { exclude }))));
      } else box.append(stepEl(n++, '', label));
      ready = false;
      return false;
    };

    // Bronlocatie kiezen uit de huidige voorraad
    const fromStep = () => {
      if (flow.from) { box.append(stepEl(n++, 'done', [`Van: ${flow.from.path} `, feBadge(flow.from.fe)], h('button', { class: 'link', onclick: () => { flow.from = null; flow.fromLoc = null; draw(); } }, 'wijzigen'))); return; }
      const mine = myStock(a);
      if (!mine.length) { box.append(h('div', { class: 'notice err' }, a.stock.length ? 'Dit artikel ligt alleen in force elements waarin je niet mag werken.' : 'Er ligt niets op voorraad.')); ready = false; return; }
      const list = flow.fromLoc ? mine.filter((s) => s.location_id === flow.fromLoc) : mine;
      flow.expect = 'location'; flow.expectKey = 'from'; flow.locPrompt = 'Scan de locatie waar je het weghaalt, of kies hieronder.';
      box.append(stepEl(n++, 'cur', flow.fromLoc ? 'Van welk force element?' : 'Van welke locatie?', h('div', { class: 'pick' }, list.map((s) =>
        h('button', { onclick: () => { flow.from = fromOf(s); draw(); } }, h('span', s.location, ' ', feBadge(s.fe)), h('b', s.quantity))))));
      ready = false;
    };

    // Force element kiezen (ontvangen, tellen)
    const feStep = () => {
      const opts = act === 'telling' && !isBoss() ? feOptions().filter((o) => (state.user.managedFes || []).includes(o.value)) : feOptions();
      if (!opts.length) { box.append(h('div', { class: 'notice err' }, 'Je mag in geen enkel force element boeken.')); ready = false; return; }
      if (!ready) { box.append(stepEl(n++, '', 'Force element')); return; }
      const sel = h('select', { onchange: () => { flow.fe = sel.value === '' ? null : Number(sel.value); store.set('lastfe', flow.fe); draw(); } },
        flow.fe == null ? h('option', { value: '', selected: true }, '— kies —') : null,
        opts.map((o) => h('option', { value: o.value, selected: o.value === flow.fe }, o.label)));
      box.append(stepEl(n++, flow.fe == null ? 'cur' : 'done', 'Force element', sel));
      if (flow.fe == null) ready = false;
    };

    // Optioneel: naar een ander force element (overdracht)
    const toFeStep = (currentFe) => {
      if (!ready || !(FES || []).length) return;
      const opts = feOptions().filter((o) => o.value !== currentFe);
      if (!opts.length) return;
      const sel = h('select', { onchange: () => { flow.toFe = sel.value === '' ? undefined : Number(sel.value); draw(); } },
        h('option', { value: '' }, `Zelfde force element${currentFe != null ? ` (${feNameOf(currentFe) || 'geen'})` : ''}`),
        opts.map((o) => h('option', { value: o.value, selected: o.value === flow.toFe }, `Overdragen aan ${o.label}`)));
      box.append(h('div', { class: 'small', style: 'margin:6px 0 0 36px' }, sel));
    };

    // Serienummers kiezen
    const serialStep = (multi) => {
      const avail = a.serials.filter((s) => s.status === 'op_voorraad' && canFe(s.fe_id));
      const chosen = flow.serials;
      if (ready) {
        flow.expect = 'serial';
        const pick = h('div', { class: 'pick' }, avail.map((s) => h('button', {
          class: chosen.includes(s.id) ? 'sel' : '',
          onclick: () => { flow.serials = multi ? (chosen.includes(s.id) ? chosen.filter((x) => x !== s.id) : [...chosen, s.id]) : [s.id]; draw(); },
        }, h('span', `SN ${s.serial_number}`), h('span', { class: 'muted small' }, s.location, ' ', feBadge(s.fe)))));
        box.append(stepEl(n++, chosen.length ? 'done' : 'cur', chosen.length ? `Serienummer${chosen.length > 1 ? 's' : ''}: ${chosen.length} gekozen` : 'Welk serienummer?',
          avail.length ? h('div', h('div', { class: 'hint' }, 'Scan het serienummer-label of tik het aan.'), pick) : h('div', { class: 'notice err' }, 'Geen stuks op voorraad.')));
      }
      if (!chosen.length) ready = false;
    };

    const qtyStep = (label, max, initial) => {
      if (!ready) { box.append(stepEl(n++, '', label)); return; }
      const inp = h('input', { type: 'number', inputmode: 'numeric', min: act === 'telling' ? 0 : 1, max, value: flow.qty ?? initial ?? '', style: 'font-size:1.3rem;max-width:160px' });
      // Nooit meer dan er ligt: waarschuwing en Bevestigen uit
      const warn = h('div', { class: 'notice err', hidden: true, style: 'margin-top:8px' });
      flow.qtyMax = max;
      const check = () => {
        flow.qty = inp.value;
        const over = max != null && +inp.value > max;
        warn.hidden = !over;
        warn.textContent = !over ? '' : act === 'retour' ? `${flow.retourFrom?.name} heeft er maar ${max} in bezit.`
          : `Er ${max === 1 ? 'ligt' : 'liggen'} hier maar ${max}. Meer kun je niet ${act === 'uitgifte' ? 'uitgeven' : 'verplaatsen'}.`;
        if (flow.okBtn) flow.okBtn.disabled = over;
      };
      inp.addEventListener('input', check);
      const stepBtns = h('div', { class: 'row' }, inp,
        h('button', { onclick: () => { inp.value = Math.max(act === 'telling' ? 0 : 1, (+inp.value || 0) - 1); check(); } }, '−'),
        h('button', { onclick: () => { inp.value = Math.min(max ?? Infinity, (+inp.value || 0) + 1); check(); } }, '+'),
        max != null ? h('button', { onclick: () => { inp.value = max; check(); } }, `alles (${max})`) : null);
      box.append(stepEl(n++, 'cur', label, h('div', stepBtns, warn)));
      flow.qtyCheck = check;
      flow.qtyInput = inp;
      if (flow.qty == null) flow.qty = inp.value;
    };

    const note = h('input', { placeholder: 'Opmerking (optioneel)', value: flow.note || '' });
    note.addEventListener('input', () => { flow.note = note.value; });
    // Aan wie: QR-code van de ontvanger scannen, kiezen uit de lijst, of zelf typen
    const recipientPicker = () => {
      // Niet uitgeven aan het force element waar het vandaan komt
      const a = flow.article;
      const srcFe = a.serial_tracked ? (flow.serials.length ? a.serials.find((x) => x.id === flow.serials[0])?.fe : '') : flow.from?.fe;
      const list = (RECIPIENTS || []).filter((r) => r.active && !(r.kind === 'force element' && srcFe && r.name.toLowerCase() === srcFe.toLowerCase()));
      const known = list.find((r) => r.name.toLowerCase() === String(flow.issuedTo || '').toLowerCase());
      const other = h('input', { placeholder: 'Uitgegeven aan (naam, eenheid, …)', value: known ? '' : flow.issuedTo || '' });
      other.addEventListener('input', () => { flow.issuedTo = other.value; });
      if (!list.length) return h('div', h('div', { class: 'hint' }, 'Scan de QR-code van de ontvanger of typ een naam.'), other);
      const groups = Object.keys(KIND_ICON).map((k) => [k, list.filter((r) => r.kind === k)]).filter(([, rs]) => rs.length);
      const typing = !known && (flow.recipientOther || flow.issuedTo);
      const sel = h('select', { 'aria-label': 'Ontvanger' },
        h('option', { value: '' }, '— kies een ontvanger —'),
        groups.map(([k, rs]) => h('optgroup', { label: { 'force element': 'Force elements', persoon: 'Personen', ploeg: 'Ploegen', eenheid: 'Eenheden', overig: 'Overig' }[k] },
          rs.map((r) => h('option', { value: r.name, selected: known && known.id === r.id }, `${KIND_ICON[k]} ${r.name}`)))),
        h('option', { value: '__other', selected: !!typing }, '✏️ Iemand anders (typen)…'));
      other.hidden = !typing;
      sel.addEventListener('change', () => {
        flow.recipientOther = sel.value === '__other';
        flow.issuedTo = flow.recipientOther ? other.value : sel.value;
        draw();
        if (flow.recipientOther) setTimeout(() => $('.step input[placeholder^="Uitgegeven aan"]')?.focus(), 30);
      });
      return h('div', h('div', { class: 'hint' }, 'Scan de QR-code van de ontvanger, of kies hieronder.'), h('div', { class: 'locpick' }, sel, other),
        known?.kind === 'force element' ? (() => {
          const f = (FES || []).find((x) => x.name.toLowerCase() === known.name.toLowerCase());
          return h('div', { class: 'notice ok small', style: 'margin-top:6px' }, `Gaat naar ${known.name} en staat daar op "${ONDERWEG}" tot ${f?.manager ? `de beheerder (${f.manager})` : 'iemand van dat force element'} het ontvangt en op een plek legt. Het telt al mee in de vergelijking.`);
        })() : null);
    };
    const serialText = h('textarea', { placeholder: 'Serienummers, één per regel (of scan ze achter elkaar)' }, flow.serialText || '');
    serialText.addEventListener('input', () => { flow.serialText = serialText.value; });

    if (act === 'ontvangst') {
      locStep('to', 'Op welke locatie?', 'Scan de locatie waar je het neerlegt.');
      if (flow.to && flow.fe == null) flow.fe = defaultFe(a, flow.to.id);
      feStep();
      if (a.serial_tracked) {
        if (ready) { flow.expect = 'serialtext'; box.append(stepEl(n++, 'cur', 'Serienummers', h('div', h('div', { class: 'hint' }, 'Nieuwe serienummers typen of scannen. Een eerder uitgegeven nummer komt retour.'), serialText))); }
        else box.append(stepEl(n++, '', 'Serienummers'));
      } else qtyStep('Aantal', null, 1);
    } else if (act === 'verplaatsing') {
      if (a.serial_tracked) serialStep(true); else fromStep();
      if (!a.serial_tracked) qtyStep('Aantal', flow.from ? flow.from.quantity : null, 1);
      const selFe = a.serial_tracked ? (flow.serials.length ? a.serials.find((x) => x.id === flow.serials[0])?.fe_id : null) : flow.from?.fe_id;
      toFeStep(selFe);
      const transfer = flow.toFe !== undefined;
      locStep('to', 'Naar welke locatie?', transfer ? 'Scan de nieuwe locatie (of dezelfde als je alleen overdraagt).' : 'Scan de nieuwe locatie.', transfer ? undefined : flow.from?.id);
    } else if (act === 'uitgifte') {
      if (a.serial_tracked) serialStep(true); else { fromStep(); qtyStep('Aantal', flow.from ? flow.from.quantity : null, 1); }
      if (ready) { flow.expect = 'recipient'; box.append(stepEl(n++, flow.issuedTo ? 'done' : 'cur', 'Aan wie?', recipientPicker())); }
    } else if (act === 'retour') {
      const list = a.outstanding || [];
      if (flow.retourFrom) {
        box.append(stepEl(n++, 'done', `Van: ${flow.retourFrom.name} (${flow.retourFrom.quantity} in bezit)`, list.length > 1 ? h('button', { class: 'link', onclick: () => { flow.retourFrom = null; draw(); } }, 'wijzigen') : null));
      } else {
        flow.expect = 'recipient';
        box.append(stepEl(n++, 'cur', 'Van wie komt het terug?', h('div', h('div', { class: 'hint' }, 'Scan de QR-code van de ontvanger, of kies hieronder.'),
          h('div', { class: 'pick' }, list.map((o) => h('button', { onclick: () => { flow.retourFrom = o; flow.fe = o.fe_id; flow.qty = null; draw(); } }, h('span', o.name, ' ', o.fe ? feBadge(o.fe) : null), h('b', o.quantity)))))));
        ready = false;
      }
      qtyStep('Aantal', flow.retourFrom ? flow.retourFrom.quantity : null, flow.retourFrom ? flow.retourFrom.quantity : 1);
      locStep('to', 'Op welke locatie?', 'Scan de locatie waar je het neerlegt.');
      if (flow.to && flow.fe == null) flow.fe = defaultFe(a, flow.to.id);
      feStep();
    } else if (act === 'telling') {
      locStep('to', 'Welke locatie tel je?', 'Scan de locatie die je telt.');
      if (flow.to && flow.fe == null) flow.fe = defaultFe(a, flow.to.id);
      feStep();
      const cur = flow.to && flow.fe != null ? (a.stock.find((s) => s.location_id === flow.to.id && s.fe_id === flow.fe)?.quantity ?? 0) : null;
      qtyStep(cur != null ? `Getelde aantal (systeem: ${cur})` : 'Getelde aantal', null, cur ?? '');
    }

    // Waarschuwing: hier ligt materiaal van een ander force element (mag wel)
    if (ready && flow.to && ['ontvangst', 'verplaatsing', 'retour'].includes(act)) {
      const selSer = a.serial_tracked && flow.serials?.length ? a.serials.find((x) => x.id === flow.serials[0]) : null;
      const fe = act === 'verplaatsing' ? (flow.toFe !== undefined ? flow.toFe : (selSer ? selSer.fe_id : flow.from?.fe_id)) : flow.fe;
      const others = ((allLocations || []).find((l) => l.id === flow.to.id)?.fes || []).filter((f) => f !== fe);
      if (fe != null && others.length) {
        box.append(h('div', { class: 'notice warn small', style: 'margin-top:8px' },
          `Let op: op ${flow.to.path} ligt materiaal van ${others.map((f) => feNameOf(f) || 'zonder force element').join(', ')}. Klopt de plek? Bevestig dan gewoon.`));
      }
    }
    if (ready) {
      box.append(h('div', { style: 'margin-top:10px' }, note));
      const ok = h('button', { class: 'primary big', style: 'width:100%;margin-top:10px', onclick: () => submit(ok) }, 'Bevestigen');
      flow.okBtn = ok;
      box.append(ok);
      flow.qtyCheck?.();
    }
    panel.append(box);
    if (ready && flow.qtyInput && act !== 'uitgifte') setTimeout(() => { flow.qtyInput?.select(); }, 30);
  }

  async function submit(btn) {
    const a = flow.article; const act = flow.action;
    if (act === 'retour' && +flow.qty > flow.retourFrom.quantity) { toast(`${flow.retourFrom.name} heeft er maar ${flow.retourFrom.quantity}`, 'err'); return; }
    if ((act === 'uitgifte' || act === 'verplaatsing') && !a.serial_tracked && flow.from && +flow.qty > flow.from.quantity) {
      toast(`Er liggen hier maar ${flow.from.quantity}`, 'err'); return;
    }
    btn.disabled = true;
    try {
      const base = { articleId: a.id, note: flow.note || '' };
      if (act === 'ontvangst') {
        if (a.serial_tracked) await POST('/actions/receive', { ...base, locationId: flow.to.id, feId: flow.fe, serials: flow.serialText || '' });
        else await POST('/actions/receive', { ...base, locationId: flow.to.id, feId: flow.fe, quantity: +flow.qty });
      } else if (act === 'verplaatsing') {
        if (a.serial_tracked) for (const sid of flow.serials) await POST('/actions/move', { ...base, serialItemId: sid, toLocationId: flow.to.id, toFeId: flow.toFe });
        else await POST('/actions/move', { ...base, fromLocationId: flow.from.id, feId: flow.from.fe_id, toLocationId: flow.to.id, toFeId: flow.toFe, quantity: +flow.qty });
      } else if (act === 'uitgifte') {
        if (a.serial_tracked) for (const sid of flow.serials) await POST('/actions/issue', { ...base, serialItemId: sid, issuedTo: flow.issuedTo || '', toFeId: targetFe() });
        else await POST('/actions/issue', { ...base, fromLocationId: flow.from.id, feId: flow.from.fe_id, quantity: +flow.qty, issuedTo: flow.issuedTo || '', toFeId: targetFe() });
        if (targetFe()) await loadLocations(true);
      } else if (act === 'retour') {
        await POST('/actions/return', { ...base, issuedTo: flow.retourFrom.name, locationId: flow.to.id, feId: flow.fe, quantity: +flow.qty });
      } else if (act === 'telling') {
        const r = await POST('/actions/count', { ...base, locationId: flow.to.id, feId: flow.fe, countedQuantity: +flow.qty });
        flow.countMsg = r.difference === 0 ? 'Telling klopt' : `Telling opgeslagen, verschil ${r.difference > 0 ? '+' : ''}${r.difference}`;
      }
      feedback(true);
      const msg = flow.countMsg || `${MOVE_LABEL[act]} opgeslagen`;
      const fresh = await GET(`/articles/${a.id}`);
      const keepLoc = flow.presetLocation; const keepFe = flow.presetFe; const keepRc = flow.presetRecipient;
      reset(msg);
      flow.stage = 'article'; flow.article = fresh; flow.presetLocation = keepLoc; flow.presetFe = keepFe; flow.presetRecipient = keepRc;
      draw();
    } catch (e) {
      feedback(false); toast(e.message, 'err'); btn.disabled = false;
    }
  }

  // ---------- scan verwerken
  scanPage.onScan = async (raw) => {
    const code = String(raw).trim();
    if (!code) return;
    // Serienummers invoeren bij ontvangst: alles wat geen bekende code is, wordt toegevoegd.
    if (flow.expect === 'serialtext') {
      try {
        const hit = await GET(`/scan/${encodeURIComponent(code)}`);
        if (hit.type === 'location') { flow.to = { id: hit.location.id, path: hit.location.path }; feedback(); draw(); return; }
      } catch { /* onbekend = nieuw serienummer */ }
      flow.serialText = (flow.serialText ? flow.serialText.replace(/\s*$/, '\n') : '') + code;
      feedback(); draw(); return;
    }
    let hit;
    try { hit = await GET(`/scan/${encodeURIComponent(code)}`); } catch (e) { feedback(false); toast(e.message, 'err'); return; }
    feedback(true);
    if (hit.type === 'recipient') {
      const rc = hit.recipient;
      if (!rc.active) toast(`${rc.name} staat op inactief`, 'err');
      if (flow.action === 'uitgifte') { flow.issuedTo = rc.name; flow.recipientOther = false; draw(); return; }
      if (flow.action === 'retour') {
        const o = (flow.article.outstanding || []).find((x) => x.name.toLowerCase() === rc.name.toLowerCase());
        if (!o) { feedback(false); toast(`${rc.name} heeft niets van dit artikel in bezit`, 'err'); return; }
        flow.retourFrom = o; flow.fe = o.fe_id; flow.qty = null; draw(); return;
      }
      reset(); flow.stage = 'recipient'; flow.recipient = rc; draw(); return;
    }
    if (hit.type === 'location') {
      const loc = { id: hit.location.id, path: hit.location.path };
      if (flow.expect === 'location') {
        if (flow.expectKey === 'to' && flow.from && flow.from.id === loc.id && flow.toFe === undefined) { toast('Dat is dezelfde locatie', 'err'); return; }
        if (flow.expectKey === 'from') {
          const here = myStock(flow.article).filter((s) => s.location_id === loc.id);
          if (!here.length) { toast('Hier ligt dit artikel niet', 'err'); return; }
          if (here.length === 1) flow.from = fromOf(here[0]); else flow.fromLoc = loc.id;
          draw(); return;
        }
        flow[flow.expectKey] = loc;
        if (flow.expectKey === 'to' && flow.action === 'telling') flow.fe = null;
        draw(); return;
      }
      if (flow.action) { toast('Deze stap verwacht geen locatie', 'err'); return; }
      reset(); flow.stage = 'location'; flow.location = hit.location; draw(); return;
    }
    if (hit.type === 'serial_multiple') {
      dialog('Welk artikel?', h('div', { class: 'pick' }, hit.serials.map((s) => h('button', { onclick: async () => {
        closeDialog(); const a = await GET(`/articles/${s.article_id}`); const pl = flow.presetLocation; reset(); flow.stage = 'article'; flow.article = a; flow.serialId = s.id; flow.presetLocation = pl; draw();
      } }, h('span', `${s.article_number} ${s.name}`), h('span', { class: 'muted small' }, s.location || s.status)))), [h('button', { onclick: closeDialog }, 'Annuleren')]);
      return;
    }
    const article = hit.article;
    const serialId = hit.type === 'serial' ? hit.serialId : null;
    // Serienummer scannen tijdens het kiezen van serienummers
    if (flow.action && serialId && flow.article?.id === article.id && ['verplaatsing', 'uitgifte'].includes(flow.action)) {
      const s = article.serials.find((x) => x.id === serialId);
      if (s.status !== 'op_voorraad') { toast(`SN ${s.serial_number} is niet op voorraad`, 'err'); return; }
      if (!canFe(s.fe_id)) { toast(`SN ${s.serial_number} hoort bij ${s.fe}; daarin mag je niet werken`, 'err'); return; }
      if (!flow.serials.includes(serialId)) flow.serials.push(serialId);
      draw(); return;
    }
    // Locatie gescand en daarna artikel: direct ontvangen-op-locatie aanbieden
    const pl = flow.stage === 'location' ? { id: flow.location.id, path: flow.location.path } : (flow.action ? null : flow.presetLocation);
    const pfe = flow.stage === 'location' || flow.action ? null : flow.presetFe;
    const prc = flow.stage === 'recipient' ? flow.recipient : flow.presetRecipient || null;
    reset();
    flow.stage = 'article'; flow.article = article; flow.serialId = serialId; flow.presetLocation = pl; flow.presetFe = pfe ?? null; flow.presetRecipient = prc;
    if (prc && can('gebruiker')) { startAction('uitgifte'); return; }
    draw();
  };

  put(main(), 
    h('h1', 'Scannen'),
    h('div', { class: 'cols side' },
      h('div', { class: 'card' },
        h('div', { class: 'scanbox' }, codeInput, h('button', { class: 'primary', onclick: () => { const v = codeInput.value.trim(); codeInput.value = ''; if (v) scanPage.onScan(v); } }, 'Zoek')),
        h('div', { class: 'row', style: 'margin-top:8px' }, secure ? camBtn : null, photoBtn, photoInput),
        reader),
      panel));
  draw();
  if (secure && store.get('cam', false) && 'ontouchstart' in window) setCam(true);
  focusInput();
  if (scanPage.pending) {
    const p = scanPage.pending; const act = scanPage.pendingAction;
    scanPage.pending = null; scanPage.pendingAction = null;
    await scanPage.onScan(p);
    if (act && flow.article) startAction(act);
  }
});

// ================================================================ artikelen
route(/^#\/artikelen$/, async () => {
  const { rows: fes, none } = await GET('/force-elements');
  FES = fes;
  const q = h('input', { type: 'search', placeholder: 'Zoek op nummer, naam, serienummer of force element…', value: store.get('artq', '') });
  const savedFe = String(store.get('artfe', ''));
  const fe = h('select', h('option', { value: '' }, 'Alle force elements'),
    fes.map((f) => h('option', { value: f.id, selected: String(f.id) === savedFe }, `${f.name} (${f.articles})`)),
    none.articles ? h('option', { value: 0, selected: savedFe === '0' }, `Zonder force element (${none.articles})`) : null);
  const low = h('input', { type: 'checkbox' });
  const listEl = h('div', { class: 'card tight' });
  const info = h('span', { class: 'muted small' });
  const selected = new Set();
  const selInfo = h('span', { class: 'small' });
  let offset = 0;
  let rows = [];
  let total = 0;
  let sort = store.get('artsort', { key: 'number', dir: 'asc' });

  const updateSel = () => { selInfo.textContent = selected.size ? `${selected.size} geselecteerd` : ''; };
  const load = async (more) => {
    store.set('artq', q.value); store.set('artfe', fe.value);
    if (!more) { offset = 0; rows = []; }
    const p = new URLSearchParams({ q: q.value, fe: fe.value, low: low.checked ? '1' : '', limit: 100, offset, sort: sort.key, dir: sort.dir });
    const r = await GET('/articles?' + p);
    total = r.total; rows = rows.concat(r.rows); offset = rows.length;
    info.textContent = `${total} artikel${total === 1 ? '' : 'en'}`;
    // Kolom per force element (op een breed scherm): voorraad / norm, rood onder de norm
    const feCols = isWide() && fe.value === '' ? fes.concat(none.articles ? [{ id: 0, name: 'Geen FE' }] : []) : [];
    const sortTh = (key, label, cls = '') => h('th', { class: `sort ${cls} ${sort.key === key ? 'on' : ''}`, title: 'Sorteren',
      onclick: () => { sort = { key, dir: sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' }; store.set('artsort', sort); load(false); } },
      label, sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '');
    const feCell = (a, f) => {
      const x = a.perFe?.[f.id];
      if (!x) return h('td', { class: 'right wide-only muted' }, '–');
      const under = x.norm > 0 && x.qty < x.norm;
      return h('td', { class: 'right nowrap wide-only' }, x.norm > 0
        ? h('span', { class: `badge ${under ? 'err' : 'ok'}`, title: under ? `${x.norm - x.qty} onder de norm` : 'Op norm' }, `${x.qty} / ${x.norm}`)
        : h('b', x.qty));
    };
    const tbl = h('table', { class: 'arttable' }, h('thead', h('tr',
      h('th', { style: 'width:34px' }, h('input', { type: 'checkbox', title: 'Alles selecteren', onchange: (e) => { rows.forEach((a) => e.target.checked ? selected.add(a.id) : selected.delete(a.id)); load(false); } })),
      sortTh('name', 'Artikel'),
      feCols.length ? null : h('th', { class: 'hide-sm' }, 'Force elements'),
      feCols.length ? h('th', { class: 'hide-sm narrow-only' }, 'Force elements') : null,
      feCols.map((f) => sortTh(`fe${f.id}`, f.name, 'right wide-only')),
      sortTh('locs', 'Locaties', 'right wide-only'),
      sortTh('total', fe.value !== '' ? 'In FE / totaal' : 'Totaal', 'right'))),
    h('tbody', rows.map((a) => h('tr', { class: 'click', onclick: (e) => { if (e.target.type !== 'checkbox') go(`#/artikel/${a.id}`); } },
      h('td', h('input', { type: 'checkbox', checked: selected.has(a.id), onchange: (e) => { e.target.checked ? selected.add(a.id) : selected.delete(a.id); updateSel(); } })),
      h('td', h('div', { style: 'font-weight:600' }, a.name), h('div', { class: 'muted small' }, a.article_number, a.unit && a.unit !== 'st' ? ` · ${a.unit}` : '', a.serial_tracked ? ' · SN' : '',
        h('span', { class: 'narrow-only' }, a.location_count > 1 ? ` · ${a.location_count} locaties` : ''))),
      h('td', { class: `small hide-sm ${feCols.length ? 'narrow-only' : ''}` }, a.fes || ''),
      feCols.map((f) => feCell(a, f)),
      h('td', { class: 'right wide-only' }, a.location_count || 0),
      h('td', { class: 'right nowrap' }, a.fe_total != null ? h('span', h('b', a.fe_total), h('span', { class: 'muted' }, ` / ${a.total}`))
        : a.min_stock > 0 && a.total < a.min_stock ? h('span', { class: 'badge err', title: `Minimum ${a.min_stock}` }, `${a.total} / ${a.min_stock}`) : h('b', a.total))))));
    put(listEl, h('div', { class: 'tablewrap' }, tbl),
      rows.length < total ? h('div', { class: 'pager' }, h('button', { onclick: () => load(true) }, `Meer laden (${total - rows.length})`)) : null,
      !rows.length ? h('p', { class: 'center muted', style: 'padding:16px' }, 'Geen artikelen gevonden.') : null);
    updateSel();
  };
  q.addEventListener('input', debounce(() => load(false), 250));
  fe.addEventListener('change', () => load(false));
  low.addEventListener('change', () => load(false));

  put(main(), 
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Artikelen'),
      can('beheerder') ? h('button', { class: 'primary', onclick: () => editArticle() }, '+ Nieuw artikel') : null),
    h('div', { class: 'card stack' },
      q,
      h('div', { class: 'row' }, h('div', { class: 'grow' }, fe), h('label', { class: 'cb' }, low, 'Onder norm of minimum'))),
    h('div', { class: 'row', style: 'margin-bottom:8px' }, info, h('span', { class: 'spacer' }), selInfo,
      h('button', { onclick: () => {
        if (selected.size) labelDialog('articles', { ids: [...selected].join(',') }, selected.size);
        else labelDialog('articles', { all: 1, fe: fe.value }, fe.value ? undefined : total);
      } }, '🏷️ Labels'),
      h('button', { title: 'Labels voor alle serienummers (van het gekozen force element)', onclick: () => labelDialog('serials', { all: 1, fe: fe.value }) }, '🏷️ Serie-labels')),
    listEl);
  load(false);
});

/** Controle van het artikelnummerformaat dat de server opgeeft (leeg patroon = alles goed). */
function articleNumberOk(nr) {
  const p = state.user?.articleNumber?.pattern;
  if (!p) return true;
  try { return new RegExp(p).test(nr); } catch { return true; }
}

async function editArticle(a) {
  let oddConfirmed = null;
  await loadFes();
  formDialog(a ? 'Artikel bewerken' : 'Nieuw artikel', [
    { name: 'article_number', label: 'Artikelnummer', value: a?.article_number, required: true, inputmode: 'numeric', hint: state.user?.articleNumber?.hint || '' },
    { name: 'name', label: 'Benaming', value: a?.name, required: true },
    { name: 'unit', label: 'Eenheid', value: a?.unit || 'st' },
    { name: 'min_stock', label: 'Minimum totaal, alle force elements samen (0 = geen melding)', type: 'number', value: a?.min_stock ?? 0, inputmode: 'numeric' },
    ...(FES || []).map((f) => ({ name: `norm_${f.id}`, label: `Norm ${f.name} (wat de set hoort te hebben, leeg = geen)`, type: 'number', inputmode: 'numeric', value: a?.norms?.find((n) => n.fe_id === f.id)?.quantity ?? '' })),
    { name: 'serial_tracked', label: 'Volgen per serienummer', type: 'checkbox', value: a?.serial_tracked },
    { name: 'description', label: 'Omschrijving / opmerking', type: 'textarea', value: a?.description },
  ], async (v) => {
    v.norms = {};
    for (const k of Object.keys(v)) if (k.startsWith('norm_')) { v.norms[k.slice(5)] = v[k]; delete v[k]; }
    // Afwijkend nummer: eerst waarschuwen; nogmaals Opslaan met hetzelfde nummer slaat het toch op.
    const nr = String(v.article_number || '').trim();
    if (!articleNumberOk(nr) && nr !== a?.article_number && nr !== oddConfirmed) {
      oddConfirmed = nr;
      throw new Error(`${nr} heeft niet het gebruikelijke formaat (${state.user.articleNumber.hint || state.user.articleNumber.pattern}). Klopt het toch? Tik nogmaals op Opslaan.`);
    }
    if (a) { await PUT(`/articles/${a.id}`, v); toast('Opgeslagen', 'ok'); render(); }
    else { const r = await POST('/articles', v); toast('Artikel aangemaakt', 'ok'); go(`#/artikel/${r.id}`); }
  });
  $('#dialog .db').append(h('p', { class: 'hint small' }, 'Het force element kies je per voorraad: bij ontvangen, tellen of in de Excel-import. Zo kan hetzelfde artikel in meerdere force elements liggen.'));
}

route(/^#\/artikel\/(\d+)$/, async (id) => {
  const [a, hist] = await Promise.all([GET(`/articles/${id}`), GET(`/movements?article=${id}&limit=50`)]);
  const gotoScan = (action) => {
    scanPage.pending = a.code;
    scanPage.pendingAction = action;
    go('#/scan');
  };
  const inStock = a.serials.filter((s) => s.status === 'op_voorraad');
  const other = a.serials.filter((s) => s.status !== 'op_voorraad');
  put(main(), 
    h('div', { class: 'crumbs' }, h('a', { href: '#/artikelen' }, '← Artikelen')),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, a.name),
      can('beheerder') ? h('button', { onclick: () => editArticle(a) }, '✏️ Bewerken') : null,
      h('button', { onclick: () => labelDialog('articles', { ids: a.id }, 1) }, '🏷️ Label')),
    h('div', { class: 'card detailcard' }, qrBox(a.code, 120), h('div', { class: 'formgrid small grow' },
      h('div', h('div', { class: 'muted' }, 'Artikelnummer'), h('b', a.article_number)),
      h('div', h('div', { class: 'muted' }, 'Force elements (voorraad / norm)'), a.perFe.length ? h('div', { class: 'row', style: 'gap:4px' }, a.perFe.map((f) =>
        feBadge(`${f.fe || 'geen FE'}: ${f.quantity}${f.norm != null ? ` / ${f.norm}` : ''}`, f.norm != null ? (f.quantity < f.norm ? 'err' : 'ok') : ''))) : h('b', '—')),
      h('div', h('div', { class: 'muted' }, 'Totaal op voorraad'), h('b', `${a.total} ${a.unit}`), a.min_stock > 0 ? h('span', { class: `badge ${a.total < a.min_stock ? 'err' : 'ok'}`, style: 'margin-left:6px' }, `min ${a.min_stock}`) : null),
      h('div', h('div', { class: 'muted' }, 'QR-code'), h('b', { class: 'mono' }, a.code), a.serial_tracked ? h('span', { class: 'badge', style: 'margin-left:6px' }, 'serienummers') : null)),
      a.description ? h('p', { class: 'small' }, a.description) : null),
    can('gebruiker') ? h('div', { class: 'actions', style: 'margin-bottom:12px' },
      h('button', { onclick: () => gotoScan('ontvangst') }, '⬇️ Ontvangen'),
      h('button', { onclick: () => gotoScan('verplaatsing') }, '↔️ Verplaatsen'),
      h('button', { onclick: () => gotoScan('uitgifte') }, '⬆️ Uitgeven'),
      !a.serial_tracked && a.outstanding?.length ? h('button', { onclick: () => gotoScan('retour') }, '↩️ Retour') : null,
      a.serial_tracked || !canDirectCount() ? null : h('button', { onclick: () => gotoScan('telling') }, '🔢 Tellen')) : null,
    a.outstanding?.length ? h('p', { class: 'small muted', style: 'margin-top:-4px' }, 'In bezit bij: ', a.outstanding.map((o) => `${o.name} (${o.quantity})`).join(', ')) : null,
    h('div', { class: 'cols' }, h('div',
    h('h2', 'Locaties'),
    a.stock.length ? h('div', { class: 'card tight list' }, a.stock.map((s) => h('a', { href: `#/locatie/${s.location_id}` }, h('div', { class: 'main t' }, `📍 ${s.location} `, feBadge(s.fe)), h('div', { class: 'q' }, s.quantity))))
      : h('p', { class: 'muted' }, 'Niets op voorraad.'),
    a.serial_tracked ? [
      h('div', { class: 'row' }, h('h2', { class: 'grow' }, `Serienummers (${inStock.length} op voorraad)`),
        a.serials.length ? h('button', { onclick: () => labelDialog('serials', { article: a.id }, a.serials.filter((s) => s.status !== 'afgeschreven').length) }, '🏷️ Serie-labels') : null),
      h('div', { class: 'card tight list' }, [...inStock, ...other].map((s) => h('div', { class: 'item' },
        h('div', { class: 'main' }, h('div', { class: 't mono' }, s.serial_number), h('div', { class: 's' },
          s.status === 'op_voorraad' ? `📍 ${s.location} ` : `${s.status.replace('_', ' ')}${s.issued_to ? ' aan ' + s.issued_to : ''} `, feBadge(s.fe), s.notes ? ` · ${s.notes}` : '')),
        h('span', { class: `badge ${s.status === 'op_voorraad' ? 'ok' : s.status === 'uitgegeven' ? 'warn' : 'err'}` }, s.status.replace('_', ' ')),
        can('beheerder') ? h('button', { class: 'link', title: 'Bewerken', onclick: () => editSerial(s) }, '✏️') : null))),
      !a.serials.length ? h('p', { class: 'muted' }, 'Nog geen serienummers.') : null,
    ] : null,
    can('admin') ? h('p', { style: 'margin-top:24px' }, h('button', { class: 'danger', onclick: async () => {
      if (!(await confirmDialog('Artikel verwijderen', `${a.article_number} ${a.name} en de historie ervan verwijderen?`, 'Verwijderen'))) return;
      try { await DEL(`/articles/${a.id}`); toast('Verwijderd', 'ok'); go('#/artikelen'); } catch (e) { toast(e.message, 'err'); }
    } }, 'Artikel verwijderen')) : null),
    h('div',
    h('h2', 'Historie'),
    hist.length ? h('div', { class: 'card tight list' }, hist.map((m) => movementLine(m, { showArticle: false }))) : h('p', { class: 'muted' }, 'Nog geen mutaties.'))),
  );
});

function editSerial(s) {
  formDialog(`Serienummer ${s.serial_number}`, [
    { name: 'serial_number', label: 'Serienummer', value: s.serial_number },
    { name: 'notes', label: 'Opmerking', type: 'textarea', value: s.notes },
  ], async (v) => { await PUT(`/serials/${s.id}`, v); toast('Opgeslagen', 'ok'); render(); });
  $('#dialog .db').prepend(h('div', { class: 'center', style: 'margin-bottom:10px' }, h('div', { style: 'display:inline-block' }, qrBox(s.code, 140)), h('div', { class: 'mono small' }, s.code)));
  if (s.status === 'op_voorraad') {
    $('#dialog .df').prepend(h('button', { class: 'danger', onclick: async () => {
      closeDialog();
      if (!(await confirmDialog('Afschrijven', `Serienummer ${s.serial_number} afschrijven (kapot of kwijt)?`, 'Afschrijven'))) return;
      await POST(`/serials/${s.id}/writeoff`, {}); toast('Afgeschreven', 'ok'); render();
    } }, 'Afschrijven'));
  }
}

// ================================================================ locaties
async function editLocation(l, parentId) {
  const { rows, types } = await GET('/locations');
  const exclude = new Set();
  if (l) {
    // Een locatie kan niet onder zichzelf of een eigen sublocatie
    const kids = (id) => rows.filter((r) => r.parent_id === id).forEach((r) => { exclude.add(r.id); kids(r.id); });
    exclude.add(l.id); kids(l.id);
  }
  formDialog(l ? 'Locatie bewerken' : 'Nieuwe locatie', [
    { name: 'name', label: 'Naam', value: l?.name, placeholder: 'bijv. Stelling A, Plank 3, Kast 2' },
    { name: 'type', label: 'Soort', type: 'select', value: l?.type || 'stelling', options: types.map((t) => ({ value: t, label: `${TYPE_ICON[t]} ${t}` })) },
    { name: 'parent_id', label: 'Ligt in', type: 'select', value: l ? l.parent_id ?? '' : parentId ?? '', options: [{ value: '', label: '— (hoofdlocatie)' }, ...rows.filter((r) => !exclude.has(r.id)).map((r) => ({ value: r.id, label: r.path }))] },
    { name: 'notes', label: 'Opmerking', type: 'textarea', value: l?.notes },
  ], async (v) => {
    if (l) { await PUT(`/locations/${l.id}`, v); toast('Opgeslagen', 'ok'); render(); }
    else { const r = await POST('/locations', v); toast('Locatie aangemaakt', 'ok'); allLocations = null; go(`#/locatie/${r.id}`); }
  });
}

async function bulkLocations(parent) {
  const { types } = await GET('/locations');
  formDialog(`Meerdere sublocaties in ${parent.name}`, [
    { name: 'prefix', label: 'Naam', value: 'Plank', hint: 'Er komt een nummer achter: Plank 1, Plank 2, …' },
    { name: 'type', label: 'Soort', type: 'select', value: 'plank', options: types.map((t) => ({ value: t, label: `${TYPE_ICON[t]} ${t}` })) },
    { name: 'from', label: 'Van nummer', type: 'number', value: 1, inputmode: 'numeric' },
    { name: 'to', label: 'Tot en met', type: 'number', value: 5, inputmode: 'numeric' },
  ], async (v) => {
    const r = await POST('/locations/bulk', { ...v, parent_id: parent.id });
    toast(`${r.ids.length} locaties aangemaakt`, 'ok'); allLocations = null; render();
  }, 'Aanmaken');
}

// De boom met locaties. Op een breed scherm staat hij links naast de gekozen locatie.
let locTreeScroll = 0;
async function locationTree(selId) {
  const { rows } = await GET('/locations');
  const q = h('input', { type: 'search', placeholder: 'Zoek locatie…', value: store.get('locq', '') });
  const tree = h('div', { class: 'card tight tree' });
  const byParent = new Map();
  rows.forEach((r) => { const k = r.parent_id ?? 0; if (!byParent.has(k)) byParent.set(k, []); byParent.get(k).push(r); });
  for (const list of byParent.values()) list.sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }));
  const collapsed = new Set(store.get('collapsed', []));
  const draw = () => {
    const term = q.value.toLowerCase();
    store.set('locq', q.value);
    const out = [];
    const line = (r, depth) => {
      const kids = byParent.get(r.id) || [];
      const items = r.bulk_units + r.serial_count;
      out.push(h('a', { href: `#/locatie/${r.id}`, class: String(r.id) === String(selId) ? 'sel' : '' },
        h('span', { class: 'ind', style: `width:${depth * 18}px` }),
        kids.length && !term ? h('button', { class: 'link', onclick: (e) => { e.preventDefault(); collapsed.has(r.id) ? collapsed.delete(r.id) : collapsed.add(r.id); store.set('collapsed', [...collapsed]); draw(); } }, collapsed.has(r.id) ? '▸' : '▾') : h('span', { style: 'width:20px;display:inline-block' }),
        h('span', { class: 'main', style: 'flex:1' }, `${TYPE_ICON[r.type] || ''} `, term ? r.path : r.name),
        items ? h('span', { class: 'badge' }, `${items} st`) : null,
        h('span', { class: 'muted small mono' }, r.code)));
      if (!term && !collapsed.has(r.id)) kids.forEach((k) => line(k, depth + 1));
    };
    if (term) rows.filter((r) => r.path.toLowerCase().includes(term) || r.code.toLowerCase() === term).forEach((r) => line(r, 0));
    else (byParent.get(0) || []).forEach((r) => line(r, 0));
    put(tree, ...(out.length ? out : [h('p', { class: 'center muted', style: 'padding:16px' }, rows.length ? 'Niets gevonden.' : 'Nog geen locaties. Maak er een aan, bijvoorbeeld "Stelling A" of "Kast 1".')]));
  };
  q.addEventListener('input', debounce(draw, 150));
  draw();
  tree.addEventListener('scroll', () => { locTreeScroll = tree.scrollTop; });
  requestAnimationFrame(() => { tree.scrollTop = locTreeScroll; });
  const head = h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Locaties'),
    rows.length ? h('button', { onclick: () => labelDialog('locations', { all: 1 }, rows.length) }, '🏷️ Alle labels') : null,
    canLoc() ? h('button', { class: 'primary', onclick: () => editLocation() }, '+ Nieuwe locatie') : null);
  return h('div', { class: 'loctree' }, head, h('div', { class: 'card' }, q), tree);
}

route(/^#\/locaties$/, async () => {
  put(main(), h('div', { class: 'cols side' }, await locationTree(null),
    isWide() ? h('div', h('div', { class: 'card muted center', style: 'margin-top:52px;padding:40px 16px' }, 'Kies links een locatie om te zien wat er ligt.')) : null));
});

route(/^#\/locatie\/(\d+)$/, async (id) => {
  const recursive = store.get('locrec', true);
  const l = await GET(`/locations/${id}?recursive=${recursive ? 1 : 0}`);
  const hist = await GET(`/movements?location=${id}&limit=30`);
  const parts = l.path.split(' › ');
  const rec = h('input', { type: 'checkbox', checked: recursive, onchange: (e) => { store.set('locrec', e.target.checked); render(); } });
  const showLoc = recursive && l.children.length;
  // De boom alleen op een breed scherm; op de telefoon ga je terug via "← Locaties"
  const tree = isWide() ? await locationTree(id) : null;
  put(main(), h('div', { class: 'cols side' }, tree, h('div', { class: 'locdetail' },
    h('div', { class: 'crumbs' }, h('a', { href: '#/locaties', class: 'narrow-only' }, '← Locaties'), parts.length > 1 ? [h('span', { class: 'narrow-only' }, ' · '), h('span', { class: 'muted' }, parts.slice(0, -1).join(' › '))] : ''),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, `${TYPE_ICON[l.type] || ''} ${l.name}`),
      h('button', { onclick: () => labelDialog('locations', { ids: l.id }, 1) }, '🏷️ Label'),
      l.children.length ? h('button', { onclick: () => labelDialog('locations', { tree: l.id }) }, '🏷️ Met sublocaties') : null),
    h('div', { class: 'card detailcard' }, qrBox(l.code, 120), h('div', { class: 'small grow' },
      h('div', h('span', { class: 'muted' }, 'Soort: '), h('b', l.type)),
      h('div', h('span', { class: 'muted' }, 'QR-code: '), h('b', { class: 'mono' }, l.code)),
      h('div', h('span', { class: 'muted' }, 'Pad: '), l.path),
      l.notes ? h('div', h('span', { class: 'muted' }, 'Opmerking: '), l.notes) : null)),
    canLoc() && l.name !== ONDERWEG ? h('div', { class: 'row', style: 'margin-bottom:12px' },
      h('button', { onclick: () => editLocation(null, l.id) }, '+ Sublocatie'),
      h('button', { onclick: () => bulkLocations(l) }, '+ Meerdere (Plank 1–n)'),
      h('button', { onclick: () => editLocation(l) }, '✏️ Bewerken'),
      h('button', { class: 'danger', onclick: async () => {
        if (!(await confirmDialog('Locatie verwijderen', `${l.path} verwijderen?`, 'Verwijderen'))) return;
        try { await DEL(`/locations/${l.id}`); allLocations = null; toast('Verwijderd', 'ok'); go('#/locaties'); } catch (e) { toast(e.message, 'err'); }
      } }, 'Verwijderen')) : null,
    l.children.length ? [h('h2', 'Sublocaties'), h('div', { class: 'card tight list' }, l.children.map((c) => h('a', { href: `#/locatie/${c.id}` }, h('div', { class: 'main t' }, `${TYPE_ICON[c.type] || ''} ${c.name}`), h('span', { class: 'muted small mono' }, c.code))))] : null,
    h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Inhoud'), l.children.length ? h('label', { class: 'cb small' }, rec, 'incl. sublocaties') : null),
    l.perFe.length ? h('div', { class: 'row', style: 'gap:4px;margin-bottom:8px' }, l.perFe.map((f) => feBadge(`${f.fe || 'geen FE'}: ${f.quantity}`))) : null,
    l.bulk.length || l.serials.length ? h('div', { class: 'card tight list' },
      l.bulk.map((b) => h('a', { href: `#/artikel/${b.article_id}` }, h('div', { class: 'main' }, h('div', { class: 't' }, b.name), h('div', { class: 's' }, b.article_number, ' ', feBadge(b.fe), showLoc ? ` 📍 ${b.location}` : '')), h('div', { class: 'q' }, `${b.quantity} ${b.unit}`))),
      l.serials.map((s) => h('a', { href: `#/artikel/${s.article_id}` }, h('div', { class: 'main' }, h('div', { class: 't' }, s.name), h('div', { class: 's' }, `${s.article_number} · SN ${s.serial_number} `, feBadge(s.fe), showLoc ? ` 📍 ${s.location}` : '')), h('div', { class: 'q' }, '1'))))
      : h('p', { class: 'muted' }, 'Leeg.'),
    h('h2', 'Historie'),
    hist.length ? h('div', { class: 'card tight list' }, hist.map((m) => movementLine(m))) : h('p', { class: 'muted' }, 'Nog geen mutaties.'),
  )));
});

// ================================================================ QR-overzicht
route(/^#\/qr$/, async () => {
  const tab = store.get('qrtab', 'locaties');
  const grid = h('div', { class: 'qrgrid' });
  const q = h('input', { type: 'search', placeholder: 'Filter…' });
  const tabs = h('div', { class: 'row' });
  let items = [];
  const drawGrid = () => {
    const t = q.value.toLowerCase();
    const shown = items.filter((i) => !t || `${i.code} ${i.title} ${i.sub}`.toLowerCase().includes(t)).slice(0, 300);
    put(grid, shown.map((i) => h('a', { href: i.href, style: 'color:inherit;text-decoration:none' }, qrCard(i.code, i.title, i.sub))),
      !shown.length ? h('p', { class: 'muted' }, 'Niets gevonden.') : null);
  };
  const load = async (which) => {
    store.set('qrtab', which);
    put(tabs, ['locaties', 'artikelen'].map((w) => h('button', { class: w === which ? 'primary' : '', onclick: () => load(w) }, w === 'locaties' ? 'Locaties' : 'Artikelen')),
      h('span', { class: 'spacer' }),
      h('button', { onclick: () => labelDialog(which === 'locaties' ? 'locations' : 'articles', { all: 1 }, items.length) }, '🏷️ Alles als PDF printen'));
    if (which === 'locaties') {
      const { rows } = await GET('/locations');
      items = rows.map((l) => ({ code: l.code, title: l.name, sub: l.path.includes(' › ') ? l.path.slice(0, l.path.lastIndexOf(' › ')) : l.type, href: `#/locatie/${l.id}` }));
    } else {
      const r = await GET('/articles?limit=500');
      items = r.rows.map((a) => ({ code: a.code, title: a.name, sub: `${a.article_number}${a.fes ? ' · ' + a.fes : ''}`, href: `#/artikel/${a.id}` }));
    }
    drawGrid();
  };
  q.addEventListener('input', debounce(drawGrid, 150));
  put(main(), h('h1', 'QR-codes'),
    h('p', { class: 'muted small' }, 'Elke locatie en elk artikel heeft een eigen QR-code. Scan ze met de knop Scannen. Om ze op stickers te printen gebruik je "Alles als PDF printen".'),
    h('div', { class: 'card stack' }, tabs, q), grid);
  load(tab);
});

// ================================================================ force elements
async function editFe(f) {
  const users = await GET('/users/options').catch(() => []);
  formDialog(f ? `Force element ${f.name}` : 'Nieuw force element', [
    { name: 'name', label: 'Naam', value: f?.name, placeholder: 'bijv. FE Alpha' },
    { name: 'manager_id', label: 'Beheerder (ontvangt wat andere force elements sturen en beheert de eigen plekken)', type: 'select', value: f?.manager_id ?? '',
      options: [{ value: '', label: '— geen —' }, ...users.map((u) => ({ value: u.id, label: `${u.display_name || u.username} (${u.username})` }))] },
    { name: 'notes', label: 'Opmerking', type: 'textarea', value: f?.notes },
  ], async (v) => {
    if (f) await PUT(`/force-elements/${f.id}`, v); else await POST('/force-elements', v);
    toast('Opgeslagen', 'ok'); FES = null; render();
  });
  if (f && !f.units && !f.issued) {
    $('#dialog .df').prepend(h('button', { class: 'danger', onclick: async () => {
      closeDialog();
      if (!(await confirmDialog('Verwijderen', `Force element ${f.name} verwijderen?`, 'Verwijderen'))) return;
      try { await DEL(`/force-elements/${f.id}`); FES = null; toast('Verwijderd', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
    } }, 'Verwijderen'));
  }
}

route(/^#\/fe$/, async () => {
  const { rows: fes, none } = await GET('/force-elements');
  FES = fes;
  const chosen = new Set(store.get('fecmp', fes.map((f) => f.id)).filter((id) => fes.some((f) => f.id === id)));
  if (!chosen.size) fes.forEach((f) => chosen.add(f.id));
  const onlyDiff = h('input', { type: 'checkbox', checked: store.get('fediff', false) });
  const q = h('input', { type: 'search', placeholder: 'Zoek artikel…' });
  const out = h('div');
  let data = null;

  const draw = () => {
    if (!data) return;
    const t = q.value.toLowerCase();
    const rows = data.rows.filter((r) => (!onlyDiff.checked || r.diff) && (!t || `${r.article_number} ${r.name}`.toLowerCase().includes(t)));
    // Tegenover de norm als die is ingesteld, anders tegenover het hoogste aantal
    const target = (r, id) => (r.norm?.[id] != null ? r.norm[id] : r.max);
    const missing = (r, id) => target(r, id) - r.q[id];
    put(out,
      h('p', { class: 'small muted' }, `${data.rows.length} artikelen, waarvan ${data.differences} met verschillen. Met een norm vergelijk je met de norm (getal "/ norm"), anders met het force element dat het meeste heeft.`),
      rows.length ? h('div', { class: 'card tight tablewrap' }, h('table',
        h('thead', h('tr', h('th', 'Artikel'), data.fes.map((f) => h('th', { class: 'right' }, f.name)))),
        h('tbody', rows.slice(0, 1000).map((r) => h('tr', { class: 'click', onclick: () => go(`#/artikel/${r.id}`) },
          h('td', h('div', { style: 'font-weight:600' }, r.name), h('div', { class: 'muted small' }, r.article_number)),
          data.fes.map((f) => h('td', { class: 'right nowrap' },
            missing(r, f.id) > 0 ? h('span', { class: 'badge err', title: `${missing(r, f.id)} minder dan ${r.norm?.[f.id] != null ? 'de norm' : 'het meeste'}` }, `${r.q[f.id]}`, h('small', { style: 'margin-left:3px' }, `−${missing(r, f.id)}`))
              : missing(r, f.id) < 0 && r.norm?.[f.id] != null ? h('span', { class: 'badge warn', title: `${-missing(r, f.id)} meer dan de norm` }, `${r.q[f.id]}`, h('small', { style: 'margin-left:3px' }, `+${-missing(r, f.id)}`)) : h('b', r.q[f.id]),
            r.norm?.[f.id] != null ? h('div', { class: 'muted small' }, `/ ${r.norm[f.id]}`) : null)))))))
        : h('p', { class: 'muted' }, onlyDiff.checked ? 'Geen verschillen.' : 'Geen artikelen.'));
  };
  const load = async () => {
    store.set('fecmp', [...chosen]); store.set('fediff', onlyDiff.checked);
    data = chosen.size >= 1 ? await GET(`/force-elements/compare?ids=${[...chosen].join(',')}`) : null;
    if (data) draw(); else put(out, h('p', { class: 'muted' }, 'Kies minstens één force element.'));
  };
  onlyDiff.addEventListener('change', () => { store.set('fediff', onlyDiff.checked); draw(); });
  q.addEventListener('input', debounce(draw, 150));

  put(main(),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Force elements'),
      can('beheerder') ? h('button', { class: 'primary', onclick: () => editFe() }, '+ Nieuw force element') : null),
    h('p', { class: 'muted small' }, 'Een force element is een set materiaal die bij elkaar hoort. Hetzelfde artikel kan in meerdere force elements liggen; de voorraad blijft per force element gescheiden.'),
    fes.length ? h('div', { class: 'card tight list' }, fes.map((f) => h('div', { class: 'item' },
      h('div', { class: 'main' }, h('div', { class: 't' }, f.name), h('div', { class: 's' }, `${f.articles} artikelen · ${f.units} stuks op voorraad${f.issued ? ` · ${f.issued} uitgegeven` : ''}`, f.notes ? ` · ${f.notes}` : ''),
        h('div', { class: 's' }, f.manager ? `Beheerder: ${f.manager}` : 'Geen beheerder', f.incoming ? [' · ', h('span', { class: 'badge warn' }, `${f.incoming} onderweg`)] : null)),
      h('button', { onclick: () => { store.set('artfe', String(f.id)); go('#/artikelen'); } }, 'Artikelen'),
      h('button', { onclick: () => labelDialog('articles', { all: 1, fe: f.id }) }, '🏷️'),
      can('beheerder') ? h('button', { class: 'link', title: 'Bewerken', onclick: () => editFe(f) }, '✏️') : null)),
      none.units ? h('div', { class: 'item' }, h('div', { class: 'main' }, h('div', { class: 't muted' }, 'Zonder force element'), h('div', { class: 's' }, `${none.articles} artikelen · ${none.units} stuks`)),
        h('button', { onclick: () => { store.set('artfe', '0'); go('#/artikelen'); } }, 'Artikelen')) : null)
      : h('p', { class: 'muted' }, 'Nog geen force elements. Ze ontstaan vanzelf bij de Excel-import (kolom Force element), of maak ze hier aan.'),
    fes.length > 1 ? [
      h('h2', 'Vergelijken'),
      h('div', { class: 'card stack' },
        h('div', { class: 'row', style: 'gap:4px 14px' }, fes.map((f) => h('label', { class: 'cb' },
          h('input', { type: 'checkbox', checked: chosen.has(f.id), onchange: (e) => { e.target.checked ? chosen.add(f.id) : chosen.delete(f.id); load(); } }), f.name))),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, q), h('label', { class: 'cb' }, onlyDiff, 'Alleen verschillen'))),
      out] : null);
  if (fes.length > 1) load();
});

// ================================================================ historie
// ================================================================ ontvangers
function editRecipient(r, kinds) {
  formDialog(r ? `Ontvanger ${r.name}` : 'Nieuwe ontvanger', [
    { name: 'name', label: 'Naam (persoon, ploeg of eenheid)', value: r?.name || '' },
    { name: 'kind', label: 'Soort', type: 'select', value: r?.kind || 'persoon', options: kinds.map((k) => ({ value: k, label: `${KIND_ICON[k]} ${k}` })) },
    { name: 'notes', label: 'Opmerking (optioneel)', value: r?.notes || '' },
    ...(r ? [{ name: 'active', label: 'Actief (staat in de keuzelijst bij Uitgeven)', type: 'checkbox', value: !!r.active }] : []),
  ], async (v) => {
    if (r) await PUT(`/recipients/${r.id}`, v); else await POST('/recipients', v);
    await loadRecipients(true); toast('Opgeslagen', 'ok'); render();
  });
}

route(/^#\/ontvangers$/, async () => {
  const { rows, unknown, kinds } = await GET('/recipients');
  RECIPIENTS = rows;
  const q = h('input', { type: 'search', placeholder: 'Zoek ontvanger…' });
  const list = h('div', { class: 'card tight list' });
  const draw = () => {
    const w = q.value.toLowerCase();
    const hits = rows.filter((r) => !w || r.name.toLowerCase().includes(w) || r.code.toLowerCase() === w);
    put(list, hits.length ? hits.map((r) => h('div', { class: 'item' },
      h('a', { class: 'main', href: `#/ontvanger/${r.id}`, style: 'color:inherit;text-decoration:none' },
        h('div', { class: 't' }, `${KIND_ICON[r.kind] || ''} ${r.name}`, r.active ? '' : ' (inactief)'),
        h('div', { class: 's' }, `${r.code} · ${r.serials_out} serienummer${r.serials_out === 1 ? '' : 's'} in bezit · ${r.issues} uitgifte${r.issues === 1 ? '' : 's'}`)),
      h('button', { title: 'Label printen', onclick: () => labelDialog('recipients', { ids: r.id }, 1) }, '🏷️'),
      can('beheerder') ? h('button', { title: 'Bewerken', onclick: () => editRecipient(r, kinds) }, '✏️') : null))
      : h('p', { class: 'center muted', style: 'padding:16px' }, rows.length ? 'Niets gevonden.' : 'Nog geen ontvangers. Voeg personen of ploegen toe, dan kun je ze bij Uitgeven kiezen of hun QR-code scannen.'));
  };
  q.addEventListener('input', debounce(draw, 100));
  put(main(),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Ontvangers'),
      can('beheerder') ? h('button', { class: 'primary', onclick: () => editRecipient(null, kinds) }, '+ Ontvanger') : null),
    h('p', { class: 'muted small' }, 'Personen, ploegen of eenheden waaraan je materiaal uitgeeft. Elke ontvanger heeft een eigen QR-code: scan die bij Uitgeven, of scan hem eerst en daarna de artikelen.'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, q), rows.some((r) => r.active) ? h('button', { onclick: () => labelDialog('recipients', { all: 1 }, rows.filter((r) => r.active).length) }, '🏷️ Labels') : null),
    list,
    unknown.length && can('beheerder') ? h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Namen uit eerdere uitgiftes'),
      h('p', { class: 'small muted' }, 'Deze namen zijn eerder ingetypt bij Uitgeven. Voeg ze toe als ontvanger om ze voortaan te kunnen kiezen of scannen.'),
      h('div', { class: 'list', style: 'margin:0 -14px -14px' }, unknown.map((u) => h('div', { class: 'item' },
        h('div', { class: 'main' }, h('div', { class: 't' }, u.name), h('div', { class: 's' }, `${u.issues} uitgifte${u.issues === 1 ? '' : 's'}`)),
        h('button', { onclick: async () => { await POST('/recipients', { name: u.name, kind: /ploeg|team|groep/i.test(u.name) ? 'ploeg' : 'persoon' }); toast(`${u.name} toegevoegd`, 'ok'); render(); } }, 'Toevoegen'))))) : null);
  draw();
});

route(/^#\/ontvanger\/(\d+)$/, async (id) => {
  const [r, { kinds }] = await Promise.all([GET(`/recipients/${id}`), GET('/recipients')]);
  const moves = await GET(`/movements?limit=100&issued=${encodeURIComponent(r.name)}`);
  put(main(),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, r.name),
      h('button', { onclick: () => labelDialog('recipients', { ids: r.id }, 1) }, '🏷️ Label'),
      can('beheerder') ? h('button', { onclick: () => editRecipient(r, kinds) }, '✏️ Bewerken') : null),
    h('div', { class: 'card detailcard' }, qrBox(r.code, 120), h('div', { class: 'small grow' },
      h('p', { class: 'muted', style: 'margin-top:0' }, `${KIND_ICON[r.kind] || ''} ${r.kind} · `, h('span', { class: 'mono' }, r.code), r.active ? '' : ' · inactief', r.notes ? ` · ${r.notes}` : ''),
      h('p', 'Scan deze code bij Uitgeven om dit als ontvanger in te vullen. Scan je hem op het scanscherm, dan worden de volgende artikelen aan deze ontvanger uitgegeven.'),
      can('gebruiker') ? h('button', { class: 'primary', onclick: () => { scanPage.pending = r.code; go('#/scan'); } }, '⬆️ Uitgeven aan ' + r.name) : null)),
    recipientCard(r, { header: false }),
    can('gebruiker') && r.kind !== 'force element' && (r.totals || []).length ? h('div', { class: 'row', style: 'margin:-4px 0 12px;gap:6px' },
      (r.totals || []).map((x) => h('button', { onclick: async () => {
        const art = await GET(`/articles/${x.article_id}`);
        scanPage.pending = art.code; scanPage.pendingAction = 'retour'; scanPage.retourFrom = r.name; go('#/scan');
      } }, `↩️ Retour: ${x.name} (${x.quantity})`))) : null,
    h('h2', 'Historie'),
    h('div', { class: 'card tight list' }, moves.length ? moves.map((m) => movementLine(m)) : h('p', { class: 'center muted', style: 'padding:16px' }, 'Nog geen uitgiftes.')));
});

// ================================================================ tellingen (telronde)
const COUNT_STATUS = { open: ['open', 'ok'], afgesloten: ['afgesloten', 'warn'], verwerkt: ['verwerkt', ''] };
const ROW_BADGE = { bezig: '', klopt: 'ok', meer: 'warn', minder: 'err', 'niet geteld': '', gevonden: 'ok', 'niet gevonden': 'err', 'op andere plek': 'warn', 'extra gevonden': 'warn' };

route(/^#\/tellingen$/, async () => {
  const [{ rows }] = await Promise.all([GET('/stocktakes'), loadFes(true), loadLocations(true)]);
  const start = () => {
    const locs = allLocations.filter((l) => !isOnderwegPath(l.path));
    formDialog('Nieuwe telling', [
      { name: 'name', label: 'Naam', value: `Telling ${new Date().toLocaleDateString('nl-NL')}`, required: true },
      { name: 'locationId', label: 'Wat tel je?', type: 'select', value: '', options: [{ value: '', label: 'Hele magazijn' }, ...locs.map((l) => ({ value: l.id, label: `${l.path} (met alles eronder)` }))] },
      state.user.fes
        ? { name: 'feId', label: 'Force element', type: 'select', value: state.user.fes[0], options: (FES || []).filter((f) => canFe(f.id)).map((f) => ({ value: f.id, label: f.name })) }
        : { name: 'feId', label: 'Force element', type: 'select', value: '', options: [{ value: '', label: 'Alle force elements' }, ...(FES || []).map((f) => ({ value: f.id, label: f.name }))] },
    ], async (v) => { const r = await POST('/stocktakes', v); go(`#/telling/${r.id}`); }, 'Starten');
  };
  put(main(),
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Tellingen'), can('gebruiker') ? h('button', { class: 'primary', onclick: start }, '+ Nieuwe telling') : null),
    h('p', { class: 'small muted' }, 'Bij een telling scan je per plek wat er ligt. Je ziet meteen wat klopt en wat afwijkt, en je downloadt de lijst als Excel. De voorraad verandert pas als de magazijnbeheerder de telling verwerkt.'),
    rows.length ? h('div', { class: 'card tight list' }, rows.map((t) => h('a', { href: `#/telling/${t.id}` },
      h('div', { class: 'main' }, h('div', { class: 't' }, t.name), h('div', { class: 's' }, `${t.scope} · ${t.created_by_name || '?'} · ${fmtDate(t.created_at)}`)),
      h('div', { class: 'q' }, h('span', { class: `badge ${COUNT_STATUS[t.status][1]}` }, COUNT_STATUS[t.status][0]))))) : h('p', { class: 'muted' }, 'Nog geen tellingen.'));
});

route(/^#\/telling\/(\d+)$/, async (id) => {
  await Promise.all([loadLocations(true), loadFes(true)]);
  let rep = await GET(`/stocktakes/${id}`);
  const scope = new Set(rep.locations.map((l) => l.id));
  let cur = null; // plek die nu geteld wordt
  let view = 'diff';
  const codeInput = h('input', { placeholder: 'Scan plek, artikel of serienummer…', autocomplete: 'off', autocapitalize: 'characters', enterkeyhint: 'go' });
  const camBtn = h('button', { type: 'button' }, '📷 Camera');
  const photoInput = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const photoBtn = h('button', { type: 'button', onclick: () => photoInput.click() }, '🖼️ Foto');
  const secure = window.isSecureContext && !DEMO;
  const head = h('div'); const scanCard = h('div'); const here = h('div'); const stats = h('div'); const report = h('div');
  const isOpen = () => rep.stocktake.status === 'open';
  const mayCount = () => isOpen() && can('gebruiker');

  const reload = async () => { rep = await GET(`/stocktakes/${id}`); drawAll(); };
  const send = async (body) => POST(`/stocktakes/${id}/count`, { locationId: cur?.id, ...body });

  const setLoc = async (l) => {
    if (!scope.has(l.id)) { feedback(false); toast(`${l.path} hoort niet bij deze telling`, 'err'); return; }
    cur = l;
    try { await send({}); feedback(true); } catch (e) { feedback(false); toast(e.message, 'err'); }
    await reload();
  };
  const countArticle = async (a, feId) => {
    if (!cur) { feedback(false); toast('Scan eerst de plek die je telt', 'err'); return; }
    if (a.serial_tracked) { feedback(false); toast(`${a.name} heeft serienummers: scan het serienummer-label`, 'err'); return; }
    try {
      const r = await send({ articleId: a.id, feId });
      if (r.needFe) {
        dialog(`${a.name}: welk force element?`, h('div', { class: 'stack' },
          h('p', { class: 'small muted', style: 'margin:0' }, 'Dit artikel ligt hier in meer dan één force element.'),
          r.needFe.map((f) => h('button', { onclick: () => { closeDialog(); countArticle(a, f.id); } }, f.name))),
        [h('button', { onclick: closeDialog }, 'Annuleren')]);
        return;
      }
      feedback(true); toast(`${a.name}${r.feName ? ` (${r.feName})` : ''}: ${r.quantity}`, 'ok');
    } catch (e) { feedback(false); toast(e.message, 'err'); }
    await reload();
  };
  const countSerial = async (serialId) => {
    if (!cur) { feedback(false); toast('Scan eerst de plek die je telt', 'err'); return; }
    try {
      const r = await send({ serialItemId: serialId });
      feedback(true); toast(r.already ? `SN ${r.serial} was al geteld` : `SN ${r.serial} gevonden${r.expectedHere ? '' : ' (hoort elders)'}`, r.already || !r.expectedHere ? 'warn' : 'ok');
    } catch (e) { feedback(false); toast(e.message, 'err'); }
    await reload();
  };
  countPage.onScan = async (code) => {
    if (!mayCount()) { toast('Deze telling is niet open', 'err'); return; }
    let r;
    try { r = await GET(`/scan/${encodeURIComponent(code)}`); } catch (e) { feedback(false); toast(e.message, 'err'); return; }
    if (r.type === 'location') return setLoc(allLocations.find((l) => l.id === r.location.id) || { id: r.location.id, path: r.location.path });
    if (r.type === 'article') return countArticle(r.article);
    if (r.type === 'serial') return countSerial(r.serialId);
    if (r.type === 'serial_multiple') {
      dialog('Welk serienummer?', h('div', { class: 'stack' }, r.serials.map((x) => h('button', { onclick: () => { closeDialog(); countSerial(x.id); } }, `${x.article_number} ${x.name} · SN ${x.serial_number}`))),
        [h('button', { onclick: closeDialog }, 'Annuleren')]);
      return;
    }
    feedback(false); toast('Bij een telling scan je een plek, artikel of serienummer', 'err');
  };
  codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const v = codeInput.value.trim(); codeInput.value = ''; if (v) countPage.onScan(v); }
  });
  const setCam = async (on) => {
    try {
      if (on) { await scanner.start('reader', (c) => countPage.onScan?.(c)); store.set('cam', true); } else { await scanner.stop(); store.set('cam', false); }
    } catch (e) { toast('Camera kon niet starten: ' + (e?.message || e), 'err'); store.set('cam', false); }
    camBtn.textContent = scanner.running ? '⏹ Camera uit' : '📷 Camera';
  };
  camBtn.addEventListener('click', () => setCam(!scanner.running));
  photoInput.addEventListener('change', async () => {
    const f = photoInput.files[0]; photoInput.value = '';
    if (!f) return;
    try { countPage.onScan(await scanner.scanFile(f)); } catch { feedback(false); toast('Geen QR-code gevonden op de foto', 'err'); }
  });

  const st = () => rep.stocktake;
  const action = (label, fn, cls = '') => h('button', { class: cls, onclick: async () => { try { await fn(); } catch (e) { toast(e.message, 'err'); } } }, label);
  function drawHead() {
    const t = st(); const s = rep.summary;
    put(head,
      h('p', h('a', { href: '#/tellingen' }, '← Tellingen')),
      h('div', { class: 'row' }, h('h1', { class: 'grow', style: 'margin:0' }, t.name), h('span', { class: `badge ${COUNT_STATUS[t.status][1]}` }, COUNT_STATUS[t.status][0])),
      h('p', { class: 'small muted' }, `${t.scope} · gestart door ${t.created_by_name || '?'} op ${fmtDate(t.created_at)}`));
    // Cijfers en knoppen onder het scannen, zodat de camera op de telefoon bovenaan staat
    put(stats, h('h2', 'Stand van de telling'),
      h('div', { class: 'grid' },
        h('div', { class: 'tile' }, h('div', { class: 'n' }, `${s.visited}/${s.locations}`), h('div', { class: 'l' }, 'plekken klaar', s.busy ? ` (${s.busy} bezig)` : '')),
        h('div', { class: 'tile' }, h('div', { class: 'n' }, s.ok), h('div', { class: 'l' }, 'regels kloppen')),
        h('div', { class: 'tile' }, h('div', { class: 'n', style: s.more + s.less ? 'color:var(--err)' : '' }, s.more + s.less), h('div', { class: 'l' }, `met verschil (${s.more} meer, ${s.less} minder)`)),
        s.serialsFound + s.serialsMissing + s.serialsOther ? h('div', { class: 'tile' }, h('div', { class: 'n' }, s.serialsFound), h('div', { class: 'l' }, `serienummers gevonden${s.serialsMissing ? `, ${s.serialsMissing} niet` : ''}`)) : null),
      h('div', { class: 'row', style: 'margin:12px 0' },
        h('button', { class: 'primary', onclick: () => openFile(`/api/stocktakes/${id}/export`, `${t.name.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'telling'}.xlsx`) }, '⬇ Excel-lijst'),
        t.status === 'open' && can('gebruiker') ? action('Afsluiten', async () => { await POST(`/stocktakes/${id}/close`); toast('Telling afgesloten', 'ok'); await reload(); }) : null,
        t.status === 'afgesloten' && can('gebruiker') ? action('Weer openen', async () => { await POST(`/stocktakes/${id}/reopen`); await reload(); }) : null,
        t.status !== 'verwerkt' && isBoss() ? action('Verschillen verwerken', async () => {
          const n = s.more + s.less;
          if (!(await confirmDialog('Verschillen verwerken', `${n} ${n === 1 ? 'regel wordt' : 'regels worden'} aangepast naar het getelde aantal. Serienummers die op een andere plek gevonden zijn, worden daarheen verplaatst. Alleen plekken die "klaar" zijn tellen mee${s.busy ? ` (${s.busy} ${s.busy === 1 ? 'plek is' : 'plekken zijn'} nog bezig en blijven zoals ze zijn)` : ''}. Niet gevonden serienummers blijven staan: die controleer je zelf.`, 'Verwerken'))) return;
          const r = await POST(`/stocktakes/${id}/apply`);
          toast(`Verwerkt: ${r.corrected} aantallen aangepast${r.moved ? `, ${r.moved} serienummers verplaatst` : ''}`, 'ok'); await reload();
        }) : null,
        t.status !== 'verwerkt' && (isBoss() || t.created_by === state.user.id) ? action('Verwijderen', async () => {
          if (!(await confirmDialog('Telling verwijderen', `${t.name} met alle scans verwijderen?`, 'Verwijderen'))) return;
          await DEL(`/stocktakes/${id}`); go('#/tellingen');
        }, 'danger') : null));
  }

  // Het scan-deel (met de camera) wordt één keer gemaakt; alleen het plek-deel wordt opnieuw getekend,
  // zodat de camera blijft lopen tijdens het tellen.
  const reader = h('div', { id: 'reader' });
  const locBox = h('div', { style: 'margin-top:10px' });
  const scanStatic = h('div', { class: 'card' },
    h('div', { class: 'scanbox' }, codeInput, h('button', { class: 'primary', onclick: () => { const v = codeInput.value.trim(); codeInput.value = ''; if (v) countPage.onScan(v); } }, 'Zoek')),
    h('div', { class: 'row', style: 'margin-top:8px' }, secure ? camBtn : null, photoBtn, photoInput),
    reader,
    !secure && !DEMO ? h('div', { class: 'notice small', style: 'margin-top:8px' }, 'De live camera werkt alleen via https://. Gebruik "Foto", een losse scanner, of open de app via het https-adres.') : null,
    DEMO ? h('div', { class: 'notice small', style: 'margin-top:8px' }, 'In de demo werkt de live camera niet. Typ een code, bijvoorbeeld L00002 (plek), A00001 (artikel) of een serienummer, of gebruik Foto.') : null,
    secure ? h('p', { class: 'hint small', style: 'margin:6px 0 0' }, 'Camera: houd elk label even in beeld tot je de piep hoort. Hetzelfde label nog eens tellen? Haal de camera even weg en richt opnieuw.') : null,
    locBox);
  function drawScan() {
    if (!mayCount()) { put(scanCard); return; }
    if (!scanCard.contains(scanStatic)) put(scanCard, scanStatic);
    put(locBox, cur ? [h('div', { class: 'row' }, h('b', { class: 'grow' }, `📍 ${cur.path}`),
        rep.locations.find((l) => l.id === cur.id)?.done ? h('span', { class: 'badge ok' }, 'klaar') : null),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'primary', onclick: () => placeDone() }, '✓ Plek klaar'),
        h('button', { onclick: () => { cur = null; drawAll(); } }, 'Andere plek'))]
      : [h('p', { class: 'hint', style: 'margin:0 0 6px' }, 'Stap 1: scan de plek die je gaat tellen, of kies hem hier. Stap 2: scan elk product; elke scan telt 1 op. Stap 3: tik op "Plek klaar". Pas dan telt wat je niet gescand hebt als 0.'),
        locationSelect((l) => setLoc(l), { only: scope })]);
  }

  async function placeDone() {
    try {
      await send({ done: true });
      const here = cur;
      rep = await GET(`/stocktakes/${id}`);
      const rows = rep.rows.filter((r) => r.location_id === here.id);
      const off = rows.filter((r) => r.status === 'meer' || r.status === 'minder').length + rep.serials.filter((x) => x.expected_location === here.path && x.status === 'niet gevonden').length;
      feedback(true); toast(off ? `${here.path} klaar: ${off} ${off === 1 ? 'verschil' : 'verschillen'}` : `${here.path} klaar: alles klopt`, off ? 'warn' : 'ok');
      cur = null; drawAll();
    } catch (e) { toast(e.message, 'err'); }
  }

  function qtyEditor(r) {
    const inp = h('input', { type: 'number', min: 0, value: r.counted ?? 0, inputmode: 'numeric', style: 'width:72px' });
    const save = async (v) => {
      try { await send({ articleId: r.article_id, feId: r.fe_id, set: Math.max(0, v) }); await reload(); } catch (e) { toast(e.message, 'err'); }
    };
    inp.addEventListener('change', () => save(+inp.value || 0));
    return h('div', { class: 'row', style: 'gap:4px;flex-wrap:nowrap' },
      h('button', { onclick: () => save((r.counted || 0) - 1) }, '−'), inp, h('button', { onclick: () => save((r.counted || 0) + 1) }, '+'));
  }

  function drawHere() {
    if (!cur || !mayCount()) { put(here); return; }
    const rows = rep.rows.filter((r) => r.location_id === cur.id);
    const sers = rep.serials.filter((x) => x.expected_location === cur.path || x.found_location === cur.path);
    put(here, h('h2', `Op deze plek`),
      rows.length || sers.length ? h('div', { class: 'card tight list' },
        rows.map((r) => h('div', { class: 'item' },
          h('div', { class: 'main' }, h('div', { class: 't' }, r.name), h('div', { class: 's' }, `${r.article_number} `, r.fe ? feBadge(r.fe) : null, ` · verwacht ${r.expected}`)),
          r.status === 'bezig' ? null : h('span', { class: `badge ${ROW_BADGE[r.status]}` }, r.diff ? `${r.diff > 0 ? '+' : '−'}${Math.abs(r.diff)}` : '✓'), qtyEditor(r))),
        sers.map((x) => h('div', { class: 'item' },
          h('div', { class: 'main' }, h('div', { class: 't' }, x.name), h('div', { class: 's' }, `${x.article_number} · SN ${x.serial_number} `, x.fe ? feBadge(x.fe) : null)),
          h('span', { class: `badge ${ROW_BADGE[x.status]}` }, x.status),
          x.found_location === cur.path ? h('button', { title: 'Scan ongedaan maken', onclick: async () => { await send({ serialItemId: x.serial_item_id, remove: true }); await reload(); } }, '✕') : null)))
        : h('p', { class: 'muted' }, 'Hier hoort niets te liggen. Scan wat je vindt, of ga door naar de volgende plek.'));
  }

  function drawReport() {
    const tabs = [['diff', 'Verschillen'], ['all', 'Alle regels'], ['locs', 'Plekken']];
    const tabBar = h('div', { class: 'row', style: 'gap:6px;margin:16px 0 8px' }, tabs.map(([k, l]) => h('button', { class: view === k ? 'primary' : '', onclick: () => { view = k; drawReport(); } }, l)));
    const rowEl = (r) => h('div', { class: 'item' },
      h('div', { class: 'main' }, h('div', { class: 't' }, `${r.name}`), h('div', { class: 's' }, `${r.article_number} · ${r.location} `, r.fe ? feBadge(r.fe) : null)),
      h('div', { class: 'right small' }, r.counted == null ? h('span', { class: 'badge' }, 'niet geteld') : [h('div', `${r.counted} / ${r.expected}`),
        h('span', { class: `badge ${ROW_BADGE[r.status]}` }, r.status === 'bezig' ? 'bezig' : r.diff ? `${r.diff > 0 ? '+' : '−'}${Math.abs(r.diff)}` : 'klopt')]));
    const serEl = (x) => h('div', { class: 'item' },
      h('div', { class: 'main' }, h('div', { class: 't' }, `${x.name} · SN ${x.serial_number}`), h('div', { class: 's' }, x.status === 'op andere plek' || x.status === 'extra gevonden' ? `verwacht: ${x.expected_location} · gevonden: ${x.found_location}` : x.expected_location, ' ', x.fe ? feBadge(x.fe) : null)),
      h('span', { class: `badge ${ROW_BADGE[x.status]}` }, x.status));
    let body;
    if (view === 'locs') {
      body = h('div', { class: 'card tight list' }, rep.locations.map((l) => h('div', { class: 'item', role: mayCount() ? 'button' : null, style: mayCount() ? 'cursor:pointer' : null, onclick: mayCount() ? () => setLoc(allLocations.find((x) => x.id === l.id) || l) : null },
        h('div', { class: 'main' }, h('div', { class: 't' }, l.path), h('div', { class: 's' }, l.visited ? `${l.done ? 'klaar' : 'bezig'} · ${l.by || '?'} · ${fmtDate(l.at)}` : 'nog niet geteld')),
        h('span', { class: `badge ${l.done ? 'ok' : l.visited ? 'warn' : ''}` }, l.done ? '✓ klaar' : l.visited ? 'bezig' : '—'))));
    } else {
      const rows = view === 'diff' ? rep.rows.filter((r) => r.status === 'meer' || r.status === 'minder') : rep.rows;
      const sers = view === 'diff' ? rep.serials.filter((x) => !['gevonden', 'niet geteld', 'bezig'].includes(x.status)) : rep.serials;
      body = rows.length || sers.length ? h('div', { class: 'card tight list' }, rows.map(rowEl), sers.map(serEl))
        : h('p', { class: 'muted' }, view === 'diff' ? (rep.summary.visited ? 'Geen verschillen op de getelde plekken.' : 'Nog niets geteld.') : 'Geen regels.');
    }
    put(report, tabBar, body);
  }

  function drawAll() { drawHead(); drawScan(); drawHere(); drawReport(); }
  put(main(), head, h('div', { class: 'cols' }, h('div', scanCard, here), h('div', stats, report)));
  drawAll();
  if (mayCount() && !('ontouchstart' in window)) codeInput.focus();
  if (mayCount() && secure && store.get('cam', false) && 'ontouchstart' in window) setCam(true);
});

route(/^#\/historie$/, async () => {
  const type = h('select', h('option', { value: '' }, 'Alle soorten'), Object.entries(MOVE_LABEL).map(([k, v]) => h('option', { value: k }, v)));
  const fes = await loadFes(true);
  const feSel = h('select', h('option', { value: '' }, 'Alle force elements'), fes.map((f) => h('option', { value: f.id }, f.name)));
  feSel.addEventListener('change', () => load(false));
  const list = h('div', { class: 'card tight list' });
  let offset = 0;
  const more = h('button', { onclick: () => load(true) }, 'Meer laden');
  const load = async (append) => {
    if (!append) { offset = 0; put(list, ); }
    const rows = await GET(`/movements?limit=100&offset=${offset}&type=${type.value}&fe=${feSel.value}`);
    offset += rows.length;
    rows.forEach((m) => list.append(movementLine(m)));
    more.hidden = rows.length < 100;
    if (!offset) put(list, h('p', { class: 'center muted', style: 'padding:16px' }, 'Geen mutaties.'));
  };
  type.addEventListener('change', () => load(false));
  put(main(), h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Historie'), h('div', { style: 'min-width:160px' }, type), fes.length ? h('div', { style: 'min-width:160px' }, feSel) : null), list, h('div', { class: 'pager' }, more));
  load(false);
});

// ================================================================ import / export
route(/^#\/import$/, async () => {
  const file = h('input', { type: 'file', accept: '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const out = h('div');
  let buf = null;
  const showResult = (r) => {
    const s = r.stats;
    put(out, h('div', { class: `card ${r.dryRun ? '' : ''}` },
      h('h2', { style: 'margin-top:0' }, r.dryRun ? 'Voorbeeld (nog niets opgeslagen)' : '✅ Import voltooid'),
      h('p', { class: 'small muted' }, `Tabblad "${r.sheet}", herkende kolommen: ${r.columns.join(', ')}`),
      s.existingAdded ? h('div', { class: 'notice' }, `Let op: ${s.existingAdded} artikel${s.existingAdded === 1 ? '' : 'en'} bestond${s.existingAdded === 1 ? '' : 'en'} al. De aantallen uit het bestand worden opgeteld bij de huidige voorraad. Importeer hetzelfde bestand dus niet twee keer.`) : null,
      h('table', h('tbody',
        h('tr', h('td', 'Rijen gelezen'), h('td', { class: 'right' }, s.rows)),
        h('tr', h('td', 'Nieuwe artikelen'), h('td', { class: 'right' }, s.articlesCreated)),
        h('tr', h('td', 'Bestaande artikelen bijgewerkt'), h('td', { class: 'right' }, s.articlesUpdated)),
        h('tr', h('td', 'Stuks met serienummer'), h('td', { class: 'right' }, s.serialsCreated)),
        h('tr', h('td', 'Bulkaantal toegevoegd'), h('td', { class: 'right' }, s.quantityAdded)),
        h('tr', h('td', 'Nieuwe locaties'), h('td', { class: 'right' }, s.locationsCreated)),
        h('tr', h('td', 'Nieuwe force elements'), h('td', { class: 'right' }, s.feCreated || 0)),
        h('tr', h('td', 'Rijen overgeslagen'), h('td', { class: 'right' }, s.skipped)))),
      s.perFe?.length ? [h('h3', 'Per force element (stuks)'), h('div', { class: 'row', style: 'gap:4px' }, s.perFe.map((f) => feBadge(`${f.name}: ${f.units}`)))] : null,
      r.warnings.length ? [h('h3', `Meldingen (${r.warnings.length})`), h('div', { class: 'small', style: 'max-height:260px;overflow:auto' }, r.warnings.map((w) => h('div', { class: 'notice small' }, `Rij ${w.row}: ${w.message}`)))] : null,
      r.dryRun && can('beheerder') ? h('button', { class: 'primary big', style: 'width:100%;margin-top:12px', onclick: async (e) => {
        e.target.disabled = true;
        try { showResult(await api('POST', '/import?commit=1', buf)); allLocations = null; toast('Import opgeslagen', 'ok'); } catch (x) { toast(x.message, 'err'); e.target.disabled = false; }
      } }, 'Importeren') : null,
      !r.dryRun ? h('div', { class: 'row', style: 'margin-top:12px' }, h('a', { class: 'btn', href: '#/artikelen' }, 'Naar artikelen'), h('button', { onclick: () => labelDialog('articles', { all: 1 }) }, '🏷️ Alle artikellabels'),
        s.serialsCreated ? h('button', { onclick: () => labelDialog('serials', { all: 1 }) }, '🏷️ Alle serie-labels') : null) : null));
  };
  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    buf = await f.arrayBuffer();
    put(out, h('p', { class: 'muted' }, 'Bestand controleren…'));
    try { showResult(await api('POST', '/import', buf)); } catch (e) { put(out, h('div', { class: 'notice err' }, e.message)); }
  });
  put(main(), 
    h('h1', 'Excel import / export'),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, '⬇️ Exporteren'),
      h('p', { class: 'small muted' }, 'Excel met tabbladen Artikelen, Voorraad per locatie, Per force element, Serienummers, Locaties en Historie.'),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => openFile('/api/export', `voorraad-${new Date().toISOString().slice(0, 10)}.xlsx`) }, 'Download voorraad (.xlsx)'),
        h('button', { onclick: () => openFile('/api/export?history=0', `voorraad-${new Date().toISOString().slice(0, 10)}.xlsx`) }, 'Zonder historie'),
        can('admin') && !DEMO ? h('a', { class: 'btn', href: '/api/backup' }, 'Database-back-up') : null)),
    can('beheerder') ? h('div', { class: 'card stack' },
      h('h2', { style: 'margin-top:0' }, '⬆️ Importeren'),
      h('p', { class: 'small' }, 'Kolommen die herkend worden: ', h('b', 'Artikelnummer'), ' (verplicht), Benaming, Force element, Serienummer, Aantal, Locatie, Minimum. ',
        'Dubbele artikelnummers worden één artikel; de voorraad blijft per force element en locatie gescheiden. Rijen met een serienummer worden per stuk gevolgd. Zonder kolom Aantal telt elke rij als 1. ',
        'Zonder locatie komt alles in "Nog in te delen"; daarna verplaats je het met scannen.'),
      h('p', h('button', { class: 'link', onclick: () => openFile('/api/import/template', 'import-voorbeeld.xlsx') }, 'Voorbeeldbestand downloaden')),
      file, h('p', { class: 'hint' }, 'Je krijgt eerst een voorbeeld te zien; pas na "Importeren" wordt er iets opgeslagen.'),
      out) : null);
});

// ================================================================ gebruikers
route(/^#\/gebruikers$/, async () => {
  const [users, fes] = await Promise.all([GET('/users'), loadFes(true)]);
  const roleOpts = Object.entries(ROLE_LABEL).map(([value, label]) => ({ value, label }));
  const feField = (u) => fes.length ? [{ name: 'feIds', label: 'Mag alleen bijwerken en tellen in (niets aangevinkt = alle force elements)', type: 'checks', value: u?.fes || [], options: fes.map((f) => ({ value: f.id, label: f.name })) }] : [];
  const feText = (u) => (u.role === 'admin' || !u.fes?.length ? '' : ` · alleen ${u.fes.map(feNameOf).join(', ')}`);
  const mgrField = (u) => fes.length ? [{ name: 'manages', label: 'Beheerder van (ontvangt zendingen, beheert eigen plekken, mag direct tellen). Elk force element heeft één beheerder.', type: 'checks', value: u?.manages || [], options: fes.map((f) => ({ value: f.id, label: f.name + (f.manager_id && f.manager_id !== u?.id ? ` (nu: ${f.manager})` : '') })) }] : [];
  put(main(), 
    h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Gebruikers'),
      h('button', { class: 'primary', onclick: () => formDialog('Nieuwe gebruiker', [
        { name: 'username', label: 'Gebruikersnaam', autocomplete: 'off' },
        { name: 'displayName', label: 'Naam (optioneel)' },
        { name: 'role', label: 'Rol', type: 'select', value: 'gebruiker', options: roleOpts },
        { name: 'password', label: 'Wachtwoord (minstens 8 tekens)', type: 'password', autocomplete: 'new-password' },
        ...feField(null), ...mgrField(null),
      ], async (v) => { await POST('/users', v); toast('Gebruiker aangemaakt', 'ok'); render(); }) }, '+ Gebruiker')),
    h('div', { class: 'card tight list' }, users.map((u) => h('div', { class: 'item' },
      h('div', { class: 'main' }, h('div', { class: 't' }, u.display_name || u.username, u.active ? '' : ' (uitgeschakeld)'), h('div', { class: 's' }, `${u.username} · ${ROLE_LABEL[u.role]}${feText(u)}`,
        u.manages?.length ? [' · ', h('span', { class: 'badge ok' }, `Beheerder van ${u.manages.map(feNameOf).join(', ')}`)] : null)),
      h('button', { onclick: () => formDialog(`Gebruiker ${u.username}`, [
        { name: 'displayName', label: 'Naam', value: u.display_name },
        { name: 'role', label: 'Rol', type: 'select', value: u.role, options: roleOpts },
        { name: 'active', label: 'Actief (mag inloggen)', type: 'checkbox', value: u.active },
        { name: 'password', label: 'Nieuw wachtwoord (leeg = niet wijzigen)', type: 'password', autocomplete: 'new-password' },
        ...feField(u), ...mgrField(u),
      ], async (v) => { await PUT(`/users/${u.id}`, v); toast('Opgeslagen', 'ok'); render(); }) }, 'Bewerken')))),
    h('div', { class: 'card small' }, h('b', 'Rollen'), h('ul', Object.values(ROLE_LABEL).map((r) => h('li', r)))));
});

route(/^#\/account$/, async () => {
  put(main(), h('h1', 'Account'),
    h('div', { class: 'card' }, h('p', `Ingelogd als `, h('b', state.user.username), ` (${ROLE_LABEL[state.user.role]})`),
      h('div', { class: 'row' },
        h('button', { onclick: () => formDialog('Wachtwoord wijzigen', [
          { name: 'current', label: 'Huidig wachtwoord', type: 'password', autocomplete: 'current-password' },
          { name: 'password', label: 'Nieuw wachtwoord (minstens 8 tekens)', type: 'password', autocomplete: 'new-password' },
        ], async (v) => { await POST('/me/password', v); toast('Wachtwoord gewijzigd', 'ok'); }) }, 'Wachtwoord wijzigen'),
        h('button', { class: 'danger', onclick: async () => { await POST('/logout'); state.user = null; go('#/login'); } }, 'Uitloggen'))));
});
