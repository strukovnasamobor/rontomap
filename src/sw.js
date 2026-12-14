// Service worker globals come from eslint.config.js.

const CACHE_VERSION = "v1";
const APP_CACHE = `rontomap-app-${CACHE_VERSION}`;
const TILES_CACHE = "rontomap-tiles";
const DB_NAME = "rontomap_offline";
const DB_VERSION = 1;
const REGIONS_STORE = "regions";

// On the native Android wrapper, map tiles are downloaded and served by a
// native foreground service + a ServiceWorker request interceptor (so they
// survive backgrounding). The SW must NOT cache or store Mapbox tiles there,
// or it would double-store.
//
// NOTE: the "RontoMap-Android/" UA suffix MainActivity sets is only visible to
// the PAGE, not to this service-worker context (confirmed by spike S0). But the
// Android System WebView token "; wv)" IS present in the SW's UA, and regular
// mobile Chrome / installed PWAs don't include it — so we detect the native
// wrapper by that. (The suffix is kept as a secondary signal in case the page
// also runs this code path.)
const SW_UA = (self.navigator && self.navigator.userAgent) || "";
const IS_NATIVE = /;\s?wv\b/i.test(SW_UA) || SW_UA.includes("RontoMap-Android/");
// Spike S0: confirm the SW resolves native correctly. Safe to remove later.
console.info(`[sw] native=${IS_NATIVE} ua=${SW_UA}`);

