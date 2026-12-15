/// <reference lib="webworker" />
// The service worker: it keeps the app's files, so a board opens with no network after the
// first visit. Bun names the files with hashes, so it keeps no list of them: it reads them
// from the page. Requests to /api never reach it.
declare const self: ServiceWorkerGlobalScope;

const CACHE = "same-page";
const PAGE = "/";

/**
 * Fetches the page and the files it names, and only when all of them are cached does the
 * new page replace the old one: a page opened offline never names a file the cache lacks.
 */
async function refresh() {
  const page = await fetch(PAGE, { cache: "no-store" });
  if (!page.ok) throw new Error(`the page answered ${page.status}`);
  const html = await page.clone().text();
  const files = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(
    (match) => match[1]!,
  );
  const cache = await caches.open(CACHE);
  for (const file of files) {
    // A name with a hash never changes what it names
    if (await cache.match(file)) continue;
    const response = await fetch(file);
    if (!response.ok) throw new Error(`${file} answered ${response.status}`);
    await cache.put(file, response);
  }
  await cache.put(PAGE, page);
  const kept = new Set([PAGE, ...files]);
  for (const request of await cache.keys()) {
    if (!kept.has(new URL(request.url).pathname)) await cache.delete(request);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(refresh().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.origin !== location.origin ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/health"
  ) {
    return;
  }
  if (event.request.mode === "navigate") {
    // From the cache first. The new version, if there is one, takes over the next time
    event.respondWith(
      caches.match(PAGE).then((page) => page ?? fetch(event.request)),
    );
    event.waitUntil(refresh().catch(() => {}));
    return;
  }
  event.respondWith(
    caches.match(url.pathname).then((file) => file ?? fetch(event.request)),
  );
});
