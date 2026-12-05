const CACHE = 'meme-boy-shell-v1'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg']
self.addEventListener('install', (event) => event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())))
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  // Models and runtime WASM are deliberately lazy: never put large inference files in app-shell cache.
  if (url.pathname.startsWith('/models/') || url.pathname.startsWith('/ort/')) return
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request).catch(() => caches.match('/index.html')))
  else if (url.origin === location.origin) event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)))
})
