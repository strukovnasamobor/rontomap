// Elevation for a traced path.
//
// The terrain model is the steady source: Mapbox Terrain-DEM tiles, fetched and
// decoded here directly, so the map itself is never switched to 3D terrain.
// GPS altitude is the fallback for when those tiles cannot be had (offline):
// collected during the trace, smoothed, and only good enough for rough totals.

import mapboxgl from "mapbox-gl";

const DEM_ZOOM = 14;
const tileCache = new Map(); // "x/y" -> Promise<{ size, data }>

const tileXY = (lng, lat, z) => {
  const n = 2 ** z;
  const latR = (lat * Math.PI) / 180;
  const x = ((lng + 180) / 360) * n;
  const y = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
  return [x, y];
};

const decodePng = async (blob) => {
  const bmp = await createImageBitmap(blob);
  const size = bmp.width;
  let ctx;
  if (typeof OffscreenCanvas !== "undefined") {
    ctx = new OffscreenCanvas(size, bmp.height).getContext("2d", { willReadFrequently: true });
  } else {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = bmp.height;
    ctx = c.getContext("2d", { willReadFrequently: true });
  }
  ctx.drawImage(bmp, 0, 0);
  return { size, data: ctx.getImageData(0, 0, size, bmp.height).data };
};

const loadTile = (x, y) => {
  const key = `${x}/${y}`;
  if (!tileCache.has(key)) {
    // The same endpoint and (lossless) format the map's own terrain uses, so
    // it is allowed wherever the map's tiles are.
    const url = `https://api.mapbox.com/raster/v1/mapbox.mapbox-terrain-dem-v1/${DEM_ZOOM}/${x}/${y}.webp?access_token=${mapboxgl.accessToken}`;
    const p = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`DEM tile ${key}: ${r.status}`);
        return r.blob();
      })
      .then(decodePng);
    // A failed tile is not remembered: the next trace may well be online.
    p.catch(() => tileCache.delete(key));
    tileCache.set(key, p);
  }
  return tileCache.get(key);
};

// Metres above sea level at a point, from the terrain model. Throws when the
// tile cannot be fetched.
export const terrainElevationAt = async (lng, lat) => {
  const [fx, fy] = tileXY(lng, lat, DEM_ZOOM);
  const tx = Math.floor(fx);
  const ty = Math.floor(fy);
  const { size, data } = await loadTile(tx, ty);
  const px = Math.min(size - 1, Math.floor((fx - tx) * size));
  const py = Math.min(size - 1, Math.floor((fy - ty) * size));
  const i = (py * size + px) * 4;
  return -10000 + (data[i] * 65536 + data[i + 1] * 256 + data[i + 2]) * 0.1;
};

const metres = (a, b) => {
  const R = 6371000;
  const toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR;
  const dLng = (b[0] - a[0]) * toR;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
};

// Points every stepM metres along a [lng, lat] line, with their distance along
// it. The line's last point is always included.
export const sampleLine = (line, stepM = 20) => {
  const out = [];
  if (!line || line.length === 0) return out;
  out.push({ d: 0, pos: line[0] });
  let along = 0;
  let next = stepM;
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i];
    const b = line[i + 1];
    const seg = metres(a, b);
    while (seg > 0 && next <= along + seg) {
      const t = (next - along) / seg;
      out.push({ d: next, pos: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] });
      next += stepM;
    }
    along += seg;
  }
  if (out[out.length - 1].d < along) out.push({ d: along, pos: line[line.length - 1] });
  return out;
};

// [[distance, elevation], ...] along the line, from the terrain model.
export const terrainProfile = async (line, stepM = 20) => {
  const pts = sampleLine(line, stepM);
  const hs = await Promise.all(pts.map((p) => terrainElevationAt(p.pos[0], p.pos[1])));
  return pts.map((p, i) => [p.d, hs[i]]);
};

// [[distance, elevation], ...] from GPS samples { d, h, acc } taken during the
// trace: imprecise ones dropped, then a running median over five.
export const gpsProfile = (samples, maxAccM = 15) => {
  const good = (samples || [])
    .filter((s) => Number.isFinite(s.h) && Number.isFinite(s.d) && !(Number.isFinite(s.acc) && s.acc > maxAccM))
    .sort((a, b) => a.d - b.d);
  return good.map((s, i) => {
    const win = good.slice(Math.max(0, i - 2), i + 3).map((w) => w.h).sort((a, b) => a - b);
    return [s.d, win[Math.floor(win.length / 2)]];
  });
};

// Total ascent and descent, counted with hysteresis: a climb or a drop only
// counts once it exceeds thresholdM, so noise below that adds nothing.
export const summarize = (profile, thresholdM = 3) => {
  if (!profile || profile.length === 0) return null;
  let ascent = 0;
  let descent = 0;
  let min = Infinity;
  let max = -Infinity;
  let ref = profile[0][1];
  for (const [, h] of profile) {
    if (h < min) min = h;
    if (h > max) max = h;
    const diff = h - ref;
    if (diff >= thresholdM) { ascent += diff; ref = h; }
    else if (diff <= -thresholdM) { descent -= diff; ref = h; }
  }
  return { ascent, descent, min, max };
};

// At most maxPoints, evenly picked, first and last kept.
export const downsample = (profile, maxPoints = 200) => {
  if (!profile || profile.length <= maxPoints) return profile || [];
  const out = [];
  const step = (profile.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) out.push(profile[Math.round(i * step)]);
  return out;
};

// The record's elevation: terrain first, GPS when terrain is unavailable,
// null when neither gives anything.
export const computeTraceElevation = async (line, gpsSamples) => {
  let source = null;
  let profile = null;
  try {
    profile = await terrainProfile(line);
    source = "terrain";
  } catch {
    profile = gpsProfile(gpsSamples);
    source = profile.length >= 2 ? "gps" : null;
  }
  if (!source || !profile || profile.length < 2) return null;
  const sum = summarize(profile, source === "terrain" ? 3 : 5);
  return {
    source,
    ascent: Math.round(sum.ascent),
    descent: Math.round(sum.descent),
    min: Math.round(sum.min),
    max: Math.round(sum.max),
    profile: downsample(profile).map(([d, h]) => [Math.round(d), Math.round(h)]),
  };
};
