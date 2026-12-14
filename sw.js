// Offline shell. App files: network first (so updates arrive), fall back to cache.
// Libraries and OCR language data: cache first (large, change rarely). Microsoft Graph / login calls are never cached.
const CACHE = "te-v10";
self.addEventListener("install", e => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  const vendor = u.pathname.includes("/vendor/");
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    if (vendor) {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }
    try {
      // no-cache: always ask the server whether the file changed, so a new version is never mixed with old files
      const r = await (e.request.mode === "navigate" ? fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" }) : fetch(e.request, { cache: "no-cache" }));
      if (r.ok) c.put(e.request, r.clone());
      return r;
    } catch {
      return (await c.match(e.request)) || (await c.match("./index.html"));
    }
  })());
});