const PRECACHE_URLS = (self.__WB_MANIFEST || []).map((e) =>
  typeof e === "string" ? e : e.url,
);

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(REGIONS_STORE)) {
        db.createObjectStore(REGIONS_STORE, { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(region) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REGIONS_STORE, "readwrite");
    const store = tx.objectStore(REGIONS_STORE);
    const req = region.id != null ? store.put(region) : store.add(region);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGet(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REGIONS_STORE, "readonly");
    const req = tx.objectStore(REGIONS_STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbGetAll() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REGIONS_STORE, "readonly");
    const req = tx.objectStore(REGIONS_STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbDelete(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(REGIONS_STORE, "readwrite");
    const req = tx.objectStore(REGIONS_STORE).delete(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// The map asks for its labels in the browser's language ("language=hr"),
// while a region downloaded before that was stored without one. Exact first,
// so each language keeps its own tiles; then the same request without the
// language, so those older downloads still answer offline (labels as they
// were downloaded).
async function matchWithoutLanguage(cache, url) {
  try {
    const u = new URL(url, self.location.origin);
    if (!u.searchParams.has("language") && !u.searchParams.has("worldview")) return undefined;
    u.searchParams.delete("language");
    u.searchParams.delete("worldview");
    return await cache.match(normalizeCacheKey(u.toString()));
  } catch {
    return undefined;
  }
}

function normalizeCacheKey(url) {
  try {
    const u = new URL(url, self.location.origin);
    u.searchParams.delete("access_token");
    u.searchParams.delete("sku");
    u.searchParams.delete("fresh");
    u.searchParams.delete("secure");
    u.searchParams.delete("events");
    // Mapbox GL appends sdk=js-3.x (and sometimes optimize=) to style/sprite/
    // glyph/TileJSON requests at runtime; download URLs don't carry these, so
    // strip them or the cached entry won't match the runtime request.
    u.searchParams.delete("sdk");
    u.searchParams.delete("optimize");
    // Collapse retina variants (@2x, @3x) onto the non-retina path so a
    // runtime @2x request hits the cached @1x tile and vice versa.
    u.pathname = u.pathname.replace(/@[23]x(?=\.|$)/, "");
    // Canonicalize Mapbox tile hosts onto api.mapbox.com. Downloads store
    // tiles under the sharded CDN host returned by TileJSON
    // ({a-d}.tiles.mapbox.com), but Mapbox GL JS v3 requests the same tile
    // from api.mapbox.com at runtime — without folding both onto one key,
    // the offline cache lookup misses and we serve a 504.
    if (
      /^([a-d]\.)?tiles\.mapbox\.com$/.test(u.hostname) ||
      u.hostname === "api.mapbox.com"
    ) {
      u.hostname = "api.mapbox.com";
    }
    // Collapse interchangeable raster formats onto .png so a runtime request
    // for any raster variant (.webp, .jpg, .jpg70, .jpg90, .png32, .png64,
    // .png256, etc.) hits whatever raster variant we downloaded. Vector
    // (.vector.pbf/.mvt) and model/array (.glb/.mrt) paths are untouched —
    // their contents are non-fungible.
    u.pathname = u.pathname.replace(/\.(webp|jpe?g|png)\d*$/i, ".png");
    return u.toString();
  } catch {
    return url;
  }
}

// App shell — the minimum set that must be cached before activation so the
// first offline launch can boot. Everything else in PRECACHE_URLS is filled
// in the background after activation to keep install fast (avoids a race
// where the user refreshes while install is still fetching all assets).
const SHELL_URLS = ["/index.html", "/"];

// Fetch a URL and store it without the "redirected" flag. If the server
// redirects (e.g. "/" → "/index.html" via Firebase Hosting's clean URLs),
// the resulting Response has redirected=true, which Chrome refuses to serve
// for navigation requests (redirect mode "manual"). Rebuilding the Response
// from its body strips that flag.
async function cachePutClean(cache, url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const clean = new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  await cache.put(url, clean);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_CACHE);
      await Promise.allSettled(SHELL_URLS.map((u) => cachePutClean(cache, u)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // On native, tiles live in the native store (filesDir), not Cache
      // Storage — so reclaim the SW tile cache (orphaned on existing installs
      // after the switch to native downloads). On web, keep it.
      //
      // Except that "native" here is the "; wv)" user agent, which every
      // Android WebView carries: a host app embedding this map is read as
      // native too, and its tiles ARE in Cache Storage, put there by this
      // worker's own region download. Deleting them would empty its offline
      // map on the next activation - i.e. on every deploy. The regions store
      // is what tells the two apart: it is only written when this worker did
      // the downloading, which the native wrapper never does because it
      // downloads through the TileDownload plugin instead.
      let swOwnsTiles = false;
      try {
        swOwnsTiles = (await dbGetAll()).length > 0;
      } catch {
        // Unreadable store: assume ownership rather than risk deleting tiles
        // that nothing else is holding.
        swOwnsTiles = true;
      }
      const reclaimTiles = IS_NATIVE && !swOwnsTiles;
      await Promise.all(
        keys
          .filter((k) => k !== APP_CACHE && (reclaimTiles || k !== TILES_CACHE))
          .map((k) => caches.delete(k)),
      );

      // Prune stale APP_CACHE entries from previous builds (hashed bundle
      // filenames change every build). Without this, a prior install's
      // service worker can leave the cache holding an index.html that
      // references JS files which no longer exist in the new APK —
      // causing 404s on first launch after an update on Capacitor Android
      // (WebView SW state survives reinstall).
      const cache = await caches.open(APP_CACHE);
      const expected = new Set(
        [...SHELL_URLS, ...PRECACHE_URLS].map((u) =>
          new URL(u, self.location.origin).toString(),
        ),
      );
      const cachedReqs = await cache.keys();
      await Promise.all(
        cachedReqs
          .filter((req) => !expected.has(req.url))
          .map((req) => cache.delete(req)),
      );

      await self.clients.claim();

      // NOTE: do NOT reload clients from here. registerType "autoUpdate" makes
      // vite-plugin-pwa's registerSW already do it, correctly:
      //   wb.addEventListener("activated", e => { if (e.isUpdate) location.reload() })
      // That fires only for a genuine update and uses location.reload(), which
      // preserves the full URL. The previous `client.navigate(client.url)` here
      // fired on first install too (a spurious extra page load on every first
      // visit) and re-navigated to a URL string rather than reloading.

      // Fire-and-forget: fill the rest of the precache without blocking
      // activation. Failures here only degrade offline-readiness.
      Promise.allSettled(
        PRECACHE_URLS.filter((u) => !SHELL_URLS.includes(u)).map((u) =>
          cachePutClean(cache, u),
        ),
      );
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  const isMapboxHost =
    url.hostname === "api.mapbox.com" ||
    url.hostname === "events.mapbox.com" ||
    url.hostname === "tiles.mapbox.com" ||
    url.hostname.endsWith(".tiles.mapbox.com");
  if (isMapboxHost) {
    event.respondWith(handleMapboxRequest(request));
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(handleAppRequest(request));
  }
});

// A glyph range the sweep did not cover (a script nobody's labels use, say).
// Answering the miss with an empty, valid glyph PBF lets the worker finish
// parsing the tile with that text simply absent - whereas a 504 fails the
// whole tile, and every layer drawn from that source vanishes with it.
function isGlyphRequest(url) {
  return /\/fonts\/v1\//.test(url);
}
function emptyGlyphResponse() {
  return new Response(new Uint8Array(0), {
    status: 200,
    headers: { "Content-Type": "application/x-protobuf" },
  });
}

async function handleMapboxRequest(request) {
  if (IS_NATIVE) {
    // Native owns tile storage + offline serving (the ServiceWorker request
    // interceptor returns stored tiles from filesDir). Don't write to Cache
    // Storage here, or it would double-store: just fetch, and let the
    // interceptor answer.
    try {
      return await fetch(request);
    } catch {
      // "; wv)" is in the user agent of EVERY Android WebView, not only this
      // app's own wrapper, so a host app embedding this map in its WebView is
      // read as native too - and it has no interceptor of its own. Its tiles
      // were written to Cache Storage by the region download, so look there
      // before giving up. A wrapper that really does have the interceptor
      // never gets here while the interceptor can answer, and its Cache
      // Storage holds no tiles to find, so this changes nothing for it.
      const cache = await caches.open(TILES_CACHE);
      const cached = await cache.match(normalizeCacheKey(request.url))
        || await matchWithoutLanguage(cache, request.url);
      if (cached) return cached;
      if (isGlyphRequest(request.url)) return emptyGlyphResponse();
      return new Response("", { status: 504, statusText: "Offline" });
    }
  }
  const cache = await caches.open(TILES_CACHE);
  const key = normalizeCacheKey(request.url);
  const cached = await cache.match(key) || await matchWithoutLanguage(cache, request.url);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put(key, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    if (isGlyphRequest(request.url)) return emptyGlyphResponse();
    console.warn(`[sw miss] offline 504: url=${request.url} key=${key}`);
    return new Response("", { status: 504, statusText: "Offline" });
  }
}

// A navigation response carrying redirected=true is refused by Chrome (see
// cachePutClean). Rebuilding from the body strips the flag.
async function stripRedirect(response) {
  if (!response.redirected) return response;
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function handleAppRequest(request) {
  const cache = await caches.open(APP_CACHE);

  if (request.mode === "navigate") {
    // Network-first, cache only as the offline fallback. Serving the cached
    // shell first stranded every client for one load after each deploy: the
    // old index.html references hashed bundles that no longer exist, and
    // Firebase Hosting rewrites those 404s to index.html — so the page dies on
    // "Expected a JavaScript-or-Wasm module script but the server responded
    // with a MIME type of text/html" and renders nothing.
    const ctrl = new AbortController();
    // Don't let a hanging network stall an offline launch.
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const fresh = await fetch(request, { signal: ctrl.signal });
      if (fresh && fresh.ok) {
        cachePutClean(cache, "/index.html").catch(() => {});
        return await stripRedirect(fresh);
      }
    } catch {
      // Offline or too slow — fall through to the cached shell.
    } finally {
      clearTimeout(timer);
    }

    const shell =
      (await cache.match("/index.html")) || (await cache.match("/"));
    if (shell) return shell;
  }

  try {
    return await fetch(request);
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return new Response("Offline", { status: 504 });
  }
}

const cancelledDownloads = new Set();

async function postToClient(source, message) {
  if (source && source.postMessage) {
    source.postMessage(message);
  } else {
    const clients = await self.clients.matchAll();
    clients.forEach((c) => c.postMessage(message));
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || !data.type) return;

  if (data.type === "DOWNLOAD_REGION") {
    event.waitUntil(
      handleDownloadRegion(data.region, data.tileUrls, event.source, {
        isUpdate: !!data.isUpdate,
      }),
    );
  } else if (data.type === "DOWNLOAD_BASE_MAP") {
    event.waitUntil(
      handleDownloadBase(data.region, data.tileUrls, event.source),
    );
  } else if (data.type === "DELETE_REGION") {
    event.waitUntil(
      handleDeleteRegion(data.regionId, data.tileUrls, event.source),
    );
  } else if (data.type === "DELETE_BASE_MAP") {
    event.waitUntil(handleDeleteBase(event.source));
  } else if (data.type === "GET_REGIONS") {
    event.waitUntil(handleGetRegions(event.ports[0]));
  } else if (data.type === "CANCEL_DOWNLOAD") {
    cancelledDownloads.add(data.regionId);
  } else if (data.type === "RENAME_REGION") {
    event.waitUntil(handleRenameRegion(data.regionId, data.name, event.source));
  }
});

const FETCH_TIMEOUT_MS = 25000;
const FETCH_RETRIES = 5;

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url, tag, maxAttempts = FETCH_RETRIES + 1) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
      if (res && res.ok) return res;
      const status = res && res.status;
      lastErr = new Error(`HTTP ${status}`);
      // Fail fast on hard client errors. 401/403 from Mapbox are permanent
      // token-scope failures (e.g. raster tilesets the token can't access),
      // not transient — retrying just wastes time and blocks workers.
      if (status && status >= 400 && status < 500 &&
          status !== 408 && status !== 429) {
        console.warn(`[sw ${tag}] fail http ${status} (no retry): ${url}`);
        throw lastErr;
      }
      // Honor server-supplied Retry-After (seconds) when present.
      const ra = Number(res?.headers?.get("retry-after"));
      if (!Number.isNaN(ra) && ra > 0 && attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, Math.min(ra * 1000, 30000)));
        continue;
      }
      console.warn(`[sw ${tag}] retry ${attempt + 1}/${maxAttempts} http ${status}: ${url}`);
    } catch (err) {
      if (err === lastErr) throw err;
      lastErr = err;
      console.warn(`[sw ${tag}] retry ${attempt + 1}/${maxAttempts} ${err?.name || "err"}: ${url}`);
    }
    if (attempt < maxAttempts - 1) {
      // Exponential backoff with jitter: 500ms, 1s, 2s, 4s, 8s (+ 0..500ms).
      const delay = 500 * Math.pow(2, attempt) + Math.random() * 500;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr || new Error("fetch failed");
}

