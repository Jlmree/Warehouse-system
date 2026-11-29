'use strict';
// QR-labels als PDF: A4-stickervellen of losse labels voor een labelprinter.
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const MM = 72 / 25.4;

// Gangbare A4-vellen. Maten in mm.
const SHEETS = {
  'a4-65': { name: 'A4, 65 per vel (38,1 × 21,2 mm) — o.a. Avery L7651, Herma 4608', cols: 5, rows: 13, w: 38.1, h: 21.2, top: 10.7, left: 4.65, gapX: 2.5, gapY: 0 },
  'a4-40': { name: 'A4, 40 per vel (48,5 × 25,4 mm) — o.a. Avery L7656-achtig, Herma 4610', cols: 4, rows: 10, w: 48.5, h: 25.4, top: 21.5, left: 8, gapX: 0, gapY: 0 },
  'a4-24': { name: 'A4, 24 per vel (70 × 37 mm) — o.a. Avery 3474', cols: 3, rows: 8, w: 70, h: 37, top: 0.5, left: 0, gapX: 0, gapY: 0 },
  'a4-84': { name: 'A4, 84 per vel (46 × 11,1 mm) — mini, alleen code', cols: 4, rows: 24, w: 46, h: 11.1, top: 15.2, left: 13, gapX: 0, gapY: 0 },
};

function drawQr(doc, text, x, y, size) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const quiet = 1;
  const cell = size / (n + quiet * 2);
  doc.save().fillColor('black');
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.modules.get(r, c)) doc.rect(x + (c + quiet) * cell, y + (r + quiet) * cell, cell + 0.01, cell + 0.01);
    }
  }
  doc.fill().restore();
}

/**
 * Teken één label. item = { code, title, subtitle, extra }.
 * code komt in de QR en klein onder de tekst; title vet; subtitle en extra kleiner.
 */
function drawLabel(doc, item, x, y, w, h, { border = false } = {}) {
  const pad = Math.min(1.5 * MM, h * 0.08);
  if (border) doc.save().lineWidth(0.3).strokeColor('#bbbbbb').rect(x, y, w, h).stroke().restore();
  const qrSize = Math.min(h - pad * 2, w * 0.5);
  drawQr(doc, item.code, x + pad, y + (h - qrSize) / 2, qrSize);
  const tx = x + pad + qrSize + pad * 0.6;
  const tw = w - (tx - x) - pad;
  if (tw < 8) return;
  const th = h - pad * 2;
  // Lettergrootte schaalt mee met de labelhoogte.
  const big = Math.max(5, Math.min(11, th / 3.6));
  const small = Math.max(4, big * 0.72);
  let cy = y + pad;
  doc.fillColor('black');
  // Titel (vaak het artikelnummer) verkleinen tot hij op één regel past, zodat er geen cijfers wegvallen.
  const title = String(item.title || item.code);
  let tsize = big;
  doc.font('Helvetica-Bold').fontSize(tsize);
  while (tsize > 5 && doc.widthOfString(title) > tw) doc.fontSize(tsize -= 0.25);
  doc.text(title, tx, cy, { width: tw, height: big * 1.25, ellipsis: true, lineBreak: false });
  cy += big * 1.2;
  const remaining = y + h - pad - cy - small * 1.15;
  if (item.subtitle && remaining > small) {
    doc.font('Helvetica').fontSize(small);
    const lines = Math.max(1, Math.floor(remaining / (small * 1.15)));
    doc.text(item.subtitle, tx, cy, { width: tw, height: lines * small * 1.15, ellipsis: true });
  }
  doc.font('Helvetica').fontSize(small).fillColor('#333333');
  let footer = [item.code, item.extra].filter(Boolean).join('  ·  ');
  if (doc.widthOfString(footer) > tw) footer = item.code; // geen afgekapte tekst op kleine labels
  doc.text(footer, tx, y + h - pad - small * 1.1, { width: tw, height: small * 1.2, ellipsis: true, lineBreak: false });
  doc.fillColor('black');
}

/**
 * Bouw een PDF. opts:
 *  - format: een sleutel uit SHEETS of 'roll'
 *  - width/height (mm) voor 'roll'
 *  - skip: aantal al gebruikte labels op het eerste vel overslaan
 *  - copies: aantal keer elk label
 *  - border: kaderlijnen tekenen (handig voor proefprint)
 */
function buildPdf(items, opts = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = createDoc(items, opts, (d) => {
      d.on('data', (c) => chunks.push(c));
      d.on('end', () => resolve(Buffer.concat(chunks)));
      d.on('error', reject);
    });
    doc.end();
  });
}

function createDoc(items, opts, attach) {
  const copies = Math.max(1, Math.min(50, Number(opts.copies) || 1));
  const list = [];
  for (const it of items) for (let i = 0; i < copies; i++) list.push(it);

  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: 'QR-labels', Creator: 'Warehouse-system' } });
  attach(doc);

  if (opts.format === 'roll') {
    const w = Math.max(15, Math.min(150, Number(opts.width) || 50)) * MM;
    const h = Math.max(8, Math.min(150, Number(opts.height) || 25)) * MM;
    for (const it of list) {
      doc.addPage({ size: [w, h], margin: 0 });
      drawLabel(doc, it, 0, 0, w, h, { border: !!opts.border });
    }
    if (!list.length) doc.addPage({ size: [w, h], margin: 0 });
    return doc;
  }

  const s = SHEETS[opts.format] || SHEETS['a4-65'];
  const perPage = s.cols * s.rows;
  let pos = Math.max(0, Math.min(perPage - 1, Number(opts.skip) || 0));
  doc.addPage({ size: 'A4', margin: 0 });
  for (const it of list) {
    if (pos >= perPage) { doc.addPage({ size: 'A4', margin: 0 }); pos = 0; }
    const c = pos % s.cols;
    const r = Math.floor(pos / s.cols);
    const x = (s.left + c * (s.w + s.gapX)) * MM;
    const y = (s.top + r * (s.h + s.gapY)) * MM;
    drawLabel(doc, it, x, y, s.w * MM, s.h * MM, { border: !!opts.border });
    pos++;
  }
  return doc;
}

module.exports = { buildPdf, SHEETS };
