/* Service worker: offline app shell, network-first catalog, cached posters. */
const VERSION = "v5-__BUILD__";   // __BUILD__ is replaced by the deploy workflow, so every deploy updates the worker
const SHELL = `shell-${VERSION}`;
const DATA = "data";
const POSTERS = "posters";
const SHELL_FILES = ["./", "index.html", "styles.css", "app.js", "manifest.webmanifest", "icons/icon.svg", "icons/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((f) => new Request(f, { cache: "reload" })))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((k) => k.startsWith("shell-") && k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

async function networkFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    // no-cache: always revalidate with the server instead of trusting the browser's HTTP cache
    const res = await fetch(req, { cache: "no-cache" });
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === "opaque") {
    await cache.put(req, res.clone());
    if (maxEntries) cache.keys().then((keys) => keys.length > maxEntries && Promise.all(keys.slice(0, keys.length - maxEntries).map((k) => cache.delete(k))));
  }
  return res;
}

self.addEventListener("message", (e) => { if (e.data === "skipWaiting") self.skipWaiting(); });

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.hostname === "image.tmdb.org") return e.respondWith(cacheFirst(req, POSTERS, 1500));
  if (url.origin !== location.origin) return;
  if (url.pathname.includes("/data/")) return e.respondWith(networkFirst(req, DATA));
  // App shell: network-first too, so updates show up on the next load; cache is the offline fallback.
  e.respondWith(networkFirst(req, SHELL));
});
