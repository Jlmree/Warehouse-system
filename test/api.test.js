'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ExcelJS = require('exceljs');
const { open } = require('../src/db');
const { createApp } = require('../src/app');

async function startServer() {
  const db = open(':memory:');
  const app = createApp(db);
  const server = await new Promise((res) => { const s = app.listen(0, () => res(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, url, body, { raw = false, headers = {} } = {}) => {
    const opts = { method, headers: { cookie, ...headers } };
    if (body !== undefined) {
      if (Buffer.isBuffer(body)) { opts.body = body; opts.headers['content-type'] = 'application/octet-stream'; }
      else { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
    }
    const r = await fetch(base + url, opts);
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    if (raw) return r;
    const data = await r.json();
    return { status: r.status, data };
  };
  return { db, server, call, setCookie: (c) => { cookie = c; } };
}

async function sampleXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Blad1');
  ws.addRow(['Overzicht magazijn']);
  ws.addRow(['Artikelnummer', 'Benaming', 'Force element', 'Serienummers']);
  ws.addRow(['100-1', 'Kabel 10m', 'FE Alpha', '']);
  ws.addRow(['100-1', 'Kabel 10m', 'FE Alpha', '']);
  ws.addRow(['100-1', 'Kabel 10m', 'FE Alpha', '']);
  ws.addRow(['200-2', 'Radio', 'FE Bravo', 'SN1']);
  ws.addRow(['200-2', 'Radio', 'FE Bravo', 'SN2, SN3']);
  ws.addRow(['', 'zonder nummer', '', '']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('volledige flow', async (t) => {
  const { server, call } = await startServer();
  t.after(() => server.close());

  assert.deepStrictEqual((await call('GET', '/api/setup-status')).data, { needsSetup: true });
  assert.strictEqual((await call('GET', '/api/me')).status, 401);
  assert.strictEqual((await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' })).status, 200);
  assert.strictEqual((await call('GET', '/api/me')).data.role, 'admin');
  assert.strictEqual((await call('POST', '/api/setup', { username: 'x', password: 'geheim123' })).status, 400);

  // Locaties
  const st = (await call('POST', '/api/locations', { name: 'Stelling A', type: 'stelling' })).data.id;
  const planks = (await call('POST', '/api/locations/bulk', { parent_id: st, prefix: 'Plank', from: 1, to: 4, type: 'plank' })).data.ids;
  assert.strictEqual(planks.length, 4);
  const kast = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const locs = (await call('GET', '/api/locations')).data.rows;
  assert.ok(locs.find((l) => l.path === 'Stelling A › Plank 2'));
  assert.strictEqual((await call('PUT', `/api/locations/${st}`, { parent_id: planks[0] })).status, 400, 'geen lus');

  // Import: eerst voorbeeld, dan echt
  const xlsx = await sampleXlsx();
  const prev = (await call('POST', '/api/import', xlsx)).data;
  assert.strictEqual(prev.dryRun, true);
  assert.strictEqual(prev.stats.articlesCreated, 2);
  assert.strictEqual(prev.stats.serialsCreated, 3);
  assert.strictEqual(prev.stats.quantityAdded, 3);
  assert.strictEqual(prev.stats.skipped, 1);
  assert.strictEqual((await call('GET', '/api/articles')).data.total, 0, 'voorbeeld schrijft niets weg');
  const done = (await call('POST', '/api/import?commit=1', xlsx)).data;
  assert.strictEqual(done.dryRun, false);
  const again = (await call('POST', '/api/import', xlsx)).data;
  assert.strictEqual(again.stats.existingAdded, 1, 'waarschuwing bij opnieuw importeren van bulkartikel');
  assert.ok(again.warnings.some((w) => w.message.includes('opgeteld')));
  assert.strictEqual(again.stats.skipped, 1 + 3, 'lege regel en drie al bestaande serienummers tellen als overgeslagen');
  const snPdf = await call('GET', '/api/labels?type=serials&all=1', undefined, { raw: true });
  assert.strictEqual(snPdf.status, 200, 'alle serie-labels in één keer');
  assert.ok(Buffer.from(await snPdf.arrayBuffer()).toString('latin1').startsWith('%PDF'));
  const arts = (await call('GET', '/api/articles')).data.rows;
  assert.strictEqual(arts.length, 2);
  const kabel = arts.find((a) => a.article_number === '100-1');
  const radio = arts.find((a) => a.article_number === '200-2');
  assert.strictEqual(kabel.total, 3);
  assert.strictEqual(radio.total, 3);
  assert.strictEqual(radio.serial_tracked, 1);

  // Scannen
  const sc = (await call('GET', `/api/scan/${kabel.code}`)).data;
  assert.strictEqual(sc.type, 'article');
  const inbox = sc.article.stock[0].location_id;
  assert.strictEqual(sc.article.stock[0].location, 'Nog in te delen');
  assert.strictEqual((await call('GET', '/api/scan/SN2')).data.type, 'serial');
  assert.strictEqual((await call('GET', '/api/scan/100-1')).data.type, 'article');
  const locCode = locs.find((l) => l.path === 'Stelling A › Plank 2').code;
  assert.strictEqual((await call('GET', `/api/scan/${locCode.toLowerCase()}`)).data.type, 'location');
  assert.strictEqual((await call('GET', '/api/scan/BESTAATNIET')).status, 404);

  // Force elements uit de import
  const feList = (await call('GET', '/api/force-elements')).data.rows;
  assert.deepStrictEqual(feList.map((f) => f.name), ['FE Alpha', 'FE Bravo']);
  const alpha = feList[0].id;
  assert.strictEqual(sc.article.stock[0].fe_id, alpha);

  // Mutaties bulk (binnen force element Alpha)
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: kabel.id, fromLocationId: inbox, toLocationId: planks[1], quantity: 2 })).status, 400, 'zonder force element ligt er niets');
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: kabel.id, fromLocationId: inbox, feId: alpha, toLocationId: planks[1], quantity: 2 })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: kabel.id, fromLocationId: inbox, feId: alpha, toLocationId: planks[1], quantity: 5 })).status, 400);
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: kabel.id, locationId: kast, feId: alpha, quantity: 10 })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/issue', { articleId: kabel.id, fromLocationId: kast, feId: alpha, quantity: 4, issuedTo: 'Peloton 1' })).status, 200);
  const cnt = (await call('POST', '/api/actions/count', { articleId: kabel.id, locationId: kast, feId: alpha, countedQuantity: 5 })).data;
  assert.deepStrictEqual(cnt, { previous: 6, counted: 5, difference: -1 });
  let det = (await call('GET', `/api/articles/${kabel.id}`)).data;
  assert.strictEqual(det.total, 1 + 2 + 5);
  assert.strictEqual(det.stock.length, 3);

  // Mutaties serie
  const sn1 = (await call('GET', '/api/scan/SN1')).data.serialId;
  assert.strictEqual((await call('POST', '/api/actions/move', { serialItemId: sn1, toLocationId: kast })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/issue', { serialItemId: sn1, issuedTo: 'Jan' })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/issue', { serialItemId: sn1 })).status, 400);
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: radio.id, locationId: kast, serials: 'SN1, SN9' })).status, 200);
  det = (await call('GET', `/api/articles/${radio.id}`)).data;
  assert.strictEqual(det.total, 4);
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: radio.id, locationId: kast, quantity: 3 })).status, 400);

  // Minimumvoorraad
  await call('PUT', `/api/articles/${kabel.id}`, { min_stock: 20 });
  const dash = (await call('GET', '/api/dashboard')).data;
  assert.strictEqual(dash.low.length, 1);
  assert.ok(dash.recent.length > 0);

  // Zoeken
  assert.strictEqual((await call('GET', '/api/articles?q=radio')).data.total, 1);
  assert.strictEqual((await call('GET', '/api/articles?q=SN9')).data.total, 1);
  assert.strictEqual((await call('GET', `/api/articles?fe=${alpha}`)).data.total, 1);
  assert.strictEqual((await call('GET', '/api/articles?q=bravo')).data.total, 1, 'zoeken op force element');
  assert.strictEqual((await call('GET', '/api/articles?low=1')).data.total, 1);
  assert.strictEqual((await call('GET', '/api/articles?q=%25')).data.total, 0);

  // Historie
  const hist = (await call('GET', `/api/movements?article=${kabel.id}`)).data;
  assert.ok(hist.some((h) => h.type === 'uitgifte' && h.note.includes('Peloton 1')));
  assert.ok((await call('GET', `/api/movements?location=${st}`)).data.length >= 1);

  // Labels en export
  for (const url of [
    `/api/labels?type=articles&all=1`,
    `/api/labels?type=locations&tree=${st}&format=a4-24&skip=3`,
    `/api/labels?type=serials&article=${radio.id}&format=roll&width=40&height=20`,
    `/api/labels?type=locations&all=1&format=a4-84`,
  ]) {
    const r = await call('GET', url, undefined, { raw: true });
    assert.strictEqual(r.status, 200, url);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.strictEqual(buf.subarray(0, 4).toString(), '%PDF');
  }
  const ex = await call('GET', '/api/export', undefined, { raw: true });
  assert.strictEqual(ex.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await ex.arrayBuffer()));
  assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ['Artikelen', 'Voorraad per locatie', 'Per force element', 'Serienummers', 'Locaties', 'Historie']);
  const tpl = await call('GET', '/api/import/template', undefined, { raw: true });
  const tplPrev = (await call('POST', '/api/import', Buffer.from(await tpl.arrayBuffer()))).data;
  assert.strictEqual(tplPrev.stats.articlesCreated, 2);
  assert.strictEqual(tplPrev.stats.locationsCreated, 1, "bestaande locaties worden hergebruikt");

  // Locatie verwijderen met voorraad mag niet
  assert.strictEqual((await call('DELETE', `/api/locations/${kast}`)).status, 400);
  assert.strictEqual((await call('DELETE', `/api/locations/${planks[3]}`)).status, 200);

  // Rollen
  await call('POST', '/api/users', { username: 'lezer1', password: 'wachtwoord1', role: 'lezer' });
  await call('POST', '/api/logout', {});
  assert.strictEqual((await call('POST', '/api/login', { username: 'lezer1', password: 'fout' })).status, 401);
  assert.strictEqual((await call('POST', '/api/login', { username: 'LEZER1', password: 'wachtwoord1' })).status, 200);
  assert.strictEqual((await call('GET', '/api/articles')).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: kabel.id, locationId: kast, quantity: 1 })).status, 403);
  assert.strictEqual((await call('GET', '/api/users')).status, 403);
});

