// Guarda o app no aparelho para funcionar sem internet.
const VERSION = 'leio-v8';
const BIG = 'leio-big-v1';        // motor das vozes naturais (baixado na primeira vez que é usado)
const KEEP = [VERSION, BIG, 'leio-voices-v1', 'leio-kokoro-audio']; // vozes naturais já baixadas ficam guardadas
const ASSETS = [
  './', './index.html', './styles.css', './app.js', './i18n.js', './parsers.js', './db.js', './lang.js', './pronounce.js',
  './neural.js', './tts-worker.js', './voices-piper.json',
  './manifest.webmanifest', './icons/icon.svg', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png',
  './vendor/pdf.min.js', './vendor/pdf.worker.min.js', './vendor/jszip.min.js',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' busca tudo direto do servidor, para não misturar arquivos novos com antigos guardados pelo navegador
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  // apaga só os guardados antigos do Leio principal; os do Leio Teste ("leiot-") ficam
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('leio-') && !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.includes('/teste/')) return; // o Leio Teste tem o próprio guardador
  if (url.pathname.includes('/kokoro/')) return; // áudio Kokoro: direto do site (o iPhone pede pedaços do MP3)
  const big = /\/vendor\/(ort|piper)\//.test(url.pathname);
  e.respondWith((async () => {
    const cache = await caches.open(big ? BIG : VERSION);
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
