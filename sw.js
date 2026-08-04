/* Minimal service worker: cache the app shell so the site opens instantly
 * (and offline shows the last UI). API calls always go to the network. */
const CACHE = "windcheck-v4";
const SHELL = ["./", "./index.html", "./style.css", "./app.js", "./map.html", "./map.js", "./fields.js", "./icon.svg", "./manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return; // APIs and map tiles: network only

  e.respondWith((async () => {
    try {
      /* Bypass the HTTP cache. A plain fetch() here would hand back GitHub
       * Pages' stale copy and then store it, hiding new deploys from anyone
       * who already has the site installed. */
      const fresh = await fetch(new Request(url.href, { cache: "no-cache", credentials: "same-origin" }));
      if (fresh && fresh.ok) (await caches.open(CACHE)).put(e.request, fresh.clone());
      return fresh;
    } catch {
      return (await caches.match(e.request)) || Response.error();
    }
  })());
});
