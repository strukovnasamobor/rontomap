// Elevation for a path.
//
// The terrain model is the steady source: Mapbox Terrain-DEM tiles, fetched and
// decoded here directly, so the map itself is never switched to 3D terrain.
// Without the tiles (offline) a path simply has no elevation yet; it is
// computed once they can be had.

import mapboxgl from "mapbox-gl";

const DEM_ZOOM = 14;
const tileCache = new Map(); // "x/y" -> Promise<{ size, data }>
const DEM_URLS = [
  (x, y) => `https://api.mapbox.com/v4/mapbox.mapbox-terrain-dem-v1/${DEM_ZOOM}/${x}/${y}.pngraw`,
  (x, y) => `https://api.mapbox.com/raster/v1/mapbox.mapbox-terrain-dem-v1/${DEM_ZOOM}/${x}/${y}.webp`,
];
let demUrlIndex = 0;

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
    // Two endpoints serve the same tiles in the same height encoding, and the
    // token has been refused by each of them at different times (401), so
    // each is tried in turn, the one that last worked first.
    const tryUrl = (i) => {
      const tpl = DEM_URLS[(demUrlIndex + i) % DEM_URLS.length];
      const url = `${tpl(x, y)}?access_token=${mapboxgl.accessToken}`;
      return fetch(url).then((r) => {
        if (!r.ok) throw new Error(`DEM tile ${key}: ${r.status}`);
        demUrlIndex = (demUrlIndex + i) % DEM_URLS.length;
        return r.blob();
      });
    };
    const p = tryUrl(0)
      .catch(() => tryUrl(1))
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

// A path's elevation from the terrain model: { source, ascent, descent, min,
// max, profile }, rounded to whole metres, or null when the tiles cannot be
// had (offline) or the line is too short.
export const computeLineElevation = async (line) => {
  if (!line || line.length < 2) return null;
  let profile;
  try {
    profile = await terrainProfile(line);
  } catch {
    return null;
  }
  if (!profile || profile.length < 2) return null;
  const sum = summarize(profile, 3);
  return {
    source: "terrain",
    ascent: Math.round(sum.ascent),
    descent: Math.round(sum.descent),
    min: Math.round(sum.min),
    max: Math.round(sum.max),
    profile: downsample(profile).map(([d, h]) => [Math.round(d), Math.round(h)]),
  };
};

// Identifies the geometry an elevation was computed for: when the path is
// edited the key changes and the elevation is computed again.
export const elevationKey = (line) => {
  if (!line || line.length < 2) return null;
  let len = 0;
  for (let i = 0; i < line.length - 1; i++) len += metres(line[i], line[i + 1]);
  const f = (p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
  return `${line.length}|${Math.round(len)}|${f(line[0])}|${f(line[line.length - 1])}`;
};

// Cumulative distance at each point of the line, in the same metres the
// profile is sampled in, so a distance on the chart and a place on the map
// agree.
export const cumulativeDistances = (line) => {
  const out = [0];
  for (let i = 0; i < line.length - 1; i++) out.push(out[i] + metres(line[i], line[i + 1]));
  return out;
};

// The [lng, lat] point d metres along the line (clamped to its ends).
export const pointAtDistance = (line, cum, d) => {
  if (!line || line.length === 0) return null;
  if (d <= 0) return line[0];
  for (let i = 1; i < line.length; i++) {
    if (d <= cum[i]) {
      const seg = cum[i] - cum[i - 1];
      const t = seg > 0 ? (d - cum[i - 1]) / seg : 0;
      const a = line[i - 1];
      const b = line[i];
      return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    }
  }
  return line[line.length - 1];
};

// The part of the line between distances d0 and d1 (in either order), with
// its ends interpolated.
export const sliceLine = (line, cum, d0, d1) => {
  if (!line || line.length < 2) return [];
  const lo = Math.max(0, Math.min(d0, d1));
  const hi = Math.min(cum[cum.length - 1], Math.max(d0, d1));
  const out = [pointAtDistance(line, cum, lo)];
  for (let i = 0; i < line.length; i++) if (cum[i] > lo && cum[i] < hi) out.push(line[i]);
  out.push(pointAtDistance(line, cum, hi));
  return out;
};

// The profile between distances d0 and d1 (in either order), with its end
// points interpolated.
export const profileRange = (profile, d0, d1) => {
  if (!profile || profile.length === 0) return [];
  const lo = Math.min(d0, d1);
  const hi = Math.max(d0, d1);
  const at = (d) => {
    if (d <= profile[0][0]) return profile[0][1];
    for (let i = 1; i < profile.length; i++) {
      if (d <= profile[i][0]) {
        const [a, ha] = profile[i - 1];
        const [b, hb] = profile[i];
        return b === a ? hb : ha + ((d - a) / (b - a)) * (hb - ha);
      }
    }
    return profile[profile.length - 1][1];
  };
  const out = [[lo, at(lo)]];
  for (const p of profile) if (p[0] > lo && p[0] < hi) out.push(p);
  out.push([hi, at(hi)]);
  return out;
};

// The profile with its heights evened out over windowM metres (a triangular
// weighted average), for drawing: whole-metre heights otherwise make the line
// jagged. The first and last points are kept as they are.
export const smoothProfile = (profile, windowM = 60) => {
  if (!profile || profile.length < 3) return profile || [];
  const half = windowM / 2;
  const out = [profile[0]];
  let lo = 0;
  for (let i = 1; i < profile.length - 1; i++) {
    const d = profile[i][0];
    while (profile[lo][0] < d - half) lo++;
    let sw = 0;
    let sh = 0;
    for (let j = lo; j < profile.length && profile[j][0] <= d + half; j++) {
      const w = 1 - Math.abs(profile[j][0] - d) / (half + 1e-6);
      sw += w;
      sh += w * profile[j][1];
    }
    out.push([d, sw > 0 ? sh / sw : profile[i][1]]);
  }
  out.push(profile[profile.length - 1]);
  return out;
};

// An SVG path through [[x, y], ...] screen points: monotone cubic curves
// (Fritsch–Carlson), smooth but never overshooting between the points.
export const smoothPathD = (pts) => {
  const n = pts.length;
  if (n === 0) return "";
  const f = (v) => v.toFixed(1);
  if (n < 3) return pts.map(([px, py], i) => `${i ? "L" : "M"}${f(px)},${f(py)}`).join(" ");
  const dx = [];
  const m = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1][0] - pts[i][0]);
    m.push(dx[i] > 0 ? (pts[i + 1][1] - pts[i][1]) / dx[i] : 0);
  }
  const t = [m[0]];
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2);
  t.push(m[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i];
    const b = t[i + 1] / m[i];
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      t[i] = k * a * m[i];
      t[i + 1] = k * b * m[i];
    }
  }
  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += ` C${f(pts[i][0] + h)},${f(pts[i][1] + h * t[i])} ${f(pts[i + 1][0] - h)},${f(pts[i + 1][1] - h * t[i + 1])} ${f(pts[i + 1][0])},${f(pts[i + 1][1])}`;
  }
  return d;
};

// Distance along the line of a point on segment idx at fraction t.
export const distanceAtSegment = (line, cum, idx, t) =>
  cum[idx] + t * (cum[Math.min(idx + 1, cum.length - 1)] - cum[idx]);
