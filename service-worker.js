/* ==========================================================================
   SPENDWISE service worker
   --------------------------------------------------------------------------
   This file lives at  /spendwise/service-worker.js  so it can only control
   pages inside /spendwise/. Every address below is built from the worker's own
   scope, so it automatically points at /spendwise/ on GitHub Pages.

   What it does
   - Saves ("caches") the app shell: index.html, manifest.json and the icons.
   - Also saves the two libraries the app needs (Chart.js and jsPDF) and the
     Manrope font, so SPENDWISE can open without internet.
   - When you are online it always tries the network first, so after you push
     a new index.html to GitHub, users get the new version automatically.
   - When you are offline it opens the saved copy. If nothing is saved yet, it
     shows a small friendly "You are offline" page.

   What it never does
   - It never touches or caches Supabase traffic (sign-in and your synced data go
     straight to the network, never through this cache).
   - It never touches localStorage. Your expenses, budgets and settings live in
     the browser's localStorage, which a service worker cannot even read.
   - It never saves anything except the fixed list of files below. CSV files,
     backups, PDF reports and any other request are left completely alone.
   ========================================================================== */

const VERSION = 'v2'; // change to v2, v3... only if you want to force-clear old saved files
const SHELL_CACHE = 'spendwise-shell-' + VERSION;
const CDN_CACHE = 'spendwise-cdn-' + VERSION;

const SCOPE = self.registration.scope; // e.g. https://shivanisethi251530-gif.github.io/spendwise/
const SCOPE_PATH = new URL(SCOPE).pathname; // /spendwise/
const toUrl = (path) => new URL(path, SCOPE).href;

const INDEX_URL = toUrl('index.html');

// The only same-site files that are ever saved.
const SHELL_FILES = [
  INDEX_URL,
  toUrl('manifest.json'),
  toUrl('icons/icon-192.png'),
  toUrl('icons/icon-512.png'),
  toUrl('sync.js'),               // cloud sync engine
  toUrl('supabase-config.js'),    // your public Supabase URL + publishable key
  toUrl('lib/supabase.js')        // Supabase browser library (self-hosted, pinned version)
];

// Libraries that index.html loads from the internet (same links as in index.html).
const CDN_FILES = [
  'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'
];

// The only outside websites this worker is allowed to save files from.
const CDN_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

/* ---------- Install: save the app shell ---------- */
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // Must succeed. If any file is missing, install stops and nothing breaks.
    const shell = await caches.open(SHELL_CACHE);
    await shell.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' })));

    // Nice to have. A failure here is fine; they are saved later on first use.
    const cdn = await caches.open(CDN_CACHE);
    await Promise.allSettled(CDN_FILES.map(async (u) => {
      const res = await fetch(new Request(u, { mode: 'cors', credentials: 'omit' }));
      if (res.status === 200) await cdn.put(u, res);
    }));

    await self.skipWaiting();
  })());
});

/* ---------- Activate: remove old saved files from earlier versions ---------- */
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = [SHELL_CACHE, CDN_CACHE];
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((n) => n.startsWith('spendwise-') && !keep.includes(n))
        .map((n) => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

/* ---------- Fetch: decide what to do for each request ---------- */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // only ever handle plain page/file loads

  const u = new URL(req.url);
  const sameSite = u.origin === self.location.origin;

  // 1) Opening or reloading the app
  if (req.mode === 'navigate' && sameSite && u.pathname.startsWith(SCOPE_PATH)) {
    event.respondWith(handleNavigation(event, req, u));
    return;
  }

  // 2) The other shell files (manifest, icons)
  if (sameSite && SHELL_FILES.includes(u.origin + u.pathname)) {
    event.respondWith(networkFirst(event, req, u.origin + u.pathname));
    return;
  }

  // 3) Chart.js, jsPDF and the Manrope font
  if (CDN_HOSTS.includes(u.hostname) &&
      (u.hostname !== 'cdnjs.cloudflare.com' || u.pathname.startsWith('/ajax/libs/'))) {
    const isFontCss = u.hostname === 'fonts.googleapis.com';
    event.respondWith(cdnCacheFirst(event, u, isFontCss));
    return;
  }

  // 4) Anything else: do nothing, the browser handles it normally.
});

/* ---------- Helpers ---------- */

// Open the app: online -> fresh copy (and save it). Offline -> saved copy.
async function handleNavigation(event, req, u) {
  const cache = await caches.open(SHELL_CACHE);
  const saved = await cache.match(INDEX_URL);
  const network = fetch(req);
  try {
    // If a saved copy exists and the network is very slow, use the saved copy.
    const res = await (saved ? withTimeout(network, 4000) : network);
    const isAppPage = u.pathname === SCOPE_PATH || u.pathname === new URL(INDEX_URL).pathname;
    if (res.ok && isAppPage) event.waitUntil(cache.put(INDEX_URL, res.clone()));
    return res;
  } catch (err) {
    return saved || offlineResponse();
  }
}

// Same-site shell files: try the network, fall back to the saved copy.
async function networkFirst(event, req, key) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) event.waitUntil(cache.put(key, res.clone()));
    return res;
  } catch (err) {
    const saved = await cache.match(key);
    return saved || Response.error();
  }
}

// Libraries and fonts: use the saved copy first (they never change for a given link).
// Google Fonts CSS is quietly refreshed in the background.
async function cdnCacheFirst(event, u, refreshInBackground) {
  const cache = await caches.open(CDN_CACHE);
  const saved = await cache.match(u.href, { ignoreVary: true });

  const fromNetwork = async () => {
    const res = await fetch(new Request(u.href, { mode: 'cors', credentials: 'omit' }));
    if (res.status === 200) await cache.put(u.href, res.clone());
    return res;
  };

  if (saved) {
    if (refreshInBackground) event.waitUntil(fromNetwork().catch(() => {}));
    return saved;
  }
  return fromNetwork(); // offline and never saved: the browser shows its normal "failed to load"
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

// Small built-in page shown only if the app was never saved and there is no internet.
function offlineResponse() {
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="theme-color" content="#0b1b33"><title>SPENDWISE is offline</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
    'background:#0b1b33;color:#e8eef7;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px}' +
    '.box{max-width:420px;text-align:center}.logo{font-weight:800;font-size:22px;letter-spacing:.04em}' +
    '.logo i{font-style:normal;color:#2dd4bf}h1{font-size:24px;margin:18px 0 8px}p{color:#a9bad3;margin:0 0 20px}' +
    'button{background:#2dd4bf;color:#032;border:0;border-radius:8px;padding:10px 18px;font:inherit;font-weight:700;cursor:pointer}' +
    '</style></head><body><div class="box"><div class="logo">SPEND<i>WISE</i></div>' +
    '<h1>You are offline</h1>' +
    '<p>SPENDWISE has not been saved on this device yet. Connect to the internet and open the app once. ' +
    'After that it will open even without internet. Any expenses you already saved are safe on this device.</p>' +
    '<button onclick="location.reload()">Try again</button></div></body></html>';
  return new Response(html, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}