async function handleDownloadRegion(region, tileUrls, source, opts = {}) {
  const baseTag = opts.isBase ? { isBase: true } : {};
  const logTag = opts.isBase ? "base" : "region";
  const isUpdate = !!opts.isUpdate && region.id != null;
  let regionId = region.id;
  let oldTileUrls = null;
  try {
    if (isUpdate) {
      const existing = await dbGet(regionId);
      oldTileUrls = existing?.tileUrls || [];
    } else {
      const now = Date.now();
      const saved = await dbPut({
        ...region,
        tileUrls,
        sizeBytes: region.sizeBytes || 0,
        createdAt: region.createdAt || now,
        updatedAt: now,
      });
      regionId = typeof saved === "number" ? saved : region.id;
    }

    const cache = await caches.open(TILES_CACHE);
    const total = tileUrls.length;
    let done = 0;
    let failed = 0;
    let totalSize = 0;
    const concurrency = 6;
    let idx = 0;
    const startedAt = Date.now();
    const existingKeys = new Set(
      (await cache.keys()).map((req) => {
        try { return normalizeCacheKey(req.url); } catch { return req.url; }
      }),
    );
    console.info(
      `[sw ${logTag}] download start id=${regionId} total=${total} concurrency=${concurrency} existing=${existingKeys.size}`,
    );
    postToClient(source, {
      type: "DOWNLOAD_PROGRESS",
      regionId,
      done: 0,
      total,
      failed: 0,
      percent: 0,
      complete: false,
      ...baseTag,
    });


    const worker = async (workerIdx) => {
      while (idx < total) {
        if (cancelledDownloads.has(regionId)) {
          console.info(`[sw ${logTag}] worker ${workerIdx} cancel (id=${regionId})`);
          return;
        }
        const myIdx = idx++;
        const url = tileUrls[myIdx];
        const key = normalizeCacheKey(url);
        try {
          if (!existingKeys.has(key)) {
            const res = await fetchWithRetry(url, logTag);
            const bytes = Number(res.headers.get("content-length")) || 0;
            totalSize += bytes;
            existingKeys.add(key);
            cache.put(key, res).catch((err) => {
              failed++;
              console.warn(`[sw ${logTag}] cache.put failed #${myIdx} ${url} — ${err?.message || err}`);
            });
          } else {
            // Resumed: add the cached response's size so totalSize reflects
            // total on-disk bytes for this region, not just bytes fetched now.
            try {
              const cached = await cache.match(key);
              const bytes = Number(cached?.headers.get("content-length")) || 0;
              totalSize += bytes;
            } catch { /* best effort */ }
          }
        } catch (err) {
          failed++;
          console.warn(`[sw ${logTag}] tile failed #${myIdx} ${url} — ${err?.message || err}`);
        }
        done++;
        if (done % 20 === 0 || done === total) {
          const pct = ((done / total) * 100).toFixed(1);
          const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
          console.info(`[sw ${logTag}] progress ${done}/${total} (${pct}%) failed=${failed} elapsed=${elapsed}s`);
          postToClient(source, {
            type: "DOWNLOAD_PROGRESS",
            regionId,
            done,
            total,
            failed,
            percent: (done / total) * 100,
            complete: false,
            ...baseTag,
          });
        }
      }
      console.info(`[sw ${logTag}] worker ${workerIdx} done`);
    };

    await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    const endMsg = `[sw ${logTag}] download end id=${regionId} done=${done}/${total} failed=${failed} bytes=${totalSize} elapsed=${elapsed}s`;
    if (failed > 0) {
      console.warn(`${endMsg} \u26a0 ${failed} tile(s) failed — map will have holes. Re-download to retry.`);
    } else {
      console.info(endMsg);
    }

    if (cancelledDownloads.has(regionId)) {
      cancelledDownloads.delete(regionId);
      if (isUpdate) {
        // Purge only tiles newly fetched by this update — keep everything the old record referenced.
        const oldSet = new Set((oldTileUrls || []).map(normalizeCacheKey));
        const cache = await caches.open(TILES_CACHE);
        const toDelete = tileUrls.filter((u) => !oldSet.has(normalizeCacheKey(u)));
        await Promise.all(toDelete.map((u) => cache.delete(normalizeCacheKey(u))));
        // Old DB row was never overwritten — nothing to restore.
      } else {
        // The tiles go - the user said stop - but the RECORD stays, marked,
        // so the panel can keep a row for the rectangle and the styles that
        // were chosen. Deleting the record threw that work away and left the
        // user to draw it again.
        const cache = await caches.open(TILES_CACHE);
        await Promise.all(tileUrls.map((u) => cache.delete(normalizeCacheKey(u))));
        await dbPut({
          ...region,
          id: regionId,
          tileUrls,
          sizeBytes: 0,
          incomplete: "stopped",
          createdAt: region.createdAt || Date.now(),
          updatedAt: Date.now(),
        });
      }
      postToClient(source, { type: "DOWNLOAD_CANCELLED", regionId });
      return;
    }

    await dbPut({
      ...region,
      id: regionId,
      tileUrls,
      sizeBytes: totalSize,
      // Said out loud rather than left to the spread: a retry's region object
      // comes from the client and may carry the old mark.
      incomplete: null,
      createdAt: region.createdAt || Date.now(),
      updatedAt: Date.now(),
    });

    postToClient(source, {
      type: "DOWNLOAD_PROGRESS",
      regionId,
      done,
      total,
      failed,
      percent: 100,
      complete: true,
      sizeBytes: totalSize,
      ...baseTag,
    });
  } catch (err) {
    // The record was written when the download STARTED, and nothing here used
    // to correct it - so a failed region came back from GET_REGIONS looking
    // complete, with its full tile count and no bytes. Mark it instead. The
    // tiles already fetched are kept: a retry skips keys the cache has, so it
    // picks up where this stopped.
    if (regionId != null && !isUpdate && !opts.isBase) {
      try {
        const partial = await dbGet(regionId);
        if (partial) {
          await dbPut({ ...partial, incomplete: "failed", updatedAt: Date.now() });
        }
      } catch (markErr) {
        console.warn("[sw region] could not mark failed region", markErr);
      }
    }
    postToClient(source, {
      type: "DOWNLOAD_ERROR",
      regionId,
      message: String(err?.message || err),
      ...baseTag,
    });
  }
}