test('artikelnummers van 11 cijfers', async (t) => {
  const { server, call } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const me = (await call('GET', '/api/me')).data;
  assert.ok(me.articleNumber.pattern && me.articleNumber.hint, 'formaat wordt aan de app doorgegeven');

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Blad1');
  ws.addRow(['Artikelnummer', 'Benaming']);
  ws.addRow([10000123456, 'Als getal']);
  ws.addRow(['20000123456', 'Als tekst']);
  ws.addRow(['1000 012 3457', 'Met spaties']);
  const f = ws.addRow([0, 'Formule']).getCell(1); f.value = { formula: '10000000000+5', result: 10000000005 };
  ws.addRow(['1000012345', 'Tien cijfers']);
  ws.addRow(['ABC-1', 'Ander formaat']);
  const res = (await call('POST', '/api/import?commit=1', Buffer.from(await wb.xlsx.writeBuffer()))).data;
  assert.strictEqual(res.stats.articlesCreated, 6);
  assert.strictEqual(res.stats.oddNumbers, 2, 'alleen de twee afwijkende nummers');
  const w = res.warnings.find((x) => x.message.includes('verwachte formaat'));
  assert.ok(w && w.message.includes('1000012345') && w.message.includes('ABC-1'));
  const nrs = (await call('GET', '/api/articles')).data.rows.map((a) => a.article_number).sort();
  assert.deepStrictEqual(nrs, ['10000000005', '10000123456', '1000012345', '10000123457', '20000123456', 'ABC-1'].sort());

  // Scannen of typen met spaties of punten vindt het artikel ook
  assert.strictEqual((await call('GET', '/api/scan/10000123456')).data.type, 'article');
  assert.strictEqual((await call('GET', '/api/scan/' + encodeURIComponent('10000 123 456'))).data.type, 'article');
  assert.strictEqual((await call('GET', '/api/scan/10.000.123.456')).data.type, 'article');
  // Zoeken op het laatste stuk van het nummer
  assert.strictEqual((await call('GET', '/api/articles?q=123456')).data.total, 2);
});

