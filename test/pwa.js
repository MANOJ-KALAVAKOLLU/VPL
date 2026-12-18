// PWA + UI asset checks. Usage: node test/pwa.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const PORT = 5301 + Math.floor(Math.random() * 200);
const base = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const assert = (c, m) => { if (!c) throw new Error('ASSERT: ' + m); };

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', ADMIN_PASSWORD: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => process.stdout.write('[srv] ' + d));
  srv.stderr.on('data', d => process.stderr.write('[srv!] ' + d));
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { await sleep(100); try { up = (await fetch(base + '/')).ok; } catch {} }
  assert(up, 'server up');
  try {
    // manifest
    const mRes = await fetch(base + '/manifest.webmanifest');
    assert(mRes.status === 200, 'manifest 200');
    const ct = mRes.headers.get('content-type') || '';
    assert(/manifest\+json|application\/json/.test(ct), 'manifest content-type: ' + ct);
    const manifest = await mRes.json();
    assert(manifest.name && manifest.short_name === 'VPL' && manifest.start_url === '/' && manifest.display === 'standalone', 'manifest fields');
    assert(manifest.theme_color === '#1F5F3A' && manifest.background_color === '#1F5F3A', 'manifest colors');
    const sizes = manifest.icons.map(i => i.sizes + ':' + i.purpose);
    assert(sizes.includes('192x192:any') && sizes.includes('512x512:any') && sizes.includes('512x512:maskable'), 'manifest icons ' + sizes);
    for (const icon of manifest.icons) {
      const r = await fetch(base + icon.src);
      assert(r.status === 200, 'icon served ' + icon.src);
      const buf = Buffer.from(await r.arrayBuffer());
      assert(buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'valid PNG ' + icon.src);
      const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
      assert(icon.sizes === `${w}x${h}`, `${icon.src} is really ${w}x${h}`);
    }
    const apple = await fetch(base + '/icons/apple-touch-icon.png');
    assert(apple.status === 200, 'apple touch icon served');
    console.log('ok: manifest + PNG icons (192 any, 512 any, 512 maskable, apple-touch)');

    // service worker
    const swRes = await fetch(base + '/sw.js');
    assert(swRes.status === 200, 'sw.js 200');
    const sw = await swRes.text();
    assert(sw.includes("addEventListener('install'") && sw.includes("addEventListener('fetch'") && sw.includes('caches.open'), 'service worker handlers');
    assert(sw.includes("url.pathname.startsWith('/api/')"), 'SW keeps API network-only');
    assert(fs.existsSync(path.join(__dirname, '..', 'public', 'sw.js')), 'sw at root scope');
    console.log('ok: service worker served at /sw.js');

    // app shell wiring
    const html = await (await fetch(base + '/')).text();
    assert(html.includes('<link rel="manifest" href="/manifest.webmanifest">'), 'manifest linked');
    assert(html.includes('name="theme-color"'), 'theme-color meta');
    assert(html.includes('apple-touch-icon'), 'apple touch icon link');
    assert(html.includes('/icons/icon-192.png'), 'favicon link');
    assert(html.includes("navigator.serviceWorker.register('/sw.js')"), 'SW registration');
    assert(html.includes('beforeinstallprompt') && html.includes('installApp()'), 'install prompt wiring');
    assert(html.includes('id="soldFx"') && html.includes('@keyframes stampIn') && html.includes("s.on('sold'"), 'SOLD animation');
    assert(html.includes('shareTeam') && html.includes('shareSummary') && html.includes('navigator.share') && html.includes('VPLSummary'), 'share wiring');
    const sum = await fetch(base + '/summary.js');
    assert(sum.status === 200, 'summary.js served');
    console.log('ok: app shell wires manifest, SW, install prompt, SOLD animation, share');

    // summary.js must not expose internal ids in generated text
    const VPLSummary = require('../public/summary.js');
    const sample = { teams: [{ name: 'Team A', squad: [{ id: 99, name: 'Player X', role: 'BAT', foreign: 0, base: 100, price: 250 }] }, { name: 'Team B', squad: [] }], unsold: [{ id: 5, name: 'Nobody' }] };
    const txt = VPLSummary.fullText(sample);
    assert(txt.includes('Player X ₹250') && txt.includes('Team A') && txt.includes('Unsold: 1') && !txt.includes('99') && !txt.includes('id'), 'summary text clean');

    // admin disabled when ADMIN_PASSWORD is unset
    const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: '' }) });
    assert(login.status === 503, 'admin disabled without ADMIN_PASSWORD');
    console.log('ok: summary text + admin disabled without password');
    console.log('TASK5 PWA OK');
  } finally { srv.kill(); }
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
