/* J.A.R.V.I.S. service worker — keeps the app shell installable and launchable offline.
 *
 * Rules:
 *  - Never intercept or cache /api/* (guard, chat, SSE, telemetry, presence snapshots must always be live).
 *  - Never touch cross-origin requests (OpenRouter standalone chat, external tiles).
 *  - Navigations: network-first with the cached shell as offline fallback.
 *  - Same-origin static assets: cache-first (Vite emits content-hashed filenames), filling the cache on first use.
 *  - Install precaches the built dashboard shell (/dashboard/ + the hashed JS/CSS/fonts it references) and the
 *    standalone neural-orb HUD at / so the very first offline launch works, not only after a second online visit.
 */
const VERSION = 'jarvis-shell-v10';
const CORE = ['/', '/dashboard/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

async function putUrl(cache, url) {
  try {
    const res = await fetch(url, { cache: 'reload' });
    if (res && res.ok) await cache.put(url, res.clone());
    return res;
  } catch {
    return null;
  }
}

async function precacheShell(cache) {
  await Promise.all(CORE.map((url) => putUrl(cache, url)));
  const htmlRes = await putUrl(cache, '/dashboard/');
  if (!htmlRes || !htmlRes.ok) return;
  let html = '';
  try {
    html = await htmlRes.text();
  } catch {
    return;
  }
  // Every hashed asset referenced by the built dashboard index.html (module script, stylesheet, preloads).
  const assets = new Set();
  for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) assets.add(m[1]);
  const cssFiles = [];
  await Promise.all(
    [...assets].map(async (url) => {
      const res = await putUrl(cache, url);
      if (url.endsWith('.css') && res && res.ok) {
        try {
          cssFiles.push(await res.text());
        } catch {
          /* ignore */
        }
      }
    }),
  );
  // Fonts referenced from the bundled CSS (url(/assets/...woff2)).
  const fonts = new Set();
  for (const css of cssFiles) {
    for (const m of css.matchAll(/url\((['"]?)(\/assets\/[^)'"]+\.(?:woff2?|ttf|svg|png))(?:\?[^)'"]*)?\1\)/g)) fonts.add(m[2]);
  }
  await Promise.all([...fonts].map((url) => putUrl(cache, url)));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => precacheShell(cache))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    const cacheKey = url.pathname.startsWith('/dashboard') ? '/dashboard/' : '/';
    const cachedShell = async () => {
      const cache = await caches.open(VERSION);
      const cached =
        (await cache.match(cacheKey)) ||
        (await cache.match(url.pathname)) ||
        (await cache.match('/dashboard/')) ||
        (await cache.match('/'));
      return cached || new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain' } });
    };
    // Network-first, but do not let a dead private LAN / hotspot address hang the launch for 30-75 s
    // when the phone is away from home on mobile data: fall back to the cached shell after 2.5 s.
    event.respondWith(
      new Promise((resolve) => {
        let settled = false;
        const done = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };
        const timer = setTimeout(() => {
          cachedShell().then(done).catch(() => done(new Response('Offline', { status: 503 })));
        }, 2500);
        fetch(req)
          .then(async (res) => {
            clearTimeout(timer);
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(VERSION).then((c) => c.put(cacheKey, copy)).catch(() => undefined);
              done(res);
              return;
            }
            // Non-OK answers (e.g. GitHub Pages 404 after a site goes private) must not replace the
            // installed shell with an error page — keep launching from the cached HUD instead.
            done(await cachedShell());
          })
          .catch(async () => {
            clearTimeout(timer);
            done(await cachedShell());
          });
      }),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => cached || new Response('', { status: 504 }));
    }),
  );
});