test('force elements: identieke groepen, rechten en vergelijken', async (t) => {
  const { server, call } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const st = (await call('POST', '/api/locations', { name: 'Stelling A', type: 'stelling' })).data.id;
  await call('POST', '/api/locations/bulk', { parent_id: st, prefix: 'Plank', from: 1, to: 3, type: 'plank' });

  // Drie identieke groepen in één Excel, ook een gedeelde plank
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Blad1');
  ws.addRow(['Artikelnummer', 'Benaming', 'Force element', 'Serienummer', 'Aantal', 'Locatie']);
  for (const [fe, plank] of [['FE 1', 'Plank 1'], ['FE 2', 'Plank 2'], ['FE 3', 'Plank 3']]) {
    ws.addRow(['10000000001', 'Spanband', fe, '', fe === 'FE 3' ? 4 : 6, `Stelling A / ${plank}`]);
    ws.addRow(['10000000001', 'Spanband', fe, '', 2, 'Stelling A / Plank 1']); // gedeelde plank
    ws.addRow(['20000000001', 'Portofoon', fe, `PF-${fe.slice(-1)}1, PF-${fe.slice(-1)}2`, '', `Stelling A / ${plank}`]);
  }
  const imp = (await call('POST', '/api/import?commit=1', Buffer.from(await wb.xlsx.writeBuffer()))).data;
  assert.strictEqual(imp.stats.articlesCreated, 2, 'één artikel per nummer, niet samengevoegd per groep');
  assert.strictEqual(imp.stats.feCreated, 3);
  assert.deepStrictEqual(imp.stats.perFe.map((x) => [x.name, x.units]), [['FE 1', 10], ['FE 2', 10], ['FE 3', 8]]);
  const fes = (await call('GET', '/api/force-elements')).data.rows;
  const [f1, f2, f3] = fes.map((f) => f.id);
  assert.deepStrictEqual(fes.map((f) => [f.name, f.articles, f.units]), [['FE 1', 2, 10], ['FE 2', 2, 10], ['FE 3', 2, 8]]);

  const arts = (await call('GET', '/api/articles')).data.rows;
  const band = arts.find((a) => a.article_number === '10000000001');
  const radio = arts.find((a) => a.article_number === '20000000001');
  assert.strictEqual(band.total, 22);
  assert.strictEqual(band.fes, 'FE 1, FE 2, FE 3');
  let d = (await call('GET', `/api/articles/${band.id}`)).data;
  assert.deepStrictEqual(d.perFe.map((x) => [x.fe, x.quantity]), [['FE 1', 8], ['FE 2', 8], ['FE 3', 6]]);
  const p1 = d.stock.find((x) => x.fe_id === f1 && x.location.endsWith('Plank 1')).location_id;
  assert.strictEqual(d.stock.filter((x) => x.location_id === p1).length, 3, 'gedeelde plank: drie aparte regels');
  assert.strictEqual((await call('GET', `/api/articles?fe=${f2}`)).data.rows.find((a) => a.id === band.id).fe_total, 8);

  // Plank 1 toont per force element
  const loc = (await call('GET', `/api/locations/${p1}`)).data;
  assert.deepStrictEqual(loc.perFe.map((x) => [x.fe, x.quantity]), [['FE 1', 10], ['FE 2', 2], ['FE 3', 2]]);

  // Vergelijken: FE 3 mist 2 spanbanden
  let cmp = (await call('GET', '/api/force-elements/compare')).data;
  assert.strictEqual(cmp.differences, 1);
  assert.deepStrictEqual(cmp.rows.find((x) => x.id === band.id).q, { [f1]: 8, [f2]: 8, [f3]: 6 });

  // Overdracht tussen force elements op dezelfde plank
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: band.id, fromLocationId: p1, feId: f1, toLocationId: p1, toFeId: f3, quantity: 2 })).status, 200);
  cmp = (await call('GET', '/api/force-elements/compare')).data;
  assert.deepStrictEqual(cmp.rows.find((x) => x.id === band.id).q, { [f1]: 6, [f2]: 8, [f3]: 8 });
  const hist = (await call('GET', `/api/movements?article=${band.id}&fe=${f3}`)).data;
  assert.ok(hist.some((h) => h.type === 'verplaatsing' && h.fe === 'FE 1' && h.to_fe === 'FE 3'));

  // Serienummer van FE 2 overdragen aan FE 1
  d = (await call('GET', `/api/articles/${radio.id}`)).data;
  const sn = d.serials.find((x) => x.serial_number === 'PF-21');
  assert.strictEqual(sn.fe, 'FE 2');
  assert.strictEqual((await call('POST', '/api/actions/move', { serialItemId: sn.id, toLocationId: sn.location_id, toFeId: f1 })).status, 200);
  assert.strictEqual((await call('GET', `/api/serials/${sn.id}`)).data.fe, 'FE 1');

  // Gebruiker die alleen FE 2 mag bijwerken
  await call('POST', '/api/users', { username: 'piet', password: 'wachtwoord1', role: 'gebruiker', feIds: [f2] });
  assert.deepStrictEqual((await call('GET', '/api/users')).data.find((u) => u.username === 'piet').fes, [f2]);
  await call('POST', '/api/logout', {});
  await call('POST', '/api/login', { username: 'piet', password: 'wachtwoord1' });
  assert.deepStrictEqual((await call('GET', '/api/me')).data.fes, [f2]);
  assert.strictEqual((await call('GET', `/api/articles/${band.id}`)).status, 200, 'bekijken mag altijd');
  // Direct tellen mag een gewone gebruiker niet (die gebruikt Tellingen)
  const nc = await call('POST', '/api/actions/count', { articleId: band.id, locationId: p1, feId: f2, countedQuantity: 1 });
  assert.strictEqual(nc.status, 403);
  assert.match(nc.data.error, /Tellingen/);
  // ... de beheerder van FE 2 wel
  await call('POST', '/api/logout', {});
  await call('POST', '/api/login', { username: 'jelmer', password: 'geheim123' });
  const pietId = (await call('GET', '/api/users')).data.find((u) => u.username === 'piet').id;
  await call('PUT', `/api/users/${pietId}`, { manages: [f2] });
  assert.deepStrictEqual((await call('GET', '/api/users')).data.find((u) => u.username === 'piet').manages, [f2]);
  await call('POST', '/api/logout', {});
  await call('POST', '/api/login', { username: 'piet', password: 'wachtwoord1' });
  assert.strictEqual((await call('POST', '/api/actions/count', { articleId: band.id, locationId: p1, feId: f2, countedQuantity: 1 })).status, 200);
  const no = await call('POST', '/api/actions/receive', { articleId: band.id, locationId: p1, feId: f1, quantity: 1 });
  assert.strictEqual(no.status, 403);
  assert.ok(no.data.error.includes('FE 1'));
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: band.id, fromLocationId: p1, feId: f2, toLocationId: p1, toFeId: f1, quantity: 1 })).status, 403, 'niet naar een ander force element');
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: band.id, locationId: p1, quantity: 1 })).status, 403, 'niet zonder force element');
  const sn3 = (await call('GET', `/api/articles/${radio.id}`)).data.serials.find((x) => x.serial_number === 'PF-31');
  assert.strictEqual((await call('POST', '/api/actions/issue', { serialItemId: sn3.id, issuedTo: 'x' })).status, 403);
  await call('POST', '/api/logout', {});
  await call('POST', '/api/login', { username: 'jelmer', password: 'geheim123' });

  // Force element beheren
  assert.strictEqual((await call('DELETE', `/api/force-elements/${f3}`)).status, 400, 'heeft nog voorraad');
  const f4 = (await call('POST', '/api/force-elements', { name: 'FE 4' })).data.id;
  assert.strictEqual((await call('POST', '/api/force-elements', { name: 'fe 4' })).status, 400);
  assert.strictEqual((await call('PUT', `/api/force-elements/${f4}`, { name: 'FE Reserve' })).status, 200);
  assert.strictEqual((await call('DELETE', `/api/force-elements/${f4}`)).status, 200);

  // Labels per force element en export met vergelijking
  assert.strictEqual((await call('GET', `/api/labels?type=articles&all=1&fe=${f1}`, undefined, { raw: true })).status, 200);
  assert.strictEqual((await call('GET', `/api/labels?type=serials&all=1&fe=${f3}`, undefined, { raw: true })).status, 200);
  const ex = await call('GET', '/api/export', undefined, { raw: true });
  const xb = new ExcelJS.Workbook(); await xb.xlsx.load(Buffer.from(await ex.arrayBuffer()));
  const sheet = xb.getWorksheet('Per force element');
  assert.deepStrictEqual(sheet.getRow(1).values.slice(1), ['Artikelnummer', 'Benaming', 'FE 1', 'FE 2', 'FE 3', 'Totaal']);
  assert.deepStrictEqual(sheet.getRow(2).values.slice(1), ['10000000001', 'Spanband', 6, 1 + 6, 8, 21]);
});

