/* AutoKal Service Worker — Instant App Shell Cache (Stale-While-Revalidate) */
const CACHE_NAME = "autokal-shell-v5";
const SHELL_ASSETS = [
  "/",
  "/static/styles.css",
  "/static/app.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache authenticated API calls or APK downloads inside the SW
  if (url.pathname.startsWith("/api/")) return;

  // Stale-While-Revalidate for App Shell (HTML, CSS, JS) -> instant load + silent background update
  if (url.pathname === "/" || url.pathname.startsWith("/static/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: false });
        const networkFetch = fetch(req)
          .then((resp) => {
            if (resp && resp.ok && resp.type === "basic") {
              cache.put(req, resp.clone()).catch(() => {});
            }
            return resp;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkFetch);
          return cached;
        }
        const live = await networkFetch;
        return live || new Response("Offline", { status: 503 });
      })
    );
  }
});
