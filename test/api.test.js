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

  // Mutaties bulk
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: kabel.id, fromLocationId: inbox, toLocationId: planks[1], quantity: 2 })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/move', { articleId: kabel.id, fromLocationId: inbox, toLocationId: planks[1], quantity: 5 })).status, 400);
  assert.strictEqual((await call('POST', '/api/actions/receive', { articleId: kabel.id, locationId: kast, quantity: 10 })).status, 200);
  assert.strictEqual((await call('POST', '/api/actions/issue', { articleId: kabel.id, fromLocationId: kast, quantity: 4, issuedTo: 'Peloton 1' })).status, 200);
  const cnt = (await call('POST', '/api/actions/count', { articleId: kabel.id, locationId: kast, countedQuantity: 5 })).data;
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
  assert.strictEqual((await call('GET', '/api/articles?fe=FE%20Alpha')).data.total, 1);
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
  assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ['Artikelen', 'Voorraad per locatie', 'Serienummers', 'Locaties', 'Historie']);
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
