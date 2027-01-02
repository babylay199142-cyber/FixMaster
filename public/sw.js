/* FixMaster PWA service worker (iOS / browser App View).
 *
 * Safety rules:
 * - API requests (/api/...) are NEVER cached and never intercepted:
 *   account, Gold Coin, Shop, Trade and Multiplayer data always come
 *   straight from the server, exactly as before.
 * - Non-GET requests and cross-origin requests pass through untouched.
 * - Page navigations are network-first, so a new game version is picked
 *   up as soon as the player is online; the cached shell is only an
 *   offline fallback.
 * - The Android APK never registers this worker (see the registration
 *   guard in index.html), so the APK keeps its existing remote-first
 *   behaviour with no service-worker cache in between.
 */
'use strict';

var CACHE_NAME = 'fixmaster-shell-v2';
var SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/fixmaster-icon.png',
  '/vendor/three.min.js'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) { return cache.addAll(SHELL_URLS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (names) {
        return Promise.all(names.map(function (name) {
          return name === CACHE_NAME ? null : caches.delete(name);
        }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

function offlinePage() {
  var html = '<!doctype html><html lang="my"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
    '<title>FixMaster</title></head>' +
    '<body style="margin:0;min-height:100vh;display:grid;place-items:center;' +
    'background:#070b14;color:#f1f5f9;font-family:system-ui,sans-serif;text-align:center;padding:24px">' +
    '<div><h1 style="font-size:22px">FixMaster</h1>' +
    '<p>အင်တာနက် ချိတ်ဆက်မှု မရှိသေးပါ။<br>ချိတ်ဆက်ပြီး ပြန်ဖွင့်ပေးပါ။</p></div>' +
    '</body></html>';
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;

  // Only plain GETs are ever handled; everything else goes to the network.
  if (request.method !== 'GET') return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }

  // Cross-origin (fonts etc.) and every API/admin call: network only,
  // never cached, never answered from cache.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/api/') === 0) return;
  if (url.pathname === '/admin' || url.pathname.indexOf('/admin/') === 0) return;
  if (url.pathname === '/health') return;

  // Page loads: network-first so updates arrive immediately when online;
  // fall back to the cached shell (then a plain offline page) when not.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(function (response) {
          if (response && response.ok) {
            var copy = response.clone();
            caches.open(CACHE_NAME).then(function (cache) {
              cache.put('/index.html', copy);
            });
          }
          return response;
        })
        .catch(function () {
          return caches.match('/index.html').then(function (cached) {
            return cached || offlinePage();
          });
        })
    );
    return;
  }

  // Static shell assets (icons, vendor script, manifest):
  // serve from cache for speed, refresh the cache in the background.
  event.respondWith(
    caches.match(request).then(function (cached) {
      var network = fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(request, copy);
          });
        }
        return response;
      }).catch(function () { return cached; });
      return cached || network;
    })
  );
});
