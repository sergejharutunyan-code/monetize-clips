// ClipForge service worker: makes the app installable and lets it open offline.
// Pages load network-first (so updates show up at once) with the last copy as
// the offline fallback. Each time a page loads, the scripts and styles it uses
// are saved too, so the saved copy always works offline. Backend routes and
// other sites are never touched.

const CACHE = 'clipforge-v3'

/** Save a fresh copy of the page and every file it references. */
async function saveShell(res) {
  const c = await caches.open(CACHE)
  const html = await res.clone().text()
  await c.put('./', res)
  const files = [...html.matchAll(/(?:src|href)="(\.?\/?(?:assets\/[^"]+|[\w.-]+\.(?:png|svg|webmanifest)))"/g)].map((m) => m[1])
  for (const f of new Set(files)) {
    if (!(await c.match(f, { ignoreVary: true }))) await c.add(f).catch(() => {})
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    fetch('./', { cache: 'no-cache' })
      .then((res) => (res.ok ? saveShell(res) : null))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  const scope = new URL(self.registration.scope).pathname
  if (!url.pathname.startsWith(scope)) return
  const path = url.pathname.slice(scope.length)
  // When the backend serves the app on the same origin, leave its routes alone.
  if (/^(api|media|health)(\/|$)/.test(path)) return

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) event.waitUntil(saveShell(res.clone()).catch(() => {}))
          return res
        })
        .catch(() => caches.match('./', { ignoreVary: true }).then((hit) => hit || Response.error())),
    )
    return
  }

  if (path.startsWith('assets/') || /\.(png|svg|webmanifest)$/.test(path)) {
    event.respondWith(
      // ignoreVary: module scripts are requested with an Origin header the saved copy was not.
      caches.match(req, { ignoreVary: true }).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone()
              event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)))
            }
            return res
          }),
      ),
    )
  }
})
