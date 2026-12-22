/* Service worker for the TV screen page (scope /s/).

   It keeps a copy of the page and its files, so a screen that restarts while the server or
   the network is down still loads and shows the last board it had (screen.js keeps that in
   localStorage). The network is always tried first; the copy is only a fallback. */
const CACHE = 'headsup-screen-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
        await self.clients.claim();
    })());
});

// Board data and the live connection are never cached: screen.js handles those being down.
const skip = (url) => url.pathname.startsWith('/api/') || (url.pathname.startsWith('/socket.io/') && url.search !== '');

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);
    if (req.method !== 'GET' || url.origin !== self.location.origin || skip(url)) return;
    event.respondWith((async () => {
        const cache = await caches.open(CACHE);
        // The page is stored without its query (?holiday=...), files with theirs.
        const key = req.mode === 'navigate' ? url.origin + url.pathname : req;
        try {
            const res = await fetch(req);
            if (res.ok) {
                cache.put(key, res.clone()).catch(() => {});
                return res;
            }
            // An answer from the crew board server itself is the truth (a screen link that
            // was withdrawn is a 404): pass it on and forget the copy. An error page from
            // something in between (a proxy while the server restarts) is not.
            if (res.headers.get('X-Headsup')) {
                if (res.status === 404 || res.status === 410) cache.delete(key).catch(() => {});
                return res;
            }
            return (await cache.match(key)) || res;
        } catch (err) {
            const hit = await cache.match(key);
            if (hit) return hit;
            throw err;
        }
    })());
});
