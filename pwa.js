'use strict';
// =============================================================
//  App instalável (PWA): ícones, manifesto e service worker.
//  Permite "instalar" o site na tela inicial do celular.
// =============================================================
// Desenha o ícone (estrela dourada num círculo) e gera o PNG, sem precisar de arquivos de imagem.
const zlib = require('zlib');
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function inStar(x, y, cx, cy, L, t) {
  const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
  // estrela de 4 pontas: dentro do losango largo ou do losango comprido
  return (dx / L + dy / t <= 1 && dx <= L) || (dx / t + dy / L <= 1 && dy <= L) || (dx <= t && dy <= t && dx + dy <= t * 1.0) ;
}
function drawIcon(size) {
  const SS = 4, bg = [11, 13, 16], gold = [201, 169, 110], star = [232, 211, 162];
  const raw = Buffer.alloc((size * 3 + 1) * size);
  const c = size / 2, R = size * 0.30, w = size * 0.022, L = size * 0.17, t = size * 0.045;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS, py = y + (sy + 0.5) / SS;
        const d = Math.hypot(px - c, py - c);
        const glow = Math.max(0, 1 - Math.hypot(px - c, py - c + size * 0.06) / (size * 0.42)) * 18;
        let col = [bg[0] + glow, bg[1] + glow * 0.8, bg[2] + glow * 0.4];
        if (Math.abs(d - (R - w / 2)) <= w / 2) col = gold;
        if (inStar(px, py, c, c, L, t)) col = star;
        r += col[0]; g += col[1]; b += col[2];
      }
      const o = y * (size * 3 + 1) + 1 + x * 3, n = SS * SS;
      raw[o] = Math.round(r / n); raw[o + 1] = Math.round(g / n); raw[o + 2] = Math.round(b / n);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const ICONS = { '/icon-192.png': 192, '/icon-512.png': 512, '/apple-touch-icon.png': 180 };

const SW = `const CACHE = 'logan-v1';
const SHELL = ['/', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((r) => { if (url.pathname === '/') { const copy = r.clone(); caches.open(CACHE).then((c) => c.put('/', copy)); } return r; })
      .catch(() => caches.match('/')));
    return;
  }
  if (SHELL.includes(url.pathname)) e.respondWith(caches.match(req).then((m) => m || fetch(req)));
});
`;

module.exports = function pwa(app, C) {
  for (const [p, size] of Object.entries(ICONS)) {
    const buf = drawIcon(size);
    app.get(p, (req, res) => res.set('Cache-Control', 'public, max-age=604800').type('png').send(buf));
  }
  app.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json').send(JSON.stringify({
      name: C.businessName,
      short_name: 'Logan Car',
      description: 'Private rides to and from Boston Logan Airport',
      start_url: '/?source=app',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#0b0d10',
      theme_color: '#0b0d10',
      icons: [
        { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }));
  });
  app.get('/sw.js', (req, res) => res.set('Cache-Control', 'no-cache').type('application/javascript').send(SW));
};
