/* Interpreter PWA service worker.
   Caches only the app shell. API calls always go to the network. */

const CACHE = "interp-shell-v36";
const SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./app.js",
  "./words-es.js",
  "./lesson.js",
  "./book.js",
  "./book/index.json",
  "./book/week1.json",
  "./lame.min.js",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable.png",
  "./apple-touch-icon.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // never touch the Gemini API or anything cross-origin
  if (url.origin !== self.location.origin) return;

  // Network-first for code and config so a deploy lands on the next open.
  // Cache is only the offline fallback. Images stay cache-first below.
  const isCode = /\.(js|html|webmanifest|json)$/.test(url.pathname);
  if (req.mode === "navigate" || isCode || url.pathname.endsWith("/")) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match("./index.html")))
    );
    return;
  }

  // cache-first for static shell assets
  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      return res;
    }))
  );
});
