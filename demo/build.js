'use strict';
// Bouwt één zelfstandig HTML-bestand (demo/dist/demo.html) waarin de hele app in de browser draait.
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const shim = (f) => path.join(__dirname, 'shims', f);

async function main() {
  const result = await esbuild.build({
    entryPoints: [path.join(__dirname, 'entry.js')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"production"', __dirname: '"/"' },
    inject: [shim('buffer-global.js')],
    alias: {
      express: shim('express.js'),
      'node:sqlite': shim('sqlite.js'),
      'node:crypto': shim('crypto.js'),
      'node:path': shim('path.js'),
      'node:fs': shim('fs.js'),
      'node:os': shim('os.js'),
      fs: shim('fs.js'),
      path: shim('path.js'),
      crypto: shim('crypto.js'),
      pdfkit: shim('pdfkit.js'),
      exceljs: 'exceljs/dist/exceljs.min.js',
    },
  });
  const bundle = result.outputFiles[0].text;

  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const index = read('public/index.html');
  const body = index.slice(index.indexOf('<body>') + 6, index.indexOf('<script')).trim();
  const css = read('public/style.css');
  const qr = fs.readFileSync(require.resolve('html5-qrcode/html5-qrcode.min.js'), 'utf8');
  const appJs = read('public/app.js');
  const safe = (js) => js.replace(/<\/script/gi, '<\\/script');

  const demoCss = `
.demobar { display: flex; gap: 10px; align-items: center; justify-content: center; flex-wrap: wrap;
  background: var(--warn-bg); color: var(--warn); font-size: .85rem; padding: 6px 16px; text-align: center; }
.demobar button { min-height: 0; padding: 3px 10px; font-size: .8rem; }
@media (min-width: 1100px) {
  body.withnav .demobar { position: fixed; right: 16px; bottom: 16px; z-index: 40; border-radius: 10px;
    box-shadow: 0 4px 16px rgba(0,0,0,.2); max-width: 420px; }
}`;

  const html = `<title>Magazijnbeheer demo</title>
<style>${css}${demoCss}</style>
<div class="demobar"><span>Demo met voorbeelddata. Wijzigingen blijven alleen in deze browser.</span><button type="button" id="demo-reset">Opnieuw beginnen</button></div>
${body}
<script>${safe(bundle)}</script>
<script>${safe(qr)}</script>
<script>${safe(appJs)}</script>
<script>
(function () {
  var b = document.getElementById('demo-reset'); var armed = false;
  b.addEventListener('click', function () {
    if (!armed) { armed = true; b.textContent = 'Zeker? Klik nogmaals'; setTimeout(function () { armed = false; b.textContent = 'Opnieuw beginnen'; }, 4000); return; }
    window.WMS_DEMO_RESET();
  });
})();
</script>
`;
  fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
  const out = path.join(__dirname, 'dist', 'demo.html');
  fs.writeFileSync(out, html);
  console.log(`${out} (${(html.length / 1e6).toFixed(1)} MB)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
