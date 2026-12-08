const CACHE_VERSION = "v2";
const SHELL_CACHE = `timely-shell-${CACHE_VERSION}`;
const ASSET_CACHE = `timely-assets-${CACHE_VERSION}`;

const PRECACHE_URLS = [
  "/",
  "/manifest.webmanifest",
  "/logo.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
  "/favicon.ico",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) =>
            cache.add(new Request(url, { cache: "reload" })).catch(() => undefined),
          ),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => !keep.has(key)).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

function shouldBypass(url) {
  return (
    url.origin !== self.location.origin ||
    url.pathname === "/sw.js" ||
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/src/") ||
    url.pathname.startsWith("/node_modules/") ||
    url.pathname.startsWith("/__") ||
    url.searchParams.has("t")
  );
}

function offlineFallback() {
  return new Response(
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="theme-color" content="#070e23" />
    <title>Timely — Offline</title>
    <style>
      body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #070e23; color: #f2f5fc; font-family: system-ui, -apple-system, sans-serif; padding: 1.5rem; text-align: center; }
      .card { max-width: 24rem; background: #111a35; border: 1px solid #25335c; border-radius: 1rem; padding: 1.75rem; }
      h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
      p { margin: 0 0 1.25rem; color: #98a5be; font-size: 0.9375rem; line-height: 1.5; }
      button { min-height: 44px; padding: 0.625rem 1.25rem; border: 0; border-radius: 0.75rem; background: #1a61eb; color: #fafcff; font-weight: 600; font-size: 0.9375rem; cursor: pointer; }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>You're offline</h1>
      <p>Timely couldn't reach the network right now. Reconnect and try again.</p>
      <button type="button" onclick="location.reload()">Try again</button>
    </main>
  </body>
</html>`,
    {
      status: 503,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    },
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (shouldBypass(url)) return;

  // Navigation requests: network-first with cached app-shell fallback
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(
              caches.open(SHELL_CACHE).then(async (cache) => {
                await cache.put(request, copy.clone());
                if (url.pathname === "/") {
                  await cache.put("/", copy);
                }
              }),
            );
          }
          return response;
        })
        .catch(async () => {
          const cached = (await caches.match(request)) || (await caches.match("/"));
          return cached || offlineFallback();
        }),
    );
    return;
  }

  // Immutable hashed Vite build assets: cache-first
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            event.waitUntil(caches.open(ASSET_CACHE).then((cache) => cache.put(request, copy)));
          }
          return response;
        });
      }),
    );
    return;
  }

  // Other same-origin static files (manifest, icons, etc.): network-first with cached fallback
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy)));
        }
        return response;
      })
      .catch(async () => (await caches.match(request)) || Response.error()),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