async function handleDownloadBase(region, tileUrls, source) {
  try {
    const all = await dbGetAll();
    const existing = all.find((r) => r.type === "base");
    if (existing) {
      const cache = await caches.open(TILES_CACHE);
      await Promise.all(
        (existing.tileUrls || []).map((u) => cache.delete(normalizeCacheKey(u))),
      );
      await dbDelete(existing.id);
    }
  } catch { /* best effort */ }
  await handleDownloadRegion(
    { ...region, type: "base" },
    tileUrls,
    source,
    { isBase: true },
  );
}

async function handleDeleteBase(source) {
  try {
    const all = await dbGetAll();
    const cache = await caches.open(TILES_CACHE);
    for (const r of all) {
      await Promise.all(
        (r.tileUrls || []).map((u) => cache.delete(normalizeCacheKey(u))),
      );
      await dbDelete(r.id);
    }
    postToClient(source, { type: "BASE_DELETED" });
    postToClient(source, { type: "REGION_DELETED" });
  } catch (err) {
    postToClient(source, {
      type: "DELETE_ERROR",
      message: String(err?.message || err),
    });
  }
}

async function handleDeleteRegion(regionId, tileUrls, source) {
  try {
    let urls = tileUrls;
    if (!urls) {
      const region = await dbGet(regionId);
      urls = region?.tileUrls || [];
    }
    const cache = await caches.open(TILES_CACHE);
    await Promise.all(urls.map((u) => cache.delete(normalizeCacheKey(u))));
    await dbDelete(regionId);
    postToClient(source, { type: "REGION_DELETED", regionId });
  } catch (err) {
    postToClient(source, {
      type: "DELETE_ERROR",
      regionId,
      message: String(err?.message || err),
    });
  }
}

async function handleRenameRegion(regionId, name, source) {
  try {
    const r = await dbGet(regionId);
    if (!r) return;
    await dbPut({ ...r, name });
    postToClient(source, { type: "REGION_RENAMED", regionId, name });
  } catch (err) {
    postToClient(source, {
      type: "RENAME_ERROR",
      regionId,
      message: String(err?.message || err),
    });
  }
}

async function handleGetRegions(port) {
  try {
    const regions = await dbGetAll();
    const stripped = regions.map((region) => {
      // tileUrls stays behind: the page has no use for the full list.
      const { tileUrls: _tileUrls, ...r } = region;
      return r;
    });
    if (port) port.postMessage({ type: "REGIONS", regions: stripped });
  } catch (err) {
    if (port)
      port.postMessage({ type: "ERROR", message: String(err?.message || err) });
  }
}
