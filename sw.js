// Guarda o app no aparelho para funcionar sem internet.
const VERSION = 'leio-v5';
const KEEP = [VERSION, 'leio-voices-v1']; // vozes naturais já baixadas ficam guardadas para uma próxima versão
const ASSETS = [
  './', './index.html', './styles.css', './app.js', './i18n.js', './parsers.js', './db.js', './lang.js', './pronounce.js',
  './manifest.webmanifest', './icons/icon.svg', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png',
  './vendor/pdf.min.js', './vendor/pdf.worker.min.js', './vendor/jszip.min.js',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' busca tudo direto do servidor, para não misturar arquivos novos com antigos guardados pelo navegador
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
      throw err;
    }
  })());
});
