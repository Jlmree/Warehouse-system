'use strict';
// Start de webapp op HTTP en (voor de telefooncamera) op HTTPS met een eigen certificaat.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { open } = require('./db');
const { createApp } = require('./app');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const HTTP_PORT = Number(process.env.HTTP_PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const HTTPS_ENABLED = process.env.HTTPS !== '0';

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
}

/** Lees een bestaand certificaat of maak er een (10 jaar geldig) in de datamap. */
function loadOrCreateCert() {
  const keyFile = process.env.TLS_KEY || path.join(DATA_DIR, 'tls', 'key.pem');
  const certFile = process.env.TLS_CERT || path.join(DATA_DIR, 'tls', 'cert.pem');
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  }
  const selfsigned = require('selfsigned');
  const hosts = (process.env.TLS_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean);
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...hosts.map((h) => (/^\d+\.\d+\.\d+\.\d+$/.test(h) ? { type: 7, ip: h } : { type: 2, value: h })),
  ];
  const pems = selfsigned.generate([{ name: 'commonName', value: hosts[0] || 'warehouse.local' }], {
    days: 3650, keySize: 2048, algorithm: 'sha256',
    extensions: [{ name: 'basicConstraints', cA: false }, { name: 'subjectAltName', altNames }],
  });
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  console.log(`Nieuw HTTPS-certificaat aangemaakt in ${path.dirname(keyFile)}`);
  return { key: pems.private, cert: pems.cert };
}

const db = open(path.join(DATA_DIR, 'warehouse.db'));
const app = createApp(db);

// Dagelijkse back-up in DATA_DIR/backups; de laatste BACKUP_KEEP (standaard 14) blijven bewaard.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP || 14);
function dailyBackup() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.join(BACKUP_DIR, `warehouse-${new Date().toISOString().slice(0, 10)}.db`);
    if (!fs.existsSync(file)) {
      db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      console.log(`Back-up gemaakt: ${file}`);
    }
    const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^warehouse-.*\.db$/.test(f)).sort().reverse().slice(BACKUP_KEEP);
    for (const f of old) fs.unlinkSync(path.join(BACKUP_DIR, f));
  } catch (e) {
    console.error('Back-up mislukt:', e.message);
  }
}
dailyBackup();
setInterval(dailyBackup, 60 * 60 * 1000).unref();

http.createServer(app).listen(HTTP_PORT, () => {
  console.log(`HTTP  : http://localhost:${HTTP_PORT}`);
});

if (HTTPS_ENABLED) {
  https.createServer(loadOrCreateCert(), app).listen(HTTPS_PORT, () => {
    console.log(`HTTPS : https://localhost:${HTTPS_PORT}  (gebruik dit adres op de telefoon voor de camera)`);
    for (const ip of lanAddresses()) console.log(`        https://${ip}:${HTTPS_PORT}`);
  });
}

const shutdown = () => {
  try { db.close(); } catch { /* al dicht */ }
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
