/* Service Worker: アプリ本体と TensorFlow.js をキャッシュしてオフライン起動・高速起動を可能にする。
 * AIモデルは Worker 側で IndexedDB に保存するので、ここではキャッシュしない。
 * ファイルを更新したら VERSION を上げてください。
 */
const VERSION = 'v1.1.0';
const APP_CACHE = `app-${VERSION}`;
const LIB_CACHE = 'lib-tfjs-4.22.0';

const APP_FILES = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/composer.js',
  './js/save.js',
  './js/compare.js',
  './js/viewer.js',
  './js/upscale-worker.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP_CACHE).then((c) => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== APP_CACHE && k !== LIB_CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // TensorFlow.js（バージョン固定なので cache-first）
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.startsWith('/npm/@tensorflow/')) {
    e.respondWith((async () => {
      const cache = await caches.open(LIB_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
    return;
  }

  // 同一オリジン: network-first（更新をすぐ反映）、失敗したらキャッシュ
  if (url.origin === self.location.origin) {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) (await caches.open(APP_CACHE)).put(req, res.clone());
        return res;
      } catch {
        const hit = await caches.match(req, { ignoreSearch: true });
        return hit || caches.match('./index.html');
      }
    })());
  }
});