test('oude database: force element van het artikel gaat naar de voorraad', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wms-mig-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE locations (id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'overig', parent_id INTEGER, notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE articles (id INTEGER PRIMARY KEY, code TEXT UNIQUE, article_number TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, force_element TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT 'st', min_stock INTEGER NOT NULL DEFAULT 0, serial_tracked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE stock (article_id INTEGER NOT NULL, location_id INTEGER NOT NULL, quantity INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (article_id, location_id));
    CREATE TABLE serial_items (id INTEGER PRIMARY KEY, code TEXT UNIQUE, article_id INTEGER NOT NULL, serial_number TEXT NOT NULL, location_id INTEGER, status TEXT NOT NULL DEFAULT 'op_voorraad', issued_to TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (article_id, serial_number));
    CREATE TABLE movements (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')), user_id INTEGER, type TEXT NOT NULL, article_id INTEGER, serial_item_id INTEGER, from_location_id INTEGER, to_location_id INTEGER, quantity INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '');
    INSERT INTO locations (id, name) VALUES (1, 'Kast 1');
    INSERT INTO articles (id, article_number, name, force_element) VALUES (1, 'A', 'Kabel', 'FE Alpha'), (2, 'B', 'Radio', 'FE Bravo'), (3, 'C', 'Los', '');
    INSERT INTO stock VALUES (1, 1, 5), (3, 1, 2);
    INSERT INTO serial_items (article_id, serial_number, location_id) VALUES (2, 'SN1', 1);
    INSERT INTO movements (type, article_id, quantity) VALUES ('ontvangst', 1, 5);`);
  old.close();
  const db = require('../src/db').open(file);
  const fes = db.prepare('SELECT id, name FROM force_elements ORDER BY name').all();
  assert.deepStrictEqual(fes.map((f) => f.name), ['FE Alpha', 'FE Bravo']);
  assert.deepStrictEqual(db.prepare('SELECT article_id, fe_id, quantity FROM stock ORDER BY article_id').all().map((r) => ({ ...r })),
    [{ article_id: 1, fe_id: fes[0].id, quantity: 5 }, { article_id: 3, fe_id: 0, quantity: 2 }]);
  assert.strictEqual(db.prepare('SELECT fe_id FROM serial_items').get().fe_id, fes[1].id);
  assert.strictEqual(db.prepare('SELECT fe_id FROM movements').get().fe_id, fes[0].id);
  db.close();
  require('../src/db').open(file).close(); // tweede keer openen: niets meer te migreren
});

test('ontvangers: kiezen of scannen bij uitgeven', async (t) => {
  const { server, call } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const loc = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const lamp = (await call('POST', '/api/articles', { article_number: '10000000001', name: 'Zaklamp' })).data.id;
  const radio = (await call('POST', '/api/articles', { article_number: '20000000001', name: 'Portofoon', serial_tracked: true })).data.id;
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: loc, quantity: 10 });
  await call('POST', '/api/actions/receive', { articleId: radio, locationId: loc, serials: ['R1', 'R2'] });

  // Eerder ingetypte naam verschijnt als voorstel
  await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: loc, quantity: 1, issuedTo: 'Ploeg 1' });
  let list = (await call('GET', '/api/recipients')).data;
  assert.deepStrictEqual(list.unknown.map((u) => u.name), ['Ploeg 1']);

  const p1 = (await call('POST', '/api/recipients', { name: 'Ploeg 1', kind: 'ploeg' })).data.id;
  assert.strictEqual((await call('POST', '/api/recipients', { name: 'ploeg 1' })).status, 400, 'dubbele naam');
  list = (await call('GET', '/api/recipients')).data;
  assert.strictEqual(list.unknown.length, 0);
  const rec = list.rows[0];
  assert.match(rec.code, /^P\d{5}$/);
  assert.strictEqual(rec.issues, 1);

  // QR-code scannen geeft de ontvanger
  const sc = (await call('GET', `/api/scan/${rec.code}`)).data;
  assert.strictEqual(sc.type, 'recipient');
  assert.strictEqual(sc.recipient.name, 'Ploeg 1');

  // Uitgeven aan de ontvanger, ook een serienummer
  const r1 = (await call('GET', '/api/scan/R1')).data.serialId;
  await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: loc, quantity: 3, issuedTo: 'Ploeg 1' });
  await call('POST', '/api/actions/issue', { serialItemId: r1, issuedTo: 'Ploeg 1' });
  const d = (await call('GET', `/api/recipients/${p1}`)).data;
  assert.deepStrictEqual(d.serials.map((s) => s.serial_number), ['R1']);
  assert.deepStrictEqual(d.totals.map((x) => [x.name, x.quantity]), [['Zaklamp', 4]]);
  assert.strictEqual((await call('GET', '/api/movements?issued=Ploeg%201')).data.length, 3);

  // Hernoemen: uitgegeven spullen en historie gaan mee
  await call('PUT', `/api/recipients/${p1}`, { name: 'Ploeg Noord' });
  assert.strictEqual((await call('GET', `/api/recipients/${p1}`)).data.serials.length, 1);
  assert.strictEqual((await call('GET', '/api/movements?issued=Ploeg%20Noord')).data.length, 3);

  // Niet verwijderen zolang er een serienummer in bezit is
  assert.strictEqual((await call('DELETE', `/api/recipients/${p1}`)).status, 400);
  await call('PUT', `/api/recipients/${p1}`, { active: false });
  assert.strictEqual((await call('GET', `/api/recipients/${p1}`)).data.active, 0);

  // Labels
  const pdf = await call('GET', `/api/labels?type=recipients&ids=${p1}`, undefined, { raw: true });
  assert.strictEqual(pdf.status, 200);
});

test('uitgeven aan een ander force element: blijft zichtbaar bij dat force element', async (t) => {
  const { server, call } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const loc = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const a = (await call('POST', '/api/force-elements', { name: 'FE Alpha' })).data.id;
  const b = (await call('POST', '/api/force-elements', { name: 'FE Bravo' })).data.id;
  const lamp = (await call('POST', '/api/articles', { article_number: '10000000001', name: 'Zaklamp' })).data.id;
  const radio = (await call('POST', '/api/articles', { article_number: '20000000001', name: 'Portofoon', serial_tracked: true })).data.id;
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: loc, feId: a, quantity: 10 });
  await call('POST', '/api/actions/receive', { articleId: radio, locationId: loc, feId: a, serials: ['R1'] });

  // Force elements staan vanzelf in de lijst met ontvangers, met QR-code
  const recs = (await call('GET', '/api/recipients')).data.rows;
  const bravo = recs.find((r) => r.name === 'FE Bravo');
  assert.strictEqual(bravo.kind, 'force element');
  assert.strictEqual((await call('GET', `/api/scan/${bravo.code}`)).data.recipient.name, 'FE Bravo');

  assert.strictEqual((await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: loc, feId: a, toFeId: b, quantity: 4 })).status, 200);
  const r1 = (await call('GET', '/api/scan/R1')).data.serialId;
  assert.strictEqual((await call('POST', '/api/actions/issue', { serialItemId: r1, toFeId: b })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: loc, feId: a, toFeId: a, quantity: 1 })).status, 400, 'zelfde force element');

  const art = (await call('GET', `/api/articles/${lamp}`)).data;
  assert.deepStrictEqual(art.stock.map((s) => [s.location, s.fe, s.quantity]).sort(), [['Kast 1', 'FE Alpha', 6], ['Onderweg', 'FE Bravo', 4]]);
  const sn = (await call('GET', `/api/articles/${radio}`)).data.serials[0];
  assert.deepStrictEqual([sn.status, sn.location, sn.fe], ['op_voorraad', 'Onderweg', 'FE Bravo']);

  const cmp = (await call('GET', `/api/force-elements/compare?ids=${a},${b}`)).data;
  assert.deepStrictEqual(cmp.rows.find((r) => r.id === lamp).q, { [a]: 6, [b]: 4 });

  const d = (await call('GET', `/api/recipients/${bravo.id}`)).data;
  assert.deepStrictEqual(d.totals.map((x) => [x.name, x.quantity]), [['Zaklamp', 4]]);
  assert.deepStrictEqual(d.serials.map((x) => x.serial_number), ['R1']);
  const mv = (await call('GET', '/api/movements?type=uitgifte')).data;
  assert.ok(mv.every((m) => m.fe === 'FE Alpha' && m.to_fe === 'FE Bravo' && m.issued_to === 'FE Bravo'));

  // Hernoemen van het force element neemt de ontvanger mee
  await call('PUT', `/api/force-elements/${b}`, { name: 'FE Bravo-2' });
  const names = (await call('GET', '/api/recipients')).data.rows.map((r) => r.name);
  assert.ok(names.includes('FE Bravo-2') && !names.includes('FE Bravo'));
});

test('beheerder van een force element: ontvangen en eigen plekken beheren', async (t) => {
  const { server, call, setCookie } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const kast1 = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const a = (await call('POST', '/api/force-elements', { name: 'FE Alpha' })).data.id;
  const b = (await call('POST', '/api/force-elements', { name: 'FE Bravo' })).data.id;
  const kees = (await call('POST', '/api/users', { username: 'kees', password: 'geheim123', role: 'gebruiker', feIds: [] })).data.id;
  await call('POST', '/api/users', { username: 'piet', password: 'geheim123', role: 'gebruiker', feIds: [] });
  const lezer = (await call('POST', '/api/users', { username: 'lies', password: 'geheim123', role: 'lezer' })).data.id;
  assert.strictEqual((await call('PUT', `/api/force-elements/${b}`, { manager_id: lezer })).status, 400, 'lezer kan geen beheerder zijn');
  assert.strictEqual((await call('PUT', `/api/force-elements/${b}`, { manager_id: kees })).status, 200);
  assert.strictEqual((await call('GET', '/api/force-elements')).data.rows.find((f) => f.id === b).manager, 'kees');

  const lamp = (await call('POST', '/api/articles', { article_number: '10000000001', name: 'Zaklamp' })).data.id;
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: kast1, feId: a, quantity: 10 });
  await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: kast1, feId: a, toFeId: b, quantity: 4 });
  const onderweg = (await call('GET', '/api/locations')).data.rows.find((l) => l.path === 'Onderweg').id;
  assert.strictEqual((await call('GET', '/api/force-elements')).data.rows.find((f) => f.id === b).incoming, 4);
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: lamp, fromLocationId: kast1, feId: a, toLocationId: onderweg, quantity: 1 })).status, 400, 'niet zelf naar Onderweg');

  const login = async (u) => { setCookie(''); assert.strictEqual((await call('POST', '/api/login', { username: u, password: 'geheim123' })).status, 200); };

  // Kees (beheerder FE Bravo) maakt een eigen plek en ontvangt daar
  await login('kees');
  const me = (await call('GET', '/api/me')).data;
  assert.deepStrictEqual(me.managedFes, [b]);
  const kast2 = (await call('POST', '/api/locations', { name: 'Kast 2', type: 'kast' })).data.id;
  const planks = (await call('POST', '/api/locations/bulk', { parent_id: kast2, prefix: 'Plank', from: 1, to: 2, type: 'plank' })).data.ids;
  assert.strictEqual((await call('POST', '/api/locations/bulk', { parent_id: kast1, prefix: 'Plank', from: 1, to: 2, type: 'plank' })).status, 403, 'kast met materiaal van Alpha');
  assert.strictEqual((await call('PUT', `/api/locations/${kast1}`, { name: 'Kast X' })).status, 403);
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: lamp, fromLocationId: onderweg, feId: b, toLocationId: planks[0], quantity: 4 })).status, 200);
  assert.strictEqual((await call('PUT', `/api/locations/${planks[0]}`, { name: 'Plank 1 (Bravo)' })).status, 200, 'eigen materiaal: mag');
  const mv = (await call('GET', `/api/movements?article=${lamp}&limit=1`)).data[0];
  assert.match(mv.note, /Ontvangen/);

  // Piet mag niet ontvangen voor Bravo en geen plekken maken
  await login('jelmer');
  await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: kast1, feId: a, toFeId: b, quantity: 1 });
  await login('piet');
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: lamp, fromLocationId: onderweg, feId: b, toLocationId: planks[1], quantity: 1 })).status, 403);
  assert.strictEqual((await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: onderweg, feId: b, quantity: 1, issuedTo: 'x' })).status, 403);
  assert.strictEqual((await call('POST', '/api/locations', { name: 'Kast 9', type: 'kast' })).status, 403);

  const art = (await call('GET', `/api/articles/${lamp}`)).data;
  assert.deepStrictEqual(art.stock.map((s) => [s.location, s.fe, s.quantity]).sort(), [['Kast 1', 'FE Alpha', 5], ['Kast 2 › Plank 1 (Bravo)', 'FE Bravo', 4], ['Onderweg', 'FE Bravo', 1]]);
  // Afwijzen: alleen de beheerder; het gaat terug naar Alpha op Kast 1, met opmerking
  assert.strictEqual((await call('POST', '/api/actions/reject', { articleId: lamp, feId: b, quantity: 1 })).status, 403, 'piet mag niet afwijzen');
  await login('kees');
  const rj = await call('POST', '/api/actions/reject', { articleId: lamp, feId: b, quantity: 1, note: 'Niet besteld' });
  assert.strictEqual(rj.status, 200);
  assert.deepStrictEqual(rj.data, { toLocationId: kast1, toFeId: a });
  const art2 = (await call('GET', `/api/articles/${lamp}`)).data;
  assert.deepStrictEqual(art2.stock.map((s) => [s.location, s.fe, s.quantity]).sort(), [['Kast 1', 'FE Alpha', 6], ['Kast 2 › Plank 1 (Bravo)', 'FE Bravo', 4]]);
  assert.strictEqual((await call('GET', `/api/movements?article=${lamp}&limit=1`)).data[0].note, 'Afgewezen — Niet besteld');
  assert.strictEqual((await call('POST', '/api/actions/reject', { articleId: lamp, feId: b, quantity: 1 })).status, 400, 'niets meer onderweg');
  // Serienummer afwijzen
  await login('jelmer');
  const radio = (await call('POST', '/api/articles', { article_number: '20000000001', name: 'Portofoon', serial_tracked: true })).data.id;
  await call('POST', '/api/actions/receive', { articleId: radio, locationId: kast1, feId: a, serials: ['R1'] });
  const sid = (await call('GET', `/api/articles/${radio}`)).data.serials[0].id;
  await call('POST', '/api/actions/issue', { serialItemId: sid, toFeId: b });
  await login('kees');
  assert.strictEqual((await call('POST', '/api/actions/reject', { serialItemId: sid })).status, 200);
  const sr = (await call('GET', `/api/articles/${radio}`)).data.serials[0];
  assert.deepStrictEqual([sr.location_id, sr.fe_id], [kast1, a]);
});

test('telling: plekken en producten scannen, verschillen, Excel en verwerken', async (t) => {
  const { server, call, setCookie } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const st = (await call('POST', '/api/locations', { name: 'Stelling A', type: 'stelling' })).data.id;
  const [p1, p2] = (await call('POST', '/api/locations/bulk', { parent_id: st, prefix: 'Plank', from: 1, to: 2, type: 'plank' })).data.ids;
  const kast = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const a = (await call('POST', '/api/force-elements', { name: 'FE Alpha' })).data.id;
  const b = (await call('POST', '/api/force-elements', { name: 'FE Bravo' })).data.id;
  const lamp = (await call('POST', '/api/articles', { article_number: '10000000001', name: 'Zaklamp' })).data.id;
  const helm = (await call('POST', '/api/articles', { article_number: '10000000002', name: 'Helm' })).data.id;
  const radio = (await call('POST', '/api/articles', { article_number: '20000000001', name: 'Portofoon', serial_tracked: true })).data.id;
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: p1, feId: a, quantity: 3 });
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: p1, feId: b, quantity: 2 });
  await call('POST', '/api/actions/receive', { articleId: helm, locationId: p2, feId: a, quantity: 5 });
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: kast, feId: a, quantity: 9 });
  await call('POST', '/api/actions/receive', { articleId: radio, locationId: p1, feId: a, serials: ['R1', 'R2'] });
  const sers = (await call('GET', `/api/articles/${radio}`)).data.serials;

  const id = (await call('POST', '/api/stocktakes', { name: 'Stelling A november', locationId: st })).data.id;
  const cnt = (body) => call('POST', `/api/stocktakes/${id}/count`, body);
  // Plank 1: lamp ligt in twee FE's -> eerst kiezen
  const amb = (await cnt({ locationId: p1, articleId: lamp })).data;
  assert.deepStrictEqual(amb.needFe.map((f) => f.name).sort(), ['FE Alpha', 'FE Bravo']);
  for (let i = 0; i < 3; i++) await cnt({ locationId: p1, articleId: lamp, feId: a });
  assert.strictEqual((await cnt({ locationId: p1, articleId: lamp, feId: b, set: 1 })).data.quantity, 1);
  assert.strictEqual((await cnt({ locationId: p1, articleId: radio })).status, 400, 'serie-artikel: serienummer scannen');
  await cnt({ locationId: p1, serialItemId: sers[0].id });
  assert.ok((await cnt({ locationId: p1, serialItemId: sers[0].id })).data.already);
  assert.strictEqual((await cnt({ locationId: kast })).status, 400, 'kast hoort niet bij deze telling');

  // Nog niet klaar: niets telt als 0
  let rep = (await call('GET', `/api/stocktakes/${id}`)).data;
  assert.strictEqual(rep.rows.find((r) => r.location_id === p1 && r.fe_id === b).status, 'bezig');
  assert.strictEqual(rep.serials.find((s) => s.serial_item_id === sers[1].id).status, 'bezig');
  await cnt({ locationId: p1, done: true });
  rep = (await call('GET', `/api/stocktakes/${id}`)).data;
  const line = (loc, art, fe) => rep.rows.find((r) => r.location_id === loc && r.article_id === art && r.fe_id === fe);
  assert.strictEqual(line(p1, lamp, a).status, 'klopt');
  assert.deepStrictEqual([line(p1, lamp, b).counted, line(p1, lamp, b).diff, line(p1, lamp, b).status], [1, -1, 'minder']);
  assert.strictEqual(line(p2, helm, a).status, 'niet geteld');
  assert.deepStrictEqual(rep.serials.map((s) => s.status).sort(), ['gevonden', 'niet gevonden']);
  assert.ok(!rep.rows.some((r) => r.location_id === kast), 'kast valt buiten de telling');
  assert.deepStrictEqual([rep.summary.visited, rep.summary.locations], [1, 3]);

  // Plank 2: helm 6 (één meer)
  await cnt({ locationId: p2, articleId: helm, add: 6 });
  await cnt({ locationId: p2, done: true });
  const x = await call('GET', `/api/stocktakes/${id}/export`, undefined, { raw: true });
  assert.strictEqual(x.status, 200);
  assert.match(x.headers.get('content-disposition'), /Stelling-A-november/);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await x.arrayBuffer()));
  const sheet = wb.getWorksheet('Telling');
  const vals = []; sheet.eachRow((r, i) => { if (i > 1) vals.push(r.values.slice(1, 10)); });
  assert.ok(vals.some((v) => v[2] === 'Helm' && v[4] === 5 && v[5] === 6 && v[6] === 1 && v[8] === 'meer'), JSON.stringify(vals));
  assert.strictEqual(wb.getWorksheet('Serienummers').rowCount, 3);

  // Gebruiker mag niet verwerken; beheerder wel
  await call('POST', '/api/users', { username: 'kees', password: 'geheim123', role: 'gebruiker' });
  setCookie(''); await call('POST', '/api/login', { username: 'kees', password: 'geheim123' });
  assert.strictEqual((await call('POST', `/api/stocktakes/${id}/apply`)).status, 403);
  setCookie(''); await call('POST', '/api/login', { username: 'jelmer', password: 'geheim123' });
  await call('POST', `/api/stocktakes/${id}/close`);
  assert.strictEqual((await cnt({ locationId: p2, articleId: helm })).status, 400, 'afgesloten');
  const ap = (await call('POST', `/api/stocktakes/${id}/apply`)).data;
  assert.deepStrictEqual(ap, { corrected: 2, moved: 0, missingSerials: 1 });
  const stock = (await call('GET', `/api/articles/${lamp}`)).data.stock.map((s) => [s.location, s.fe, s.quantity]).sort();
  assert.deepStrictEqual(stock, [['Kast 1', 'FE Alpha', 9], ['Stelling A › Plank 1', 'FE Alpha', 3], ['Stelling A › Plank 1', 'FE Bravo', 1]]);
  assert.strictEqual((await call('GET', `/api/articles/${helm}`)).data.stock[0].quantity, 6);
  assert.strictEqual((await call('GET', '/api/stocktakes')).data.rows[0].status, 'verwerkt');
  assert.strictEqual((await call('DELETE', `/api/stocktakes/${id}`)).status, 400);
});

test('verbeteringen: Onderweg, retour, norm per force element, afgewezen-melding, eigen telling', async (t) => {
  const { server, call, setCookie } = await startServer();
  t.after(() => server.close());
  const login = async (u, pw = 'geheim123') => { setCookie(''); assert.strictEqual((await call('POST', '/api/login', { username: u, password: pw })).status, 200); };
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const kast = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const a = (await call('POST', '/api/force-elements', { name: 'FE Alpha' })).data.id;
  const b = (await call('POST', '/api/force-elements', { name: 'FE Bravo' })).data.id;
  const lamp = (await call('POST', '/api/articles', { article_number: '10000000001', name: 'Zaklamp', norms: { [a]: 5, [b]: 5 } })).data.id;
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: kast, feId: a, quantity: 5 });
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: kast, feId: b, quantity: 4 });

  // Norm per force element
  let art = (await call('GET', `/api/articles/${lamp}`)).data;
  assert.deepStrictEqual(art.perFe.map((f) => [f.fe, f.quantity, f.norm]), [['FE Alpha', 5, 5], ['FE Bravo', 4, 5]]);
  let dash = (await call('GET', '/api/dashboard')).data;
  assert.deepStrictEqual(dash.belowNorm.map((x) => [x.fe, x.have, x.norm]), [['FE Bravo', 4, 5]]);
  assert.strictEqual((await call('GET', '/api/articles?low=1')).data.rows.length, 1);
  const cmp = (await call('GET', '/api/force-elements/compare')).data;
  assert.strictEqual(cmp.differences, 1);
  await call('PUT', `/api/articles/${lamp}`, { norms: { [b]: 4 } });
  assert.strictEqual((await call('GET', '/api/dashboard')).data.belowNorm.length, 0);

  // Onderweg: niet ontvangen of tellen
  await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: kast, feId: a, toFeId: b, quantity: 1 });
  const out = (await call('GET', '/api/locations')).data.rows.find((l) => l.path === 'Onderweg');
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: lamp, locationId: out.id, feId: a, quantity: 1 })).status, 400);
  assert.strictEqual((await call('POST', '/api/actions/count', { articleId: lamp, locationId: out.id, feId: b, countedQuantity: 0 })).status, 400);
  assert.strictEqual((await call('POST', '/api/stocktakes', { locationId: out.id })).status, 400);
  assert.deepStrictEqual((await call('GET', '/api/locations')).data.rows.find((l) => l.id === kast).fes.sort(), [a, b].sort());
  dash = (await call('GET', '/api/dashboard')).data;
  assert.deepStrictEqual([dash.counts.locations, dash.counts.onderweg], [1, 1]);

  // Afgewezen: de afzender (beheerder Alpha) ziet het op het overzicht
  const ann = (await call('POST', '/api/users', { username: 'anna', password: 'geheim123', role: 'gebruiker', feIds: [a], manages: [a] })).data.id;
  assert.ok(ann);
  await call('POST', '/api/actions/reject', { articleId: lamp, feId: b, quantity: 1, note: 'Niet nodig' });
  await login('anna');
  dash = (await call('GET', '/api/dashboard')).data;
  assert.deepStrictEqual(dash.rejected.map((r) => [r.by_fe, r.to_fe, r.note]), [['FE Bravo', 'FE Alpha', 'Afgewezen — Niet nodig']]);
  // Eigen telling: alleen FE Alpha
  const tid = (await call('POST', '/api/stocktakes', { name: 'x' })).data.id;
  assert.strictEqual((await call('GET', `/api/stocktakes/${tid}`)).data.stocktake.fe_id, a);

  // Retour van een ontvanger
  await call('POST', '/api/actions/issue', { articleId: lamp, fromLocationId: kast, feId: a, quantity: 3, issuedTo: 'Ploeg 1' });
  art = (await call('GET', `/api/articles/${lamp}`)).data;
  assert.deepStrictEqual(art.outstanding.map((o) => [o.name, o.quantity, o.fe]), [['Ploeg 1', 3, 'FE Alpha']]);
  assert.strictEqual((await call('POST', '/api/actions/return', { articleId: lamp, issuedTo: 'ploeg 1', locationId: kast, feId: a, quantity: 4 })).status, 400, 'niet meer dan in bezit');
  assert.strictEqual((await call('POST', '/api/actions/return', { articleId: lamp, issuedTo: 'Ploeg 1', locationId: kast, feId: a, quantity: 2 })).data.quantity, 1);
  assert.strictEqual((await call('POST', '/api/actions/return', { articleId: lamp, issuedTo: 'Ploeg 1', locationId: out.id, feId: a, quantity: 1 })).status, 400, 'niet op Onderweg');
  const rc = (await call('GET', '/api/recipients')).data.rows.find((r) => r.name === 'Ploeg 1');
  const det = rc ? (await call('GET', `/api/recipients/${rc.id}`)).data : null;
  if (det) assert.deepStrictEqual(det.totals.map((x) => x.quantity), [1]);
  const m = (await call('GET', `/api/movements?article=${lamp}&limit=1`)).data[0];
  assert.deepStrictEqual([m.type, m.quantity, m.note], ['retour', 2, 'Retour van Ploeg 1']);
});

test('artikellijst: voorraad en norm per force element, sorteren', async (t) => {
  const { server, call } = await startServer();
  t.after(() => server.close());
  await call('POST', '/api/setup', { username: 'jelmer', password: 'geheim123' });
  const kast = (await call('POST', '/api/locations', { name: 'Kast 1', type: 'kast' })).data.id;
  const a = (await call('POST', '/api/force-elements', { name: 'FE Alpha' })).data.id;
  const b = (await call('POST', '/api/force-elements', { name: 'FE Bravo' })).data.id;
  const lamp = (await call('POST', '/api/articles', { article_number: '10000000001', name: 'Zaklamp', norms: { [a]: 5 } })).data.id;
  const kabel = (await call('POST', '/api/articles', { article_number: '10000000002', name: 'Afzetlint' })).data.id;
  await call('POST', '/api/actions/receive', { articleId: lamp, locationId: kast, feId: a, quantity: 3 });
  await call('POST', '/api/actions/receive', { articleId: kabel, locationId: kast, feId: b, quantity: 7 });
  await call('POST', '/api/actions/receive', { articleId: kabel, locationId: kast, feId: a, quantity: 1 });

  const rows = (await call('GET', '/api/articles')).data.rows;
  const l = rows.find((x) => x.id === lamp);
  assert.deepStrictEqual(l.perFe[a], { qty: 3, norm: 5 });
  assert.strictEqual(l.perFe[b], undefined);
  assert.deepStrictEqual(rows.find((x) => x.id === kabel).perFe[b], { qty: 7, norm: 0 });

  const order = async (q) => (await call('GET', '/api/articles?' + q)).data.rows.map((x) => x.name);
  assert.deepStrictEqual(await order('sort=name'), ['Afzetlint', 'Zaklamp']);
  assert.deepStrictEqual(await order('sort=number&dir=desc'), ['Afzetlint', 'Zaklamp']);
  assert.deepStrictEqual(await order('sort=total&dir=desc'), ['Afzetlint', 'Zaklamp']);
  assert.deepStrictEqual(await order(`sort=fe${a}&dir=desc`), ['Zaklamp', 'Afzetlint']);
  assert.deepStrictEqual(await order('sort=onzin'), ['Zaklamp', 'Afzetlint']);
});
