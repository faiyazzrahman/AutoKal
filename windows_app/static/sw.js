/* AutoKal Service Worker — Instant App Shell Cache (Stale-While-Revalidate) */
const CACHE_NAME = "autokal-shell-v8";
const SHELL_ASSETS = [
  "/",
  "/static/styles.css",
  "/static/app.js",
];
const APP_PAGE_PATHS = new Set([
  "/",
  "/dialer",
  "/phases",
  "/assign",
  "/followups",
  "/analytics",
  "/team",
]);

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

  // App page navigations (/dialer, /phases, /assign, /followups, /analytics, /team) share the "/" shell cache
  const cleanPath = url.pathname.replace(/\/+$/, "") || "/";
  if (APP_PAGE_PATHS.has(cleanPath)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match("/");
        const networkFetch = fetch(req)
          .then((resp) => {
            if (resp && resp.ok && resp.type === "basic") {
              cache.put("/", resp.clone()).catch(() => {});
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
    return;
  }

  // Stale-While-Revalidate for Static Assets (CSS, JS) -> instant load + silent background update
  if (url.pathname.startsWith("/static/")) {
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
