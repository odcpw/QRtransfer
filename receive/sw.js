// Cache-first service worker so the receiver works with no connectivity.
// Bump VERSION on every deploy that changes any cached file.
var VERSION = 'qrt-v1';
var ASSETS = [
  './',
  'index.html',
  'app.js',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  '../lib/codec.js',
  '../vendor/jsQR.js',
  '../send.html'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(VERSION).then(function (c) { return c.addAll(ASSETS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== VERSION; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(e.request).then(function (resp) {
        if (resp.ok && new URL(e.request.url).origin === location.origin) {
          var clone = resp.clone();
          caches.open(VERSION).then(function (c) { c.put(e.request, clone); });
        }
        return resp;
      });
    })
  );
});
