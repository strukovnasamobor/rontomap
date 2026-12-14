import "./Map.css";
import PageFixedLayout from "../components/PageFixedLayout";
import Fullscreen from "../plugins/Fullscreen";
import ExternalBrowser from "../plugins/ExternalBrowser";
import PowerStatus from "../plugins/PowerStatus";
import OfflineRouting from "../plugins/OfflineRouting";
import TileDownload from "../plugins/TileDownload";
import RecordingNotification from "../plugins/RecordingNotification";
import { calculateTileUrls, estimateOfflineDownload, recordActualDownload, setTileLanguage } from "../utils/offlineTiles";
import { suggestRegions as suggestGeofabrikRegions, headPbfSize, formatBytes as formatBytesGeofabrik, pbfUrlForRegion } from "../utils/geofabrikIndex";
import { useIonViewWillEnter, IonAlert, IonIcon } from "@ionic/react";
import {
  locateOutline,
  rocketOutline,
  navigateOutline,
  downloadOutline,
  closeOutline,
  searchOutline,
  pauseOutline,
  layersOutline,
  addOutline,
  removeOutline,
  playOutline,
  stopOutline,
  textOutline,
  radioOutline,
  chevronUpOutline,
  chevronDownOutline,
  arrowBackOutline,
  locationOutline,
  pinOutline,
  analyticsOutline,
  mapOutline,
  refreshOutline,
  trashOutline,
  globeOutline,
  earthOutline,
  shareSocialOutline,
  filterOutline,
  calendarNumberOutline,
  stopwatchOutline,
  createOutline,
  pencilOutline,
  walkOutline,
  bicycleOutline,
  carOutline,
  gitMergeOutline,
  eyeOutline,
  eyeOffOutline,
  folderOpenOutline,
  duplicateOutline,
  ribbon,
  ribbonOutline,
  saveOutline,
  checkboxOutline,
  squareOutline,
  linkOutline,
  documentOutline,
  ellipsisVerticalOutline,
} from "ionicons/icons";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useDoubleTap } from "use-double-tap";
import { useSwipeable } from "react-swipeable";
import mapboxgl from "mapbox-gl";
import {
  computeLineElevation,
  elevationKey,
  cumulativeDistances,
  pointAtDistance,
  distanceAtSegment,
  sliceLine,
  profileRange,
  summarize,
  smoothProfile,
  smoothPathD,
  downsample,
} from "../services/elevation";
import "mapbox-gl/dist/mapbox-gl.css";
import MapboxGeocoder from "@mapbox/mapbox-gl-geocoder";
import "@mapbox/mapbox-gl-geocoder/dist/mapbox-gl-geocoder.css";
import { StatusBar } from "@capacitor/status-bar";
import { Geolocation } from "@capacitor/geolocation";
import { Capacitor, registerPlugin } from "@capacitor/core";
const BackgroundGeolocation = registerPlugin("BackgroundGeolocation");
import { App as CapApp } from "@capacitor/app";
import { Share } from "@capacitor/share";
import { Keyboard } from "@capacitor/keyboard";
import polyline from "@mapbox/polyline";
import { db } from "../../firebase";
import { collection, addDoc, doc, getDoc, getDocFromCache, getDocFromServer, serverTimestamp } from "firebase/firestore";
import { collectFeatures, collectScoped, collectMarker, collectPath, materializeFeatures, materializePathFromShape } from "../services/io/converters/rontoJson";
import { importFeatures, importFromContent, exportFeatures } from "../services/io";

// Offline, getDoc() first waits for a backend that cannot answer - up to
// Firestore's 10s online-state timeout - before it looks in the local cache.
// When the browser already knows it is offline, ask the cache directly and
// only fall back to the normal read if the cache holds nothing.
const readFeaturesCollection = (collectionId) => {
  const ref = doc(db, "featuresCollections", collectionId);
  if (!navigator.onLine) return getDocFromCache(ref).catch(() => getDoc(ref));
  return getDoc(ref);
};

// The embedded map's read: whatever the local cache holds is drawn straight
// away, then the server is asked in the background. navigator.onLine cannot be
// trusted for this - an Android WebView on mobile data with no signal still
// reports true, and getDoc() then sat out the 10s timeout before drawing the
// cached path. onData(data) runs for the cached copy, and again only if the
// server's copy differs from it; onFail() only when neither read found the doc.
const loadFeaturesCollection = (collectionId, onData, onFail) => {
  const ref = doc(db, "featuresCollections", collectionId);
  let cachedJson = null;

  const fromServer = () =>
    getDocFromServer(ref).then(
      (snap) => {
        if (!snap.exists()) {
          if (cachedJson === null) onFail?.();
          return;
        }
        const data = snap.data();
        if (JSON.stringify(data) === cachedJson) return;
        onData(data);
      },
      (err) => {
        // With the cached copy already on the map, offline is not a failure.
        if (cachedJson === null) onFail?.(err);
        else console.log("featuresCollection > server refresh skipped:", collectionId, err?.code || err);
      },
    );

  getDocFromCache(ref)
    .then((snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      cachedJson = JSON.stringify(data);
      onData(data);
    })
    .catch(() => {})
    .finally(fromServer);
};

// base64url helpers (no padding, URL-safe)
const b64uEncode = (s) =>
  btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uDecode = (s) =>
  decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4))));

// decodeURIComponent throws URIError on a stray "%" (e.g. a name like "50% uspon"
// that has already been decoded once). Never let one bad value abort an import.
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// Raw (still percent-encoded) values for a repeated query param. URLSearchParams
// decodes eagerly, which is wrong for `sight=<seg>-<t>-<name>-<desc>`: hyphens
// inside the name/description are escaped as %2D precisely so they survive the
// split("-"), and eager decoding turns them back into separators.
// `query` defaults to the live URL so existing callers are unaffected; the link
// importer passes the query it was handed instead.
const getRawQueryValues = (name, query = window.location.search.slice(1)) => {
  if (!query) return [];
  const out = [];
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    if ((eq >= 0 ? pair.slice(0, eq) : pair) === name) out.push(eq >= 0 ? pair.slice(eq + 1) : "");
  }
  return out;
};

// A snapped path shows the icon of its travel mode; a free-drawn one keeps the
// generic route icon.
const pathIconFor = (snap) =>
  snap === "foot" ? walkOutline
  : snap === "bike" ? bicycleOutline
  : snap === "car" ? carOutline
  : analyticsOutline;

/**
 * The trail to whatever is on screen: $root, the collection, and in the detail
 * panel the feature itself — a sight adds its path before it. The last step is
 * where you already are, so it reads as text; every earlier one is a link.
 *
 * @param {{icon: string, label: string, onClick?: Function}[]} segments
 */
function CollectionCrumb({ segments }) {
  return (
    <div className="panel-list-crumb">
      {segments.map((seg, i) => {
        const current = i === segments.length - 1;
        // A step with nowhere to go reads as text, not as a dead link — the
        // folded-away middle of a deep trail is one of those.
        const link = !current && !!seg.onClick;
        // Bold marks where you are; a folded step is neither bold nor a link.
        const mod = current ? " panel-crumb-current" : link ? " panel-crumb-link" : "";
        return (
          <Fragment key={i}>
            {i > 0 && <span className="panel-crumb-sep">/</span>}
            <span
              className={`panel-crumb-seg${mod}`}
              onClick={link ? seg.onClick : undefined}
              role={link ? "button" : undefined}
            >
              {seg.icon && <IonIcon icon={seg.icon} />}
              <span>{seg.label}</span>
            </span>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * An unlimited-depth trail costs more of the sticky bar than it earns past a
 * few steps. The ends carry the meaning — the one-tap way out, and where you
 * are — so the middle folds into a single inert step. Nothing becomes
 * unreachable: stepping to the nearest shown ancestor reveals its own trail.
 * Five is the pre-nesting worst case ($root / folder / path / sight), left
 * alone on purpose.
 */
const collapseCrumb = (segments) =>
  segments.length <= 5
    ? segments
    : [segments[0], { label: "…" }, ...segments.slice(-3)];

/**
 * "Walk" -> "Walk (2)" -> "Walk (3)". `taken` is the sibling names the copy has
 * to stand apart from, so a marker only competes with markers in its folder,
 * and a folder with the folders beside it.
 */
const uniqueName = (base, taken) => {
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base} (${n})`;
  return name;
};

// The mode shown for a path — its icon and its info line. A recording's mode is
// a label only, kept out of roadSnap so nothing ever routes the trail that was
// actually walked — roadSnap still means "this geometry is routed".
const pathDisplayMode = (p) => p?.roadSnap ?? p?._pathRecordingMode ?? null;

// Does the filter admit this path's travel mode? Used by BOTH the features list
// and applyFeatureVisibility - the map shows what the list shows, so a single
// test keeps them from drifting apart.
const pathModeAllowed = (filter, p) => filter?.modes?.[pathDisplayMode(p) ?? "free"] !== false;

/**
 * One share link's worth of URL, decoupled from window.location so the same
 * import code can run for the boot URL and for a deep link handed to a live
 * page. `search` / `hash` are the RAW, still percent-encoded forms — exactly
 * what window.location.search / window.location.hash would return.
 */
const makeLinkSource = (search, hash) => {
  const rawQuery = (search || "").replace(/^\?/, "");
  const params = new URLSearchParams(rawQuery);
  return {
    get: (name) => params.get(name),
    has: (name) => params.has(name),
    raw: (name) => getRawQueryValues(name, rawQuery),
    rawHash: (hash || "").replace(/^#/, ""),
  };
};

// Notify the embedding page about interactions inside the iframe.
// Only used in embedded mode; the payload is public map data, so it goes to
// any parent origin (the embed code can live on any site).
const postEmbeddedEvent = (type, payload) => {
  if (window.parent === window) return;
  try {
    window.parent.postMessage({ source: "rontomap", type, ...payload }, "*");
  } catch (err) {
    console.error("postEmbeddedEvent > postMessage failed:", err);
  }
};

// A marker placed by another app can carry that app's own id as JSON in its
// description — samobornt keys its sights that way, and asks for them back by
// id. The value may arrive already parsed, as a JSON string, or as JSON sitting
// inside other text, so each of those is unwrapped before the id is read.
const sightIdFromDescription = (description) => {
  let data = description;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      const braced = data.match(/\{[\s\S]*\}/);
      if (!braced) return null;
      try {
        data = JSON.parse(braced[0]);
      } catch {
        return null;
      }
    }
  }
  if (typeof data !== "object" || data === null) return null;

  const id = data.id ?? data.sightId ?? data.sight;
  return id === undefined || id === null ? null : String(id);
};

// Snapped-segment type code mapping (used in path URL extras blob)
const SEG_TYPE_TO_CODE = { snapped: "s", offset: "o", fallback: "f", direct: "d" };
const CODE_TO_SEG_TYPE = { s: "snapped", o: "offset", f: "fallback", d: "direct" };

// Set Mapbox access token
mapboxgl.accessToken = "pk.eyJ1IjoiYXVyZWxpdXMtemQiLCJhIjoiY21rcXA3cXh2MHNpZDNjcXl1a3MzbW8zciJ9.JO4VSTN6-0vRtWW0YKjlAg";

const MAP_STYLE_IDS = {
  rontomap_streets_light: "cmjmktkev00cc01sb0a6ff4i5",
  rontomap_streets_dark: "cmjmqcp3b000101r2g5vb6bse",
  rontomap_satellite: "cmefvgizo00ul01sc2rek321h",
};

const OFFLINE_MAX_ZOOM = 16;
const BASE_MAP_MAX_ZOOM = 2;
const REGION_MIN_ZOOM = 3;
const WORLD_BOUNDS = { north: 85.05, south: -85.05, east: 179.9999, west: -179.9999 };
const BASE_MAP_VERSION = 12;

const buildBaseMapStyleConfigs = () => [
  { styleId: MAP_STYLE_IDS.rontomap_streets_light, minZoom: 0, maxZoom: BASE_MAP_MAX_ZOOM },
  { styleId: MAP_STYLE_IDS.rontomap_streets_dark, minZoom: 0, maxZoom: BASE_MAP_MAX_ZOOM },
  { styleId: MAP_STYLE_IDS.rontomap_satellite, minZoom: 0, maxZoom: BASE_MAP_MAX_ZOOM },
];

const buildOfflineStyleConfigs = () => [
  { styleId: MAP_STYLE_IDS.rontomap_streets_light, minZoom: REGION_MIN_ZOOM, maxZoom: OFFLINE_MAX_ZOOM },
  { styleId: MAP_STYLE_IDS.rontomap_streets_dark,  minZoom: REGION_MIN_ZOOM, maxZoom: OFFLINE_MAX_ZOOM },
];

const expectedOfflineMaxZoom = () => OFFLINE_MAX_ZOOM;

const formatBytes = (bytes) => {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
};

// Ramer-Douglas-Peucker simplification (~5m tolerance)
const UNDO_MS = 5000;
// The collection the features list was last standing in, restored on reload.
const OPEN_COLLECTION_KEY = "rontomap_open_collection";

// About's keyboard line: Mapbox's own arrow/+/- handler plus the WASD mirror.
const KEYBOARD_HELP =
  "Keyboard: Arrow keys or W A S D move the map, Shift + arrows or W A S D rotate and tilt, + / − zoom.";

// Metric or imperial. A choice made on the scale ruler is stored and wins;
// otherwise the device region decides - the US, the UK, Liberia and Myanmar
// measure road distance in miles (the UK gets feet for short distances and
// elevation too, the same as the US).
const UNITS_KEY = "rontomap_units";
const detectUnits = () => {
  try {
    const stored = localStorage.getItem(UNITS_KEY);
    if (stored === "metric" || stored === "imperial") return stored;
  } catch { /* storage blocked */ }
  const tags = [...(navigator.languages || []), navigator.language];
  try { tags.push(Intl.DateTimeFormat().resolvedOptions().locale); } catch { /* old engine */ }
  const tag = tags.find((t) => t && /[-_][A-Za-z]{2}\b/.test(t));
  const region = tag ? (tag.match(/[-_]([A-Za-z]{2})\b/)?.[1] || "").toUpperCase() : "";
  return ["US", "GB", "LR", "MM"].includes(region) ? "imperial" : "metric";
};
const FT_PER_M = 3.28084;

// Contour lines are the styles' own (green, from Mapbox Terrain v2, shown
// from z15 when the map is tilted). Their labels are written in metres in the
// style, since the data is metric only (`ele` in metres), so imperial
// converts the label: feet read as 328 ft, 361 ft... rather than round numbers.
const CONTOUR_LABELS = "contours-label";
const contourLabel = (units) =>
  units === "imperial"
    ? ["concat", ["to-string", ["round", ["*", ["get", "ele"], FT_PER_M]]], " ft"]
    : ["concat", ["to-string", ["get", "ele"]], " m"];
// Called by the units effect and again after every style load, which brings
// the style's metric labels back.
function setContourUnits(map, units) {
  if (map?.getLayer?.(CONTOUR_LABELS)) map.setLayoutProperty(CONTOUR_LABELS, "text-field", contourLabel(units));
}
const M_PER_MI = 1609.344;

// How close the user has to stand to the point a trace starts, resumes at, or
// ends at. One rule for all three, so a trace can't be joined out of nowhere.
const TRACE_NEAR_M = 10;

// GPS outages while navigating or tracing - a tunnel, mostly. A fix less
// precise than this is a phone guessing (cell or wifi positions, a drifting
// last fix) and moves nothing: no progress, no off-path, no lost point.
const TRACE_MAX_ACCURACY_M = 25;
// This long without a usable fix and the user is told the signal is gone.
const GPS_LOST_MS = 8000;
// A free path has no router estimate: once this much time and distance have
// shown the user's pace, the time left is estimated at it.
const FREE_ETA_MIN_S = 30;
const FREE_ETA_MIN_M = 30;
// How close to the destination, along the route, a navigation counts as
// arrived and finishes by itself.
const NAV_ARRIVE_M = 20;
const NAV_ARRIVE_CAR_M = 35;
// Why there is no location while following a route or trace, as the info box
// and the notification name it: what the device said (location switched off,
// permission taken away) outranks the plain fact that fixes stopped coming.
const noLocationLabel = (trackStatus, gpsLost) =>
  trackStatus === "locoff" ? "Location off"
    : trackStatus === "noperm" ? "No location permission"
      : gpsLost || trackStatus === "gps" ? "GPS lost"
        : null;

// The first Android build (versionCode) whose offline tile store answers a
// labelled request ("language=hr") from a region downloaded without one.
const MAP_LANGUAGE_MIN_BUILD = 13;

// Following the user with the bearing keeps them this far below the centre.
const FOLLOW_BEARING_OFFSET_Y = 120;
// Whether lngLat is far from where the followed view keeps the user (the
// centre, offsetY px lower): more than a third of the screen. Then the camera
// jumps to it rather than gliding across the map.
const userFarFromView = (map, lngLat, offsetY) => {
  try {
    const c = map.getContainer();
    const at = map.project(map.getCenter());
    const p = map.project(lngLat);
    return Math.hypot(p.x - at.x, p.y - (at.y + offsetY)) > Math.min(c.clientWidth, c.clientHeight) / 3;
  } catch {
    return false;
  }
};
// When the signal comes back further along the line, the stretch skipped is
// taken as walked if it could have been covered in the time lost, at this
// speed (m/s) for the path's travel mode. Further than that is a shortcut.
const GAP_MAX_SPEED = { foot: 3, bike: 12, car: 40 };
const GAP_SLACK_M = 30;


const RDP_TOLERANCE = 0.00005;
const rdpSimplify = (coords, tolerance) => {
  if (coords.length <= 2) return coords;
  const [x1, y1] = coords[0];
  const [x2, y2] = coords[coords.length - 1];
  const dx = x2 - x1,
    dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let maxDist = 0,
    maxIdx = 0;
  for (let i = 1; i < coords.length - 1; i++) {
    const [px, py] = coords[i];
    const t = len2 === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / len2;
    const qx = x1 + t * dx,
      qy = y1 + t * dy;
    const d = (px - qx) ** 2 + (py - qy) ** 2;
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > tolerance * tolerance) {
    const left = rdpSimplify(coords.slice(0, maxIdx + 1), tolerance);
    const right = rdpSimplify(coords.slice(maxIdx), tolerance);
    return [...left.slice(0, -1), ...right];
  }
  return [coords[0], coords[coords.length - 1]];
};

// Serialize snappedSegments for Firestore (coords: [[lng,lat]] → [{lng,lat}])
const serializeSnappedSegments = (segments) =>
  segments.map((seg) => ({
    type: seg.type,
    coords: (seg.type === "snapped" ? rdpSimplify(seg.coords, RDP_TOLERANCE) : seg.coords).map(([lng, lat]) => ({
      lng,
      lat,
    })),
  }));

// Deserialize snappedSegments from Firestore ({lng,lat} → [lng,lat])
// Remap legacy "direct" correction segments (adjacent to "snapped") to "offset"
const deserializeSnappedSegments = (segments) =>
  segments.map((seg, i, arr) => ({
    type:
      seg.type === "direct" &&
      ((i > 0 && arr[i - 1].type === "snapped") || (i < arr.length - 1 && arr[i + 1].type === "snapped"))
        ? "offset"
        : seg.type,
    coords: seg.coords.map((c) => [c.lng, c.lat]),
  }));

// Rename modal — replaces IonAlert for both feature and region renames.
// IonAlert's focus-trap was reliably stealing focus from the input on
// Chrome and Android; a plain React-controlled modal with a ref'd <input>
// gives us guaranteed focus + text-selection + soft-keyboard behavior.
// clearsField: Clear only empties the field and keeps the dialog open, for a
// prompt where an empty answer means nothing (a pasted link), not "no name".
function RenameModal({ isOpen, title, initialValue, onCancel, onClear, onSave, isDark, placeholder, multiline, maxLength, clearsField }) {
  const inputRef = useRef(null);
  const [charCount, setCharCount] = useState(0);
  const [centerY, setCenterY] = useState(null);

  // Focus + select-all + raise soft keyboard once the input is mounted.
  // Uncontrolled input: defaultValue is the DOM value from first paint, so
  // setSelectionRange can select the pre-filled text on the very first open.
  useEffect(() => {
    if (!isOpen) return;
    setCharCount((initialValue || "").length);
    const raf = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      try { input.setSelectionRange(0, (input.value || "").length); }
      catch { input.select?.(); }
      if (Capacitor.isNativePlatform()) {
        Keyboard.show().catch(() => { /* plugin may refuse silently */ });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [isOpen, initialValue]);

  // Track the center of the visual viewport so the modal sits in the middle
  // of the visible band above the soft keyboard (rather than relative to the
  // whole window, which the keyboard partially covers). On the web this is what
  // reports the keyboard: the page itself must not move for it (the viewport
  // meta asks for interactive-widget=resizes-visual), and only the visual
  // viewport shrinks.
  useEffect(() => {
    if (!isOpen) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => setCenterY(vv.offsetTop + vv.height / 2);
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, [isOpen]);

  // In the native shell the WebView is deliberately never resized by the
  // keyboard (Keyboard resize: "none"), so nothing above can tell where the
  // keyboard is — the visual viewport stays full height and would centre this
  // modal underneath it. The plugin's own events carry the height instead.
  useEffect(() => {
    if (!isOpen || !Capacitor.isNativePlatform()) return;
    let shown = null;
    let hidden = null;
    const onShow = (info) => {
      const h = info?.keyboardHeight || 0;
      setCenterY(h > 0 ? (window.innerHeight - h) / 2 : null);
    };
    const onHide = () => setCenterY(null);
    Keyboard.addListener("keyboardWillShow", onShow).then((h) => { shown = h; }).catch(() => {});
    Keyboard.addListener("keyboardWillHide", onHide).then((h) => { hidden = h; }).catch(() => {});
    return () => {
      shown?.remove();
      hidden?.remove();
    };
  }, [isOpen]);

  // Multiline: Enter inserts a newline inside the textarea, but if the
  // textarea is not focused (e.g. the user tabbed/clicked out) Enter should
  // behave like pressing OK.
  useEffect(() => {
    if (!isOpen || !multiline) return;
    const onKey = (e) => {
      if (e.key !== "Enter") return;
      if (document.activeElement === inputRef.current) return;
      e.preventDefault();
      onSave((inputRef.current?.value || "").trim());
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, multiline, onSave]);

  if (!isOpen) return null;

  const getValue = () => (inputRef.current?.value || "").trim();

  const handleKeyDown = (e) => {
    if (e.key === "Enter" && !multiline) {
      e.preventDefault();
      inputRef.current?.blur();
      if (Capacitor.isNativePlatform()) {
        Keyboard.hide().catch(() => {});
      }
      onSave(getValue());
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  const commonProps = {
    ref: inputRef,
    className: "rename-modal-input",
    defaultValue: initialValue || "",
    placeholder: placeholder || "Enter name",
    enterKeyHint: multiline ? "enter" : "done",
    onKeyDown: handleKeyDown,
    onInput: (e) => setCharCount(e.target.value.length),
    ...(maxLength ? { maxLength } : {}),
  };

  return (
    <>
      <div
        className="rename-modal-backdrop"
        onClick={onCancel}
        onContextMenu={(e) => { e.preventDefault(); onCancel(); }}
      />
      <div
        className={`rename-modal${multiline ? " rename-modal-wide" : ""}${isDark ? " rename-modal-dark" : ""}`}
        role="dialog"
        aria-modal="true"
        style={centerY != null ? { top: `${centerY}px`, transform: "translate(-50%, -50%)" } : undefined}
      >
        <h2 className="rename-modal-header">{title}</h2>
        {multiline ? (
          <textarea {...commonProps} rows={6} />
        ) : (
          <input {...commonProps} type="text" />
        )}
        {maxLength && (
          <div className="rename-modal-counter">{charCount}/{maxLength}</div>
        )}
        {/* A horizontal row, so the way out is on the LEFT and the thing you
            came to do is on the right. (In the stacked dialogs it is last
            instead - same idea, read down the column rather than across.) */}
        <div className="rename-modal-buttons">
          <button type="button" className="rename-modal-button" onClick={onCancel}>
            Close
          </button>
          {(onClear || clearsField) && (
            <button
              type="button"
              className="rename-modal-button"
              onClick={() => {
                if (!clearsField) {
                  onClear();
                  return;
                }
                const input = inputRef.current;
                if (!input) return;
                input.value = "";
                setCharCount(0);
                input.focus({ preventScroll: true });
              }}
            >
              Clear
            </button>
          )}
          <button
            type="button"
            className="rename-modal-button rename-modal-save"
            onClick={() => onSave(getValue())}
          >
            OK
          </button>
        </div>
      </div>
    </>
  );
}

// The features list's filter. A modal of our own rather than an IonAlert of
// checkboxes, for three reasons that all point the same way: Ionic styles its
// checkbox labels against our dark card (.alert-dark reaches the wrapper, title
// and inputs, not .alert-checkbox-label), its button row is not ours to centre,
// and - the decisive one - an alert will not let one checkbox drive another.
// AlertInput does carry a per-input handler, but flipping the OTHER boxes from
// it means writing Ionic's internal state or synthesising clicks on its own
// DOM. In plain React the nesting is four lines.
//
// Shaped after RenameModal above: backdrop, centred card, isDark variant, and a
// draft copied in on open so Cancel discards and Apply commits.
const PATH_MODES = [
  { key: "free", label: "Free" },
  { key: "foot", label: "Foot" },
  { key: "bike", label: "Bike" },
  { key: "car", label: "Car" },
];

function FilterModal({ isOpen, isDark, value, onCancel, onApply }) {
  const [draft, setDraft] = useState(value);

  // Re-seed whenever it opens, so a cancelled edit never leaks into the next one.
  useEffect(() => {
    if (isOpen) setDraft(value);
    // value is a fresh object on every filter change; depending on it would
    // reset the draft mid-edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => { if (e.key === "Escape") onCancel(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  const modes = draft.modes;
  const onCount = PATH_MODES.filter((m) => modes[m.key]).length;
  // "Paths" is not stored: it IS "any mode on". One fact, one source, so the
  // parent and its children cannot contradict each other.
  const pathsState = onCount === 0 ? "off" : onCount === PATH_MODES.length ? "on" : "some";

  const setAllModes = (on) =>
    setDraft((d) => ({ ...d, modes: Object.fromEntries(PATH_MODES.map((m) => [m.key, on])) }));
  const toggleMode = (key) =>
    setDraft((d) => ({ ...d, modes: { ...d.modes, [key]: !d.modes[key] } }));

  const Row = ({ label, state, onToggle, sub }) => (
    <button
      type="button"
      className={`filter-modal-row${sub ? " filter-modal-sub" : ""}`}
      onClick={onToggle}
      aria-checked={state === "on" ? "true" : state === "some" ? "mixed" : "false"}
      role="checkbox"
    >
      <span className={`filter-modal-box filter-modal-box-${state}`} aria-hidden="true">
        {state === "on" ? "✓" : state === "some" ? "-" : ""}
      </span>
      <span className="filter-modal-label">{label}</span>
    </button>
  );

  return (
    <>
      <div
        className="filter-modal-backdrop"
        onClick={onCancel}
        onContextMenu={(e) => { e.preventDefault(); onCancel(); }}
      />
      <div
        className={`filter-modal${isDark ? " filter-modal-dark" : ""}`}
        role="dialog"
        aria-modal="true"
      >
        <h2 className="filter-modal-header">Filter</h2>
        {/* Only the rows scroll: with the offline rows the list can be taller
            than a phone, and the title and Apply must stay in reach. */}
        <div className="filter-modal-rows">
        <Row
          label="Markers"
          state={draft.markers ? "on" : "off"}
          onToggle={() => setDraft((d) => ({ ...d, markers: !d.markers }))}
        />
        <Row
          label="Sights"
          state={draft.sights ? "on" : "off"}
          onToggle={() => setDraft((d) => ({ ...d, sights: !d.sights }))}
        />
        <Row
          label="Paths"
          state={pathsState}
          // From anything but "all on", the obvious intent is to want them all.
          onToggle={() => setAllModes(pathsState !== "on")}
        />
        {PATH_MODES.map((m) => (
          <Row
            key={m.key}
            sub
            label={m.label}
            state={modes[m.key] ? "on" : "off"}
            onToggle={() => toggleMode(m.key)}
          />
        ))}
        {/* Folders close the list of KINDS - the rows that say what may appear
            at all - rather than joining the hidden pair below, which is about
            the state a thing is in. */}
        <Row
          label="Collections"
          state={draft.collections ? "on" : "off"}
          onToggle={() => setDraft((d) => ({ ...d, collections: !d.collections }))}
        />
        {/* Hidden and unhidden, as a pair and behind their own line: either
            state can be asked for alone. Both off lists nothing, which is a
            legitimate (if brief) answer rather than a case to prevent. In the
            offline panel the same pair governs the regions - the base map,
            which cannot be hidden, counts as unhidden. */}
        <div className="filter-modal-sep" />
        <Row
          label="Hidden"
          state={draft.hidden ? "on" : "off"}
          onToggle={() => setDraft((d) => ({ ...d, hidden: !d.hidden }))}
        />
        <Row
          label="Unhidden"
          state={draft.unhidden ? "on" : "off"}
          onToggle={() => setDraft((d) => ({ ...d, unhidden: !d.unhidden }))}
        />
        </div>
        <div className="filter-modal-buttons">
          <button type="button" className="filter-modal-button" onClick={onCancel}>
            Close
          </button>
          <button
            type="button"
            className="filter-modal-button filter-modal-apply"
            // paths is written derived, so every reader downstream - the list
            // builder and applyFeatureVisibility - keeps working untouched.
            onClick={() => onApply({ ...draft, paths: onCount > 0 })}
          >
            Apply
          </button>
        </div>
      </div>
    </>
  );
}

// The one chooser - Add, Share, Save, Import... - as a modal of our own, shaped
// like FilterModal: the options scroll between a fixed title and a fixed way
// out, so a long list still fits a phone held sideways (the IonAlert it
// replaces had no height limit). chooser: { title, options: [{ text, run,
// role? }], cancelText? } or null; role "destructive" reads red.
function ChooserModal({ chooser, isDark, onClose, onChoose }) {
  const isOpen = !!chooser;
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;
  return (
    <>
      <div
        className="filter-modal-backdrop"
        onClick={onClose}
        onContextMenu={(e) => { e.preventDefault(); onClose(); }}
      />
      <div className={`filter-modal chooser-modal${isDark ? " filter-modal-dark" : ""}`} role="dialog" aria-modal="true">
        {chooser.title && <h2 className="filter-modal-header">{chooser.title}</h2>}
        <div className="filter-modal-rows">
          {chooser.message && <p className="keep-modal-message">{chooser.message}</p>}
          {(chooser.options || []).map((o, i) => (
            <button
              key={i}
              type="button"
              className={`chooser-option${o.role === "destructive" ? " chooser-option-destructive" : ""}`}
              onClick={() => onChoose(o)}
            >
              {o.text}
            </button>
          ))}
        </div>
        <div className="filter-modal-buttons chooser-buttons">
          <button type="button" className="filter-modal-button chooser-cancel" onClick={onClose}>
            {chooser.cancelText ?? "Close"}
          </button>
        </div>
      </div>
    </>
  );
}

// The pointer side of a chart along a path: the elevation chart and each
// tracing record's chart share it, so they answer a finger or a mouse alike.
// Works in the chart's own x units (u0..u1, metres or seconds); cursorX is the
// blue line's place in svg units (null: none). A press on the blue line drags
// it (onCursor); a press elsewhere drags out a stretch (onSelecting while it
// lasts), which on letting go is zoomed into (onRange) - or, too short to mean
// anything, was a tap that moves the blue line there.
// A finger moving up or down scrolls the panel (touch-action: pan-y), so on
// touch nothing happens until the move is clearly sideways. A mouse acts at once.
function useChartPointer({ W, padL, plotW, u0, u1, cursorX, onCursor, onRange, onSelecting }) {
  const toU = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * W;
    return u0 + Math.max(0, Math.min(1, (sx - padL) / plotW)) * (u1 - u0);
  };
  const [brush, setBrush] = useState(null); // [from, to]
  const brushRef = useRef(null);
  const setBrushBoth = (b) => {
    brushRef.current = b;
    setBrush(b);
    onSelecting?.(b ? [Math.min(b[0], b[1]), Math.max(b[0], b[1])] : null);
  };
  const touchDownRef = useRef(null);
  // What a press drags: the blue line when it lands on it, else a new stretch.
  const grabRef = useRef(null);
  const grabAt = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * W;
    return cursorX != null && Math.abs(sx - cursorX) <= 10 ? "cursor" : "brush";
  };
  const drag = (e) => {
    const u = toU(e);
    if (grabRef.current === "cursor") onCursor?.(u);
    else if (grabRef.current === "brush") setBrushBoth([brushRef.current ? brushRef.current[0] : u, u]);
  };
  const onPointerDown = (e) => {
    e.stopPropagation();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    grabRef.current = grabAt(e);
    const u = toU(e);
    brushRef.current = null;
    if (e.pointerType === "touch") {
      touchDownRef.current = { id: e.pointerId, u, x: e.clientX, y: e.clientY, mode: null };
      return;
    }
    if (grabRef.current === "cursor") onCursor?.(u);
    else setBrushBoth([u, u]);
  };
  const onPointerMove = (e) => {
    // The mouse pointer tells the two apart: left-right arrows on the blue
    // line, which drags it, a crosshair elsewhere, where a drag picks a
    // stretch.
    if (e.pointerType === "mouse" && !grabRef.current) {
      e.currentTarget.style.cursor = grabAt(e) === "cursor" ? "ew-resize" : "crosshair";
    }
    if (!e.currentTarget.hasPointerCapture?.(e.pointerId) || !grabRef.current) return;
    const down = touchDownRef.current;
    if (down?.id === e.pointerId) {
      if (!down.mode) {
        const dx = Math.abs(e.clientX - down.x);
        const dy = Math.abs(e.clientY - down.y);
        if (dx < 6 && dy < 6) return;
        down.mode = dx >= dy ? "scrub" : "scroll";
        if (down.mode === "scrub" && grabRef.current === "brush") setBrushBoth([down.u, down.u]);
      }
      if (down.mode === "scroll") return;
    }
    drag(e);
  };
  const onPointerUp = (e) => {
    const down = touchDownRef.current;
    touchDownRef.current = null;
    const b = brushRef.current;
    const grab = grabRef.current;
    grabRef.current = null;
    if (b) setBrushBoth(null);
    const tapAt = down?.id === e.pointerId && !down.mode ? down.u : null;
    if (grab === "brush" && b) {
      const lo = Math.min(b[0], b[1]);
      const hi = Math.max(b[0], b[1]);
      if (hi - lo >= (u1 - u0) * 0.03 && hi - lo > 0) {
        onRange?.([lo, hi]);
        return;
      }
      onCursor?.(b[0]);
      return;
    }
    if (tapAt != null) onCursor?.(tapAt);
  };
  const onPointerCancel = () => {
    touchDownRef.current = null;
    grabRef.current = null;
    if (brushRef.current) setBrushBoth(null);
  };
  // The detail panel closes on a swipe (left in landscape), and react-swipeable
  // listens natively on the panel, so a drag along the chart would carry the
  // panel with it. Stopped here, natively, before it gets there; the pointer
  // events the cursor runs on are separate and unaffected.
  const svgRef = useRef(null);
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const stop = (e) => e.stopPropagation();
    el.addEventListener("touchstart", stop, { passive: true });
    el.addEventListener("touchmove", stop, { passive: true });
    el.addEventListener("mousedown", stop);
    return () => {
      el.removeEventListener("touchstart", stop);
      el.removeEventListener("touchmove", stop);
      el.removeEventListener("mousedown", stop);
    };
  }, []);
  const b = brush && brush[1] !== brush[0] ? [Math.min(brush[0], brush[1]), Math.max(brush[0], brush[1])] : null;
  return {
    brush: b,
    svgRef,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClick: (e) => e.stopPropagation() },
  };
}

// A path's elevation: the profile along its length, its totals, and a cursor.
// elevation is { source, ascent, descent, min, max, profile: [[d, h], ...] }.
// cursorD is the distance along the path the blue line marks (null: none);
// pressing or dragging on the blue line moves it and reports it through
// onCursor - the map's blue dot follows it, and dragging that dot feeds
// cursorD back here.
//
// Everything starts orange. Pressing elsewhere and dragging along the chart
// picks a stretch: it turns blue here and on the path (onSelecting reports it
// while the drag lasts), and letting go zooms the chart into it (onRange).
// range is that stretch ([from, to] metres, or null for the whole path), and
// Reset goes back to the whole path.
function ElevationProfile({ elevation: el, isDark, formatDistance, formatElevation, cursorD, onCursor, range, onRange, onSelecting, forced, sights, brushD }) {
  const prof = el.profile || [];
  const W = 320;
  const H = 160;
  const padL = 40;
  const padR = 8;
  const padT = 18;
  const padB = 22;
  const dMax = Math.max(1, prof[prof.length - 1]?.[0] ?? 1);
  const plotW = W - padL - padR;
  // The window shown: the picked stretch, or the whole path.
  const [v0, v1] = range
    ? [Math.max(0, Math.min(range[0], range[1])), Math.min(dMax, Math.max(range[0], range[1]))]
    : [0, dMax];
  // Drawn from an evened-out profile (whole-metre heights make it jagged);
  // the figures below the chart still come from the profile as measured.
  const sprof = useMemo(() => smoothProfile(el.profile || []), [el.profile]);
  const gradId = useId().replace(/:/g, "");
  const visible = profileRange(sprof, v0, v1);
  const vMin = visible.reduce((m, [, h]) => Math.min(m, h), Infinity);
  const vMax = visible.reduce((m, [, h]) => Math.max(m, h), -Infinity);
  // A little room above and below; at least 50 m, so flat ground looks flat;
  // and from sea level when the path is low.
  const MIN_SPAN = 50;
  let hLo = vMin - (vMax - vMin) * 0.1;
  let hHi = vMax + (vMax - vMin) * 0.1;
  if (hHi - hLo < MIN_SPAN) {
    const mid = (hLo + hHi) / 2;
    hLo = mid - MIN_SPAN / 2;
    hHi = mid + MIN_SPAN / 2;
  }
  const fromZero = vMin >= 0 && vMin < 50;
  if (fromZero) {
    hLo = 0;
    hHi = Math.max(hHi, MIN_SPAN);
  } else if (vMin >= 0 && hLo < 0) {
    hHi -= hLo;
    hLo = 0;
  }
  const x = (d) => padL + ((d - v0) / Math.max(1e-6, v1 - v0)) * plotW;
  const y = (h) => padT + (1 - (h - hLo) / (hHi - hLo)) * (H - padT - padB);
  const lineOf = (d0, d1) => smoothPathD(profileRange(sprof, d0, d1).map(([d, h]) => [x(d), y(h)]));
  const areaOf = (d0, d1) =>
    `${lineOf(d0, d1)} L${x(d1).toFixed(1)},${(H - padB).toFixed(1)} L${x(d0).toFixed(1)},${(H - padB).toFixed(1)} Z`;
  const lineD = lineOf(v0, v1);
  // The fill under the line is the stronger the steeper the ground: a
  // horizontal gradient with a stop at each point, by its grade.
  const gradeStops = visible.map(([d], i) => {
    const a = visible[Math.max(0, i - 1)];
    const b = visible[Math.min(visible.length - 1, i + 1)];
    const grade = b[0] > a[0] ? (Math.abs(b[1] - a[1]) / (b[0] - a[0])) * 100 : 0;
    const t = Math.min(grade / 20, 1);
    return { offset: Math.max(0, Math.min(1, (x(d) - padL) / plotW)), opacity: 0.08 + 0.42 * t };
  });
  const grid = isDark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.12)";
  const text = isDark ? "#bbb" : "#666";
  // Elevation at a distance, interpolated between profile points.
  const hAt = (d) => {
    if (sprof.length === 0) return 0;
    if (d <= sprof[0][0]) return sprof[0][1];
    for (let i = 1; i < sprof.length; i++) {
      if (d <= sprof[i][0]) {
        const [d0, h0] = sprof[i - 1];
        const [d1, h1] = sprof[i];
        return d1 === d0 ? h1 : h0 + ((d - d0) / (d1 - d0)) * (h1 - h0);
      }
    }
    return sprof[sprof.length - 1][1];
  };
  const cd = cursorD == null || cursorD < v0 - 0.5 || cursorD > v1 + 0.5 ? null : Math.max(v0, Math.min(v1, cursorD));
  const { brush: ownBrush, svgRef, handlers } = useChartPointer({
    W, padL, plotW, u0: v0, u1: v1, cursorX: cd == null ? null : x(cd), onCursor, onRange, onSelecting,
  });
  // The stretch being picked here, or on another chart.
  const brush = ownBrush || brushD || null;
  const ch = cd == null ? null : hAt(cd);
  const cx = cd == null ? 0 : x(cd);
  // Blue: the whole window once zoomed into a stretch, or the stretch being
  // picked. Orange everywhere else.
  const blueRaw = brush
    ? [Math.max(v0, brush[0]), Math.min(v1, brush[1])]
    : range ? [v0, v1] : null;
  const blue = blueRaw && blueRaw[1] > blueRaw[0] ? blueRaw : null;
  const blueD = blue ? lineOf(blue[0], blue[1]) : "";
  const orangeAreas = !blue
    ? [areaOf(v0, v1)]
    : [
        blue[0] > v0 ? areaOf(v0, blue[0]) : null,
        blue[1] < v1 ? areaOf(blue[1], v1) : null,
      ].filter(Boolean);
  // Forced stretches (purple on the map) are purple here too, within the
  // window and outside the blue stretch, which stays all blue.
  const purpleDs = [];
  for (const [f0, f1] of forced || []) {
    const a = Math.max(v0, f0);
    const b = Math.min(v1, f1);
    if (b - a < 0.5) continue;
    const parts = blue ? [[a, Math.min(b, blue[0])], [Math.max(a, blue[1]), b]] : [[a, b]];
    for (const [p0, p1] of parts) if (p1 - p0 >= 0.5) purpleDs.push(lineOf(p0, p1));
  }
  const stats = !range ? el : (() => {
    const s = summarize(profileRange(prof, v0, v1), 3);
    return s
      ? { ascent: Math.round(s.ascent), descent: Math.round(s.descent), min: Math.round(s.min), max: Math.round(s.max) }
      : el;
  })();
  return (
    <>
      <svg
        ref={svgRef}
        className="elevation-chart"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Elevation profile"
        {...handlers}
      >
        <defs>
          {[["o", "#ff8800"], ["b", "#0091ff"]].map(([k, color]) => (
            <linearGradient key={k} id={`${gradId}${k}`} gradientUnits="userSpaceOnUse" x1={padL} x2={W - padR} y1="0" y2="0">
              {gradeStops.map((s, i) => (
                <stop key={i} offset={s.offset} stopColor={color} stopOpacity={s.opacity} />
              ))}
            </linearGradient>
          ))}
        </defs>
        {/* Labels too close to each other would print over one another:
            the lowest one gives way to the highest, the 0 to the lowest. */}
        {fromZero && y(0) - y(vMin) >= 12 && (
          <text x={padL - 4} y={H - padB + 4} textAnchor="end" fontSize="10" fill={text}>{formatElevation(0)}</text>
        )}
        {[vMax, vMin].map((h, i) => (
          <g key={i}>
            <line x1={padL} x2={W - padR} y1={y(h)} y2={y(h)} stroke={grid} strokeWidth="1" />
            {(i === 0 || y(vMin) - y(vMax) >= 12) && (
              <text x={padL - 4} y={y(h) + 4} textAnchor="end" fontSize="10" fill={text}>{formatElevation(h)}</text>
            )}
          </g>
        ))}
        <line x1={padL} x2={W - padR} y1={H - padB} y2={H - padB} stroke={grid} strokeWidth="1" />
        {orangeAreas.map((d, i) => <path key={i} d={d} fill={`url(#${gradId}o)`} />)}
        <path d={lineD} fill="none" stroke="#ff8800" strokeWidth="2" strokeLinejoin="round" />
        {purpleDs.map((d, i) => (
          <path key={`f${i}`} className="elevation-forced" d={d} fill="none" stroke="#6F00FF" strokeWidth="2" strokeLinejoin="round" />
        ))}
        {blueD && <path d={areaOf(blue[0], blue[1])} fill={`url(#${gradId}b)`} />}
        {blueD && <path d={blueD} fill="none" stroke="#0091ff" strokeWidth="2.5" strokeLinejoin="round" />}
        {(sights || []).filter((s) => s.d >= v0 - 0.5 && s.d <= v1 + 0.5).map((s, i) => {
          // A small pin standing on the line where each sight is, in the
          // line's own colour there.
          const px = x(Math.max(v0, Math.min(v1, s.d)));
          const py = y(hAt(s.d));
          const inBlue = blue && s.d >= blue[0] && s.d <= blue[1];
          const inForced = (forced || []).some(([f0, f1]) => s.d >= f0 && s.d <= f1);
          const fill = inBlue ? "#0091ff" : inForced ? "#6F00FF" : "#ff8800";
          return (
            <path
              key={`s${i}`}
              className="elevation-sight"
              d={`M${px.toFixed(1)},${py.toFixed(1)} l-3.6,-5.4 a4.3,4.3 0 1 1 7.2,0 z`}
              fill={fill}
              stroke="#fff"
              strokeWidth="1.2"
              strokeLinejoin="round"
              pointerEvents="none"
            >
              <title>{s.name}</title>
            </path>
          );
        })}
        <text x={padL} y={H - 6} fontSize="10" fill={text}>{v0 > 0.5 ? formatDistance(v0) : "0"}</text>
        <text x={W - padR} y={H - 6} fontSize="10" fill={text} textAnchor="end">{formatDistance(v1)}</text>
        {cd != null && (
          <g className="elevation-cursor">
            <line x1={cx} x2={cx} y1={padT - 4} y2={H - padB} stroke="#0091ff" strokeWidth="1.5" />
            <circle cx={cx} cy={y(ch)} r="4.5" fill="#0091ff" stroke="#fff" strokeWidth="1.5" />
            <text
              x={Math.max(padL, Math.min(W - padR, cx))}
              y={padT - 7}
              fontSize="10"
              fill="#0091ff"
              textAnchor={cx < padL + 40 ? "start" : cx > W - padR - 40 ? "end" : "middle"}
            >
              {`${formatElevation(ch)} · ${formatDistance(cd)}`}
            </text>
          </g>
        )}
      </svg>
      {range && (
        <button
          type="button"
          className="elevation-reset"
          onClick={(e) => { e.stopPropagation(); onRange?.(null); }}
        >
          Reset to whole path
        </button>
      )}
      <div className="elevation-stats">
        <div><span>Ascent</span><strong>{`↑ ${formatElevation(stats.ascent)}`}</strong></div>
        <div><span>Descent</span><strong>{`↓ ${formatElevation(stats.descent)}`}</strong></div>
        <div><span>Lowest</span><strong>{formatElevation(stats.min)}</strong></div>
        <div><span>Highest</span><strong>{formatElevation(stats.max)}</strong></div>
      </div>
    </>
  );
}

// The pace a trace is drawn against, per way of travelling, slowest to
// fastest in minutes per kilometre: walking up to running, slow cycling to
// 40 km/h, driving 15 to 150 km/h. A free path is measured as walked.
const PACE_RANGES = { foot: [15, 3], bike: [6, 1.5], car: [4, 0.4] };
// Riding and driving read as speed rather than pace: km/h (mph), slowest to
// fastest - the same span as the paces above.
const SPEED_RANGES = { bike: [10, 40], car: [15, 150] };
const usesSpeed = (mode) => mode === "bike" || mode === "car";

// Seconds per metre as a reader wants it: pace (m:ss min/km, min/mi) on foot
// or on a free path, speed (km/h, mph) on a bike or in a car.
const paceOrSpeed = (mode, sPerM, imperial) => {
  if (!(sPerM > 0) || !Number.isFinite(sPerM)) return "–";
  if (usesSpeed(mode)) {
    const perHour = 3600 / sPerM / (imperial ? M_PER_MI : 1000);
    return `${perHour.toFixed(1)} ${imperial ? "mph" : "km/h"}`;
  }
  return `${formatClockSpan(sPerM * (imperial ? M_PER_MI : 1000))} ${imperial ? "min/mi" : "min/km"}`;
};

// "hh:mm:ss" and "hh:mm", zero-padded, for the running clocks.
const pad2 = (n) => String(n).padStart(2, "0");
const formatHMS = (s) => {
  const v = Math.max(0, Math.floor(s));
  return `${pad2(Math.floor(v / 3600))}:${pad2(Math.floor((v % 3600) / 60))}:${pad2(v % 60)}`;
};

// A tracing record as it travels in a shared link's Firestore document, and
// back. Firestore holds no arrays inside arrays, so the [metres, seconds]
// samples go flat; and it refuses undefined, so only set fields are kept.
const traceForShare = (r) => {
  const out = {};
  for (const k of ["id", "name", "startedAt", "finishedAt", "durationMs", "mode"]) {
    if (r[k] != null) out[k] = r[k];
  }
  if (r.samples?.length) out.samplesFlat = r.samples.flat();
  return out;
};
const traceFromShare = (r) => {
  if (!r || typeof r !== "object" || !Number.isFinite(r.startedAt)) return null;
  const { samplesFlat, ...rest } = r;
  const out = { ...rest, id: typeof rest.id === "string" ? rest.id : `shared-${rest.startedAt}` };
  if (Array.isArray(samplesFlat) && samplesFlat.length >= 4) {
    const s = [];
    for (let i = 0; i + 1 < samplesFlat.length; i += 2) {
      if (Number.isFinite(samplesFlat[i]) && Number.isFinite(samplesFlat[i + 1])) s.push([samplesFlat[i], samplesFlat[i + 1]]);
    }
    if (s.length >= 2) out.samples = s;
  }
  return out;
};

// Time of day, following the units setting: metric is 24-hour ("14:05"),
// imperial is 12-hour with AM/PM ("2:05 PM"). Pinned either way rather than
// left to the device locale.
const formatTimeOfDay = (ts, imperial) =>
  imperial
    ? new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true })
    : new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

// Time of day of ts, with "(+N)" when it falls N calendar days after baseTs -
// a trace that runs past midnight ends at "00:20 (+1)".
const clockWithDay = (ts, baseTs, imperial) => {
  const d = new Date(ts);
  const clock = formatTimeOfDay(ts, imperial);
  if (baseTs == null) return clock;
  const b = new Date(baseTs);
  const days = Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(b.getFullYear(), b.getMonth(), b.getDate())) / 86400000,
  );
  return days > 0 ? `${clock} (+${days})` : clock;
};

// "m:ss", or "h:mm:ss" from an hour.
const formatClockSpan = (s) => {
  const v = Math.max(0, Math.round(s));
  const h = Math.floor(v / 3600);
  const m = Math.floor((v % 3600) / 60);
  const sec = String(v % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

// One tracing record's pace along the path: rec.samples is [[metres, moving
// seconds], ...]. The y-axis is pace upside down - faster is higher - over the
// standard range for the record's mode. The x-axis is distance, or time
// (xAxis "time"). The blue line and the zoomed stretch are shared with every
// other chart of the path, always in metres along it (cursorD, range,
// brushD); in time mode they are carried through the samples both ways.
function TraceChart({ rec, isDark, formatDistance, imperial, cursorD, onCursor, range, onRange, onSelecting, brushD, xAxis, onXAxis }) {
  const S = rec.samples;
  const W = 320;
  const H = 150;
  const padL = 40;
  const padR = 8;
  const padT = 18;
  const padB = 22;
  const plotW = W - padL - padR;
  const dEnd = Math.max(1, S[S.length - 1][0]);
  // Along the samples, from one column to the other (both only ever grow).
  const interp = (from, to, v) => {
    if (v <= S[0][from]) return S[0][to];
    for (let i = 1; i < S.length; i++) {
      if (v <= S[i][from]) {
        const a = S[i - 1];
        const b = S[i];
        return b[from] === a[from] ? b[to] : a[to] + ((v - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
      }
    }
    return S[S.length - 1][to];
  };
  const tAt = (d) => interp(0, 1, d);
  const dAt = (t) => interp(1, 0, t);
  const byTime = xAxis === "time";
  const toU = (d) => (byTime ? tAt(d) : d);
  const toD = (u) => (byTime ? dAt(u) : u);
  const [d0, d1] = range
    ? [Math.max(0, Math.min(range[0], range[1])), Math.min(dEnd, Math.max(range[0], range[1]))]
    : [0, dEnd];
  const u0 = toU(d0);
  const u1 = Math.max(u0 + 1e-6, toU(d1));
  const x = (d) => padL + ((toU(d) - u0) / (u1 - u0)) * plotW;
  // Pace over 100 m around a place (less on a short path): seconds per metre,
  // then minutes per km or mile.
  const unitM = imperial ? M_PER_MI : 1000;
  const half = Math.min(50, dEnd / 10);
  const paceAt = (d) => {
    const a = Math.max(0, d - half);
    const b = Math.min(dEnd, d + half);
    return b > a ? (((tAt(b) - tAt(a)) / (b - a)) * unitM) / 60 : 0;
  };
  // On a bike or in a car the chart is speed (km/h, mph) rather than pace;
  // either way faster is higher. topV is the value at the top of the axis,
  // botV at the bottom.
  const bySpeed = usesSpeed(rec.mode);
  const k = unitM / 1000;
  const [topV, botV] = bySpeed
    ? [SPEED_RANGES[rec.mode][1] / k, SPEED_RANGES[rec.mode][0] / k]
    : [(PACE_RANGES[rec.mode] || PACE_RANGES.foot)[1] * k, (PACE_RANGES[rec.mode] || PACE_RANGES.foot)[0] * k];
  // The plotted value at a place: pace in min per unit, or speed in units
  // per hour.
  const valAt = (d) => {
    const p = paceAt(d);
    return bySpeed ? (p > 0 ? 60 / p : 0) : p;
  };
  const y = (v) => {
    const t = (v - topV) / (botV - topV);
    return padT + Math.max(0, Math.min(1, t)) * (H - padT - padB);
  };
  const COLS = 160;
  const series = (a, b) => {
    const out = [];
    for (let i = 0; i <= COLS; i++) {
      const d = a + ((b - a) * i) / COLS;
      out.push([x(d), y(valAt(d))]);
    }
    return out;
  };
  const lineOf = (a, b) => smoothPathD(series(a, b));
  const areaOf = (a, b) =>
    `${lineOf(a, b)} L${x(b).toFixed(1)},${(H - padB).toFixed(1)} L${x(a).toFixed(1)},${(H - padB).toFixed(1)} Z`;
  const cd = cursorD == null || cursorD < d0 - 0.5 || cursorD > d1 + 0.5 ? null : Math.max(d0, Math.min(d1, cursorD));
  const toDRange = (r) => (r ? [toD(r[0]), toD(r[1])] : null);
  const { brush: ownBrushU, svgRef, handlers } = useChartPointer({
    W, padL, plotW, u0, u1,
    cursorX: cd == null ? null : x(cd),
    onCursor: (u) => onCursor?.(toD(u)),
    onRange: (r) => onRange?.(toDRange(r)),
    onSelecting: (r) => onSelecting?.(toDRange(r)),
  });
  const ownBrush = ownBrushU ? toDRange(ownBrushU) : null;
  const brushAny = ownBrush || brushD || null;
  const blueRaw = brushAny ? [Math.max(d0, brushAny[0]), Math.min(d1, brushAny[1])] : range ? [d0, d1] : null;
  const blue = blueRaw && blueRaw[1] > blueRaw[0] ? blueRaw : null;
  const orangeAreas = !blue
    ? [areaOf(d0, d1)]
    : [blue[0] > d0 ? areaOf(d0, blue[0]) : null, blue[1] < d1 ? areaOf(blue[1], d1) : null].filter(Boolean);
  const grid = isDark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.12)";
  const text = isDark ? "#bbb" : "#666";
  const unit = bySpeed ? (imperial ? "mph" : "km/h") : (imperial ? "min/mi" : "min/km");
  // An axis value as written: "m:ss" for pace, a whole number for speed.
  const fmtAxis = (v) => (bySpeed ? String(Math.round(v)) : formatClockSpan(v * 60));
  const xLabel = (d) => (byTime ? formatClockSpan(tAt(d)) : d > 0.5 ? formatDistance(d) : "0");
  const cx = cd == null ? 0 : x(cd);
  const cp = cd == null ? null : valAt(cd);
  const cpText = cd == null ? "" : bySpeed ? `${cp.toFixed(1)} ${unit}` : `${formatClockSpan(cp * 60)} ${unit}`;
  // The figures under the chart are for the selected part: the stretch being
  // picked, else the one zoomed into, else the whole trace.
  const [s0, s1] = blue || [d0, d1];
  const span = s1 - s0;
  const secs = tAt(s1) - tAt(s0);
  const startAt = rec.startedAt + tAt(s0) * 1000;
  const endAt = rec.startedAt + tAt(s1) * 1000;
  return (
    <>
      <svg ref={svgRef} className="elevation-chart trace-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={bySpeed ? "Speed" : "Pace"} {...handlers}>
        {[topV, botV].map((v, i) => (
          <g key={i}>
            <line x1={padL} x2={W - padR} y1={y(v)} y2={y(v)} stroke={grid} strokeWidth="1" />
            <text x={padL - 4} y={y(v) + 4} textAnchor="end" fontSize="10" fill={text}>{fmtAxis(v)}</text>
          </g>
        ))}
        <text x={padL - 4} y={padT - 7} textAnchor="end" fontSize="9" fill={text}>{unit}</text>
        {orangeAreas.map((d, i) => <path key={i} d={d} fill="rgba(255, 136, 0, 0.15)" />)}
        <path d={lineOf(d0, d1)} fill="none" stroke="#ff8800" strokeWidth="2" strokeLinejoin="round" />
        {blue && <path d={areaOf(blue[0], blue[1])} fill="rgba(0, 145, 255, 0.18)" />}
        {blue && <path d={lineOf(blue[0], blue[1])} fill="none" stroke="#0091ff" strokeWidth="2.5" strokeLinejoin="round" />}
        <text x={padL} y={H - 6} fontSize="10" fill={text}>{xLabel(d0)}</text>
        <text x={W - padR} y={H - 6} fontSize="10" fill={text} textAnchor="end">{xLabel(d1)}</text>
        {cd != null && (
          <g className="elevation-cursor">
            <line x1={cx} x2={cx} y1={padT - 4} y2={H - padB} stroke="#0091ff" strokeWidth="1.5" />
            <circle cx={cx} cy={y(cp)} r="4.5" fill="#0091ff" stroke="#fff" strokeWidth="1.5" />
            <text
              x={Math.max(padL, Math.min(W - padR, cx))}
              y={padT - 7}
              fontSize="10"
              fill="#0091ff"
              textAnchor={cx < padL + 50 ? "start" : cx > W - padR - 50 ? "end" : "middle"}
            >
              {`${cpText} · ${byTime ? formatClockSpan(tAt(cd)) : formatDistance(cd)}`}
            </text>
          </g>
        )}
      </svg>
      {/* What the x-axis is, and - once zoomed - the way back, side by side. */}
      <div className="trace-chart-controls" onClick={(e) => e.stopPropagation()}>
        <div className="trace-chart-xaxis">
          {[["distance", "Distance"], ["time", "Time"]].map(([k2, label]) => (
            <button
              key={k2}
              type="button"
              className={(xAxis || "distance") === k2 ? "active" : ""}
              onClick={(e) => { e.stopPropagation(); onXAxis?.(k2); }}
            >
              {label}
            </button>
          ))}
        </div>
        {/* Always in the row, only hidden while there is nothing to reset,
            so Distance and Time stay where they are when it appears. */}
        <button
          type="button"
          className={`elevation-reset${range ? "" : " trace-reset-hidden"}`}
          aria-hidden={!range}
          tabIndex={range ? 0 : -1}
          onClick={(e) => { e.stopPropagation(); if (range) onRange?.(null); }}
        >
          Reset
        </button>
      </div>
      <div className="elevation-stats">
        <div><span>Start</span><strong>{clockWithDay(startAt, rec.startedAt, imperial)}</strong></div>
        <div><span>End</span><strong>{clockWithDay(endAt, rec.startedAt, imperial)}</strong></div>
        <div><span>Duration</span><strong>{formatClockSpan(secs)}</strong></div>
        {bySpeed ? (
          <div><span>Avg speed</span><strong>{span > 0 && secs > 0 ? (span / unitM / (secs / 3600)).toFixed(1) : "-"}</strong></div>
        ) : (
          <div><span>Avg pace</span><strong>{span > 0 ? formatClockSpan((secs / span) * unitM) : "-"}</strong></div>
        )}
      </div>
    </>
  );
}

// Create an <ion-icon> DOM element for use in Mapbox map controls.
function createIonIcon(iconData, size = "20px", color) {
  const el = document.createElement("ion-icon");
  el.setAttribute("icon", iconData);
  el.style.fontSize = size;
  el.style.pointerEvents = "none";
  // Inline so it wins over the light/dark rules on .mapboxgl-ctrl-group button ion-icon.
  if (color) el.style.color = color;
  return el;
}

// Add a hover/long-press tooltip to a DOM button (mirrors ActionIconButton behavior).
// position: "left" | "right"
// Returns the tooltip element, for the one caller whose label changes with the
// camera (the compass); everyone else can ignore it.
function addMapControlTooltip(button, label, position = "left") {
  const tooltip = document.createElement("span");
  tooltip.className = `map-ctrl-tooltip map-ctrl-tooltip-${position}`;
  tooltip.textContent = label;
  button.appendChild(tooltip);

  let recentTouch = false;

  // Desktop hover (skip emulated mouse events after touch)
  button.addEventListener("mouseenter", () => {
    if (!recentTouch) tooltip.classList.add("map-ctrl-tooltip-visible");
  });
  button.addEventListener("mouseleave", () => tooltip.classList.remove("map-ctrl-tooltip-visible"));

  // Hide on click
  button.addEventListener("click", () => tooltip.classList.remove("map-ctrl-tooltip-visible"));

  // Mobile long-press (500ms to show, 1200ms display)
  let longPressTimer = null;
  // A long press is a request to READ the button, not to press it. Recorded
  // here and surrendered through consumeLongPress below, because the only
  // caller that needs it - the compass - intercepts its own click in the
  // capture phase on an ancestor, which runs before anything this helper could
  // attach to the button itself.
  let longPressFired = false;
  button.addEventListener("touchstart", () => {
    recentTouch = true;
    longPressFired = false;
    longPressTimer = setTimeout(() => {
      tooltip.classList.add("map-ctrl-tooltip-visible");
      longPressFired = true;
      longPressTimer = null;
    }, 500);
  }, { passive: true });
  button.addEventListener("touchmove", () => {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }, { passive: true });
  button.addEventListener("touchend", () => {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    setTimeout(() => tooltip.classList.remove("map-ctrl-tooltip-visible"), 1200);
    setTimeout(() => { recentTouch = false; }, 500);
  });
  button.addEventListener("touchcancel", () => {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    tooltip.classList.remove("map-ctrl-tooltip-visible");
    setTimeout(() => { recentTouch = false; }, 500);
  });

  return {
    tooltip,
    // True once, for the click a long press is about to produce.
    consumeLongPress: () => {
      const fired = longPressFired;
      longPressFired = false;
      return fired;
    },
  };
}

// Icon button used in the feature panel: shows a tooltip with the action name on
// desktop hover and on touch long-press (long-press also suppresses the click).
// Resolve the active service worker WITHOUT navigator.serviceWorker.ready.
// In the Capacitor Android WebView the SW still intercepts fetches (so offline
// viewing works) but `.ready` frequently never resolves — which hung every
// offline operation (download / regions list / delete / rename) forever.
// getRegistration() resolves in that environment; we also wait briefly for an
// installing/waiting worker to activate, then time out instead of hanging.
async function getActiveServiceWorker(timeoutMs = 6000) {
  if (!("serviceWorker" in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return navigator.serviceWorker.controller || null;
    if (reg.active) return reg.active;
    const pending = reg.installing || reg.waiting;
    if (!pending) return navigator.serviceWorker.controller || null;
    return await new Promise((resolve) => {
      let settled = false;
      const done = (sw) => {
        if (settled) return;
        settled = true;
        resolve(sw);
      };
      const timer = setTimeout(
        () => done(reg.active || navigator.serviceWorker.controller || null),
        timeoutMs,
      );
      pending.addEventListener("statechange", () => {
        if (pending.state === "activated") {
          clearTimeout(timer);
          done(reg.active || pending);
        }
      });
    });
  } catch {
    return navigator.serviceWorker.controller || null;
  }
}

function ActionIconButton({ label, onClick, children, className = "action-icon-btn", ariaLabel }) {
  const [tooltipVisible, setTooltipVisible] = useState(false);
  const [tooltipStyle, setTooltipStyle] = useState(null);
  const buttonRef = useRef(null);
  const longPressTimerRef = useRef(null);
  const longPressFiredRef = useRef(false);

  const clearLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  // In landscape, panel-actions tooltips need to escape the panel's
  // overflow-x: hidden so long labels can extend past the panel's right edge.
  // Use position: fixed with coords measured from the button's rect.
  const computeFixedTooltipStyle = () => {
    const btn = buttonRef.current;
    if (!btn) return null;
    if (!btn.closest(".panel-actions")) return null;
    if (!window.matchMedia("(orientation: landscape)").matches) return null;
    const r = btn.getBoundingClientRect();
    return {
      position: "fixed",
      left: `${Math.round(r.right + 6)}px`,
      top: `${Math.round(r.top + r.height / 2)}px`,
      right: "auto",
      bottom: "auto",
      transform: "translateY(-50%)",
    };
  };

  const showTooltip = () => {
    setTooltipStyle(computeFixedTooltipStyle());
    setTooltipVisible(true);
  };

  const hideTooltip = () => {
    setTooltipVisible(false);
  };

  const handleTouchStart = () => {
    longPressFiredRef.current = false;
    clearLongPress();
    longPressTimerRef.current = setTimeout(() => {
      longPressFiredRef.current = true;
      showTooltip();
    }, 500);
  };

  const handleTouchEnd = () => {
    clearLongPress();
    if (longPressFiredRef.current) {
      setTimeout(hideTooltip, 1200);
    }
  };

  const handleClick = (e) => {
    if (longPressFiredRef.current) {
      longPressFiredRef.current = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    hideTooltip();
    onClick?.(e);
  };

  return (
    <button
      ref={buttonRef}
      type="button"
      className={className}
      aria-label={ariaLabel}
      onClick={handleClick}
      onMouseEnter={showTooltip}
      onMouseLeave={hideTooltip}
      onTouchStart={handleTouchStart}
      onTouchMove={clearLongPress}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={() => {
        clearLongPress();
        hideTooltip();
      }}
    >
      {children}
      <span
        className={`action-icon-tooltip${tooltipVisible ? " action-icon-tooltip-visible" : ""}`}
        style={tooltipStyle || undefined}
      >
        {label}
      </span>
    </button>
  );
}

export default function Map() {
  const mapRef = useRef(null);
  const mapContainerRef = useRef(null);
  const geolocateRef = useRef(null);
  const locationControlRef = useRef(null);
  // The heading cone on the user dot. Mapbox drives it from the device compass,
  // which on Android is -alpha of deviceorientationabsolute - a real compass
  // heading only while the phone is FLAT. Out of a pocket the phone is near
  // vertical, that axis degenerates and alpha flips by ~180 degrees, which is why
  // the cone so often pointed backwards. So the compass is not trusted until
  // walking has shown how far out it is; see applyUserHeading / observeHeadingFromMovement.
  const compassRawRef = useRef(null);      // latest raw compass angle, 0-360
  const headingOffsetRef = useRef(0);      // correction to add: 0, 90, 180 or 270
  const headingTrustedRef = useRef(false); // false hides the cone - the state on every open
  const headingSamplesRef = useRef([]);    // { course, compass, t } while walking straight
  const headingLastFixRef = useRef(null);  // { lng, lat, t }, to derive a course from movement
  const headingRecalibRef = useRef([]);    // consecutive offsets disagreeing with the stored one
  const headingCourseRef = useRef(null);   // { course, t } - the direction last walked in
  const markersRef = useRef([]);
  const [fullscreen, setFullscreen] = useState(false);
  const LABEL_ZOOM_THRESHOLD = 12;
  const [showMarkerLabels, setShowMarkerLabels] = useState(false);
  const syncLabelsNow = () => {
    if (!mapRef.current) return;
    setShowMarkerLabels(mapRef.current.getZoom() >= LABEL_ZOOM_THRESHOLD);
  };
  const [idMapStyle, setIdMapStyle] = useState(() => {
    const urlStyle = new URLSearchParams(window.location.search).get("style");
    if (urlStyle && ["rontomap_streets_light", "rontomap_streets_dark", "rontomap_satellite"].includes(urlStyle)) {
      return urlStyle;
    }
    const storedIdMapStyle = localStorage.getItem("rontomap_id_map_style");
    return storedIdMapStyle ? storedIdMapStyle : "rontomap_streets_light";
  });
  const [mapStyle, setMapStyle] = useState("");
  const [defaultCenter, setDefaultCenter] = useState([0, 0]);
  const [defaultZoom, setDefaultZoom] = useState(1);
  const [defaultZoomOnQueryParams, setDefaultZoomOnQueryParams] = useState(20);
  const [defaultZoomOnUserTrackingLocation, setDefaultZoomOnUserTrackingLocation] = useState(14);
  const [defaultZoomOnUserTrackingBearing, setDefaultZoomOnUserTrackingBearing] = useState(18);
  const [defaultPitch, setDefaultPitch] = useState(0);
  const [defaultPitchOnUserTrackingBearing, setDefaultPitchOnUserTrackingBearing] = useState(60);
  const [defaultBearing, setDefaultBearing] = useState(0);
  const [showAbout, setShowAbout] = useState(false);
  const [units, setUnitsState] = useState(detectUnits);
  // Read by formatDistance, which also runs from native notification and map
  // callbacks; kept in step during render so a re-render already formats in
  // the new system.
  const unitsRef = useRef(units);
  unitsRef.current = units;
  const scaleControlRef = useRef(null);
  const setUnits = (u) => {
    try { localStorage.setItem(UNITS_KEY, u); } catch { /* storage blocked */ }
    setUnitsState(u);
  };
  // The scale ruler's click handler is bound once, at map init.
  const toggleUnitsRef = useRef(null);
  toggleUnitsRef.current = () => {
    const next = unitsRef.current === "imperial" ? "metric" : "imperial";
    setUnits(next);
    showToast(next === "imperial" ? "Units: Imperial (mi, ft)" : "Units: Metric (km, m)", 2000);
  };
  useEffect(() => {
    scaleControlRef.current?.setUnit(units);
    try { setContourUnits(mapRef.current, units); } catch { /* style mid-change: re-added in the new units */ }
  }, [units]);
  const [markerMenu, setMarkerMenu] = useState(null); // { marker }
  const [menuPos, setMenuPos] = useState({ x: 0, y: 0 });
  const [mapClickMenu, setMapClickMenu] = useState(null); // { lngLat, x, y }
  // When the context menu was last closed by a gesture outside it (a drag or a
  // held press): the release that ends that gesture can reach the map, and the
  // map's click handler ignores it.
  const menuClosedAtRef = useRef(0);
  const [selectedFeature, setSelectedFeature] = useState(null);
  const [sheetLevel, setSheetLevel] = useState(0);
  const preferredSheetLevel = useRef(0);
  const [showFeaturesList, setOpenFeaturesList] = useState(false);
  // Remembered across reloads, like the map style. Validated on read so a
  // hand-edited or stale value can't put the list into an unsortable state.
  const [featListSort, setFeatListSort] = useState(() => {
    const stored = localStorage.getItem("rontomap_feat_list_sort");
    return /^(dist|name)-(asc|desc)$/.test(stored || "") ? stored : "dist-asc";
  });
  // modes filter paths by travel mode - the thing already shown as each path
  // row's icon. pathDisplayMode returns null for a free path, so null reads as
  // "free" wherever this is tested.
  const [featListFilter, setFeatListFilter] = useState({
    markers: true, sights: true, paths: true,
    // Folders are a kind of row like any other, and the one kind that could
    // not be filtered out. List only - nothing draws a folder on the map.
    collections: true,
    // Hidden and unhidden are two questions, not one: "hidden" alone could
    // only ever add the hidden ones to the visible ones, never ask for them
    // on their own. Both on is everything, which is where it starts.
    hidden: true, unhidden: true,
    modes: { free: true, foot: true, bike: true, car: true },
  });
  // True when the filter is doing something, so the icon can say so. One
  // dialog serves the features list and the offline panel alike.
  const featuresFiltered =
    !featListFilter.markers || !featListFilter.sights || !featListFilter.paths
    || !featListFilter.collections
    || !featListFilter.hidden || !featListFilter.unhidden
    || Object.values(featListFilter.modes).some((v) => !v);
  // Picking features to act on in bulk. The list behaves as it always does,
  // folders and all; what changes is the action row, and that a row's actions
  // shrink to ticking it. Where things GO is asked at Save - the folder the
  // list is showing then - so the mode itself carries nothing but "on".
  const [selectMode, setSelectMode] = useState(false);
  // The ticked features and collections, held as object references: they are
  // the same objects the list and the map hand around, and nothing here
  // outlives the session. (Declared with the picking state below.)
  const [addSelection, setAddSelection] = useState(() => new Set());
  // The map's handlers are set up once, so they reach the mode through refs.
  const selectModeRef = useRef(null);
  const toggleAddSelectionRef = useRef(null);
  // Which collection the features list is drilled into; null is the root list.
  // Folders nest to any depth, so this is the leaf of the trail on screen — the
  // list only ever shows one level and the breadcrumb walks back out.
  // This outlives the list panel — it is also the collection that newly added
  // markers and paths are filed into — so it is mirrored into a ref for the
  // long-lived map handlers set up once in the setup effect.
  const [openCollectionId, setOpenCollectionId] = useState(null);
  const openCollectionIdRef = useRef(null);
  const [mapCenterTick, setMapCenterTick] = useState(0);
  const [featuresVersion, setFeaturesVersion] = useState(0);
  const bumpFeaturesVersion = useCallback(() => setFeaturesVersion((v) => v + 1), []);
  // Action icons inside the details header row start hidden; revealed on hover
  // or on the first tap — mirrors the feature-list row pattern.
  const [hoveredOfflineRowId, setHoveredOfflineRowId] = useState(null);
  const [detailsActionsOpen, setDetailsActionsOpen] = useState(false);
  // Which row of the detail panel the pointer is on, so a mouse can show a
  // row's side actions without clicking: "header" | "desc" | "sights" |
  // "traces" | a record's id. The click states beside it still mean "keep them
  // there", which is what a tap has to rely on and what holds them once the
  // pointer has gone. Mouse only - touch keeps the tap it had.
  const [hoveredDetailRow, setHoveredDetailRow] = useState(null);
  const detailRowHover = (key) => ({
    onPointerEnter: (e) => { if (e.pointerType === "mouse") setHoveredDetailRow(key); },
    onPointerLeave: (e) => { if (e.pointerType === "mouse") setHoveredDetailRow((cur) => (cur === key ? null : cur)); },
  });
  // The grey eye-off that marks a hidden row. On a touch screen it is also the
  // way back: one tap unhides, without opening the row's actions first. A
  // mouse keeps it a plain mark - hovering already shows the Show action.
  const hiddenMark = (onUnhide) => (touchUI ? (
    <ActionIconButton
      className="action-icon-btn row-dots-btn"
      label="Unhide"
      onClick={(e) => { e.stopPropagation(); onUnhide(); }}
    >
      <IonIcon icon={eyeOffOutline} className="panel-hidden-indicator" />
    </ActionIconButton>
  ) : (
    <IonIcon icon={eyeOffOutline} className="panel-hidden-indicator" />
  ));
  const [descActionsOpen, setDescActionsOpen] = useState(false);
  // Which tracing record row has its actions revealed, by record id.
  const [traceActionsOpenId, setTraceActionsOpenId] = useState(null);
  // Which sight row in a path's detail panel has its actions revealed. Held by
  // marker object, not index: deleting a sight shifts every index after it.
  const [sightActionsOpen, setSightActionsOpen] = useState(null);
  // The sight row under the mouse, which narrows the path's glow to that sight.
  const [hoveredSight, setHoveredSight] = useState(null);
  // A path's sights and its tracing records each fold behind one row. The same
  // boolean shows the group and that row's own side actions: clicking the row
  // again is the only way to put either away, which is what keeps a group open
  // while the user works down it.
  const [sightsOpen, setSightsOpen] = useState(false);
  // The detail panel's Elevation row, folded open to the profile, and the
  // distance along the path that the chart's blue line and the map's blue dot
  // mark (null until the row opens).
  const [elevationOpen, setElevationOpen] = useState(false);
  const [elevCursorD, setElevCursorD] = useState(null);
  const [elevRange, setElevRange] = useState(null); // [from, to] metres along the path the chart is zoomed to; null: whole path
  const [elevBrush, setElevBrush] = useState(null); // the stretch being picked on the chart, while the drag lasts
  // What the detail panel was showing before this, so coming BACK to a path
  // from one of its sights can be told from arriving at it.
  const prevSelectedFeatureRef = useRef(null);
  const [tracesOpen, setTracesOpen] = useState(false);
  // How tracing records are listed: "date", "name" or "time" (how long it
  // took), and the direction. Fastest first to begin with.
  const [traceSort, setTraceSort] = useState("time-asc");
  // The tracing records whose pace chart is open, by id, and the x-axis each
  // one is drawn against ("distance", the default, or "time").
  const [openTraceCharts, setOpenTraceCharts] = useState(() => new Set());
  const [traceXAxis, setTraceXAxis] = useState({});
  // Any chart along the path open: its elevation or a record's pace. The path
  // then keeps its plain look, with the charts' blue stretch drawn over it.
  const chartsOpen = elevationOpen || openTraceCharts.size > 0;
  // The path whose whole tracing history is about to be dropped, pending confirm.
  const [deleteTracesAlert, setDeleteTracesAlert] = useState(null);
  // ...and the one about to lose all of its sights.
  const [deleteSightsAlert, setDeleteSightsAlert] = useState(null);
  const listRestoreRef = useRef(null);
  // When going back from details to list we want the re-opening list panel
  // to appear instantly (no landscape slide-in). Stays true for the whole
  // lifetime of that list panel — cleared only when the list closes so a
  // mid-life re-render can't retrigger the CSS animation.
  const [skipPanelAnim, setSkipPanelAnim] = useState(false);
  const listScrollRef = useRef(null);
  // Whenever the features list opens, refresh the memoised item list so any
  // background mutations (creates, deletes, renames) are reflected immediately.
  const skipNextMoveBumpRef = useRef(false);
  // Camera moves the APP made are not the user moving the map, and must not
  // re-sort a distance-sorted list under the pointer or close a row's revealed
  // actions. A boolean one-shot was not enough: a second app-driven move that
  // INTERRUPTS the first leaves two moveends to come, the first of them eats
  // the flag, and the second passes for a hand-moved map. So the suppression
  // is a deadline - "ours until this moment" - which covers however many
  // moveends the overlapping animations fire.
  const skipMoveBumpUntilRef = useRef(0);
  const suppressMoveBump = (ms) => {
    const until = Date.now() + ms + 400;
    if (until > skipMoveBumpUntilRef.current) skipMoveBumpUntilRef.current = until;
  };
  // Set by map-click handlers right before setSelectedFeature so the details-open
  // zoom-out effect skips the next run — clicking a feature on the map should
  // leave the camera alone (user already sees what they clicked).
  const skipNextDetailsZoomRef = useRef(false);
  // Bridge to call saved-feature persistence/hydration from the setup effect,
  // which is declared before the callbacks are defined.
  const persistSavedFeaturesRef = useRef(null);
  const hydrateSavedFeaturesRef = useRef(null);
  const restoreOpenCollectionRef = useRef(null);
  // The import machinery lives below the setup effect and the link importer,
  // both of which are installed once - so they reach it the way everything
  // else here does.
  const materializeDepsRef = useRef(null);
  const createImportedCollectionRef = useRef(null);
  // applyFeatureVisibility is declared far below, but ensurePathLayer needs it:
  // path layers are added with no explicit visibility, so any layer created
  // after the scope pass has already run comes up visible - and ensurePathLayer
  // defers itself by 100 ms for as long as the style is still loading, which on
  // a reload is exactly what happens. Coalesced, because it is called once per
  // path and hydration brings them in together.
  const applyFeatureVisibilityRef = useRef(null);
  const visibilityPassQueuedRef = useRef(false);
  const scheduleFeatureVisibility = () => {
    if (visibilityPassQueuedRef.current) return;
    visibilityPassQueuedRef.current = true;
    Promise.resolve().then(() => {
      visibilityPassQueuedRef.current = false;
      applyFeatureVisibilityRef.current?.();
    });
  };
  // Same bridge for the share-link importer: the setup effect has [] deps and
  // would otherwise capture the first render's closure.
  const importFromLinkRef = useRef(null);
  // Boot order: a link import lands BEFORE hydration reads localStorage, so it
  // must not write to it yet — hydration would then materialize a second copy
  // of everything it just imported. The trailing persist after hydration
  // stores both, since persistence now writes whatever is on the map.
  const hydrationDoneRef = useRef(false);
  const sheetDragRef = useRef({ startY: 0, dragging: false, startLevel: 0 });
  const featurePanelRef = useRef(null);

  const namingTargetRef = useRef(null);
  const createMarkerRef = useRef(null);
  const geocoderOpenRef = useRef(false);
  const geocoderRef = useRef(null);
  const [nameAlert, setNameAlert] = useState(false);
  const [descAlert, setDescAlert] = useState(false);
  const descTargetRef = useRef(null);
  // { collection, count } — only opened for a collection that has members.
  const [deleteCollectionAlert, setDeleteCollectionAlert] = useState(null);
  // Deleting a whole selection, when it carries a folder that is not empty:
  // holds the victims already gathered, so the answer acts on exactly what the
  // question described. { members, folders }
  const [deleteSelectionAlert, setDeleteSelectionAlert] = useState(null);
  // Moving something that carries records asks first:
  // { kind: "edit", path, pathCount, sightCount } | { kind: "drag", target, count }
  const [discardRecordsAlert, setDiscardRecordsAlert] = useState(null);
  const [cancelPathAlert, setCancelPathAlert] = useState(false);
  const cancelPathAlertRef = useRef(false);
  const [circuitAlert, setCircuitAlert] = useState(false);
  const circuitAlertRef = useRef(false);
  const pendingCircuitPathRef = useRef(null);
  const [trackBearingAlert, setTrackBearingAlert] = useState(false);
  const [attachSightAlert, setAttachSightAlert] = useState(false);
  const pendingAttachSightRef = useRef(null);
  const [isPathMode, setIsPathMode] = useState(false);
  const [pathVertexCount, setPathVertexCount] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const pathUndoStackRef = useRef([]);
  const pathRedoStackRef = useRef([]);
  const [toastMsg, setToastMsg] = useState(null);
  // One timer for the toast, so a slow message can never clear a newer one:
  // showing a toast always cancels the pending clear first. Callers that own
  // their own lifetime (the undo windows) pass ms = 0 and clear it themselves.
  const toastTimerRef = useRef(null);
  // commitPendingImport is defined thousands of lines below but dismissToast
  // needs it: an import's Undo has no expiry and ends when its toast does.
  const commitPendingImportRef = useRef(null);
  const showToast = useCallback((msg, ms = 2000) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    setToastMsg(msg);
    if (ms > 0) {
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        setToastMsg(null);
      }, ms);
    }
  }, []);
  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    // An import's Undo has no expiry timer and lives on its toast, so taking
    // the toast away - by the X or by swiping it off - is what commits it.
    commitPendingImportRef.current?.();
    setToastMsg(null);
  }, []);
  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current); }, []);

  // The attribution button keeps its ring for as long as About is open. Neither
  // :active nor :focus covers that stretch - the press is over and focus has
  // moved into the alert - so it is held by a class on the map container, the
  // same way attrib-open marks the expanded credits.
  useEffect(() => {
    mapRef.current?.getContainer()?.classList.toggle("about-open", showAbout);
  }, [showAbout]);
  const [snapMode, setSnapMode] = useState(null);
  const [forceMode, setForceMode] = useState(false);
  const forceModeRef = useRef(false);
  const isPathModeRef = useRef(false);
  const activePathRef = useRef(null);
  const pathsRef = useRef([]);
  // Feature collections (folders). Plain objects — no Mapbox presence — kept in
  // a ref like markers and paths so every handler can mutate them in place.
  const collectionsRef = useRef([]);
  const pendingDeleteRef = useRef(null);
  const pathPointToastShownRef = useRef(false);
  const pathClickHandledRef = useRef(false);
  const longPressHandledRef = useRef(false);
  const featureMenuOpenedRef = useRef(false);
  const contextDotRef = useRef(null);
  const pathHelpersRef = useRef({});
  const [isNavigationMode, setIsNavigationMode] = useState(false);
  const isNavigationModeRef = useRef(false);
  const [isNavigationTracking, setIsNavigationTracking] = useState(false);
  const isNavigationTrackingRef = useRef(false);
  // Paused navigation/tracing keeps its route and its traced progress; only the
  // start button's label changes, from Start to Resume.
  const [isNavigationPaused, setIsNavigationPaused] = useState(false);
  const isNavigationPausedRef = useRef(false);
  isNavigationPausedRef.current = isNavigationPaused;
  // A paused trace or navigation, put aside while another path is created or
  // edited: { path, isTracing, snapMode, forceMode, undo, redo, routeDistance,
  // routeDuration }. Its controls come back when that editing is done.
  const sessionStashRef = useRef(null);
  // A paused trace or navigation the user is not busy elsewhere with: the map,
  // its panels and its context menu then work as they do without one.
  const pausedSession = () =>
    !!isNavigationModeRef.current && !!isNavigationPausedRef.current && !sessionStashRef.current;
  // Battery Saver can switch GPS off whenever the screen is off - no app can
  // override it, foreground service or not - and then a walk with the phone
  // locked records nothing. Checked on every fresh start of a recording, a
  // trace or a navigation, and said once per start: "recording", "tracing" or
  // "navigation" while the warning is up, null otherwise. An app build without
  // the check (or a browser) just says nothing.
  const [gpsSaverAlert, setGpsSaverAlert] = useState(null);
  const warnIfGpsSaver = (kind) => {
    if (!Capacitor.isNativePlatform()) return;
    PowerStatus.getLocationSaver()
      .then((r) => { if (r?.screenOffCut) setGpsSaverAlert(kind); })
      .catch(() => {});
  };
  // Asked before anything that would replace a trace or navigation (paused,
  // or put aside for editing): { tracing, run }. Stopping ends it, then runs.
  const [stopSessionAlert, setStopSessionAlert] = useState(null);
  const pendingStopRunRef = useRef(null);
  const askStopSession = (run) => {
    const stash = sessionStashRef.current;
    if (!isNavigationModeRef.current && !stash) { run(); return; }
    setStopSessionAlert({ tracing: stash ? stash.isTracing : !!isTracingPathRef.current, run });
  };
  const completeTracingRef = useRef(null);
  const completeNavigationRef = useRef(null);
  // endNavigation is defined far below, and noteMockedFix (far above) has to
  // reach it - the same ref hop commitPendingImport makes.
  const endNavigationRef = useRef(null);
  // The record a just-completed trace left, to be shown expanded and selected
  // once the path's details open (read by the [selectedFeature] effect).
  const revealTraceRecordRef = useRef(null);
  // A record whose pace chart opens with the panel (a shared trace link).
  const revealTraceChartRef = useRef(null);
  // Sight visits added by the trace in progress: [{ sight, recId }]. A trace
  // that completes keeps them, a trace that is cancelled records nothing, so
  // they stay claimable until one or the other happens.
  const traceSightRecordsRef = useRef([]);
  const pauseNavigationRef = useRef(null);
  const resumeNavigationRef = useRef(null);
  const [isRecordingTrack, setIsRecordingRoute] = useState(false);
  const isRecordingTrackRef = useRef(false);
  const trackPathRef = useRef(null);
  const trackCoordsRef = useRef([]);
  const bgWatcherIdRef = useRef(null);
  // Who currently needs the one background watcher: "recording", "route", or
  // both. See acquireBgWatcher for why there is only ever one.
  const bgWatcherUsersRef = useRef(new Set());
  const bgWatcherStartingRef = useRef(null);
  // When the WebView's own geolocation poll last delivered a fix. The shared
  // watcher only feeds the navigation pipeline once this has gone stale, so the
  // poll stays the sole source while the app is on screen.
  const lastPollFixAtRef = useRef(0);
  const bgInjectingRef = useRef(false);
  const [isRecordingPaused, setIsRecordingPaused] = useState(false);
  const isRecordingPausedRef = useRef(false);
  const [isRecordingStarted, setIsRecordingStarted] = useState(false);
  const [isRecordingPathHidden, setIsRecordingPathHidden] = useState(false);
  const recordingStartTimeRef = useRef(null);
  const recordingPauseAccumulatedRef = useRef(0);
  const recordingPauseStartRef = useRef(null);
  const [recordingElapsed, setRecordingElapsed] = useState(0);
  const recordingTimerRef = useRef(null);
  const [recordingDistance, setRecordingDistance] = useState(0);
  const [stopRecordingAlert, setStopRecordingAlert] = useState(false);
  const [routeDistance, setNavRouteDistance] = useState(null);
  const [routeDuration, setNavRouteDuration] = useState(null);
  // The clock and the distance walked since Start, for the live figures in
  // the route pill and its notification. One clock for both navigation and
  // tracing; a trace's keeps running through a pause, navigation's stops.
  const routeStartAtRef = useRef(null);
  const routePauseAccRef = useRef(0);
  const routePauseStartRef = useRef(null);
  // Walked before a re-route: the passed line starts over on the new route,
  // the distance does not.
  const routePassedBaseRef = useRef(0);
  const [routePassed, setRoutePassed] = useState(null);
  const [routeTick, setRouteTick] = useState(0);
  // Whether the native notification fills in "{time}" (a build from this
  // change on); learnt from its own reply to setStats.
  const notifTimeTokensRef = useRef(false);
  // routeNotifStats, for the geolocate handler, which lives in an effect.
  const routeNotifStatsRef = useRef(null);
  // The pill's clock moves every second while a route has been started.
  useEffect(() => {
    if (routePassed == null) return undefined;
    const id = setInterval(() => setRouteTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [routePassed == null]); // eslint-disable-line react-hooks/exhaustive-deps
  // Seconds on the route clock: from Start, less navigation's pauses.
  const routeElapsedS = () => {
    const start = routeStartAtRef.current;
    if (start == null) return 0;
    const now = Date.now();
    const paused = isTracingPathRef.current
      ? 0
      : routePauseAccRef.current + (routePauseStartRef.current ? now - routePauseStartRef.current : 0);
    return Math.max(0, (now - start - paused) / 1000);
  };
  const [cancelNavigationAlert, setCancelNavigationAlert] = useState(false);
  // A trace stopped because the fixes were faked. An alert, not a toast: this
  // throws a walk away, and four seconds at the bottom of the screen is not
  // where that should be explained.
  const [mockedTraceAlert, setMockedTraceAlert] = useState(false);
  // Tracing in a browser: allowed, but it records nothing, and that is said
  // before the walk rather than after it. Holds { run } - the trace to start
  // if the user says Continue.
  const [traceWebAlert, setTraceWebAlert] = useState(null);
  // One tracing record about to be deleted, pending confirm: { target, rec }.
  const [deleteTraceAlert, setDeleteTraceAlert] = useState(null);
  // One overlay cannot open another while it is still dismissing, so the
  // choice waits here and runs from onDidDismiss - the discipline every other
  // alert in this file follows.
  const pendingTraceRef = useRef(null);
  const cancelNavigationAlertRef = useRef(false);
  const passedPathSourceId = useRef(null);
  const passedPathLayerId = useRef(null);
  const passedPathCoordsRef = useRef([]);
  const routeSplitIndexRef = useRef(0);
  const routeSplitTRef = useRef(0);
  const isOffPathRef = useRef(false);
  const offPathCoordsRef = useRef([]);
  const isRenavigatingRef = useRef(false);
  const offPathTimerRef = useRef(null);
  const offPathVertexSegRef = useRef(0);
  // Where a trace lost the path. While it is set, the traced progress is frozen
  // there: the user has to rejoin near it before the trace advances again.
  const traceLostPointRef = useRef(null);
  // GPS outage bookkeeping (see TRACE_MAX_ACCURACY_M): when the last usable fix
  // came, and when the current outage was noticed (null while the signal is
  // fine). gpsLost drives the route pill.
  const lastGoodFixAtRef = useRef(0);
  const gapStartedAtRef = useRef(null);
  // Whether the user was already off the path when the current (or last) GPS
  // outage began: such an outage is never bridged.
  const gapFromOffPathRef = useRef(false);
  const [gpsLost, setGpsLost] = useState(false);
  // Mirrored for the geolocation watcher, which reads it from a closure that
  // outlives any one render - the same reason isTracingPathRef exists.
  const gpsLostRef = useRef(false);
  // null, "noperm" or "locoff": what the DEVICE said about why fixes stopped,
  // as opposed to them merely not arriving. Set from the two error paths and
  // cleared by the first good fix.
  const locBlockedRef = useRef(null);
  // The last cause seen since the last good fix. It outlives locBlockedRef,
  // which the location poll clears as soon as location is back on, so the
  // "back" message can still name what had stopped the fixes.
  const lastBlockCauseRef = useRef(null);
  // Fixes the system flagged as mocked, in a row. One is a quirk - a fused
  // provider, a car mount, a paired watch - two is somebody faking a walk.
  const mockedFixRunRef = useRef(0);

  // What is WRONG right now, while a route or a trace is being followed:
  //   "noperm"   - the location permission has been taken away
  //   "locoff"   - location is switched off on the device
  //   "gps"      - no usable fix
  //   "offpath"  - tracing, and the user has left the line
  //   "rejoin"   - tracing, back ON the line but still short of the point they
  //                left it at, so nothing is being recorded although it looks
  //                as though it is. The state worth naming: the other three
  //                announce themselves, this one is invisible
  //   "offroute" - navigating, off the route, recalculation pending
  // Derived from what the watcher already tracks, never set from two places.
  const [trackStatus, setTrackStatus] = useState(null);
  const trackStatusRef = useRef(null);
  // GPS outranks the rest: without a fix there is no way to know whether the
  // path was left at all, so saying anything about it would be a guess.
  // What stopped the fixes outranks the fact that they stopped: "signal lost"
  // is a worse answer than "you turned it off" whenever the device said which.
  const nextTrackStatus = () => {
    if (!isNavigationTrackingRef.current) return null;
    if (locBlockedRef.current) return locBlockedRef.current;
    if (gpsLostRef.current) return "gps";
    if (isTracingPathRef.current) {
      if (!traceLostPointRef.current) return null;
      return isOffPathRef.current ? "offpath" : "rejoin";
    }
    return isOffPathRef.current ? "offroute" : null;
  };
  const syncTrackStatus = () => {
    const next = nextTrackStatus();
    if (trackStatusRef.current === next) return;
    trackStatusRef.current = next;
    setTrackStatus(next);
  };
  // The device said why the fixes stopped. Holding needs no code of its own:
  // with no usable fix the split never advances, so nothing is credited for as
  // long as this stands - this only makes it visible and correctly named.
  const noteLocationBlocked = (kind) => {
    if (locBlockedRef.current === kind) return;
    locBlockedRef.current = kind;
    lastBlockCauseRef.current = kind;
    // A trace treats location switched off or taken away like leaving the
    // path: the progress is pinned at the last point walked, nothing done
    // without location is bridged when it comes back (unlike a signal lost in
    // a tunnel), and the user has to go back to that point to carry on.
    if (isTracingPathRef.current && isNavigationTrackingRef.current && !traceLostPointRef.current) {
      const passed = passedPathCoordsRef.current;
      if (passed.length > 0) traceLostPointRef.current = passed[passed.length - 1];
      gapFromOffPathRef.current = true;
    }
    syncTrackStatus();
  };

  // A fix the system flagged as mocked. Two in a row end the trace: one can be
  // a quirk of a fused provider, two at the watcher's rate is a fake-GPS app,
  // and ending on the first would throw away real walks.
  // Only a TRACE is stopped - it is the trace that makes a claim about where
  // somebody was. Navigating with a mocked position harms nobody.
  const noteMockedFix = () => {
    if (!isTracingPathRef.current) return;
    mockedFixRunRef.current += 1;
    if (mockedFixRunRef.current < 2) return;
    mockedFixRunRef.current = 0;
    // The cancel path, not a new one: it puts the path back, drops the sight
    // visits the walk had collected and writes no record.
    endNavigationRef.current?.();
    setMockedTraceAlert(true);
  };

  // A mocked fix cannot be produced in a browser or on a phone without a
  // fake-GPS app, so the check gets a way in while developing. Vite replaces
  // import.meta.env.DEV with false for a build and drops the branch, so this
  // reaches no user - the build is grepped for the name to prove it.
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    window.__rontoTestMockedFix = noteMockedFix;
    return () => { delete window.__rontoTestMockedFix; };
  }, []);

  const trackStatusToast = (status) => {
    const text = status === "gps"
      ? `GPS signal lost - ${isTracingPathRef.current ? "tracing" : "navigation"} continues when it is back.`
      : status === "noperm"
        ? (isTracingPathRef.current
          ? "Location permission was taken away - give it back, then go back to the marked point to carry on tracing."
          : "Location permission was taken away - navigation is held until it is given back.")
        : status === "locoff"
          ? (isTracingPathRef.current
            ? "Location is off - turn it on, then go back to the marked point to carry on tracing."
            : "Location is off - navigation is held until it is back on.")
          : status === "offpath"
        ? "Off the path - go back to the marked point where you left it to carry on tracing."
        : status === "rejoin"
          ? "Tracing is held at the marked point where you left the path - go back there to carry on."
          : "Off the route - recalculating.";
    // __status marks it the way __undo marks an undo toast: whoever clears a
    // toast clears only its own kind, so neither wipes the other by accident.
    return { text, __status: status };
  };
  // Navigation's notification line is what is left, which no location can
  // tell any more - so while there is none it says why, by the same name as
  // the info box. A trace's line (walked and the clock) carries on. The next
  // usable fix on the route writes the figures back.
  useEffect(() => {
    if (!isNavigationTrackingRef.current || isTracingPathRef.current) return;
    const label = noLocationLabel(trackStatus, gpsLostRef.current);
    if (label) RecordingNotification.setStats({ slot: "route", text: label, distanceText: label }).catch(() => {});
  }, [trackStatus]);
  // While a route or trace is being followed, notice when usable fixes stop
  // coming. Nothing is paused - the user is still moving, and the trace's
  // clock keeps running - they are only told why the progress stands still.
  useEffect(() => {
    if (!isNavigationTracking) return;
    lastGoodFixAtRef.current = Date.now();
    gapStartedAtRef.current = null;
    let tick = 0;
    const id = setInterval(() => {
      // Switching location off gives no error - the fixes just stop, and
      // after a while that would only read "GPS signal lost". So the device
      // is asked every few seconds; back on, the "off" notice goes and the
      // first fix carries on (or the GPS notice takes over until one comes).
      if (Capacitor.isNativePlatform() && tick++ % 3 === 0) {
        PowerStatus.isLocationEnabled()
          .then((r) => {
            if (!isNavigationTrackingRef.current || r?.enabled == null) return;
            if (!r.enabled) noteLocationBlocked("locoff");
            else if (locBlockedRef.current === "locoff") {
              locBlockedRef.current = null;
              syncTrackStatus();
            }
          })
          .catch(() => {});
      }
      if (gapStartedAtRef.current == null && Date.now() - lastGoodFixAtRef.current > GPS_LOST_MS) {
        gapStartedAtRef.current = Date.now();
        // Where the user was when the signal went: on the line, an outage can
        // be bridged (a tunnel); already off it, it cannot - they have to come
        // back to where they left it, signal or not.
        gapFromOffPathRef.current = !!isOffPathRef.current || !!traceLostPointRef.current;
        gpsLostRef.current = true;
        setGpsLost(true);
        // No timed toast any more: the standing status line says it for as
        // long as it is true, and stops saying it the moment it is not.
        syncTrackStatus();
      }
      // There is one toast slot, and an undo toast may borrow it mid-outage.
      // Put the status back when the slot is free again - and ONLY then, so a
      // live message is never stolen. A functional update reads the current
      // value without a ref for it.
      const standing = trackStatusRef.current;
      if (standing) {
        setToastMsg((cur) => (cur === null ? trackStatusToast(standing) : cur));
      }
    }, 1000);
    return () => {
      clearInterval(id);
      gapStartedAtRef.current = null;
      gpsLostRef.current = false;
      setGpsLost(false);
      // The one teardown that runs on every tracking -> false transition,
      // pause included: a paused trace is not off the path, it is paused.
      trackStatusRef.current = null;
      setTrackStatus(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNavigationTracking]);
  // The status owns the toast while it stands. Clearing is guarded: a toast
  // that replaced ours stays, ours goes.
  useEffect(() => {
    if (trackStatus) {
      showToast(trackStatusToast(trackStatus), 0);
      return;
    }
    setToastMsg((cur) => (cur && typeof cur === "object" && cur.__status ? null : cur));
    // showToast and trackStatusToast are stable within a render pass and
    // depending on them would re-show the message on every unrelated change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackStatus]);

  // While a trace is held - off the path, back on it short of where it was
  // left, or without a signal after leaving it - the point it waits at is
  // marked on the map: that is where the user has to go back to.
  const lostPointMarkerRef = useRef(null);
  useEffect(() => {
    const map = mapRef.current;
    const at = traceLostPointRef.current;
    const show = !!map && !!at && isTracingPathRef.current
      && (trackStatus === "offpath" || trackStatus === "rejoin" || trackStatus === "gps"
        || trackStatus === "locoff" || trackStatus === "noperm");
    if (!show) {
      lostPointMarkerRef.current?.remove();
      lostPointMarkerRef.current = null;
      return;
    }
    if (!lostPointMarkerRef.current) {
      const el = document.createElement("div");
      el.className = "trace-lost-point";
      el.title = "Go back here to carry on tracing";
      lostPointMarkerRef.current = new mapboxgl.Marker({ element: el }).setLngLat(at).addTo(map);
    } else {
      lostPointMarkerRef.current.setLngLat(at);
    }
  }, [trackStatus]); // ending the trace clears the status, and with it the mark

  // A running recording is told the same when location is switched off: it
  // has no status line of its own, so the toast stands while it is off and
  // gives way to a short "back on" when it returns.
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !isRecordingStarted || isRecordingPaused) return undefined;
    let off = false;
    const check = () => {
      PowerStatus.isLocationEnabled()
        .then((r) => {
          if (r?.enabled == null) return;
          if (!r.enabled && !off) {
            off = true;
            showToast({ text: "Location is off - the recording is held until it is back on.", __recLoc: true }, 0);
          } else if (r.enabled && off) {
            off = false;
            setToastMsg((cur) => (cur && typeof cur === "object" && cur.__recLoc ? null : cur));
            showToast("Location is back on - recording continues.", 2500);
          }
        })
        .catch(() => {});
    };
    check();
    const id = setInterval(check, 3000);
    return () => {
      clearInterval(id);
      if (off) setToastMsg((cur) => (cur && typeof cur === "object" && cur.__recLoc ? null : cur));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRecordingStarted, isRecordingPaused]);

  // The user's last fix as state, [lng, lat], so the trace controls can dim
  // when the user is not where they would work. The location control keeps
  // its own copy for everything else; this one only moves when the fix moves
  // by more than a metre, so a phone lying still does not re-render the page.
  const [userFix, setUserFix] = useState(null);
  const noteUserFix = (lng, lat) => {
    if (lng == null || lat == null) return;
    setUserFix((prev) => (prev && haversineDistance([prev, [lng, lat]]) < 1 ? prev : [lng, lat]));
  };
  const routeTotalDistanceRef = useRef(null);
  // A trace follows the path as it is, so unlike a navigation route it is never
  // editable; the state twin lets the actions bar drop the editing controls.
  const [isTracingPath, setIsTracingPath] = useState(false);
  const isTracingPathRef = useRef(false);
  // A completed trace is recorded, and its duration is the clock's from Start to
  // the end - a pause does not stop it. The pause refs only say whether the
  // trace is paused right now (no samples are taken then).
  const traceStartTimeRef = useRef(null);
  const tracePauseAccumulatedRef = useRef(0);
  const tracePauseStartRef = useRef(null);
  // Where along the path the trace was, and when: [metres, moving seconds]
  // every 10 m or so. Kept on the record as `samples`, for its pace chart.
  const traceSamplesRef = useRef([]);


  const [exportAlert, setExportAlert] = useState(null); // { data, scope, baseName }
  // The export the user has chosen a format for, held back while they are asked
  // about what that format cannot carry: { data, scope, baseName, format, lost }
  const [exportLossAlert, setExportLossAlert] = useState(null);
  // A sight acted on WITHOUT its path stops being a sight, whichever road it
  // takes: it is shared and exported as a marker, and moved and copied as one.
  // Asked once, at Save or at Share - before the chooser, since every option
  // behind it loses the same thing - rather than behind each option.
  // { run, count, kind: "save" | "share" }
  const [sightLoneAlert, setSightLoneAlert] = useState(null);
  // One chooser serves the detail panel's Share, the features list's Add and the
  // list's Share: { title, options: [{ text, run }], cancelText? }, or null
  // when none is up. cancelText renames the "Close" button.
  const [filterAlert, setFilterAlert] = useState(false);
  const [chooser, setChooser] = useState(null);
  // The folder-name prompt of an opened link or file's "Save in folder".
  const [importFolderAlert, setImportFolderAlert] = useState(false);
  // The link prompt of the Add menu's "Import features by link".
  const [importLinkAlert, setImportLinkAlert] = useState(false);
  // The chosen action, run only once the chooser has CLOSED. Most choices open
  // an overlay of their own - a file picker, the naming modal, the export
  // format alert - and two must never be up at once.
  const pendingChoiceRef = useRef(null);
  const [featuresLocked, setFeaturesLocked] = useState(false);
  const featuresLockedRef = useRef(false);

  // Offline maps state
  const [offlineRegions, setOfflineRegions] = useState([]);
  // Mirrored for the Update all loop, which is async and would otherwise read
  // the list as it was when the run started - the same device as
  // openCollectionIdRef and featListFilterRef.
  const offlineRegionsRef = useRef([]);
  const [showOfflineMapsPanel, setShowOfflineMapsPanel] = useState(false);
  const [isOfflineDownloadMode, setIsOfflineDownloadMode] = useState(false);
  const [offlineTileEstimate, setOfflineTileEstimate] = useState(null);
  const [currentMapZoom, setCurrentMapZoom] = useState(14);
  const [downloadProgress, setDownloadProgress] = useState(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [currentDownloadRegionId, setCurrentDownloadRegionId] = useState(null);
  const [downloadingRegion, setDownloadingRegion] = useState(null);
  const downloadingRegionRef = useRef(null);
  // Resolver for the in-flight base-map download promise (ensureBaseMap). Both
  // the SW message path and the native tileProgress path resolve it via the
  // unified offline-event handler, so base completion works on either backend.
  const baseDownloadResolveRef = useRef(null);
  // The id of the base map record being downloaded, so Stop can name it.
  const baseDownloadIdRef = useRef(null);
  // The same for a REGION download. startRegionDownload only hands the work
  // over - native resolves once the plugin has accepted it, web posts a message
  // and returns - so without this "update all" would fire every region at once
  // instead of one after another.
  const regionDownloadResolveRef = useRef(null);
  // ONE download at a time. The progress ring, the rectangle being drawn,
  // isDownloading and the single regionDownloadResolveRef above all speak about
  // a single download - a second one started while the first runs does not just
  // compete for bandwidth, its completion event resolves the FIRST one's promise
  // and whoever was waiting walks on believing their own download finished.
  // So work asked for while a download is in flight waits its turn, FIFO.
  // Rule: a job never enqueues. ensureBaseMap is called from inside the region
  // jobs, so it stays direct - enqueueing from within a job would wait for a
  // turn the job itself is holding.
  const downloadQueueRef = useRef(Promise.resolve());
  const queueSeqRef = useRef(0);
  const droppedQueueRef = useRef(new Set());
  // What is waiting, for the rows that say so: [{ id, name }].
  const [queuedDownloads, setQueuedDownloads] = useState([]);
  // True while Update all is working through the list, so the row actions do
  // not offer a second run over the same regions.
  const [updatingAllRegions, setUpdatingAllRegions] = useState(false);
  const [offlineDeleteAlert, setOfflineDeleteAlert] = useState(null);
  const [offlineBaseMap, setOfflineBaseMap] = useState(null);
  // Mirrored for ensureBaseMap: an Update all run holds one closure for its
  // whole length, so reading the state there said "no base map yet" long after
  // one had arrived - and the base map was downloaded again before every single
  // region. The ref is what the skip test reads.
  const offlineBaseMapRef = useRef(null);
  const [offlineBaseDeleteAlert, setOfflineBaseDeleteAlert] = useState(false);
  const [offlineSort, setOfflineSort] = useState("dist-asc");
  // The selected offline row: a region id, "__base__" or "__downloading__".
  // Selected means a blue row with its side actions and a blue rectangle.
  const [shownRegionId, setShownRegionId] = useState(null);
  // The region row under the mouse, which lights its rectangle grey and does
  // nothing else.
  const [hoveredRegionId, setHoveredRegionId] = useState(null);
  // Regions kept off the map. Display only — the tiles stay cached and in use —
  // so it lives in this browser's storage, not with the region itself.
  const [hiddenRegionIds, setHiddenRegionIds] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem("rontomap_offline_hidden_regions") || "[]");
      return new Set(Array.isArray(stored) ? stored : []);
    } catch {
      return new Set();
    }
  });
  // The offline panel's Delete all, which asks what to keep.
  // Bridge for the map click handler, which is set up once.
  const selectOfflineRegionRef = useRef(null);
  const [selectedRoutingSubId, setSelectedRoutingSubId] = useState(null);
  const [selectedFeatureListRef, setSelectedFeatureListRef] = useState(null);
  // The list row under the mouse, which lights its feature without selecting it.
  const [hoveredListRef, setHoveredListRef] = useState(null);
  // A screen without hover (a phone, a tablet): rows carry an always-visible
  // ellipsis that reveals their side actions, since there is no pointer to
  // rest on them. Followed live, for a tablet that gains or loses a mouse.
  const [touchUI, setTouchUI] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia?.("(hover: none)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia?.("(hover: none)");
    if (!mq) return;
    const onChange = () => setTouchUI(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  const [renameRegionTarget, setRenameRegionTarget] = useState(null);

  // Offline routing (Android only) — installed graphs + Geofabrik suggestions
  const [routingRegions, setRoutingRegions] = useState([]);
  const [routingSuggestions, setRoutingSuggestions] = useState([]);
  const [routingSuggestLoading, setRoutingSuggestLoading] = useState(false);
  const [routingProgress, setRoutingProgress] = useState(null);
  const routingProgressRef = useRef(null);
  useEffect(() => { routingProgressRef.current = routingProgress; }, [routingProgress]);
  // The suggestion being downloaded, kept apart from the suggestions list -
  // that list is cleared when the Routing data row is folded, and the row of
  // a download in progress must stay on show without searching again.
  const [routingActiveRegion, setRoutingActiveRegion] = useState(null);
  const [routingExpanded, setRoutingExpanded] = useState(false);

  const offlineDownloadModeRef = useRef(false);
  const offlineFlowActiveRef = useRef(false);
  const offlineRectBoundsRef = useRef(null);
  const offlineRectDetachedRef = useRef(false);
  const offlineRectHandlesRef = useRef([]);
  const rectMethodsRef = useRef(null);
  const idMapStyleRef = useRef(idMapStyle);
  const isEmbeddedRef = useRef(new URLSearchParams(window.location.search).get("embedded") === "true");
  // Embed opt-ins, only meaningful together with embedded=true:
  //   interact=true    - pan/zoom right away, no tap-to-activate step, hover cursor on features
  //   geolocation=true - show and enable the location control
  const embedInteractRef = useRef(
    isEmbeddedRef.current && new URLSearchParams(window.location.search).get("interact") === "true",
  );
  const embedGeolocationRef = useRef(
    isEmbeddedRef.current && new URLSearchParams(window.location.search).get("geolocation") === "true",
  );
  // The ready event goes out once per frame load, and not before the features
  // named in the URL are on the map: a page that asks for one by id the moment
  // it hears ready must find it there.
  const embedReadySentRef = useRef(false);
  // Which features collection is on the map right now. The URL puts the first
  // one there; an embedding page can swap it for another without reloading.
  const embedFeaturesIdRef = useRef(new URLSearchParams(window.location.search).get("features_collection"));
  // Swaps the features on the map for a collection's data in place; assigned
  // in the embed command effect, also used when the server has a fresher copy
  // of what was first drawn from the cache.
  const replaceEmbeddedFeaturesRef = useRef(null);
  // The collection most recently asked for. Reads finish in any order, so one
  // for a collection that has since been swapped away must not land.
  const embedWantedIdRef = useRef(embedFeaturesIdRef.current);
  // Guards prepare-offline: the tile sweep is long, and a second one
  // started on top of it would double the work and the progress numbers.
  const embedOfflineBusyRef = useRef(false);
  const embeddedFocusedRef = useRef(false);
  // Re-applies the embed interaction policy; assigned in the map-init effect.
  const applyEmbedInteractionPolicyRef = useRef(null);

  // Tell an embedding page the frame is live and can take commands. Sent once:
  // from the map's load event, or, when the URL names a features collection,
  // only after those features are on the map.
  const postEmbedReady = () => {
    if (!isEmbeddedRef.current || embedReadySentRef.current) return;
    embedReadySentRef.current = true;
    postEmbeddedEvent("ready", { styleId: idMapStyleRef.current });
  };

  // A toast can be flicked away in any direction — it is a small target and the
  // user has no reason to aim. The pill follows the finger, then either leaves
  // or springs back, like the panel.
  const toastRef = useRef(null);
  // What is on the pill right now, for the gesture handlers: they are built
  // once and would otherwise read the message as it was when they were made.
  const toastMsgRef = useRef(null);
  // A new message can land on the same pill mid-swipe, so clear whatever offset
  // and fade the gesture left behind before it is shown.
  useEffect(() => {
    toastMsgRef.current = toastMsg;
    const el = toastRef.current;
    if (!el) return;
    el.style.transition = "";
    el.style.transform = "";
    el.style.opacity = "";
  }, [toastMsg]);

  // A status toast is not news but a state, so it does not go when flicked -
  // and it must not follow the finger either: a pill that slides back looks
  // broken rather than deliberate.
  const toastIsStatus = () => {
    const cur = toastMsgRef.current;
    return !!(cur && typeof cur === "object" && cur.__status);
  };

  const toastSwipe = useSwipeable({
    onSwiping: (e) => {
      if (toastIsStatus()) return;
      const el = toastRef.current;
      if (!el) return;
      el.style.transition = "none";
      el.style.transform = `translateX(calc(-50% + ${e.deltaX}px)) translateY(${Math.max(0, e.deltaY)}px)`;
      el.style.opacity = String(Math.max(0, 1 - Math.max(Math.abs(e.deltaX), Math.max(0, e.deltaY)) / 160));
    },
    onSwiped: (e) => {
      if (toastIsStatus()) return;
      const el = toastRef.current;
      if (!el) return;
      const far = Math.abs(e.deltaX) > 60 || e.deltaY > 60 || e.velocity > 0.5;
      if (far) {
        dismissToast();
        return;
      }
      el.style.transition = "transform 0.2s ease, opacity 0.2s ease";
      el.style.transform = "";
      el.style.opacity = "";
    },
    trackTouch: true,
    trackMouse: true,
  });

  // Swipe down (portrait) or left (landscape) closes the feature detail panel
  const featurePanelSwipe = useSwipeable({
    onSwiping: (e) => {
      const isPortrait = window.matchMedia("(orientation: portrait)").matches;
      if (isPortrait) return; // portrait dismissal is via the handle drag
      if (!featurePanelRef.current) return;
      if (e.deltaX >= 0) return; // only leftward (closing) follows finger
      featurePanelRef.current.style.transition = "none";
      featurePanelRef.current.style.transform = `translateX(${e.deltaX}px)`;
    },
    onSwiped: (e) => {
      const isPortrait = window.matchMedia("(orientation: portrait)").matches;
      if (isPortrait) return;
      const el = featurePanelRef.current;
      if (!el) return;
      el.style.transition = "transform 0.2s ease";
      const shouldClose = e.dir === "Left" && (e.deltaX < -100 || e.velocity > 0.5);
      if (shouldClose) {
        el.style.transform = "translateX(-100%)";
        setTimeout(() => {
          dismissPanel();
          if (featurePanelRef.current) {
            featurePanelRef.current.style.transform = "";
            featurePanelRef.current.style.transition = "";
          }
        }, 200);
      } else {
        el.style.transform = "";
        setTimeout(() => {
          if (featurePanelRef.current) featurePanelRef.current.style.transition = "";
        }, 220);
      }
    },
    trackTouch: true,
    trackMouse: true,
    delta: 10,
  });

  // Places the map context menu: inside the viewport, and clear of the open
  // panel. Split out of the ref callback so it can be re-run whenever the
  // panel's geometry changes under a menu that is already up - a sheet dragged
  // to another level, an orientation change, a panel opening late.
  const placeMenu = useCallback((el) => {
    if (!el) return;
    // Reset so the element can expand to its natural size before measuring
    el.style.maxHeight = "";
    el.style.transform = "";
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const PAD = 12;
    // On mobile (Capacitor), account for system navigation bar via safe-area-inset-bottom
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;bottom:0;height:env(safe-area-inset-bottom,0px);pointer-events:none;visibility:hidden";
    document.body.appendChild(probe);
    const safeBottom = probe.getBoundingClientRect().height;
    probe.remove();
    let bottomLimit = vh - safeBottom - PAD;
    let leftLimit = PAD;
    // An open panel is an edge too: the bottom sheet's top in portrait, the
    // sidebar's right side in landscape. The ref can briefly point at a panel
    // that has just unmounted, hence the connected/size check.
    const panel = featurePanelRef.current;
    const portrait = window.matchMedia("(orientation: portrait)").matches;
    let panelRect = null;
    if (panel?.isConnected) {
      const pr = panel.getBoundingClientRect();
      if (pr.width > 0 && pr.height > 0) {
        panelRect = pr;
        if (portrait) {
          bottomLimit = Math.min(bottomLimit, pr.top - PAD);
        } else {
          leftLimit = Math.max(leftLimit, pr.right + PAD);
        }
      }
    }
    const clickY = rect.top - 8; // undo the default translate(-50%, 8px) offset
    // A click on the panel itself anchors the menu at the panel's edge.
    const anchorY = Math.min(clickY, bottomLimit);
    const dy = anchorY - clickY;
    const spaceBelow = bottomLimit - (anchorY + 8);
    const spaceAbove = anchorY - PAD;

    // Vertical: flip above if not enough space below
    let translateY = `${8 + dy}px`;
    if (rect.height > spaceBelow) {
      if (spaceAbove > spaceBelow && spaceAbove >= 80) {
        translateY = `calc(-100% - ${8 - dy}px)`;
        if (rect.height > spaceAbove) el.style.maxHeight = `${spaceAbove}px`;
      } else {
        el.style.maxHeight = `${Math.max(spaceBelow, 80)}px`;
      }
    }

    // Horizontal: shift away from whichever side the menu crosses
    let translateX = "-50%";
    const menuLeft = rect.left;
    const menuRight = rect.right;
    if (menuLeft < leftLimit) {
      const shift = leftLimit - menuLeft;
      translateX = `calc(-50% + ${shift}px)`;
    } else if (menuRight > vw - PAD) {
      const shift = menuRight - (vw - PAD);
      translateX = `calc(-50% - ${shift}px)`;
    }

    el.style.transform = `translate(${translateX}, ${translateY})`;

    // Everything above is an ESTIMATE: it works from the menu's natural height,
    // and capping maxHeight changes that height after the fact. So look at
    // where the menu actually landed and, if it still crosses the panel, push
    // it clear - up in portrait, right in landscape. That turns "should not
    // overlap the panel" from arithmetic into a guarantee, whatever the
    // estimate got wrong.
    if (!panelRect) return;
    const landed = el.getBoundingClientRect();
    const crosses =
      landed.right > panelRect.left && landed.left < panelRect.right
      && landed.bottom > panelRect.top && landed.top < panelRect.bottom;
    if (!crosses) return;
    let fixX = 0;
    let fixY = 0;
    if (portrait) {
      // Lift it so its foot sits above the panel; if the band above the panel
      // is shorter than the menu, cap it there and pin it to the top edge.
      const band = panelRect.top - PAD - PAD;
      if (landed.height > band) {
        el.style.maxHeight = `${Math.max(band, 80)}px`;
        fixY = PAD - landed.top;
      } else {
        fixY = (panelRect.top - PAD) - landed.bottom;
      }
    } else {
      fixX = (panelRect.right + PAD) - landed.left;
      const over = (landed.right + fixX) - (vw - PAD);
      if (over > 0) fixX -= over;
    }
    if (fixX || fixY) {
      el.style.transform =
        `translate(calc(${translateX} + ${Math.round(fixX)}px), calc(${translateY} + ${Math.round(fixY)}px))`;
    }
  }, []);

  // The element itself, so a menu already on screen can be placed again.
  const menuElRef = useRef(null);
  const menuRefCallback = useCallback((el) => {
    menuElRef.current = el;
    placeMenu(el);
  }, [placeMenu]);

  // Add or update the name label on a marker element
  const updateMarkerLabel = (marker) => {
    const el = marker.getElement();
    let label = el.querySelector(".marker-label");
    if (marker._markerName) {
      if (!label) {
        label = document.createElement("div");
        label.className = "marker-label";
        el.appendChild(label);
      }
      label.textContent = marker._markerName;
    } else {
      label?.remove();
    }
  };

  // Compute marker menu screen position from its geographic coordinates
  const computeMenuPos = (marker) => {
    const point = mapRef.current.project(marker.getLngLat());
    const rect = mapRef.current.getContainer().getBoundingClientRect();
    return { x: rect.left + point.x, y: rect.top + point.y };
  };

  // Detect native Android (not web browser on Android)
  const isNativeAndroid = () => {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  };

  // Get query params from URL
  const getQueryParams = (param) => {
    console.log("getQueryParams:", param);
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get(param);
  };

  // Keep the attribution minimal by removing the default "Improve this map" link
  const cleanupAttribution = () => {
    console.log("cleanupAttribution");
    const tryAdd = () => {
      const el = mapRef.current?.getContainer()?.querySelector(".mapboxgl-ctrl-attrib-inner");

      if (!el) {
        // Retry on next animation frame
        requestAnimationFrame(tryAdd);
        return;
      }

      el.innerHTML = el.innerHTML.replace("Improve this map", "");
    };

    tryAdd();
  };

  // Toggle fullscreen — used by useDoubleTap and by feature double-click
  const toggleFullscreenRef = useRef(null);
  const toggleFullscreen = useCallback(() => {
    console.log("Event > ToggleFullscreen");
    const controlsContainer = document.querySelector(".mapboxgl-control-container");
    const fsTarget = document.documentElement;

    if (!fullscreen) {
      if (controlsContainer) {
        controlsContainer.style.display = "none";
        // Android: Hide status bar using Capacitor
        if (isNativeAndroid()) {
          console.log("Android: Enter fullscreen.");
          StatusBar.hide();
          Fullscreen.enter();
        }
        // Try native fullscreen
        if (fsTarget.requestFullscreen) {
          fsTarget.requestFullscreen();
        }
        // @ts-ignore
        else if (fsTarget.webkitRequestFullscreen) {
          /* Safari */
          // @ts-ignore
          fsTarget.webkitRequestFullscreen();
        }
        // @ts-ignore
        else if (fsTarget.msRequestFullscreen) {
          /* IE11 */
          // @ts-ignore
          fsTarget.msRequestFullscreen();
        }
      }
    } else {
      if (controlsContainer) controlsContainer.style.display = "block";
      // Android: Show status bar
      if (isNativeAndroid()) {
        console.log("Android: Exit fullscreen.");
        StatusBar.show();
        Fullscreen.exit();
      }
      // Exit native fullscreen
      if (document.fullscreenElement) {
        if (document.exitFullscreen) {
          document.exitFullscreen();
        }
      }
      // @ts-ignore
      else if (document.webkitFullscreenElement) {
        /* Safari */
        // @ts-ignore
        if (document.webkitExitFullscreen) {
          // @ts-ignore
          document.webkitExitFullscreen();
        }
      }
      // @ts-ignore
      else if (document.msFullscreenElement) {
        /* IE11 */
        // @ts-ignore
        if (document.msExitFullscreen) {
          // @ts-ignore
          document.msExitFullscreen();
        }
      }
    }

    // Toggle state
    setFullscreen((prev) => !prev);

    // Resize map
    setTimeout(() => {
      if (mapRef.current) {
        mapRef.current.resize();
      }
    }, 100);
  }, [fullscreen]);
  toggleFullscreenRef.current = toggleFullscreen;

  // Double tap to toggle fullscreen
  const bind = useDoubleTap((e) => {
    console.log("Event > DoubleTap");
    // Ignore clicks on Mapbox controls
    if (e?.target?.closest(".mapboxgl-control-container")) {
      return;
    }
    toggleFullscreen();
  }, 300);

  // Sync fullscreen state when exiting via Escape/F11
  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement && !document.webkitFullscreenElement && !document.msFullscreenElement) {
        setFullscreen(false);
        const controlsContainer = document.querySelector(".mapboxgl-control-container");
        if (controlsContainer) controlsContainer.style.display = "block";
        if (isNativeAndroid()) {
          StatusBar.show();
          Fullscreen.exit();
        }
        setTimeout(() => {
          if (mapRef.current) mapRef.current.resize();
        }, 100);
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
    };
  }, []);

  // Resize map on view enter
  useIonViewWillEnter(() => {
    console.log("useIonViewWillEnter");
    if (mapRef.current) mapRef.current.resize();
  }, [mapStyle]);

  // Set map style URLs
  useEffect(() => {
    console.log("useEffect > idMapStyle:", idMapStyle);
    if (idMapStyle == "rontomap_streets_light") {
      setMapStyle(`mapbox://styles/aurelius-zd/${MAP_STYLE_IDS.rontomap_streets_light}`);
      document.querySelector('[data-control="change_map_style_rontomap_streets_light"]')?.classList.add("hidden");
      document.querySelector('[data-control="change_map_style_rontomap_streets_dark"]')?.classList.remove("hidden");
    } else if (idMapStyle == "rontomap_streets_dark") {
      setMapStyle(`mapbox://styles/aurelius-zd/${MAP_STYLE_IDS.rontomap_streets_dark}`);
      document.querySelector('[data-control="change_map_style_rontomap_streets_dark"]')?.classList.add("hidden");
      document.querySelector('[data-control="change_map_style_rontomap_satellite"]')?.classList.remove("hidden");
    } else if (idMapStyle == "rontomap_satellite") {
      setMapStyle(`mapbox://styles/aurelius-zd/${MAP_STYLE_IDS.rontomap_satellite}`);
      document.querySelector('[data-control="change_map_style_rontomap_satellite"]')?.classList.add("hidden");
      document.querySelector('[data-control="change_map_style_rontomap_streets_light"]')?.classList.remove("hidden");
    }
  }, [idMapStyle]);

  const haversineDistance = (coords) => {
    const toRad = (d) => (d * Math.PI) / 180;
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
      const [lon1, lat1] = coords[i - 1];
      const [lon2, lat2] = coords[i];
      const dLat = toRad(lat2 - lat1);
      const dLon = toRad(lon2 - lon1);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
      total += 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }
    return total;
  };

  const haversinePoint = (lat1, lon1, lat2, lon2) => {
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };

  // How far the user must have moved before a recorded track takes another
  // point. It keeps GPS jitter out of the line and out of the measured
  // distance, and it is what makes a recording that never moved stay a single
  // point, so the degenerate-track guard in confirmStopTrackRecording discards
  // it instead of saving a zero-length path of one repeated coordinate.
  // Both recording paths gate on this - the native background watcher's
  // onRecordingFix and the web-only branch of the "geolocate" handler.
  const RECORD_MIN_STEP_M = 5;
  const recordingStepTooSmall = (coord) => {
    const prev = trackCoordsRef.current[trackCoordsRef.current.length - 1];
    return !!prev && haversinePoint(prev[1], prev[0], coord[1], coord[0]) < RECORD_MIN_STEP_M;
  };

  const formatDistance = (meters) => {
    if (meters == null) return "";
    if (unitsRef.current === "imperial") {
      if (meters < M_PER_MI / 10) return `${Math.round(meters * FT_PER_M)} ft`;
      return `${(meters / M_PER_MI).toFixed(1)} mi`;
    }
    if (meters < 1000) return `${Math.round(meters)} m`;
    return `${(meters / 1000).toFixed(1)} km`;
  };

  const formatElevation = (meters) =>
    unitsRef.current === "imperial" ? `${Math.round(meters * FT_PER_M)} ft` : `${Math.round(meters)} m`;

  const formatDuration = (seconds) => {
    if (seconds == null) return "";
    if (seconds < 60) return "< 1 min";
    const mins = Math.round(seconds / 60);
    if (mins < 60) return `${mins} min`;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs} h ${rem} min` : `${hrs} h`;
  };

  // yyyy-mm-dd whatever the device locale says, in local time — a recording is
  // named for the day the user made it, so this must not slide across a
  // timezone via toISOString(). One fixed pattern on purpose: it is
  // unambiguous everywhere, and sorting a list of dated names A-Z also puts
  // them in chronological order.
  const formatDateYMD = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

  // Wall-clock time of day for a recorded trace's start and finish: 24-hour
  // with metric units, AM/PM with imperial.
  const formatClock = (ts) => formatTimeOfDay(ts, units === "imperial");

  const formatRecordingDuration = (seconds) => {
    const total = Math.max(0, Math.floor(seconds ?? 0));
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
  };

  const formatETA = (seconds) => {
    if (seconds == null) return "";
    // "(+N)" when the arrival falls N calendar days from today.
    const now = Date.now();
    return clockWithDay(now + seconds * 1000, now, units === "imperial");
  };

  // Screen-space hit test against the marker elements, for cases where the
  // markers can't receive pointer events themselves (embedded mode makes them
  // click-through so a drag that starts on a pin still pans the map).
  const findMarkerAtPoint = (point) => {
    const map = mapRef.current;
    if (!map) return null;
    const container = map.getContainer().getBoundingClientRect();
    const x = container.left + point.x;
    const y = container.top + point.y;
    const TOLERANCE = 4; // a little slack for finger taps
    let hit = null;
    let hitDist = Infinity;
    for (const marker of markersRef.current) {
      const el = marker.getElement();
      if (!el || el.classList.contains("mapboxgl-user-location")) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue; // hidden markers
      if (x < r.left - TOLERANCE || x > r.right + TOLERANCE) continue;
      if (y < r.top - TOLERANCE || y > r.bottom + TOLERANCE) continue;
      const dx = x - (r.left + r.width / 2);
      const dy = y - (r.top + r.height / 2);
      const dist = dx * dx + dy * dy;
      if (dist < hitDist) {
        hitDist = dist;
        hit = marker;
      }
    }
    return hit;
  };

  // Initialize map and add controls
  useEffect(() => {
    console.log("useEffect > Initialize map");

    // Helper to create a marker with cursor and menu event handlers
    const createMarker = (lngLat, color = "#ff6f00") => {
      const marker = new mapboxgl.Marker({ color, draggable: false }).setLngLat(lngLat).addTo(mapRef.current);
      const el = marker.getElement();
      const setCursor = (value) => {
        el.style.setProperty("cursor", value, "important");
      };
      if (!isEmbeddedRef.current) setCursor("alias");
      let wasDragged = false;
      el.addEventListener("mousedown", () => {
        if (!marker.isDraggable()) return;
        setCursor("grabbing");
        mapRef.current.getContainer().classList.add("marker-dragging");
      });
      el.addEventListener("mouseup", () => {
        if (!marker.isDraggable()) return;
        setCursor("grab");
        mapRef.current.getContainer().classList.remove("marker-dragging");
      });

      // A press is not a drag. A tap on a recorded marker must keep doing what
      // it always did - open its panel, where the records are - so the question
      // is asked only once the pointer has actually MOVED. Mapbox draws the same
      // line at 3 px for click-versus-drag.
      const DRAG_ATTEMPT_PX = 4;
      let dragAttempt = null;
      const onDragAttemptMove = (e) => {
        if (!dragAttempt) return;
        if (Math.abs(e.clientX - dragAttempt.x) <= DRAG_ATTEMPT_PX
          && Math.abs(e.clientY - dragAttempt.y) <= DRAG_ATTEMPT_PX) return;
        dragAttempt = null;
        window.removeEventListener("pointermove", onDragAttemptMove, true);
        const count = marker._traces?.length ?? 0;
        if (count) setDiscardRecordsAlert({ kind: "drag", target: marker, count });
      };
      const endDragAttempt = () => {
        if (!dragAttempt) return;
        dragAttempt = null;
        window.removeEventListener("pointermove", onDragAttemptMove, true);
      };
      el.addEventListener("pointerdown", (e) => {
        // Only where a drag was wanted and the records are what stopped it.
        if (!marker._dragWanted || !marker._traces?.length) return;
        dragAttempt = { x: e.clientX, y: e.clientY };
        window.addEventListener("pointermove", onDragAttemptMove, true);
      });
      el.addEventListener("pointerup", endDragAttempt);
      el.addEventListener("pointercancel", endDragAttempt);
      marker.on("dragstart", () => {
        wasDragged = true;
      });
      marker.on("dragend", () => {
        setCursor(marker.isDraggable() ? "grab" : "alias");
        mapRef.current.getContainer().classList.remove("marker-dragging");
        setTimeout(() => {
          wasDragged = false;
        }, 0);
        // If marker is not already a sight, check proximity to finished paths
        if (!marker._sightPath) {
          const map = mapRef.current;
          const pos = marker.getLngLat();
          const markerPx = map.project(pos);
          const THRESHOLD_PX = 30;
          let bestPath = null;
          let bestDistSq = THRESHOLD_PX * THRESHOLD_PX;
          for (const p of pathsRef.current) {
            if (!p.isFinished || p.vertices.length < 2) continue;
            const line = pathHelpersRef.current.getRenderedLine(p);
            const result = pathHelpersRef.current.closestPointOnLineWithIndex(line, [pos.lng, pos.lat]);
            const ptPx = map.project(result.point);
            const dx = ptPx.x - markerPx.x, dy = ptPx.y - markerPx.y;
            const distSq = dx * dx + dy * dy;
            if (distSq < bestDistSq) {
              bestDistSq = distSq;
              bestPath = p;
            }
          }
          if (bestPath) {
            pendingAttachSightRef.current = { marker, path: bestPath };
            setAttachSightAlert(true);
          }
        }
      });
      el.addEventListener("contextmenu", (e) => {
        // Context menu on features is disabled — the map context menu
        // handles all contextual actions. Prevent the browser default only.
        e.preventDefault();
      });
      let markerClickTimer = null;
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (wasDragged) return;
        // A paused trace or navigation leaves the map's features to be opened.
        if (isPathModeRef.current && !pausedSession()) return;
        // Embedded features are click-through (see the .embedded rule in
        // Map.css), so this never fires there — the map click handler
        // hit-tests markers and reports them to the embedding page instead.
        if (isEmbeddedRef.current) return;
        // While picking features to file, a click on the map is the other way
        // to tick one - no panel opens, and no fullscreen debounce either: this
        // is a tick, and a second one simply unticks. A sight ticks like
        // anything else; off its path it travels as a marker.
        if (selectModeRef.current) {
          toggleAddSelectionRef.current?.(marker);
          return;
        }
        // Debounce so a second click within 300ms toggles fullscreen instead of opening details
        if (markerClickTimer) {
          clearTimeout(markerClickTimer);
          markerClickTimer = null;
          if (toggleFullscreenRef.current) toggleFullscreenRef.current();
          return;
        }
        markerClickTimer = setTimeout(() => {
          markerClickTimer = null;
          if (showFeaturesListRef.current) {
            setSkipPanelAnim(true);
          }
          skipNextDetailsZoomRef.current = true;
          setSelectedFeature({ type: "marker", marker });
          if (!showFeaturesListRef.current) setSheetLevel(preferredSheetLevel.current);
        }, 300);
      });
      // Sync cursor with draggable state
      const origSetDraggable = marker.setDraggable.bind(marker);
      marker.setDraggable = (v) => {
        // A record says the user was AT this spot, so the position is held while
        // any record exists - the same rule that holds a recorded path's
        // geometry. A drag attempt asks to delete them (see below); deleting
        // them any other way unlocks it too. Enforced here rather than at the
        // call sites because every caller then gets it right for free, and
        // because sights are created through this same function, so they are
        // covered too.
        // _dragWanted remembers what was ASKED for, which is what tells a drag
        // the records are blocking from one nobody wanted in the first place.
        marker._dragWanted = !!v;
        const allowed = v && !marker._traces?.length;
        origSetDraggable(allowed);
        if (!isEmbeddedRef.current) setCursor(allowed ? "grab" : "alias");
      };
      marker._markerName = "";
      markersRef.current.push(marker);
      bumpFeaturesVersion();
      return marker;
    };
    createMarkerRef.current = createMarker;

    // Get sight marker colors based on parent path type
    const getSightColors = (path) => {
      if (path.isTrack) return { pin: "#ff0000", circle: "#ffffff" };
      if (path.isRoute) return { pin: "#0091ff", circle: "#ffffff" };
      return { pin: "#ff6f00", circle: "#0091ff" };
    };

    const applySightColors = (marker, path) => {
      const colors = getSightColors(path);
      const el = marker.getElement();
      const svg = el.querySelector("svg");
      if (svg) {
        const paths = svg.querySelectorAll("path[fill]");
        paths.forEach((p) => { p.setAttribute("fill", colors.pin); });
        const circle = svg.querySelector("circle");
        if (circle) circle.setAttribute("fill", colors.circle);
      }
    };

    // --- Path creation helpers ---
    const ensurePathLayer = (path, attempt = 0) => {
      const map = mapRef.current;
      if (!map) return;
      // addSource/addLayer throw while a style is still loading, and that throw
      // would escape into materializePathFromShape. Defer until the style is
      // up rather than lose the layer, and redraw once it finally exists.
      if (!map.isStyleLoaded()) {
        if (attempt < 600) {
          setTimeout(() => ensurePathLayer(path, attempt + 1), 100);
        } else {
          console.warn("ensurePathLayer > style never loaded, giving up on", path.id);
        }
        return;
      }
      if (!map.getSource(path.sourceId)) {
        map.addSource(path.sourceId, {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        });
      }
      if (!map.getLayer(path.layerId)) {
        map.addLayer({
          id: path.layerId,
          type: "line",
          source: path.sourceId,
          paint: { "line-color": ["get", "color"], "line-width": ["coalesce", ["get", "width"], 3], "line-emissive-strength": 1 },
          layout: { "line-cap": "round", "line-join": "round" },
        });
        const hitLayerId = `${path.layerId}-hit`;
        map.addLayer({
          id: hitLayerId,
          type: "line",
          source: path.sourceId,
          paint: { "line-color": "#000000", "line-width": 16, "line-opacity": 0 },
          layout: { "line-cap": "round", "line-join": "round" },
        });
        path._hitLayerId = hitLayerId;
        // In embedded+interact mode a single mousemove handler owns the canvas
        // cursor for both markers and paths, so skip these per-layer handlers —
        // otherwise mouseleave would clear the cursor while still over a marker.
        if (!embedInteractRef.current) {
          map.on("mouseenter", hitLayerId, () => {
            if ((!isPathModeRef.current || pausedSession()) && !isEmbeddedRef.current) map.getCanvas().style.cursor = "alias";
          });
          map.on("mouseleave", hitLayerId, () => {
            map.getCanvas().style.cursor = "";
          });
        }
        const arrowLayerId = `${path.layerId}-arrows`;
        map.addLayer({
          id: arrowLayerId,
          type: "symbol",
          source: path.sourceId,
          layout: {
            "symbol-placement": "line",
            "symbol-spacing": 100,
            "text-field": ">",
            "text-size": 22,
            "text-rotation-alignment": "map",
            "text-keep-upright": false,
            "text-allow-overlap": true,
            "text-ignore-placement": true,
          },
          paint: {
            "text-color": path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00",
            "text-emissive-strength": 1,
          },
        });
        path._arrowLayerId = arrowLayerId;
        // All three were just added with no visibility, so they are visible.
        // If this path belongs to a folder that is not the open one, the scope
        // pass has to run again now that there is something to hide: it may
        // well have run already - while the style was still loading and this
        // function was deferring itself - and hidden the path's vertices while
        // finding no layer, which is what left a bare line on the map.
        scheduleFeatureVisibility();
      }
      // If we deferred above, materialisation already ran updatePathLine while
      // the source did not exist yet - and that returns silently, which is how
      // the route ended up with a layer but no line in it. Redraw now.
      if (attempt > 0) pathHelpersRef.current?.updatePathLine?.(path);
    };

    const ensurePassedPathLayer = (routePath) => {
      const map = mapRef.current;
      if (!map) return;
      const srcId = "passed-path-source-" + routePath.id;
      const lyrId = "passed-path-layer-" + routePath.id;
      if (!map.getSource(srcId)) {
        map.addSource(srcId, {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        });
      }
      if (!map.getLayer(lyrId)) {
        map.addLayer({
          id: lyrId,
          type: "line",
          source: srcId,
          paint: { "line-color": "#0000ff", "line-width": ["coalesce", ["get", "width"], 3], "line-emissive-strength": 1 },
          layout: { "line-cap": "round", "line-join": "round" },
        });
      }
      passedPathSourceId.current = srcId;
      passedPathLayerId.current = lyrId;
    };

    const removePassedPathLayer = () => {
      const map = mapRef.current;
      if (!map) return;
      if (passedPathLayerId.current && map.getLayer(passedPathLayerId.current)) {
        map.removeLayer(passedPathLayerId.current);
      }
      if (passedPathSourceId.current && map.getSource(passedPathSourceId.current)) {
        map.removeSource(passedPathSourceId.current);
      }
      passedPathSourceId.current = null;
      passedPathLayerId.current = null;
      passedPathCoordsRef.current = [];
      routeSplitIndexRef.current = 0;
      routeSplitTRef.current = 0;
      isOffPathRef.current = false;
      offPathCoordsRef.current = [];
      traceLostPointRef.current = null;
      isRenavigatingRef.current = false;
      routeTotalDistanceRef.current = null;
    };

    const updatePassedPathLine = (coords, roadSnap) => {
      const map = mapRef.current;
      if (!map || !passedPathSourceId.current) return;
      const source = map.getSource(passedPathSourceId.current);
      if (!source) return;
      const width = roadSnap === "car" ? 10 : roadSnap === "bike" || roadSnap === "foot" ? 5 : 3;
      const features = coords.length >= 2 ? [makeFeature(coords, "#0000ff", width)] : [];
      source.setData({ type: "FeatureCollection", features });
    };

    const makeFeature = (coords, color, width) => ({
      type: "Feature",
      properties: { color, ...(width != null && { width }) },
      geometry: { type: "LineString", coordinates: coords },
    });

    const updatePathLine = (path) => {
      const source = mapRef.current?.getSource(path.sourceId);
      if (!source) {
        return;
      }
      const mainColor = path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00";
      const forceColor = path.isRoute ? "#ff0000" : "#6F00FF";

      if (path.roadSnap && path.snappedSegments) {
        const features = [];
        const isNav = path.isRoute;
        for (const seg of path.snappedSegments) {
          if (seg.coords.length >= 2) {
            const width = isNav && seg.type === "snapped" ? (path.roadSnap === "car" ? 10 : (path.roadSnap === "bike" || path.roadSnap === "foot") ? 5 : undefined) : undefined;
            const segColor = seg.type === "direct" ? forceColor : seg.type === "offset" ? forceColor : mainColor;
            features.push(makeFeature(seg.coords, segColor, width));
          }
        }
        source.setData({ type: "FeatureCollection", features });
      } else {
        const verts = path.vertices;
        const hasForce = verts.some((v) => v.force);
        if (!hasForce) {
          const coords = verts.map((v) => v.lngLat);
          if (path.isCircuit && coords.length >= 2) coords.push(coords[0]);
          const features = coords.length >= 2 ? [makeFeature(coords, mainColor)] : [];
          source.setData({ type: "FeatureCollection", features });
        } else {
          const features = [];
          for (let i = 0; i < verts.length - 1; i++) {
            const c = (verts[i].force || verts[i + 1].force) ? forceColor : mainColor;
            features.push(makeFeature([verts[i].lngLat, verts[i + 1].lngLat], c));
          }
          if (path.isCircuit && verts.length >= 2) {
            const lastI = verts.length - 1;
            const c = (verts[lastI].force || verts[0].force || path.closingForced) ? forceColor : mainColor;
            features.push(makeFeature([verts[lastI].lngLat, verts[0].lngLat], c));
          }
          source.setData({ type: "FeatureCollection", features });
        }
        // Compute straight-line distance in Free mode for the active path
        if (path === activePathRef.current && verts.length >= 2) {
          const coords = verts.map((v) => v.lngLat);
          if (path.isCircuit) coords.push(coords[0]);
          setNavRouteDistance(haversineDistance(coords));
          setNavRouteDuration(null);
        }
      }

      // Set dash pattern for navigation foot/bike modes
      const map = mapRef.current;
      if (map && map.getLayer(path.layerId)) {
        if (path.isRoute && path.roadSnap === "foot") {
          map.setLayoutProperty(path.layerId, "line-cap", "round");
          map.setPaintProperty(path.layerId, "line-dasharray", [0, 3]);
        } else if (path.isRoute && path.roadSnap === "bike") {
          map.setPaintProperty(path.layerId, "line-dasharray", [3, 3]);
        } else {
          map.setPaintProperty(path.layerId, "line-dasharray", null);
        }
      }
    };

    const SNAP_PROFILES = { foot: "walking", bike: "cycling", car: "driving" };
    const AVG_SPEEDS = { foot: 1.4, bike: 4.2, car: 13.9 }; // m/s (~5, ~15, ~50 km/h)

    // Fetch directions for a list of vertices, handling the 25-waypoint batch limit.
    // Android tries offline GraphHopper first, then falls back to Mapbox. Web uses
    // Mapbox only. On total failure, returns { coords: null, reason } so the caller
    // can raise a platform-appropriate toast before rendering straight lines.
    const fetchDirections = async (verts, profile) => {
      const MAX = 25;
      const batches = [];
      for (let i = 0; i < verts.length; i += MAX - 1) {
        batches.push(verts.slice(i, i + MAX));
        if (i + MAX >= verts.length) break;
      }
      const allCoords = [];
      let totalDistance = 0;
      let totalDuration = 0;
      const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      for (const batch of batches) {
        let data = null;

        if (isNativeAndroid()) {
          try {
            const waypoints = batch.map((v) => ({ lng: v.lngLat[0], lat: v.lngLat[1] }));
            const result = await OfflineRouting.route({
              profile,
              waypoints: JSON.stringify(waypoints),
            });
            const parsed = JSON.parse(result.data);
            if (parsed && parsed.routes && parsed.routes.length > 0) data = parsed;
          } catch {
            data = null;
          }
        }

        if ((!data || !data.routes || data.routes.length === 0) && !isOffline) {
          try {
            const coords = batch.map((v) => v.lngLat.join(",")).join(";");
            const res = await fetch(
              `https://api.mapbox.com/directions/v5/mapbox/${profile}/${coords}?geometries=geojson&overview=full&access_token=${mapboxgl.accessToken}`,
            );
            const parsed = await res.json();
            if (parsed && parsed.routes && parsed.routes.length > 0) data = parsed;
          } catch {
            data = null;
          }
        }

        if (data && data.routes && data.routes.length > 0) {
          const route = data.routes[0];
          const routeCoords = route.geometry.coordinates;
          allCoords.push(...(allCoords.length > 0 ? routeCoords.slice(1) : routeCoords));
          totalDistance += route.distance || 0;
          totalDuration += route.duration || 0;
        } else {
          const reason = isNativeAndroid()
            ? (isOffline ? "no-offline-data" : "no-source")
            : (isOffline ? "offline" : "network");
          return { coords: null, reason };
        }
      }
      return { coords: allCoords, distance: totalDistance, duration: totalDuration };
    };

    // Build segment runs: consecutive non-force-adjacent pairs are snap runs, force-adjacent are direct
    const buildSegmentRuns = (vertices) => {
      const runs = [];
      let currentRun = [0];
      for (let i = 1; i < vertices.length; i++) {
        if (vertices[i - 1].force || vertices[i].force) {
          if (currentRun.length >= 2) runs.push({ type: "snap", indices: currentRun });
          runs.push({ type: "direct", indices: [i - 1, i] });
          currentRun = [i];
        } else {
          currentRun.push(i);
        }
      }
      if (currentRun.length >= 2) runs.push({ type: "snap", indices: currentRun });
      return runs;
    };

    const fetchRoadSnap = async (path) => {
      if (!path.roadSnap || path.vertices.length < 2) {
        path.snappedSegments = null;
        path.routeDistance = null;
        path.routeDuration = null;
        setNavRouteDistance(null);
        setNavRouteDuration(null);
        updatePathLine(path);
        return;
      }
      const profile = SNAP_PROFILES[path.roadSnap] || "driving";
      const verts = path.isCircuit
        ? [...path.vertices, { ...path.vertices[0], ...(path.closingForced ? { force: true } : {}) }]
        : path.vertices;
      const runs = buildSegmentRuns(verts);

      try {
        const segments = [];
        let pathDistance = 0;
        let pathDuration = 0;
        let snapFailReason = null;
        const speed = AVG_SPEEDS[path.roadSnap] || AVG_SPEEDS.car;
        const addStraightLine = (coords) => {
          const d = haversineDistance(coords);
          pathDistance += d;
          pathDuration += d / speed;
        };
        for (const run of runs) {
          if (run.type === "direct") {
            const coords = run.indices.map((i) => verts[i].lngLat);
            segments.push({ type: "direct", coords });
            addStraightLine(coords);
          } else {
            const runVerts = run.indices.map((i) => verts[i]);
            const result = await fetchDirections(runVerts, profile);
            if (result && result.coords) {
              pathDistance += result.distance;
              pathDuration += result.duration;
              // Add direct red segment from first vertex to snapped start if they differ
              const first = runVerts[0].lngLat;
              const last = runVerts[runVerts.length - 1].lngLat;
              if (first[0] !== result.coords[0][0] || first[1] !== result.coords[0][1]) {
                const offsetCoords = [first, result.coords[0]];
                segments.push({ type: "offset", coords: offsetCoords });
                addStraightLine(offsetCoords);
              }
              segments.push({ type: "snapped", coords: result.coords });
              // Add offset segment from snapped end to last vertex if they differ
              const snappedEnd = result.coords[result.coords.length - 1];
              if (last[0] !== snappedEnd[0] || last[1] !== snappedEnd[1]) {
                const offsetCoords = [snappedEnd, last];
                segments.push({ type: "offset", coords: offsetCoords });
                addStraightLine(offsetCoords);
              }
            } else {
              // Fallback: render as straight line (not force)
              const fallbackCoords = runVerts.map((v) => v.lngLat);
              segments.push({ type: "fallback", coords: fallbackCoords });
              addStraightLine(fallbackCoords);
              if (result && result.reason && !snapFailReason) snapFailReason = result.reason;
            }
          }
        }
        if (snapFailReason) {
          const msg = "Couldn't snap path to road.";
          showToast(msg, 3000);
        }
        path.snappedSegments = segments;
        path.routeDistance = pathDistance;
        path.routeDuration = pathDuration;
        setNavRouteDistance(pathDistance);
        setNavRouteDuration(pathDuration);
      } catch {
        path.snappedSegments = null;
        path.routeDistance = null;
        path.routeDuration = null;
        setNavRouteDistance(null);
        setNavRouteDuration(null);
      }
      updatePathLine(path);
      updateSights(path);
      // Refit map when navigation path snap changes (skip during path editing)
      if (path.isRoute && mapRef.current && !isPathModeRef.current) {
        const bounds = new mapboxgl.LngLatBounds();
        if (path.snappedSegments) {
          path.snappedSegments.forEach((seg) => seg.coords.forEach((c) => bounds.extend(c)));
        } else {
          path.vertices.forEach((v) => bounds.extend(v.lngLat));
        }
        mapRef.current.fitBounds(bounds, {
          padding: 80,
          bearing: mapRef.current.getBearing(),
          pitch: mapRef.current.getPitch(),
          duration: 1000,
        });
      }
    };

    const computeMidpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

    const snapToPath = (path, lngLat) => {
      const verts = path.vertices;
      let bestDist = Infinity,
        bestSeg = 0,
        bestT = 0;
      const px = lngLat[0],
        py = lngLat[1];
      const segCount = path.isCircuit && verts.length >= 2 ? verts.length : verts.length - 1;
      for (let i = 0; i < segCount; i++) {
        const ax = verts[i].lngLat[0],
          ay = verts[i].lngLat[1];
        const next = (i + 1) % verts.length;
        const bx = verts[next].lngLat[0],
          by = verts[next].lngLat[1];
        const dx = bx - ax,
          dy = by - ay;
        const len2 = dx * dx + dy * dy;
        let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const cx = ax + t * dx,
          cy = ay + t * dy;
        const dist = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (dist < bestDist) {
          bestDist = dist;
          bestSeg = i;
          bestT = t;
        }
      }
      return { segmentIndex: bestSeg, t: bestT };
    };

    // Closest point on an array of [lng,lat] coords
    const closestPointOnLine = (line, lngLat) => {
      const px = lngLat[0],
        py = lngLat[1];
      let bestDist = Infinity,
        bestPos = line[0];
      for (let i = 0; i < line.length - 1; i++) {
        const ax = line[i][0],
          ay = line[i][1];
        const bx = line[i + 1][0],
          by = line[i + 1][1];
        const dx = bx - ax,
          dy = by - ay;
        const len2 = dx * dx + dy * dy;
        let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const cx = ax + t * dx,
          cy = ay + t * dy;
        const dist = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (dist < bestDist) {
          bestDist = dist;
          bestPos = [cx, cy];
        }
      }
      return bestPos;
    };

    const closestPointOnLineWithIndex = (line, lngLat) => {
      const px = lngLat[0],
        py = lngLat[1];
      let bestDist = Infinity,
        bestPos = line[0],
        bestIdx = 0,
        bestT = 0;
      for (let i = 0; i < line.length - 1; i++) {
        const ax = line[i][0],
          ay = line[i][1];
        const bx = line[i + 1][0],
          by = line[i + 1][1];
        const dx = bx - ax,
          dy = by - ay;
        const len2 = dx * dx + dy * dy;
        let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const cx = ax + t * dx,
          cy = ay + t * dy;
        const dist = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (dist < bestDist) {
          bestDist = dist;
          bestPos = [cx, cy];
          bestIdx = i;
          bestT = t;
        }
      }
      return { point: bestPos, segmentIndex: bestIdx, t: bestT, distanceSq: bestDist };
    };

    const getRenderedLine = (path) => {
      if (path.roadSnap && path.snappedSegments) {
        const all = [];
        for (const seg of path.snappedSegments) {
          for (let i = 0; i < seg.coords.length; i++) {
            if (all.length > 0 && i === 0) {
              const last = all[all.length - 1];
              if (last[0] === seg.coords[0][0] && last[1] === seg.coords[0][1]) continue;
            }
            all.push(seg.coords[i]);
          }
        }
        return all.length >= 2 ? all : path.vertices.map((v) => v.lngLat);
      }
      const line = path.vertices.map((v) => v.lngLat);
      if (path.isCircuit && line.length >= 2) line.push(line[0]);
      return line;
    };

    const getSightPos = (path, am) => {
      const verts = path.vertices;
      const segIdx = am._segmentIndex ?? am.segmentIndex;
      const t = am._t ?? am.t;
      const maxSeg = path.isCircuit ? verts.length - 1 : verts.length - 2;
      const seg = Math.min(segIdx, maxSeg);
      const next = (seg + 1) % verts.length;
      const a = verts[seg].lngLat,
        b = verts[next].lngLat;
      const rawPos = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];

      if (!path.roadSnap || !path.snappedSegments || verts.length < 2) return rawPos;

      return closestPointOnLine(getRenderedLine(path), rawPos);
    };

    const updateSights = (path) => {
      if (!path.sights) return;
      path.sights.forEach((m) => {
        const pos = getSightPos(path, m);
        m.setLngLat(pos);
      });
    };

    const createPathVertex = (lngLat) => {
      const el = document.createElement("div");
      el.className = "path-vertex active-path-feature";
      const marker = new mapboxgl.Marker({ element: el, draggable: true, anchor: "center" })
        .setLngLat(lngLat)
        .addTo(mapRef.current);
      const origSetDraggable = marker.setDraggable.bind(marker);
      marker.setDraggable = (v) => {
        origSetDraggable(v);
        if (v) el.classList.remove("not-draggable");
        else el.classList.add("not-draggable");
      };
      return marker;
    };

    const createMidpointMarker = (lngLat) => {
      const el = document.createElement("div");
      el.className = "path-midpoint active-path-feature";
      return new mapboxgl.Marker({ element: el, draggable: true, anchor: "center" })
        .setLngLat(lngLat)
        .addTo(mapRef.current);
    };

    const updateAdjacentMidpoints = (vertexEntry) => {
      const path = vertexEntry.path;
      const verts = path.vertices;
      const idx = verts.indexOf(vertexEntry);
      if (idx < 0) return;
      const lastI = verts.length - 1;
      path.midpoints.forEach((mp) => {
        const isAdjacent = mp.segmentIndex === idx - 1 || mp.segmentIndex === idx
          || (path.isCircuit && idx === 0 && mp.segmentIndex === lastI);
        if (isAdjacent) {
          const a = verts[mp.segmentIndex].lngLat;
          const b = (mp.segmentIndex + 1 < verts.length ? verts[mp.segmentIndex + 1] : verts[0]).lngLat;
          mp.marker.setLngLat(computeMidpoint(a, b));
        }
      });
    };

    const hideIntermediateVertices = (path) => {
      path.vertices.forEach((v, i) => {
        const isEndpoint = path.isCircuit ? i === 0 : (i === 0 || i === path.vertices.length - 1);
        if (!isEndpoint) {
          v.marker.getElement().style.display = "none";
        }
      });
    };

    const showAllVertices = (path) => {
      path.vertices.forEach((v) => {
        v.marker.getElement().style.display = "";
      });
    };

    const attachVertexDragHandler = (vertexEntry) => {
      vertexEntry.marker.on("dragstart", () => {
        mapRef.current.getContainer().classList.add("marker-dragging");
        pushPathSnapshot(vertexEntry.path);
        if (forceModeRef.current) {
          vertexEntry.force = true;
          updateVertexStyles(vertexEntry.path);
        }
      });
      vertexEntry.marker.on("drag", () => {
        const pos = vertexEntry.marker.getLngLat();
        vertexEntry.lngLat = [pos.lng, pos.lat];
        const path = vertexEntry.path;
        if (vertexEntry.force && path.roadSnap && path.snappedSegments) {
          // Render stale snapped segments + live force lines from current vertex positions
          const verts = path.vertices;
          const vi = verts.indexOf(vertexEntry);
          const mainColor = path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00";
          const features = [];
          // Keep stale snapped/offset segments
          for (const seg of path.snappedSegments) {
            if (seg.coords.length >= 2 && seg.type !== "direct") {
              features.push(makeFeature(seg.coords, mainColor));
            }
          }
          // Draw all force lines from current vertex positions
          const forceColor = path.isRoute ? "#ff0000" : "#6F00FF";
          for (let i = 0; i < verts.length - 1; i++) {
            if (verts[i].force || verts[i + 1].force) {
              features.push(makeFeature([verts[i].lngLat, verts[i + 1].lngLat], forceColor));
            }
          }
          // Circuit closing force line
          if (path.isCircuit && verts.length >= 2) {
            const last = verts[verts.length - 1], first = verts[0];
            if (last.force || first.force) {
              features.push(makeFeature([last.lngLat, first.lngLat], forceColor));
            }
          }
          const source = mapRef.current?.getSource(path.sourceId);
          if (source) source.setData({ type: "FeatureCollection", features });
        } else if (path.isCircuit && path.roadSnap && path.snappedSegments) {
          // Snapped circuit: render stale snapped segments only (no live closing segment to avoid duplicates)
          const mainColor = path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00";
          const features = [];
          for (const seg of path.snappedSegments) {
            if (seg.coords.length >= 2) {
              const segColor = seg.type === "direct" ? (path.isRoute ? "#ff0000" : "#6F00FF") : seg.type === "offset" ? (path.isRoute ? "#ff0000" : "#6F00FF") : mainColor;
              features.push(makeFeature(seg.coords, segColor));
            }
          }
          const source = mapRef.current?.getSource(path.sourceId);
          if (source) source.setData({ type: "FeatureCollection", features });
        } else {
          updatePathLine(path);
        }
        updateAdjacentMidpoints(vertexEntry);
        updateSights(path);
      });
      vertexEntry.marker.on("dragend", () => {
        mapRef.current.getContainer().classList.remove("marker-dragging");
        const pos = vertexEntry.marker.getLngLat();
        vertexEntry.lngLat = [pos.lng, pos.lat];
        if (forceModeRef.current) {
          vertexEntry.force = true;
          updateVertexStyles(vertexEntry.path);
        }
        if (!vertexEntry.path.roadSnap) updatePathLine(vertexEntry.path);
        updateSights(vertexEntry.path);
        if (!vertexEntry.path.isFinished) {
          // Update midpoint force styles in place instead of rebuilding
          // (positions are already correct from updateAdjacentMidpoints during drag)
          const path = vertexEntry.path;
          path.midpoints.forEach((mp) => {
            const verts = path.vertices;
            const a = verts[mp.segmentIndex];
            const b = mp.segmentIndex + 1 < verts.length ? verts[mp.segmentIndex + 1] : (path.isCircuit ? verts[0] : undefined);
            if (a?.force || b?.force) {
              mp.marker.getElement().classList.add("path-midpoint-forced");
            } else {
              mp.marker.getElement().classList.remove("path-midpoint-forced");
            }
            if (a?.force && b?.force) {
              mp.marker.getElement().classList.add("path-midpoint-both-forced");
            } else {
              mp.marker.getElement().classList.remove("path-midpoint-both-forced");
            }
          });
        }
        if (vertexEntry.path.roadSnap) fetchRoadSnap(vertexEntry.path);
        // Check if last vertex was dragged near the start — offer to close circuit
        const cPath = vertexEntry.path;
        const cVerts = cPath.vertices;
        if (
          !cPath.isFinished &&
          !cPath.isCircuit &&
          cVerts.length >= 3 &&
          vertexEntry === cVerts[cVerts.length - 1]
        ) {
          const [lon1, lat1] = cVerts[0].lngLat;
          const [lon2, lat2] = vertexEntry.lngLat;
          const toRad = (d) => (d * Math.PI) / 180;
          const dLat = toRad(lat2 - lat1);
          const dLon = toRad(lon2 - lon1);
          const a2 =
            Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
          const dist = 6371000 * 2 * Math.atan2(Math.sqrt(a2), Math.sqrt(1 - a2));
          if (dist < 30) {
            pendingCircuitPathRef.current = cPath;
            setCircuitAlert(true);
          }
        }
      });
    };

    const promoteMidpointToVertex = (mpEntry) => {
      const { marker, segmentIndex, path } = mpEntry;
      pushPathSnapshot(path);
      const ll = marker.getLngLat();
      // Shift attached markers on the split segment
      if (path.sights) {
        path.sights.forEach((m) => {
          if (m._segmentIndex === segmentIndex) {
            // Split t: marker was at t along old segment, now need to remap
            if (m._t <= 0.5) {
              m._t = m._t * 2;
            } else {
              m._segmentIndex = segmentIndex + 1;
              m._t = (m._t - 0.5) * 2;
            }
          } else if (m._segmentIndex > segmentIndex) {
            m._segmentIndex += 1;
          }
        });
      }
      const newMarker = createPathVertex([ll.lng, ll.lat]);
      const newVertex = { lngLat: [ll.lng, ll.lat], marker: newMarker, path };
      const prevForced = path.vertices[segmentIndex]?.force;
      const nextVert = path.vertices[segmentIndex + 1] || (path.isCircuit ? path.vertices[0] : undefined);
      const nextForced = nextVert?.force;
      if (forceModeRef.current || (prevForced && nextForced)) newVertex.force = true;
      path.vertices.splice(segmentIndex + 1, 0, newVertex);
      setPathVertexCount(path.vertices.length);
      if (!pathPointToastShownRef.current) {
        pathPointToastShownRef.current = true;
        showToast("Click a point to remove, or drag to move.", 3000);
      }
      attachVertexDragHandler(newVertex);
      attachFinishHandler(newVertex);
      if (!path.roadSnap) updatePathLine(path);
      rebuildMidpoints(path);
      updateVertexStyles(path);
      updateSights(path);
      if (path.roadSnap) fetchRoadSnap(path);
    };

    const rebuildMidpoints = (path) => {
      path.midpoints.forEach((mp) => mp.marker.remove());
      path.midpoints = [];
      const verts = path.vertices;
      for (let i = 0; i < verts.length - 1; i++) {
        const mid = computeMidpoint(verts[i].lngLat, verts[i + 1].lngLat);
        const marker = createMidpointMarker(mid);
        if (verts[i].force || verts[i + 1].force) marker.getElement().classList.add("path-midpoint-forced");
        if (verts[i].force && verts[i + 1].force) marker.getElement().classList.add("path-midpoint-both-forced");
        const mpEntry = { marker, segmentIndex: i, path };
        marker.on("dragstart", () => {
          mapRef.current.getContainer().classList.add("marker-dragging");
        });
        marker.on("drag", () => {
          const pos = marker.getLngLat();
          const midPt = [pos.lng, pos.lat];
          const si = mpEntry.segmentIndex;
          const mainColor = path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00";
          const forceColor = path.isRoute ? "#ff0011" : "#6F00FF";
          const features = [];
          // Build segments with per-edge coloring
          const dragging = forceModeRef.current || verts[si].force || verts[si + 1].force;
          for (let j = 0; j < verts.length; j++) {
            const from = j === si ? [verts[j].lngLat, midPt] : j === si + 1 ? [midPt, verts[j].lngLat] : null;
            if (from) {
              features.push(makeFeature(from, dragging ? forceColor : mainColor));
            }
            if (j < verts.length - 1 && j !== si) {
              const c = (verts[j].force || verts[j + 1].force) ? forceColor : mainColor;
              features.push(makeFeature([verts[j].lngLat, verts[j + 1].lngLat], c));
            }
          }
          // Circuit closing segment
          if (path.isCircuit && verts.length >= 2) {
            const lastI = verts.length - 1;
            const c = (verts[lastI].force || verts[0].force || path.closingForced) ? forceColor : mainColor;
            features.push(makeFeature([verts[lastI].lngLat, verts[0].lngLat], c));
          }
          const source = mapRef.current?.getSource(path.sourceId);
          if (source) source.setData({ type: "FeatureCollection", features });
        });
        marker.on("dragend", () => {
          mapRef.current.getContainer().classList.remove("marker-dragging");
          promoteMidpointToVertex(mpEntry);
        });
        const midEl = marker.getElement();
        if (path.isRoute) midEl.classList.add("route-path-midpoint");
        midEl.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        path.midpoints.push(mpEntry);
      }
      // Closing segment midpoint for circuit paths
      if (path.isCircuit && verts.length >= 2) {
        const lastI = verts.length - 1;
        const mid = computeMidpoint(verts[lastI].lngLat, verts[0].lngLat);
        const marker = createMidpointMarker(mid);
        if (verts[lastI].force || verts[0].force || path.closingForced) marker.getElement().classList.add("path-midpoint-forced");
        if (verts[lastI].force && verts[0].force) marker.getElement().classList.add("path-midpoint-both-forced");
        const mpEntry = { marker, segmentIndex: lastI, path };
        marker.on("dragstart", () => {
          mapRef.current.getContainer().classList.add("marker-dragging");
        });
        marker.on("drag", () => {
          const pos = marker.getLngLat();
          const midPt = [pos.lng, pos.lat];
          const mainColor = path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00";
          const forceColor = path.isRoute ? "#ff0011" : "#6F00FF";
          const features = [];
          for (let j = 0; j < verts.length - 1; j++) {
            const c = (verts[j].force || verts[j + 1].force) ? forceColor : mainColor;
            features.push(makeFeature([verts[j].lngLat, verts[j + 1].lngLat], c));
          }
          const cc = (forceModeRef.current || verts[lastI].force || verts[0].force || path.closingForced) ? forceColor : mainColor;
          features.push(makeFeature([verts[lastI].lngLat, midPt], cc));
          features.push(makeFeature([midPt, verts[0].lngLat], cc));
          const source = mapRef.current?.getSource(path.sourceId);
          if (source) source.setData({ type: "FeatureCollection", features });
        });
        marker.on("dragend", () => {
          mapRef.current.getContainer().classList.remove("marker-dragging");
          promoteMidpointToVertex(mpEntry);
        });
        const midEl = marker.getElement();
        if (path.isRoute) midEl.classList.add("route-path-midpoint");
        midEl.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        path.midpoints.push(mpEntry);
      }
    };

    const attachFinishHandler = (vertexEntry) => {
      const el = vertexEntry.marker.getElement();
      let wasDragged = false;
      vertexEntry.marker.on("dragstart", () => {
        wasDragged = true;
      });
      vertexEntry.marker.on("dragend", () => {
        setTimeout(() => {
          wasDragged = false;
        }, 0);
      });
      // Click: remove vertex during path creation, or open detail panel on finished path endpoints
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (wasDragged) return;
        const path = vertexEntry.path;
        const verts = path.vertices;
        // Left-click on a finished path's start or end vertex → open detail panel
        if (path.isFinished && !isPathModeRef.current) {
          if (selectModeRef.current) {
            toggleAddSelectionRef.current?.(path);
            return;
          }
          if (verts[0] === vertexEntry || verts[verts.length - 1] === vertexEntry) {
            pathClickHandledRef.current = true;
            setTimeout(() => {
              pathClickHandledRef.current = false;
            }, 400);
            if (showFeaturesListRef.current) {
              setSkipPanelAnim(true);
            }
            skipNextDetailsZoomRef.current = true;
            setSelectedFeature({ type: "path", path });
            if (!showFeaturesListRef.current) setSheetLevel(preferredSheetLevel.current);
            return;
          }
        }
        if (!path.isFinished) {
          const idx = verts.indexOf(vertexEntry);
          if (idx < 0) return;
          // Click on start/end of a circuit → un-circuit (remove closing segment)
          if (path.isCircuit && (idx === 0 || idx === verts.length - 1)) {
            pushPathSnapshot(path);
            path.isCircuit = false;
            updatePathLine(path);
            rebuildMidpoints(path);
            updateVertexStyles(path);
            if (path.roadSnap) fetchRoadSnap(path);
            return;
          }
          pushPathSnapshot(path);
          if (path.sights && verts.length > 1) {
            const maxSeg = verts.length - 2;
            path.sights = path.sights.filter((m) => {
              if (idx === 0 && m._segmentIndex === 0) {
                m._segmentIndex = 0;
                return true;
              }
              if (m._segmentIndex === idx - 1 || m._segmentIndex === idx) {
                const prevIdx = Math.max(0, idx - 1);
                const nextIdx = Math.min(idx + 1, verts.length - 1);
                const a = verts[prevIdx].lngLat;
                const b = verts[nextIdx].lngLat;
                const pos = m.getLngLat();
                const dx = b[0] - a[0],
                  dy = b[1] - a[1];
                const len2 = dx * dx + dy * dy;
                m._t =
                  len2 === 0 ? 0 : Math.max(0, Math.min(1, ((pos.lng - a[0]) * dx + (pos.lat - a[1]) * dy) / len2));
                m._segmentIndex = idx === 0 ? 0 : idx - 1;
                return true;
              }
              if (m._segmentIndex > idx) {
                m._segmentIndex -= 1;
              } else if (m._segmentIndex === maxSeg && idx === verts.length - 1) {
                m._segmentIndex = Math.max(0, m._segmentIndex - 1);
              }
              return true;
            });
          }
          vertexEntry.marker.remove();
          verts.splice(idx, 1);
          setPathVertexCount(verts.length);
          if (verts.length === 0) {
            // Last vertex removed — clean up the path
            const map = mapRef.current;
            const hitLayerId = `${path.layerId}-hit`;
            const arrowLayerId = `${path.layerId}-arrows`;
            if (map.getLayer(arrowLayerId)) map.removeLayer(arrowLayerId);
            if (map.getLayer(hitLayerId)) map.removeLayer(hitLayerId);
            if (map.getLayer(path.layerId)) map.removeLayer(path.layerId);
            if (map.getSource(path.sourceId)) map.removeSource(path.sourceId);
            path.midpoints.forEach((mp) => mp.marker.remove());
            path.midpoints = [];
            if (path.sights) {
              path.sights.forEach((m) => {
                m.remove();
                markersRef.current = markersRef.current.filter((mk) => mk !== m);
              });
            }
            pathsRef.current = pathsRef.current.filter((p) => p !== path);
            activePathRef.current = null;
          } else {
            updatePathLine(path);
            rebuildMidpoints(path);
            updateVertexStyles(path);
            updateSights(path);
            if (path.roadSnap) fetchRoadSnap(path);
          }
        }
      });
      // Right click: open path menu on finished path endpoints
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (wasDragged) return;
        if (isPathModeRef.current) return;
        if (isEmbeddedRef.current) return;
        featureMenuOpenedRef.current = true;
        setTimeout(() => {
          featureMenuOpenedRef.current = false;
        }, 300);
        const path = vertexEntry.path;
        const verts = path.vertices;
        if (path.isFinished && (verts[0] === vertexEntry || verts[verts.length - 1] === vertexEntry)) {
          pathClickHandledRef.current = true;
          setTimeout(() => {
            pathClickHandledRef.current = false;
          }, 400);
          const map = mapRef.current;
          const pos = vertexEntry.marker.getLngLat();
          const point = map.project(pos);
          const rect = map.getContainer().getBoundingClientRect();
          setMapClickMenu({
            lngLat: pos,
            x: rect.left + point.x,
            y: rect.top + point.y,
            path,
            fromVertex: vertexEntry.marker,
          });
        }
      });
    };

    const updateVertexStyles = (path) => {
      const verts = path.vertices;
      verts.forEach((v) => {
        const el = v.marker.getElement();
        el.classList.remove("path-vertex-last", "path-vertex-circuit-start", "path-vertex-circuit-end", "path-vertex-force", "route-path-vertex", "track-path-vertex", "path-vertex-intermediate");
        if (path.isRoute) el.classList.add("route-path-vertex");
        if (path.isTrack) el.classList.add("track-path-vertex");
        if (v.force) el.classList.add("path-vertex-force");
      });
      if (verts.length > 0 && !path.isCircuit) verts[verts.length - 1].marker.getElement().classList.add("path-vertex-last");
      if (path.isCircuit && verts.length >= 2) {
        verts[0].marker.getElement().classList.add("path-vertex-circuit-start");
        verts[verts.length - 1].marker.getElement().classList.add("path-vertex-intermediate");
      }
      for (let i = 1; i < verts.length - 1; i++) {
        verts[i].marker.getElement().classList.add("path-vertex-intermediate");
      }
    };

    pathHelpersRef.current = {
      ensurePathLayer,
      updatePathLine,
      fetchRoadSnap,
      createPathVertex,
      rebuildMidpoints,
      attachVertexDragHandler,
      attachFinishHandler,
      updateVertexStyles,
      hideIntermediateVertices,
      showAllVertices,
      snapToPath,
      updateSights,
      getSightPos,
      closestPointOnLine,
      closestPointOnLineWithIndex,
      getRenderedLine,
      ensurePassedPathLayer,
      removePassedPathLayer,
      updatePassedPathLine,
      makeFeature,
      applySightColors,
    };

    if (mapRef.current) mapRef.current.resize();

    // Persisted camera helpers. Scope: app close → relaunch.
    const CAMERA_KEY = "rontomap_camera";
    const loadCamera = () => {
      try {
        const raw = localStorage.getItem(CAMERA_KEY);
        if (!raw) return null;
        const v = JSON.parse(raw);
        if (!Array.isArray(v.center) || v.center.length !== 2) return null;
        return v;
      } catch {
        return null;
      }
    };
    const saveCamera = () => {
      const map = mapRef.current;
      if (!map || isEmbeddedRef.current) return;
      try {
        const c = map.getCenter();
        localStorage.setItem(
          CAMERA_KEY,
          JSON.stringify({
            center: [c.lng, c.lat],
            zoom: map.getZoom(),
            bearing: map.getBearing(),
            pitch: map.getPitch(),
          }),
        );
      } catch {}
    };

    // Get camera params from the URL
    const lat = parseFloat(getQueryParams("lat"));
    const long = parseFloat(getQueryParams("long"));
    const urlZoom = parseFloat(getQueryParams("zoom"));
    const urlBearing = parseFloat(getQueryParams("bearing"));
    const urlPitch = parseFloat(getQueryParams("pitch"));

    // Restore last camera view from localStorage (app close → relaunch).
    // URL params win; embedded mode never restores (the URL defines the view).
    const savedCam = !isEmbeddedRef.current ? loadCamera() : null;

    // Set new center and zoom
    const center =
      !isNaN(lat) && !isNaN(long)
        ? [long, lat]
        : savedCam?.center || defaultCenter;
    const zoom =
      !isNaN(urlZoom)
        ? urlZoom
        : !isNaN(lat) && !isNaN(long)
          ? defaultZoomOnQueryParams
          : savedCam?.zoom != null
            ? savedCam.zoom
            : defaultZoom;
    const pitch =
      !isNaN(urlPitch) ? urlPitch : savedCam?.pitch != null ? savedCam.pitch : defaultPitch;
    const bearing =
      !isNaN(urlBearing) ? urlBearing : savedCam?.bearing != null ? savedCam.bearing : defaultBearing;

    // If map already initialized fly to the new center and zoom
    if (mapRef.current) {
      if (!isNaN(lat) && !isNaN(long)) {
        mapRef.current.flyTo({
          center: center,
          zoom: zoom,
          pitch: pitch,
          bearing: bearing,
          duration: 1000,
        });
      }
      return;
    }

    // Initialize map
    mapRef.current = new mapboxgl.Map({
      respectPrefersReducedMotion: false,
      container: mapContainerRef.current,
      style: mapStyle,
      attributionControl: false,
      doubleClickZoom: false,
      // @ts-ignore
      center: center,
      zoom: zoom,
      bearing: bearing,
      pitch: pitch,
    });
    // Labels in the phone's (browser's) language, where the tiles have a
    // translation - "Hrvatska" on a Croatian phone, "Croatia" on an English
    // one; the search box follows the same language. A name with no
    // translation shows in the local language either way. The tiles are then
    // asked for with "language=", and region downloads ask the same way
    // (setTileLanguage). In the Android app only from build 13 on: that is the
    // build whose offline store also answers such a request from a region
    // downloaded without a language - an older one would leave those regions
    // blank offline.
    const enableMapLanguage = () => {
      const map = mapRef.current;
      if (!map || !navigator.language) return;
      setTileLanguage(navigator.language);
      map.setLanguage("auto");
    };
    if (!Capacitor.isNativePlatform()) {
      enableMapLanguage();
    } else {
      CapApp.getInfo()
        .then((info) => { if (Number(info?.build) >= MAP_LANGUAGE_MIN_BUILD) enableMapLanguage(); })
        .catch(() => {});
    }

    // Add navigation control
    mapRef.current.once("load", () => {
      console.log("Event > Map > load");
      if (locationControlRef.current && "geolocation" in navigator) {
        locationControlRef.current.showTrackingLocationIcon();
      }
      // With features to import the ready event waits for them (see
      // postEmbedReady); with none, the map being up is all there is to wait for.
      if (!getQueryParams("features_collection")) postEmbedReady();
    });

    // Listen for styledata changes
    mapRef.current.on("styledata", () => {
      console.log("Event > map > styledata");
      cleanupAttribution();
    });

    // Custom location control
    class LocationControl {
      constructor(geolocate, map) {
        this._geolocate = geolocate;
        this._map = map;
        this._wakeLock = null;
        this._isScreenLocked = false;
        this._trackingLocation = false;
        this._trackingBearing = false;
        this._isUserMovingMapWhenTrackingBearing = false;
        this._isUserDragging = false;
        this._isUserZooming = false;
        this._isUserRotating = false;
        this._isUserPitching = false;
        this._isMapBeingControlledProgrammatically = false;
        this._programmaticMoveId = 0;
        this._isSnappingBackToUser = false;
        this._zoomOnStartTrackingBearing = defaultZoomOnUserTrackingBearing;
        this._pitchOnStartTrackingBearing = defaultPitchOnUserTrackingBearing;
        this._zoomOnStopTrackingBearing = null;
        this._pitchOnStopTrackingBearing = null;
        this._lastPostionLong = null;
        this._lastPostionLat = null;
        this._lastPositionBearing = null;
        this._handleClick = this._handleClick.bind(this);
      }

      hideTrackingIcons() {
        console.log("hideTrackingIcons");
        this._locationDiv?.querySelector('[data-control="track_location"]')?.classList.add("hidden");
        this._locationDiv?.querySelector('[data-control="track_bearing"]')?.classList.add("hidden");
        this._locationDiv?.querySelector('[data-control="stop_tracking_bearing"]')?.classList.add("hidden");
      }

      showTrackingLocationIcon() {
        console.log("showTrackingLocationIcon");
        this._locationDiv?.querySelector('[data-control="track_location"]')?.classList.remove("hidden");
        this._locationDiv?.querySelector('[data-control="track_bearing"]')?.classList.add("hidden");
        this._locationDiv?.querySelector('[data-control="stop_tracking_bearing"]')?.classList.add("hidden");
      }

      showTrackingBearingIcon() {
        console.log("showTrackingBearingIcon");
        this._locationDiv?.querySelector('[data-control="track_location"]')?.classList.add("hidden");
        this._locationDiv?.querySelector('[data-control="track_bearing"]')?.classList.remove("hidden");
        this._locationDiv?.querySelector('[data-control="stop_tracking_bearing"]')?.classList.add("hidden");
      }

      showStopTrackingBearingIcon() {
        console.log("showStopTrackingBearingIcon");
        this._locationDiv?.querySelector('[data-control="track_location"]')?.classList.add("hidden");
        this._locationDiv?.querySelector('[data-control="track_bearing"]')?.classList.add("hidden");
        this._locationDiv?.querySelector('[data-control="stop_tracking_bearing"]')?.classList.remove("hidden");
      }

      disableUserInteractions() {
        console.log("disableUserInteractions");
        this._isMapBeingControlledProgrammatically = true;
        this._map.boxZoom.disable();
        this._map.scrollZoom.disable();
        this._map.dragPan.disable();
        this._map.dragRotate.disable();
        this._map.keyboard.disable();
        this._map.touchZoomRotate.disable();
        this._map.touchPitch.disable();
        if (this._map.touchZoomRotate._tapDragZoom) this._map.touchZoomRotate._tapDragZoom.disable();
      }

      enableUserInteractions() {
        console.log("enableUserInteractions");
        this._isMapBeingControlledProgrammatically = false;
        this._map.boxZoom.enable();
        this._map.dragRotate.enable();
        this._map.keyboard.enable();
        this._map.touchZoomRotate.enable();
        if (this._map.touchZoomRotate._tapDragZoom) this._map.touchZoomRotate._tapDragZoom.disable();
        this._map.touchPitch.enable();
        // Embedded: restore the embed policy rather than force pan/scroll on —
        // otherwise a locate flyTo would defeat the tap-to-activate gating.
        // Guarded on isEmbeddedRef alone: if the policy isn't set yet, leaving
        // the map as-is is safer than unlocking an embed that meant to gate.
        if (isEmbeddedRef.current) {
          applyEmbedInteractionPolicyRef.current?.();
          return;
        }
        this._map.scrollZoom.enable();
        this._map.dragPan.enable();
      }

      async _handleClick(e) {
        const button = e.target instanceof Element ? e.target.closest("button") : null;
        if (!button) return;

        const control = button.dataset.control;
        console.log("_handleClick:", control);

        switch (control) {
          case "change_map_style_rontomap_satellite":
            await this._handleChangeMapStyle("rontomap_satellite");
            break;
          case "change_map_style_rontomap_streets_light":
            await this._handleChangeMapStyle("rontomap_streets_light");
            break;
          case "change_map_style_rontomap_streets_dark":
            await this._handleChangeMapStyle("rontomap_streets_dark");
            break;
          case "track_location":
            this.hideTrackingIcons();
            await this._handleTrackLocation();
            break;
          case "track_bearing":
            this.hideTrackingIcons();
            await this._handleTrackBearing();
            // Mirror of the pause button: this one starts, or resumes, a route
            // that is laid out but not running. No-op when there is none.
            resumeNavigationRef.current?.();
            break;
          case "stop_tracking_bearing":
            this.hideTrackingIcons();
            await this._handleStopTrackingBearing();
            // This button is also where navigation and tracing are paused —
            // no-ops when neither is running.
            pauseNavigationRef.current?.();
            break;
        }
      }

      async _handleChangeMapStyle(idMapStyle) {
        console.log("_handleChangeMapStyle");
        localStorage.setItem("rontomap_id_map_style", idMapStyle);
        setIdMapStyle(idMapStyle);
      }

      async _handleTrackLocation() {
        console.log("_handleTrackLocation");

        // If we don't have a last known position, try to get the current position
        if (this._lastPostionLat == null || this._lastPostionLong == null) {
          try {
            // On native platforms, explicitly request permissions first
            if (Capacitor.isNativePlatform()) {
              const permissionStatus = await Geolocation.checkPermissions();
              if (permissionStatus.location !== "granted") {
                const permissions = await Geolocation.requestPermissions();
                if (permissions.location !== "granted" && permissions.location !== "limited") {
                  console.log("_handleTrackLocation > Location permission denied");
                  this.showTrackingLocationIcon();
                  return;
                }
              }
            }
            // On web, getCurrentPosition() itself triggers the browser permission prompt
            this._geolocate.trigger();
          } catch (err) {
            console.error("_handleTrackLocation > Error getting user location:", err);
            this.showTrackingLocationIcon();
            return;
          }
        } else {
          // Fly to last known position immediately
          this.disableUserInteractions();
          mapRef.current
            .flyTo({
              center: [this._lastPostionLong, this._lastPostionLat],
              duration: 1000,
            })
            .once("moveend", () => {
              console.log("Event > _handleTrackLocation > moveend");
              this.showTrackingBearingIcon();
              this.enableUserInteractions();
              this._trackingLocation = true;
            });
        }
      }

      _finishPathForBearing() {
        if (isPathModeRef.current) {
          isPathModeRef.current = false;
          setIsPathMode(false);
          if (activePathRef.current) {
            const path = activePathRef.current;
            path.isFinished = true;
            pathHelpersRef.current.hideIntermediateVertices?.(path);
            path.midpoints.forEach((mp) => mp.marker.remove());
            path.midpoints = [];
            path.vertices.forEach((v) => {
              v.marker.getElement().classList.remove("active-path-feature");
              v.marker.setDraggable(false);
            });
            if (path.sights)
              path.sights.forEach((m) => {
                m.getElement().classList.remove("active-path-feature");
                m.setDraggable(false);
              });
            delete path._wasLocked;
          }
          showToast("Path saved. You can edit it after stopping bearing tracking.", 3000);
        }
      }

      async _handleTrackBearing() {
        console.log("_handleTrackBearing");
        this._trackingLocation = false;

        // If editing a path (not navigation), show alert and wait for confirmation
        if (isPathModeRef.current && !isNavigationTrackingRef.current && !isNavigationModeRef.current) {
          this.showTrackingBearingIcon();
          setTrackBearingAlert(true);
          return;
        }

        // Starting bearing tracking only moves the camera — navigation and
        // tracing begin from the Start/Resume button, never from here.

        // Remember the current zoom and pitch to restore them when stopping bearing tracking
        this._zoomOnStartTrackingBearing = this._map.getZoom();
        this._pitchOnStartTrackingBearing = this._map.getPitch();

        let lat = this._lastPostionLat;
        let long = this._lastPostionLong;
        let zoom =
          this._zoomOnStopTrackingBearing != null ? this._zoomOnStopTrackingBearing : defaultZoomOnUserTrackingBearing;
        let pitch =
          this._pitchOnStopTrackingBearing != null
            ? this._pitchOnStopTrackingBearing
            : defaultPitchOnUserTrackingBearing;
        let bearing = Number.isFinite(this._lastPositionBearing) ? this._lastPositionBearing : this._map.getBearing();

        // Set map to last position with bearing
        if (lat != null && long != null) {
          this.disableUserInteractions();
          mapRef.current
            .flyTo({
              center: [long, lat],
              offset: [0, 120],
              zoom: zoom,
              pitch: pitch,
              bearing: bearing,
              duration: 1000,
            })
            .once("moveend", async () => {
              console.log("Event > _handleTrackBearing > moveend");
              mapRef.current.getContainer().classList.add("geolocate-track-user-bearing");
              this.showStopTrackingBearingIcon();
              this.enableUserInteractions();
              await this._requestWakeLock();
              this._trackingBearing = true;
            });
        } else {
          console.log("_handleTrackBearing > No last position available");
          this.showTrackingLocationIcon();
        }
      }

      async _handleStopTrackingBearing() {
        console.log("_handleStopTrackingBearing");
        this._trackingBearing = false;

        // Remember the current zoom and pitch to restore them when starting bearing tracking again
        this._zoomOnStopTrackingBearing = this._map.getZoom();
        this._pitchOnStopTrackingBearing = this._map.getPitch();

        let lat = this._lastPostionLat;
        let long = this._lastPostionLong;
        let zoom = this._zoomOnStartTrackingBearing;
        let pitch = this._pitchOnStartTrackingBearing;
        let bearing = Number.isFinite(this._lastPositionBearing) ? this._lastPositionBearing : this._map.getBearing();

        this.disableUserInteractions();
        mapRef.current.getContainer().classList.remove("geolocate-track-user-bearing");
        mapRef.current
          .flyTo({
            center: [long, lat],
            zoom: zoom,
            pitch: pitch,
            bearing: bearing,
            duration: 1000,
          })
          .once("moveend", () => {
            console.log("Event > _handleStopTrackingBearing > moveend");
            this.showTrackingBearingIcon();
            this.enableUserInteractions();
            this._trackingLocation = true;
            // Keep the screen awake if a recording is running — recording holds
            // its own wake lock and is independent of bearing tracking.
            if (!trackPathRef.current) this._releaseWakeLock();

            // Navigation and tracing are deliberately untouched here. Pausing
            // them hangs off the button's click instead (see _handleClick), so
            // that ending navigation can stop the camera without pausing what
            // has just been torn down.
          });
      }

      stopTrackingLocation() {
        console.log("stopTrackingLocation");
        this._trackingLocation = false;
        this._geolocate._watchState = "BACKGROUND";
        this.showTrackingLocationIcon();
      }

      stopTrackingLocationAndBearing() {
        console.log("stopTrackingLocationAndBearing");
        this._trackingBearing = false;
        this._trackingLocation = false;
        this._geolocate._watchState = "BACKGROUND";
        this.showTrackingLocationIcon();
      }

      isUserMovingMapWhenTrackingBearing() {
        return this._isUserMovingMapWhenTrackingBearing;
      }

      isTrackingLocation() {
        return this._trackingLocation;
      }

      isTrackingBearing() {
        return this._trackingBearing;
      }

      getZoomOnStartTrackingBearing() {
        return this._zoomOnStartTrackingBearing;
      }

      getPitchOnStartTrackingBearing() {
        return this._pitchOnStartTrackingBearing;
      }

      getZoomOnStopTrackingBearing() {
        return this._zoomOnStopTrackingBearing;
      }

      getPitchOnStopTrackingBearing() {
        return this._pitchOnStopTrackingBearing;
      }

      onAdd() {
        console.log("LocationControl onAdd");
        this._container = document.createElement("div");
        this._container.className = "mapboxgl-control";

        this._container.innerHTML = `
          <div class="ctrl-location-container mapboxgl-ctrl mapboxgl-ctrl-group">
              <button
                  class="mapboxgl-ctrl-geolocate hidden"
                  type="button"
                  aria-label="Track User Location"
                  data-control="track_location"
              >
              </button>
              <button
                  class="mapboxgl-ctrl-geolocate hidden"
                  type="button"
                  aria-label="Track User Bearing"
                  data-control="track_bearing"
              >
              </button>
              <button
                  class="mapboxgl-ctrl-geolocate hidden"
                  type="button"
                  aria-label="Stop Tracking"
                  data-control="stop_tracking_bearing"
              >
              </button>
          </div>
          <div class="ctrl-mapstyle-container mapboxgl-ctrl mapboxgl-ctrl-group">
              <button
                  type="button"
                  class="${idMapStyle === "rontomap_satellite" ? "" : "hidden"}"
                  aria-label="Change Map Style"
                  data-control="change_map_style_rontomap_streets_light"
              >
              </button>
              <button
                  type="button"
                  class="${idMapStyle === "rontomap_streets_light" ? "" : "hidden"}"
                  aria-label="Change Map Style"
                  data-control="change_map_style_rontomap_streets_dark"
              >
              </button>
              <button
                  type="button"
                  class="${idMapStyle === "rontomap_streets_dark" ? "" : "hidden"}"
                  aria-label="Change Map Style"
                  data-control="change_map_style_rontomap_satellite"
              >
              </button>
          </div>
        `;

        // Inject Ionic icons and tooltips into location buttons
        const trackLocationBtn = this._container.querySelector('[data-control="track_location"]');
        const trackBearingBtn = this._container.querySelector('[data-control="track_bearing"]');
        const stopTrackingBtn = this._container.querySelector('[data-control="stop_tracking_bearing"]');
        trackLocationBtn.appendChild(createIonIcon(locateOutline));
        trackBearingBtn.appendChild(createIonIcon(navigateOutline));
        stopTrackingBtn.appendChild(createIonIcon(pauseOutline));
        addMapControlTooltip(trackLocationBtn, "Track Location", "left");
        addMapControlTooltip(trackBearingBtn, "Track Bearing", "left");
        addMapControlTooltip(stopTrackingBtn, "Stop Tracking", "left");

        // Inject Ionic icons and tooltips into map style buttons
        this._container.querySelectorAll(".ctrl-mapstyle-container button").forEach((btn) => {
          btn.appendChild(createIonIcon(layersOutline));
          addMapControlTooltip(btn, "Change Map Style", "left");
        });

        this._locationDiv = this._container.querySelector(".ctrl-location-container");
        this._container.addEventListener("click", this._handleClick);
        this._locationDiv.addEventListener("click", this._handleClick);
        return this._container;
      }

      onRemove() {
        console.log("LocationControl onRemove");
        this._container.removeEventListener("click", this._handleClick);
        if (this._locationDiv) {
          this._locationDiv.removeEventListener("click", this._handleClick);
          this._locationDiv.remove();
        }
        this._container.parentNode.removeChild(this._container);
        this._map = undefined;
      }

      async _requestWakeLock() {
        console.log("_requestWakeLock");
        try {
          if ("wakeLock" in navigator) {
            this._wakeLock = await navigator.wakeLock.request("screen");
            this._isScreenLocked = true;
            console.log("_requestWakeLock > Wake Lock activated.");

            // Add listener for visibility change
            document.addEventListener("visibilitychange", async () => {
              if (this._isScreenLocked && document.visibilityState === "visible") {
                this._wakeLock = await navigator.wakeLock.request("screen");
              }
            });
          } else {
            console.log("_requestWakeLock > Wake Lock API not supported.");
          }
        } catch (err) {
          console.error("_requestWakeLock > Wake Lock request failed:", err);
        }
      }

      _scheduleSnapBackToUser(source) {
        if (this._isSnappingBackToUser) {
          console.log(`Event > map > ${source} > Snap-back already in progress, ignoring.`);
          return;
        }
        this._isSnappingBackToUser = true;

        setTimeout(() => {
          if (this._isUserDragging || this._isUserZooming || this._isUserRotating || this._isUserPitching) {
            console.log(
              `Event > map > ${source} > User is still interacting with the map, not moving back to user location.`,
            );
            this._isSnappingBackToUser = false;
            return;
          }
          if (this._lastPostionLat != null && this._lastPostionLong != null) {
            mapRef.current
              .easeTo({
                center: [this._lastPostionLong, this._lastPostionLat],
                offset: [0, 120],
                duration: 500,
                easing: (t) => t,
              })
              .once("moveend", () => {
                console.log(`Event > map > ${source} > moveend`);
                mapRef.current.getContainer().classList.add("geolocate-track-user-bearing");
                this.showStopTrackingBearingIcon();
                this._isUserMovingMapWhenTrackingBearing = false;
                this._isSnappingBackToUser = false;
              });
          } else {
            mapRef.current.getContainer().classList.add("geolocate-track-user-bearing");
            this.showStopTrackingBearingIcon();
            this._isUserMovingMapWhenTrackingBearing = false;
            this._isSnappingBackToUser = false;
          }
        }, 500);
      }

      async _releaseWakeLock() {
        console.log("_releaseWakeLock");
        if (this._wakeLock && this._isScreenLocked) {
          try {
            await this._wakeLock.release();
            this._wakeLock = null;
            this._isScreenLocked = false;
            console.log("_releaseWakeLock > Wake Lock deactivated.");
          } catch (err) {
            console.error("_releaseWakeLock > Wake Lock release failed:", err);
          }
        }
      }
    }

    // Add geolocate control to the map
    geolocateRef.current = new mapboxgl.GeolocateControl({
      positionOptions: {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 3000,
      },
      trackUserLocation: true,
      showUserHeading: true,
    });

    // Override default _updateCamera to prevent it from moving the camera.
    // All camera movement is handled by the custom "geolocate" event handler below.
    geolocateRef.current._updateCamera = () => {};

    // Back in the foreground while the location (or location and bearing) is
    // followed: the camera was left where it was when the app went off screen,
    // and the user may be far from there now. Jump straight to the last known
    // position - no glide across the map - instead of waiting for the next fix.
    const followAfterResume = () => {
      if (document.visibilityState !== "visible") return;
      const ctrl = locationControlRef.current;
      const map = mapRef.current;
      if (!ctrl || !map || ctrl._lastPostionLat == null || ctrl._lastPostionLong == null) return;
      if (ctrl.isUserMovingMapWhenTrackingBearing?.()) return;
      const dot = geolocateRef.current?._userLocationDotMarker?.getLngLat?.();
      const at = dot ? [dot.lng, dot.lat] : [ctrl._lastPostionLong, ctrl._lastPostionLat];
      if (ctrl.isTrackingBearing()) {
        if (!userFarFromView(map, at, FOLLOW_BEARING_OFFSET_Y)) return;
        ctrl._isMapBeingControlledProgrammatically = true;
        const moveId = ++ctrl._programmaticMoveId;
        map.easeTo({
          center: at,
          offset: [0, FOLLOW_BEARING_OFFSET_Y],
          bearing: Number.isFinite(ctrl._lastPositionBearing) ? ctrl._lastPositionBearing : map.getBearing(),
          duration: 0,
        }).once("moveend", () => {
          if (ctrl._programmaticMoveId === moveId) ctrl._isMapBeingControlledProgrammatically = false;
        });
      } else if (ctrl.isTrackingLocation()) {
        if (userFarFromView(map, at, 0)) map.jumpTo({ center: at });
      }
    };
    document.addEventListener("visibilitychange", followAfterResume);

    // DEAD CODE, kept only so the intent is not lost: in mapbox-gl 3.x `_setup`
    // is a BOOLEAN FLAG (`this._setup = true` at the end of `_setupUI`), not a
    // method. So `originalSetupFn` below is undefined, nothing ever calls this
    // function, and `_setupUI` overwrites it with `true` when the control is
    // added to the map. The control therefore uses its normal watchPosition and
    // there is no 500 ms poll. Either wire this up properly against `_setupUI`
    // or delete it - do not read it as a description of what happens.
    // Override the internal geolocation watcher to poll at a custom interval
    // for more frequent updates than the default watchPosition provides.
    const GPS_POLL_INTERVAL = 500; // ms — poll every 500ms for faster updates
    const boundOnSuccess = geolocateRef.current._onSuccess.bind(geolocateRef.current);
    geolocateRef.current._onSuccess = (position) => {
      // Every fix that came from the WebView's own geolocation stamps the clock
      // the background watcher's failover gate reads. The watcher's own
      // injections must NOT stamp it, or the gate would hold itself shut.
      if (!bgInjectingRef.current) lastPollFixAtRef.current = Date.now();
      boundOnSuccess(position);
    };
    geolocateRef.current._onError = geolocateRef.current._onError.bind(geolocateRef.current);
    // ---- The user dot's heading cone --------------------------------------
    // Mapbox shows the cone whenever its _heading is a number and hides it for
    // anything else, so withholding a heading IS the "we don't know which way
    // you are facing" state - no CSS of our own needed. What follows replaces
    // its compass handler so the raw compass is corrected before it gets there.
    //
    // This must be assigned before the control is added to the map (:4037),
    // because Mapbox registers the bound _onDeviceOrientation inside
    // _addDeviceOrientationListener(), called from trigger().
    const norm360 = (deg) => ((deg % 360) + 360) % 360;
    // Signed smallest angle from a to b, -180..180.
    const circDiff = (a, b) => {
      const d = norm360(b - a);
      return d > 180 ? d - 360 : d;
    };
    // Initial great-circle bearing from one point to another, 0-360.
    const bearingBetween = (lat1, lon1, lat2, lon2) => {
      const toRad = (d) => (d * Math.PI) / 180;
      const dLon = toRad(lon2 - lon1);
      const y = Math.sin(dLon) * Math.cos(toRad(lat2));
      const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
        Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
      return norm360((Math.atan2(y, x) * 180) / Math.PI);
    };
    const circMean = (degs) => {
      let x = 0, y = 0;
      degs.forEach((d) => { x += Math.cos((d * Math.PI) / 180); y += Math.sin((d * Math.PI) / 180); });
      return norm360((Math.atan2(y, x) * 180) / Math.PI);
    };

    // How long a walking course stands in for "which way the user faces" once
    // they stop moving. Long enough to ride out a pause at a crossing, short
    // enough that a real turn on the spot is picked up by the compass instead.
    const HEADING_COURSE_FRESH_MS = 8000;

    const applyUserHeading = () => {
      const ctrl = geolocateRef.current;
      if (!ctrl) return;
      // The direction of walking wins whenever it is recent: it is measured
      // rather than sensed, so it needs no calibration and cannot be 180 out.
      // That is also what puts the cone on screen while tracking location or
      // bearing - the map is already turning with this same course, so there is
      // no reason to wait for the compass to be vouched for first.
      const walked = headingCourseRef.current;
      const fresh = walked && Date.now() - walked.t <= HEADING_COURSE_FRESH_MS ? walked.course : null;
      // Standing still, the compass takes over - but only once walking has
      // shown how far out it is. Anything but a number hides the cone, which is
      // Mapbox's own behaviour and exactly the "direction unknown" state.
      const raw = compassRawRef.current;
      const calibrated = headingTrustedRef.current && raw != null
        ? norm360(raw + headingOffsetRef.current)
        : undefined;
      ctrl._heading = fresh != null ? fresh : calibrated;
      ctrl._updateMarkerRotationThrottled();
    };

    geolocateRef.current._onDeviceOrientation = (ev) => {
      const ctrl = geolocateRef.current;
      if (!ctrl?._userLocationDotMarker) return;
      // The same extraction Mapbox does - webkitCompassHeading is iOS-only, and
      // only the absolute event's alpha means anything - but tested with
      // Number.isFinite so a genuine 0 survives.
      let raw = null;
      if (Number.isFinite(ev.webkitCompassHeading)) raw = ev.webkitCompassHeading;
      else if (ev.absolute === true && Number.isFinite(ev.alpha)) raw = -1 * ev.alpha;
      if (raw == null) return;
      compassRawRef.current = norm360(raw);
      applyUserHeading();
    };

    // How far out the compass is, learnt from walking. Called for every fix,
    // including the ones the background watcher injects through _onSuccess.
    const HEADING_MIN_SPEED = 1.0;     // m/s - a walk, not GPS jitter
    const HEADING_MIN_STEP = 8;        // m between fixes to trust a derived course
    const HEADING_MAX_FIX_AGE = 6000;  // ms
    const HEADING_MAX_ACCURACY = 25;   // m
    const HEADING_SAMPLES = 5;
    const HEADING_SAMPLE_WINDOW = 10000; // ms
    const HEADING_MAX_SPREAD = 40;     // deg - wider means they were turning
    // The offsets worth believing. The degenerate-alpha failure lands on 180
    // (phone upright) or +-90 (phone on its side), and screen orientation shifts
    // alpha by 90 too. Quantising keeps GPS course noise, which runs +-10-20 deg,
    // from nudging a compass that is already right.
    const HEADING_QUANTA = [0, 90, 180, 270];
    const HEADING_QUANTUM_TOLERANCE = 35; // deg

    const quantiseHeadingOffset = (offset) => {
      let best = null;
      HEADING_QUANTA.forEach((q) => {
        const d = Math.abs(circDiff(q, offset));
        if (d <= HEADING_QUANTUM_TOLERANCE && (best == null || d < best.d)) best = { q, d };
      });
      return best?.q ?? null;
    };

    const observeHeadingFromMovement = (coords, timestamp) => {
      if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return;
      const t = Number.isFinite(timestamp) ? timestamp : Date.now();
      if (Number.isFinite(coords.accuracy) && coords.accuracy > HEADING_MAX_ACCURACY) return;

      // Where we are going. The reported course is preferred when it comes with
      // enough speed to mean something; otherwise it is measured off the ground
      // covered since the last fix.
      let course = null;
      if (Number.isFinite(coords.heading) && Number.isFinite(coords.speed) && coords.speed >= HEADING_MIN_SPEED) {
        course = norm360(coords.heading);
      }
      const prev = headingLastFixRef.current;
      if (course == null && prev && t - prev.t <= HEADING_MAX_FIX_AGE) {
        const moved = haversinePoint(prev.lat, prev.lng, coords.latitude, coords.longitude);
        if (moved >= HEADING_MIN_STEP) {
          course = bearingBetween(prev.lat, prev.lng, coords.latitude, coords.longitude);
        }
      }
      if (!prev || t - prev.t > HEADING_MAX_FIX_AGE ||
          haversinePoint(prev.lat, prev.lng, coords.latitude, coords.longitude) >= HEADING_MIN_STEP) {
        headingLastFixRef.current = { lng: coords.longitude, lat: coords.latitude, t };
      }
      if (course == null) return;

      // Show it straight away. This is above the compass work on purpose: with
      // no compass at all (no sensor, or permission refused) everything below
      // returns early, and the cone would never appear however far you walked.
      headingCourseRef.current = { course, t };
      applyUserHeading();

      const compass = compassRawRef.current;
      if (compass == null) return;

      const samples = headingSamplesRef.current.filter((x) => t - x.t <= HEADING_SAMPLE_WINDOW);
      samples.push({ course, compass, t });
      while (samples.length > HEADING_SAMPLES) samples.shift();
      headingSamplesRef.current = samples;
      if (samples.length < HEADING_SAMPLES) return;

      // Only a straight stretch can settle the offset; a turn would smear it.
      const meanCourse = circMean(samples.map((x) => x.course));
      const spread = Math.max(...samples.map((x) => Math.abs(circDiff(meanCourse, x.course))));
      if (spread > HEADING_MAX_SPREAD) return;

      const offset = quantiseHeadingOffset(circMean(samples.map((x) => norm360(x.course - x.compass))));
      if (offset == null) return;   // between quanta: the phone moved mid-stride

      headingSamplesRef.current = [];
      if (!headingTrustedRef.current) {
        headingOffsetRef.current = offset;
        headingTrustedRef.current = true;
        headingRecalibRef.current = [];
        applyUserHeading();
        return;
      }
      if (offset === headingOffsetRef.current) {
        headingRecalibRef.current = [];
        return;
      }
      // Already trusted but the evidence now says otherwise - the phone has gone
      // from pocket to hand, say. Take three straight stretches agreeing on the
      // new value before moving, so one bad stretch cannot throw it.
      const run = headingRecalibRef.current.filter((o) => o === offset);
      run.push(offset);
      headingRecalibRef.current = run;
      if (run.length >= 3) {
        headingOffsetRef.current = offset;
        headingRecalibRef.current = [];
        applyUserHeading();
      }
    };

    const originalSetupFn = geolocateRef.current._setup;
    geolocateRef.current._setup = function () {
      originalSetupFn.call(this);

      // Replace the native watchPosition with a polling getCurrentPosition
      if (this._geolocationWatchID !== undefined) {
        navigator.geolocation.clearWatch(this._geolocationWatchID);
      }
      this._geolocationWatchID = undefined;
      this._gpsPollTimer = setInterval(() => {
        // Each real WebView fix is stamped, so the shared background watcher can
        // tell whether this poll is still alive and stay out of the way while it
        // is. See feedNavigationFix.
        navigator.geolocation.getCurrentPosition(
          (pos) => { lastPollFixAtRef.current = Date.now(); this._onSuccess(pos); },
          this._onError,
          this.options.positionOptions,
        );
      }, GPS_POLL_INTERVAL);
    };

    // Clean up polling timer when control is removed
    const originalOnRemove = geolocateRef.current.onRemove;
    geolocateRef.current.onRemove = function (map) {
      if (this._gpsPollTimer) {
        clearInterval(this._gpsPollTimer);
        this._gpsPollTimer = null;
      }
      return originalOnRemove.call(this, map);
    };

    geolocateRef.current.on("geolocate", (e) => {
      console.log("Event > geolocate");
      const long = e.coords.longitude;
      const lat = e.coords.latitude;

      // Let movement judge the compass. Done first, and before any early return
      // below, so every fix counts - including the ones the background watcher
      // injects while the app is off screen.
      observeHeadingFromMovement(e.coords, e.timestamp);
      // Number.isFinite, not a truthy test and not ??: the Geolocation API gives
      // heading as null when it has none and as NaN while the device is stationary,
      // so ?? would let NaN through into flyTo({bearing}). A truthy test rejects all
      // three but also throws away a real course of 0, due north.
      const bearing = Number.isFinite(e.coords.heading) ? e.coords.heading : mapRef.current.getBearing();

      // Snap user display position to road during navigation tracking
      const OFF_PATH_THRESHOLD = 30;
      const RENAVIGATE_DELAY = 10000;
      let displayLong = long, displayLat = lat;
      let _routeSnapResult = null;
      if (
        locationControlRef.current.isTrackingBearing() &&
        isNavigationTrackingRef.current &&
        activePathRef.current?.isRoute &&
        activePathRef.current.roadSnap
      ) {
        const _path = activePathRef.current;
        const _h = pathHelpersRef.current;
        const _renderedLine = _h.getRenderedLine(_path);
        if (_renderedLine.length >= 2) {
          const _result = _h.closestPointOnLineWithIndex(_renderedLine, [long, lat]);
          const _dist = haversineDistance([[long, lat], _result.point]);
          if (_dist <= OFF_PATH_THRESHOLD) {
            displayLong = _result.point[0];
            displayLat = _result.point[1];
            _routeSnapResult = { ..._result, renderedLine: _renderedLine, distMeters: _dist };
            if (geolocateRef.current._userLocationDotMarker) {
              geolocateRef.current._userLocationDotMarker.setLngLat([displayLong, displayLat]);
            }
          }
        }
      }

      // If user is currently moving the map while tracking bearing, do not move the map
      if (locationControlRef.current.isUserMovingMapWhenTrackingBearing()) {
        console.log("Event > geolocate > User is moving the map while tracking bearing, ignoring geolocate event.");
        locationControlRef.current._lastPostionLat = lat;
        locationControlRef.current._lastPostionLong = long;
        locationControlRef.current._lastPositionBearing = bearing;
        noteUserFix(long, lat);
        return;
      }

      if (locationControlRef.current._lastPostionLat == null || locationControlRef.current._lastPostionLong == null) {
        mapRef.current
          .flyTo({
            center: [long, lat],
            // Only ever zoom IN to the default: someone who had zoomed right in
            // to place something asked for that detail, and starting location
            // tracking is not a request to throw it away.
            zoom: Math.max(mapRef.current.getZoom(), defaultZoomOnUserTrackingLocation),
            duration: 1000,
          })
          .once("moveend", () => {
            console.log("Event > geolocate > moveend");
            locationControlRef.current.showTrackingBearingIcon();
            locationControlRef.current._trackingLocation = true;
          });
      }

      // Off screen there is nobody to watch the camera, and the fixes the
      // background watcher keeps injecting would only queue up animations that
      // play out as a slow glide across the map on return. The position is
      // still saved below; coming back jumps straight to it (see
      // followAfterResume), as does any fix that lands far from the view.
      const appHidden = document.visibilityState === "hidden";
      if (appHidden) {
        // Nothing to move.
      } else if (locationControlRef.current.isTrackingBearing()) {
        // Use a duration longer than the GPS update interval so the animation
        // is still running when the next geolocate event arrives. This prevents the
        // "stop-and-start" stutter — each new easeTo seamlessly replaces the previous one.
        let duration = 1200;
        if (userFarFromView(mapRef.current, [displayLong, displayLat], FOLLOW_BEARING_OFFSET_Y)) {
          duration = 0;
        } else if (
          locationControlRef.current._lastPostionLat !== null &&
          locationControlRef.current._lastPostionLong !== null
        ) {
          // Calculate Euclidean distance (rough approximation)
          const distance = Math.sqrt(
            Math.pow(long - locationControlRef.current._lastPostionLong, 2) +
              Math.pow(lat - locationControlRef.current._lastPostionLat, 2),
          );
          if (distance > 0.0005) {
            // Large jump (> ~55 meters) — teleport instantly
            duration = 0;
          }
        }

        locationControlRef.current._isMapBeingControlledProgrammatically = true;
        const moveId = ++locationControlRef.current._programmaticMoveId;
        mapRef.current
          .easeTo({
            center: [displayLong, displayLat],
            offset: [0, 120],
            bearing: bearing,
            duration: duration,
            easing: (t) => t,
          })
          .once("moveend", () => {
            // Only reset the flag if no newer programmatic move has started
            if (locationControlRef.current._programmaticMoveId === moveId) {
              console.log("Event > geolocate > moveend");
              locationControlRef.current._isMapBeingControlledProgrammatically = false;
            }
          });
      } else if (locationControlRef.current.isTrackingLocation()) {
        mapRef.current.easeTo({
          center: [long, lat],
          // Far from where the view has the user - a long time off screen, a
          // fix after an outage - is a jump, not a slow pan across the map.
          duration: userFarFromView(mapRef.current, [long, lat], 0) ? 0 : 500,
          easing: (t) => t,
        });
      }
      // Save last position
      locationControlRef.current._lastPostionLat = lat;
      locationControlRef.current._lastPostionLong = long;
      locationControlRef.current._lastPositionBearing = bearing;
      noteUserFix(long, lat);

      // === Passed Navigation Path Update ===
      if (isNavigationTrackingRef.current && activePathRef.current?.isRoute) {
        const path = activePathRef.current;
        const h = pathHelpersRef.current;
        const userPos = [long, lat];

        // An imprecise fix counts as no fix at all for progress (the dot still
        // moves). A usable one after an outage ends it, and remembers how long
        // the outage was, for bridging the stretch walked without a signal.
        const acc = e.coords.accuracy;
        const goodFix = !Number.isFinite(acc) || acc <= TRACE_MAX_ACCURACY_M;
        let gapMs = 0;
        if (goodFix) {
          // A usable fix is the end of whatever was blocking them, whichever of
          // the two it was - and it arrives here, through the WebView, as often
          // as through the native watcher.
          const wasBlocked = locBlockedRef.current || lastBlockCauseRef.current;
          lastBlockCauseRef.current = null;
          if (locBlockedRef.current) {
            locBlockedRef.current = null;
            syncTrackStatus();
          }
          if (gapStartedAtRef.current != null) {
            gapMs = Date.now() - lastGoodFixAtRef.current;
            gapStartedAtRef.current = null;
            gpsLostRef.current = false;
            setGpsLost(false);
            // The status goes first, so this lands in an empty slot rather
            // than fighting the line it replaces.
            syncTrackStatus();
            // Lost off the path: the way on is back to where the path was left,
            // and saying so is the point of the message.
            // Named after what had stopped it: location switched off, the
            // permission taken away, or just a weak signal.
            const backText =
              wasBlocked === "locoff"
                ? "Location back on"
                : wasBlocked === "noperm"
                  ? "Location permission back"
                  : "GPS signal back";
            showToast(
              isTracingPathRef.current && gapFromOffPathRef.current && traceLostPointRef.current
                ? `${backText} - go back to the marked point where you left the path to carry on tracing.`
                : `${backText}.`,
              isTracingPathRef.current && gapFromOffPathRef.current && traceLostPointRef.current ? 5000 : 2000,
            );
          }
          lastGoodFixAtRef.current = Date.now();
        }

        let renderedLine, point, segmentIndex, paramT, distMeters;
        if (_routeSnapResult) {
          renderedLine = _routeSnapResult.renderedLine;
          point = _routeSnapResult.point;
          segmentIndex = _routeSnapResult.segmentIndex;
          paramT = _routeSnapResult.t;
          distMeters = _routeSnapResult.distMeters;
        } else {
          renderedLine = h.getRenderedLine(path);
          if (renderedLine.length < 2) { renderedLine = []; }
          else {
            const result = h.closestPointOnLineWithIndex(renderedLine, userPos);
            point = result.point;
            segmentIndex = result.segmentIndex;
            paramT = result.t;
            distMeters = haversineDistance([userPos, point]);
          }
        }

        if (renderedLine.length >= 2 && goodFix) {
          if (distMeters > OFF_PATH_THRESHOLD) {
            // User is off-path
            if (!isOffPathRef.current) {
              isOffPathRef.current = true;
              const lostPoint = passedPathCoordsRef.current.length > 0
                ? passedPathCoordsRef.current[passedPathCoordsRef.current.length - 1]
                : point;
              offPathCoordsRef.current = [lostPoint];
              // A trace is only walked, never skipped: leaving the path pins the
              // progress here until the user comes back to this very point.
              if (isTracingPathRef.current) traceLostPointRef.current = lostPoint;
              // Only renavigate for regular navigation, not path tracing
              if (!isTracingPathRef.current) {
                // Record which vertex segment user was on
                const snap = h.snapToPath(path, point || userPos);
                offPathVertexSegRef.current = snap.segmentIndex;
                // Start delayed renavigate
                offPathTimerRef.current = setTimeout(() => {
                  offPathTimerRef.current = null;
                  if (!isRenavigatingRef.current) {
                    isRenavigatingRef.current = true;
                    handleRenavigate().finally(() => { isRenavigatingRef.current = false; });
                  }
                }, RENAVIGATE_DELAY);
              }
              syncTrackStatus();
            }
            offPathCoordsRef.current.push(userPos);
          } else {
            // User is on-path — cancel pending renavigate
            if (isOffPathRef.current) {
              isOffPathRef.current = false;
              offPathCoordsRef.current = [];
              if (offPathTimerRef.current) {
                clearTimeout(offPathTimerRef.current);
                offPathTimerRef.current = null;
              }
            }

            // Back on the line after losing it: the trace picks up again only
            // where it was left. Rejoining further along leaves the progress at
            // the lost point, so no stretch can be skipped by cutting a corner.
            const lostPoint = traceLostPointRef.current;
            if (lostPoint && haversineDistance([point, lostPoint]) <= TRACE_NEAR_M) {
              traceLostPointRef.current = null;
            }

            // Back from a GPS outage further along the line (a tunnel): the
            // stretch in between counts as walked if it could have been
            // covered in the time the signal was gone. Further than that is a
            // shortcut, and the lost point keeps holding the progress. Not
            // when the user was already off the path as the signal went: then
            // nothing is bridged, and they go back to the point they left.
            if (gapMs > 0 && traceLostPointRef.current && !gapFromOffPathRef.current) {
              const si0 = routeSplitIndexRef.current;
              const st0 = routeSplitTRef.current;
              const ahead = segmentIndex > si0 || (segmentIndex === si0 && paramT >= st0);
              if (ahead) {
                const a = renderedLine[si0];
                const b = renderedLine[si0 + 1] || a;
                const splitPos = [a[0] + st0 * (b[0] - a[0]), a[1] + st0 * (b[1] - a[1])];
                const skipped = haversineDistance([splitPos, ...renderedLine.slice(si0 + 1, segmentIndex + 1), point]);
                const speed = GAP_MAX_SPEED[path.roadSnap] ?? GAP_MAX_SPEED.foot;
                if (skipped <= (gapMs / 1000) * speed + GAP_SLACK_M) traceLostPointRef.current = null;
              }
            }

            // Both ways back onto the line have been tried by now - the lost
            // point and the outage allowance - so this is where the answer is
            // known: still held, or walking again.
            syncTrackStatus();

            // Enforce forward-only split (prevent GPS jitter causing backward jumps)
            if (
              !traceLostPointRef.current &&
              (segmentIndex > routeSplitIndexRef.current ||
                (segmentIndex === routeSplitIndexRef.current && paramT >= routeSplitTRef.current))
            ) {
              routeSplitIndexRef.current = segmentIndex;
              routeSplitTRef.current = paramT;
            }

            // Build passed coords: all line coords up to split point
            const si = routeSplitIndexRef.current;
            const st = routeSplitTRef.current;
            const passedCoords = renderedLine.slice(0, si + 1);
            if (si < renderedLine.length - 1) {
              const a = renderedLine[si];
              const b = renderedLine[si + 1];
              passedCoords.push([a[0] + st * (b[0] - a[0]), a[1] + st * (b[1] - a[1])]);
            }
            passedPathCoordsRef.current = passedCoords;
            h.updatePassedPathLine(passedCoords, path.roadSnap);
            const passedDist = haversineDistance(passedCoords);
            // A sample for the record's pace chart, every 10 m walked, timed by
            // the clock from Start: a pause does not stop a trace's time, so
            // it shows on the chart as a slow stretch where it was taken.
            if (isTracingPathRef.current && traceStartTimeRef.current != null && !tracePauseStartRef.current) {
              const samples = traceSamplesRef.current;
              const last = samples[samples.length - 1];
              if (!last || passedDist - last[0] >= 10) {
                // Timed by when the fix was TAKEN, not when it is handled:
                // with the phone closed the web view is held back, and the
                // fixes gathered meanwhile arrive in a burst when it opens -
                // stamped "now", a long stretch would take no time at all and
                // its pace would read 0. Never later than now.
                const fixAt = Number.isFinite(e.timestamp) && e.timestamp > 0 ? Math.min(e.timestamp, Date.now()) : Date.now();
                const sinceStartS = (fixAt - traceStartTimeRef.current) / 1000;
                samples.push([Math.round(passedDist), Math.max(last ? last[1] : 0, Math.round(sinceStartS))]);
              }
            }
            // All walked since Start, a re-route's earlier stretch included.
            const walked = routePassedBaseRef.current + passedDist;
            setRoutePassed(walked);

            // Update sight colors for passed sights
            if (path.sights) {
              for (const m of path.sights) {
                const sightPos = m.getLngLat();
                const sightSnap = h.closestPointOnLineWithIndex(renderedLine, [sightPos.lng, sightPos.lat]);
                const passed = sightSnap.segmentIndex < si || (sightSnap.segmentIndex === si && sightSnap.t <= st);
                if (passed && !m._passed) {
                  m._passed = true;
                  // Walking past a sight records a visit to it, with no toast:
                  // one per sight would interrupt the whole walk. NOT persisted
                  // here - completeTracing explains why it must wait for the
                  // teardown - so the record lives in memory, claimed on
                  // completion and dropped if the trace is cancelled.
                  // Shown as passed either way - that is the walk being
                  // drawn, not a claim - but recorded only where a record can
                  // be checked, the same rule completeTracing follows.
                  if (canRecordWalks()) {
                    if (!m._traces) m._traces = [];
                    // Called straight, not through a ref: this handler lives in
                    // an effect, so by the time a sight is passed the component
                    // body has long since defined makeVisitRecord.
                    const sightRec = makeVisitRecord(Date.now());
                    m._traces.push(sightRec);
                    traceSightRecordsRef.current.push({ sight: m, recId: sightRec.id });
                  }
                  const el = m.getElement();
                  const svg = el.querySelector("svg");
                  if (svg) {
                    svg.querySelectorAll("path[fill]").forEach((p) => { p.setAttribute("fill", "#0000ff"); });
                    const circle = svg.querySelector("circle");
                    if (circle) circle.setAttribute("fill", "#ffffff");
                  }
                }
              }
            }

            // Update remaining distance/duration display. A snapped route has
            // the router's estimate; a free one has none, so once
            // FREE_ETA_MIN_S and FREE_ETA_MIN_M have shown the pace, the rest
            // is estimated at that pace.
            let remainingS = null;
            let remainingM = null;
            if (routeTotalDistanceRef.current != null) {
              const remaining = Math.max(0, routeTotalDistanceRef.current - passedDist);
              remainingM = remaining;
              setNavRouteDistance(remaining);
              if (path.routeDuration != null && routeTotalDistanceRef.current > 0) {
                remainingS = path.routeDuration * (remaining / routeTotalDistanceRef.current);
              } else {
                const elapsedS = routeElapsedS();
                if (elapsedS >= FREE_ETA_MIN_S && walked >= FREE_ETA_MIN_M) remainingS = remaining / (walked / elapsedS);
              }
              setNavRouteDuration(remainingS);
            }
            // The notification: a trace's shows the live box's first row,
            // navigation's its second (routeNotifStats).
            RecordingNotification.setStats({ slot: "route", ...routeNotifStatsRef.current(walked, remainingM, remainingS) })
              .then((r) => { if (r?.timeTokens) notifTimeTokensRef.current = true; })
              .catch(() => {});

            // A trace completes only when both hold: the user is standing at the
            // end point, and the whole line has actually been passed — the split
            // has come within the same tolerance of the end, measured along the
            // line. Either one alone is not enough: on a circuit path the end
            // point is the start point, and being on the last segment still
            // leaves the rest of that segment unwalked. The along-line tolerance
            // matters: demanding the split land exactly on the last vertex never
            // fires when the user stops a couple of metres short of it, and never
            // fires at all when the line ends in a zero-length segment, which the
            // closest-point search cannot select.
            //
            // The user's raw position is NOT also required to be within that
            // tolerance of the end point: walking on past the end keeps the
            // closest point pinned to the end, so the split arrives there while
            // the user is already beyond it, and a phone's fix often never lands
            // back within metres of it. Being on-path here (within
            // OFF_PATH_THRESHOLD of the line) with the split forward-only and
            // held at any lost point already proves the line was walked.
            if (isTracingPathRef.current) {
              const unwalked = haversineDistance([passedCoords[passedCoords.length - 1], ...renderedLine.slice(si + 1)]);
              if (unwalked <= TRACE_NEAR_M) completeTracingRef.current?.();
            } else if (!isOffPathRef.current) {
              // A navigation finishes on its own at its destination, by the
              // same test: what is left of the route, along it, is within a
              // few metres. A little looser than a trace's - nothing is being
              // recorded, and a car's fix lags further behind.
              const left = haversineDistance([passedCoords[passedCoords.length - 1], ...renderedLine.slice(si + 1)]);
              if (left <= (path.roadSnap === "car" ? NAV_ARRIVE_CAR_M : NAV_ARRIVE_M)) completeNavigationRef.current?.();
            }
          }
        }
      }

      // === Route Recording (web only — native uses BackgroundGeolocation watcher) ===
      if (!Capacitor.isNativePlatform() && isRecordingTrackRef.current && trackPathRef.current) {
        if (isRecordingPausedRef.current) return;
        const recCoord = [long, lat];
        if (recordingStepTooSmall(recCoord)) return;
        trackCoordsRef.current.push(recCoord);
        setRecordingDistance(haversineDistance(trackCoordsRef.current));
        const recPath = trackPathRef.current;
        const source = mapRef.current?.getSource(recPath.sourceId);
        if (source && trackCoordsRef.current.length >= 2) {
          source.setData({
            type: "FeatureCollection",
            features: [makeFeature(trackCoordsRef.current, "#ff0000")],
          });
        }
        // Update end vertex position (hidden while recording, shown on pause/stop)
        if (recPath.vertices.length === 1) {
          const endMarker = createPathVertex(recCoord);
          endMarker.setDraggable(false);
          endMarker.getElement().classList.remove("active-path-feature");
          endMarker.getElement().style.display = "none";
          recPath.vertices.push({ lngLat: recCoord, marker: endMarker, path: recPath });
          updateVertexStyles(recPath);
        } else if (recPath.vertices.length >= 2) {
          const endV = recPath.vertices[recPath.vertices.length - 1];
          endV.lngLat = recCoord;
          endV.marker.setLngLat(recCoord);
          endV.marker.getElement().style.display = "none";
        }
      }
    });

    // Location failed: denied, unavailable or timed out. _handleClick hides all
    // three icons before triggering, so without this the control just vanishes.
    // In an embedded map this is the normal outcome when the host iframe has no
    // allow="geolocation" (Permissions-Policy denies it).
    geolocateRef.current.on("error", (err) => {
      console.log("Event > geolocate > error:", err?.code, err?.message);
      const ctrl = locationControlRef.current;
      // While a route or a trace is being followed this is the ONLY notice the
      // app gets that the fixes have been cut off rather than merely delayed,
      // and the early return below used to swallow it - tracking is exactly
      // when the user is tracking. The standing status line says which it is;
      // the icon and the toast below stay for the idle case, where there is no
      // status line to carry it.
      if (isNavigationTrackingRef.current) {
        // Only a refusal says something certain. A timeout or "unavailable"
        // is a weak signal, not location switched off - that is asked of the
        // device directly (PowerStatus.isLocationEnabled), and a signal that
        // merely stops reads as "GPS signal lost" after GPS_LOST_MS.
        if (err?.code === 1) noteLocationBlocked("noperm");
        return;
      }
      if (!ctrl || ctrl.isTrackingLocation() || ctrl.isTrackingBearing()) return;
      ctrl.showTrackingLocationIcon();
      if (err?.code === 1) {
        showToast("Location permission denied.", 2000);
      }
    });

    // Mouse button down: track left/right for cursor changes
    mapRef.current.getContainer().addEventListener("mousedown", (ev) => {
      if (ev.button === 0) mapRef.current.getContainer().classList.add("map-mousedown");
      if (ev.button === 2) mapRef.current.getContainer().classList.add("map-right-mousedown");
    });
    window.addEventListener("mouseup", (ev) => {
      if (ev.button === 0) mapRef.current.getContainer().classList.remove("map-mousedown");
      if (ev.button === 2) {
        mapRef.current.getContainer().classList.remove("map-right-mousedown");
        mapRef.current.getContainer().classList.remove("map-right-dragging");
      }
    });

    // On dragstart
    mapRef.current.on("dragstart", () => {
      console.log("Event > map > dragstart");
      mapRef.current.getContainer().classList.add("map-dragging");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log(
          "Event > map > dragstart > Ignoring dragstart event because map is being controlled programmatically.",
        );
        return;
      }
      if (locationControlRef.current.isTrackingLocation()) {
        locationControlRef.current.stopTrackingLocation();
      } else if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current.hideTrackingIcons();
        locationControlRef.current._isUserMovingMapWhenTrackingBearing = true;
        locationControlRef.current._isUserDragging = true;
        mapRef.current.getContainer().classList.remove("geolocate-track-user-bearing");
      }
    });

    // On dragend
    mapRef.current.on("dragend", () => {
      console.log("Event > map > dragend");
      mapRef.current.getContainer().classList.remove("map-dragging");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log("Event > map > dragend > Ignoring dragend event because map is being controlled programmatically.");
        return;
      }
      if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current._isUserDragging = false;
        locationControlRef.current._scheduleSnapBackToUser("dragend");
      }
    });

    // On zoomstart
    mapRef.current.on("zoomstart", () => {
      console.log("Event > map > zoomstart");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log(
          "Event > map > zoomstart > Ignoring zoomstart event because map is being controlled programmatically.",
        );
        return;
      }
      if (locationControlRef.current.isTrackingLocation()) {
        locationControlRef.current.stopTrackingLocation();
      } else if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current.hideTrackingIcons();
        locationControlRef.current._isUserMovingMapWhenTrackingBearing = true;
        locationControlRef.current._isUserZooming = true;
        mapRef.current.getContainer().classList.remove("geolocate-track-user-bearing");
      }
    });

    // Toggle marker-label visibility class when crossing the label zoom threshold.
    // State-driven so the class survives React re-renders of the map container.
    mapRef.current.on("zoom", syncLabelsNow);
    syncLabelsNow();

    // On zoomend
    mapRef.current.on("zoomend", () => {
      console.log("Event > map > zoomend");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log("Event > map > zoomend > Ignoring zoomend event because map is being controlled programmatically.");
        return;
      }
      if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current._isUserZooming = false;
        locationControlRef.current._scheduleSnapBackToUser("zoomend");
      }
    });

    // On rotatestart
    mapRef.current.on("rotatestart", () => {
      console.log("Event > map > rotatestart");
      if (mapRef.current.getContainer().classList.contains("map-right-mousedown")) {
        mapRef.current.getContainer().classList.add("map-right-dragging");
      } else {
        mapRef.current.getContainer().classList.add("map-dragging");
      }
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log(
          "Event > map > rotatestart > Ignoring rotatestart event because map is being controlled programmatically.",
        );
        return;
      }
      if (locationControlRef.current.isTrackingLocation()) {
        locationControlRef.current.stopTrackingLocation();
      } else if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current.hideTrackingIcons();
        locationControlRef.current._isUserMovingMapWhenTrackingBearing = true;
        locationControlRef.current._isUserRotating = true;
        mapRef.current.getContainer().classList.remove("geolocate-track-user-bearing");
      }
    });

    // On rotateend
    mapRef.current.on("rotateend", () => {
      console.log("Event > map > rotateend");
      mapRef.current.getContainer().classList.remove("map-dragging");
      mapRef.current.getContainer().classList.remove("map-right-dragging");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log(
          "Event > map > rotateend > Ignoring rotateend event because map is being controlled programmatically.",
        );
        return;
      }
      if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current._isUserRotating = false;
        locationControlRef.current._scheduleSnapBackToUser("rotateend");
      }
    });

    // On pitchstart
    mapRef.current.on("pitchstart", () => {
      console.log("Event > map > pitchstart");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log(
          "Event > map > pitchstart > Ignoring pitchstart event because map is being controlled programmatically.",
        );
        return;
      }
      if (locationControlRef.current.isTrackingLocation()) {
        locationControlRef.current.stopTrackingLocation();
      } else if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current.hideTrackingIcons();
        locationControlRef.current._isUserMovingMapWhenTrackingBearing = true;
        locationControlRef.current._isUserPitching = true;
        mapRef.current.getContainer().classList.remove("geolocate-track-user-bearing");
      }
    });

    // On pitchend
    mapRef.current.on("pitchend", () => {
      console.log("Event > map > pitchend");
      if (locationControlRef.current._isMapBeingControlledProgrammatically) {
        console.log(
          "Event > map > pitchend > Ignoring pitchend event because map is being controlled programmatically.",
        );
        return;
      }
      if (locationControlRef.current?.isTrackingBearing()) {
        locationControlRef.current._isUserPitching = false;
        locationControlRef.current._scheduleSnapBackToUser("pitchend");
      }
    });

    const canvas = mapRef.current.getCanvasContainer();

    // Click on map: add vertex in path mode (debounced to avoid double-tap conflicts)
    let clickTimer = null;
    mapRef.current.on("click", (e) => {
      if (clickTimer) {
        clearTimeout(clickTimer);
        clickTimer = null;
        return;
      }
      clickTimer = setTimeout(() => {
        clickTimer = null;
        // Drawing a region to download: the map is only for moving around
        // and for the rectangle's handles; nothing opens from a click.
        if (offlineDownloadModeRef.current) return;
        // The release that closed the context menu (by a drag or a held
        // press) is not a click on the map.
        if (Date.now() - menuClosedAtRef.current < 700) return;
        if (geocoderOpenRef.current) return;
        if (locationControlRef.current?.isTrackingBearing()) return;
        if (pathClickHandledRef.current) return;
        if (longPressHandledRef.current) {
          longPressHandledRef.current = false;
          return;
        }

        // Embedded: markers are click-through so panning still works over a
        // pin, which means their own click listener never fires. Hit-test the
        // click against the marker elements and report it to the parent page.
        if (isEmbeddedRef.current) {
          const marker = findMarkerAtPoint(e.point);
          if (marker) {
            const pos = marker.getLngLat();
            postEmbeddedEvent("marker-click", {
              marker: {
                name: marker._markerName || "",
                description: marker._description || "",
                lng: pos.lng,
                lat: pos.lat,
                isSight: !!marker._sightPath,
                index: markersRef.current.indexOf(marker),
              },
            });
            return;
          }
          // Same for paths: no detail panel in embed, report the hit instead.
          for (const p of pathsRef.current) {
            if (!p.isFinished || !p._hitLayerId) continue;
            if (!mapRef.current.getLayer(p._hitLayerId)) continue;
            const features = mapRef.current.queryRenderedFeatures(e.point, { layers: [p._hitLayerId] });
            if (features.length > 0) {
              postEmbeddedEvent("path-click", {
                path: {
                  name: p.name || "",
                  description: p.description || "",
                  isCircuit: !!p.isCircuit,
                  roadSnap: p.roadSnap || "free",
                  distance: p.routeDistance ?? null,
                  duration: p.routeDuration ?? null,
                  index: pathsRef.current.indexOf(p),
                  lng: e.lngLat.lng,
                  lat: e.lngLat.lat,
                },
              });
              return;
            }
          }
        }

        // Feature selection: click on finished path opens detail panel - also
        // while a trace or navigation is paused.
        if ((!isPathModeRef.current || pausedSession()) && !isEmbeddedRef.current) {
          let hitPath = null;
          for (const p of pathsRef.current) {
            if (!p.isFinished || !p._hitLayerId) continue;
            const features = mapRef.current.queryRenderedFeatures(e.point, { layers: [p._hitLayerId] });
            if (features.length > 0) { hitPath = p; break; }
          }
          if (hitPath) {
            if (selectModeRef.current) {
              toggleAddSelectionRef.current?.(hitPath);
              return;
            }
            if (showFeaturesListRef.current) {
              setSkipPanelAnim(true);
            }
            skipNextDetailsZoomRef.current = true;
            setSelectedFeature({ type: "path", path: hitPath });
            if (!showFeaturesListRef.current) setSheetLevel(preferredSheetLevel.current);
            return;
          }
          // Bare map, while picking: nothing happens. The list stays open with
          // its selection; leaving is the panel's Close.
          if (selectModeRef.current) return;
          // Empty-map click:
          //  1. Feature panel open (list or details view) → close it.
          //  2. Offline maps panel open → close it.
          //  3. Nothing open → open the list, keeping the sort the user chose.
          if (selectedFeatureRef.current || showFeaturesListRef.current) {
            setSelectedFeature(null);
            setOpenFeaturesList(false);
            return;
          }
          if (showOfflineMapsPanelRef.current) {
            // A click inside a drawn region selects it — the innermost one
            // where rectangles overlap. Anywhere else closes the panel.
            const hits = mapRef.current.getLayer("offline-regions-fill")
              ? mapRef.current.queryRenderedFeatures(e.point, { layers: ["offline-regions-fill"] })
              : [];
            if (hits.length) {
              const inner = hits.reduce((a, b) => (b.properties.area < a.properties.area ? b : a));
              selectOfflineRegionRef.current?.(inner.properties.id);
              return;
            }
            setShowOfflineMapsPanel(false);
            return;
          }
          setOpenFeaturesList(true);
          setSheetLevel(preferredSheetLevel.current);
        }

        // Path mode: add vertex or start new path. Not while a trace or
        // navigation is paused: the click has opened a panel above instead
        // (a paused route is still reshaped by dragging).
        if (isPathModeRef.current && !pausedSession()) {
          // A trace is not edited: no vertex is added and, the traced path being
          // finished, no new path is started in its place either.
          if (isTracingPathRef.current) return;
          let path = activePathRef.current;
          if (!path || path.isFinished) {
            // Start a new path at the click location
            const id = `path-${Date.now()}`;
            const newPath = {
              id,
              sourceId: `path-line-source-${id}`,
              layerId: `path-line-layer-${id}`,
              vertices: [],
              midpoints: [],
              isFinished: false,
            };
            if (isNavigationModeRef.current) newPath.isRoute = true;
            pathsRef.current.push(newPath);
            activePathRef.current = newPath;
            pathHelpersRef.current.ensurePathLayer(newPath);
            path = newPath;
          }
          const lngLat = [e.lngLat.lng, e.lngLat.lat];
          const h = pathHelpersRef.current;
          if (path.vertices.length > 0) pushPathSnapshot(path);
          const marker = h.createPathVertex(lngLat);
          const vertex = { lngLat, marker, path };
          if (forceModeRef.current) vertex.force = true;
          path.vertices.push(vertex);
          setPathVertexCount(path.vertices.length);
          if (!pathPointToastShownRef.current) {
            pathPointToastShownRef.current = true;
            showToast("Click a point to remove, or drag to move.", 3000);
          }
          h.attachVertexDragHandler(vertex);
          h.attachFinishHandler(vertex);
          h.updateVertexStyles(path);
          h.updatePathLine(path);
          h.rebuildMidpoints(path);
          h.updateVertexStyles(path);
          if (path.roadSnap) h.fetchRoadSnap(path);
        }
      }, 300);
    });

    // Track right-click drag to suppress context menu after camera rotation
    let rightMouseMoved = false;
    let rightMouseStartPos = null;
    canvas.addEventListener("mousedown", (e) => {
      if (e.button === 2) {
        rightMouseMoved = false;
        rightMouseStartPos = { x: e.clientX, y: e.clientY };
      }
    });
    window.addEventListener("mousemove", (e) => {
      if (rightMouseStartPos) {
        const dx = e.clientX - rightMouseStartPos.x;
        const dy = e.clientY - rightMouseStartPos.y;
        if (dx * dx + dy * dy > 25) rightMouseMoved = true;
      }
    });
    window.addEventListener("mouseup", (e) => {
      if (e.button === 2) rightMouseStartPos = null;
    });

    // Prevent browser default context menu on the map
    canvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
    });

    // Right click on map: open context menu
    mapRef.current.on("contextmenu", (e) => {
      if (isPathModeRef.current && !pausedSession()) return;
      if (isEmbeddedRef.current) return;
      if (offlineDownloadModeRef.current) return;
      if (featureMenuOpenedRef.current) return;
      if (geocoderOpenRef.current) return;
      if (rightMouseMoved) {
        rightMouseMoved = false;
        return;
      }

      const point = e.point;
      for (const p of pathsRef.current) {
        if (!p._hitLayerId) continue;
        const features = mapRef.current.queryRenderedFeatures(point, { layers: [p._hitLayerId] });
        if (features.length > 0) {
          const rect = mapRef.current.getContainer().getBoundingClientRect();
          setMapClickMenu({ lngLat: e.lngLat, x: rect.left + point.x, y: rect.top + point.y, path: p });
          return;
        }
      }

      const rect = mapRef.current.getContainer().getBoundingClientRect();
      setMapClickMenu({ lngLat: e.lngLat, x: rect.left + point.x, y: rect.top + point.y });
    });

    // Long press on mobile: open context menu
    let longPressTimer = null;
    let longPressStartPos = null;
    canvas.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length !== 1) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
          return;
        }
        const touch = e.touches[0];
        longPressStartPos = { x: touch.clientX, y: touch.clientY };
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          if (isPathModeRef.current && !pausedSession()) return;
          if (featureMenuOpenedRef.current) return;
          if (isEmbeddedRef.current) return;
          if (offlineDownloadModeRef.current) return;
          longPressHandledRef.current = true;
          // Suppress the map click that follows touchend
          if (clickTimer) {
            clearTimeout(clickTimer);
            clickTimer = null;
          }
          // Stop map from dragging after long press opens menu
          mapRef.current.dragPan.disable();
          setTimeout(() => {
            mapRef.current.dragPan.enable();
          }, 0);

          const rect = mapRef.current.getContainer().getBoundingClientRect();
          const point = new mapboxgl.Point(longPressStartPos.x - rect.left, longPressStartPos.y - rect.top);
          const lngLat = mapRef.current.unproject(point);

          // Check for path hits
          for (const p of pathsRef.current) {
            if (!p._hitLayerId) continue;
            const features = mapRef.current.queryRenderedFeatures(point, { layers: [p._hitLayerId] });
            if (features.length > 0) {
              setMapClickMenu({ lngLat, x: longPressStartPos.x, y: longPressStartPos.y, path: p });
              return;
            }
          }

          setMapClickMenu({ lngLat, x: longPressStartPos.x, y: longPressStartPos.y });
        }, 500);
      },
      { passive: true },
    );
    canvas.addEventListener(
      "touchmove",
      (e) => {
        if (longPressTimer && e.touches.length === 1) {
          const touch = e.touches[0];
          const dx = touch.clientX - longPressStartPos.x;
          const dy = touch.clientY - longPressStartPos.y;
          if (dx * dx + dy * dy > 100) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
          }
        }
      },
      { passive: true },
    );
    canvas.addEventListener(
      "touchend",
      () => {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      },
      { passive: true },
    );
    canvas.addEventListener(
      "touchcancel",
      () => {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      },
      { passive: true },
    );

    // Add the geolocate control to the map without adding it to the UI.
    // addControl is what creates _container, and _handleTrackLocation calls
    // _geolocate.trigger() — so embed+geolocation=true needs it added too.
    if (!isEmbeddedRef.current || embedGeolocationRef.current) {
      mapRef.current.addControl(geolocateRef.current);
      geolocateRef.current._container.style.display = "none";
    }

    // Add search control with custom styling
    const geocoder = new MapboxGeocoder({
      accessToken: mapboxgl.accessToken,
      mapboxgl: mapboxgl,
      marker: false,
      placeholder: "Search",
      collapsed: true,
    });
    mapRef.current.addControl(geocoder, "top-left");
    geocoderRef.current = geocoder;

    // Focus on user input when search icon is clicked
    const geocoderEl = document.querySelector(".mapboxgl-ctrl-geocoder");
    if (geocoderEl) {
      if (isEmbeddedRef.current) {
        // In embedded mode, replace geocoder with rontomap logo at top-left
        geocoderEl.style.display = "none";

        const url = new URL(window.location.href);
        url.searchParams.delete("embedded");
        url.searchParams.delete("style");
        url.searchParams.delete("interact");
        url.searchParams.delete("geolocation");

        const logoContainer = document.createElement("div");
        logoContainer.className = "mapboxgl-ctrl mapboxgl-ctrl-group rontomap-logo";

        const logoBtn = document.createElement("button");
        logoBtn.type = "button";
        logoBtn.className = "mapboxgl-ctrl-icon";
        logoBtn.title = "Open in RontoMap";
        logoBtn.setAttribute("aria-label", "Open in RontoMap");
        logoBtn.addEventListener("click", () => {
          window.open(url.toString(), "_blank", "noopener,noreferrer");
        });

        const logoSpan = document.createElement("span");
        logoSpan.className = "mapboxgl-ctrl-icon";
        logoSpan.style.cssText =
          "background-image: url('/icons/icon-512-nobg.png') !important; background-size: 29px 29px !important;";

        logoBtn.appendChild(logoSpan);
        addMapControlTooltip(logoBtn, "Open in RontoMap", "right");
        logoContainer.appendChild(logoBtn);

        const topLeft = mapRef.current.getContainer().querySelector(".mapboxgl-ctrl-top-left");
        if (topLeft) topLeft.appendChild(logoContainer);
      } else {
        geocoderEl.addEventListener("click", () => {
          const input = geocoderEl.querySelector("input");
          input?.focus();
        });

        // Make the clear/"X" button deterministically close (collapse) the
        // search on a single tap — including when the input is empty.
        //
        // Two library behaviors fight a simple collapse: its clear button runs
        // clear() (which re-focuses the input), and it auto-EXPANDS on the
        // input's "focus" and the container's "mouseenter" (both -> _unCollapse,
        // lib/index.js). On touch devices, tapping X collapses the box but the
        // synthesized mouse events and the soft-keyboard-dismiss refocus fire
        // right after and re-trigger _unCollapse → the box "closes and reopens".
        //
        // We defend on three fronts: (1) own the X gesture in the CAPTURE phase
        // and stop it so the library's click-clear never runs; (2) handle it on
        // touchend with preventDefault so the compatibility mouse events (and
        // thus the synthesized click/refocus) are never generated; (3) briefly
        // re-assert the collapsed state to swallow any focus/enter that still
        // slips through (e.g. keyboard-dismiss refocus).
        let suppressReopenUntil = 0;
        const collapseGeocoder = () => {
          const input = geocoderEl.querySelector("input");
          input?.blur();
          document.activeElement?.blur();
          geocoderEl.classList.add("mapboxgl-ctrl-geocoder--collapsed");
          geocoderOpenRef.current = false;
          suppressReopenUntil = Date.now() + 400;
        };
        const onClearGesture = (e) => {
          const btn = e.target.closest?.(".mapboxgl-ctrl-geocoder--button");
          if (!btn || !geocoderEl.contains(btn)) return; // not the X button
          const input = geocoderEl.querySelector("input");
          const hadText = !!input?.value;
          e.preventDefault();
          e.stopImmediatePropagation(); // preempt the library's clear()+re-focus
          // Reset the library's typeahead/selected state when there was a
          // query; nothing to reset when empty.
          if (hadText && geocoderRef.current) geocoderRef.current.clear();
          collapseGeocoder();
        };
        // touchend fires before the synthesized click; preventDefault there
        // stops the click/mousedown/refocus that would otherwise reopen it.
        geocoderEl.addEventListener("touchend", onClearGesture, {
          capture: true,
          passive: false,
        });
        geocoderEl.addEventListener("click", onClearGesture, true);

        // Re-assert collapse if the library tries to auto-expand within the
        // short window right after an explicit close (touch refocus /
        // synthesized mouseenter). Outside the window these are no-ops, so
        // normal open-on-tap is unaffected.
        const keepClosed = () => {
          if (Date.now() >= suppressReopenUntil) return;
          const input = geocoderEl.querySelector("input");
          input?.blur();
          geocoderEl.classList.add("mapboxgl-ctrl-geocoder--collapsed");
        };
        const geocoderInputEl = geocoderEl.querySelector("input");
        geocoderInputEl?.addEventListener("focus", keepClosed);
        geocoderEl.addEventListener("mouseenter", keepClosed);
        geocoderEl.addEventListener("pointerenter", keepClosed);

        // Replace Mapbox search SVG with Ionic icon
        const searchSvg = geocoderEl.querySelector(".mapboxgl-ctrl-geocoder--icon-search");
        if (searchSvg) {
          const ionSearch = createIonIcon(searchOutline, "20px");
          ionSearch.classList.add("mapboxgl-ctrl-geocoder--icon-search");
          searchSvg.parentNode.replaceChild(ionSearch, searchSvg);
        }
      }

      // Disable right-click on geocoder suggestions (block selection + context menu)
      const blockRightClick = (e) => {
        if (e.button === 2 && e.target.closest(".mapboxgl-ctrl-geocoder .suggestions")) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      };
      const blockContextMenu = (e) => {
        if (e.target.closest(".mapboxgl-ctrl-geocoder .suggestions")) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      };
      document.addEventListener("mousedown", blockRightClick, true);
      document.addEventListener("mouseup", blockRightClick, true);
      document.addEventListener("contextmenu", blockContextMenu, true);
    }

    // Capture geocoder expanded state on mousedown/touchstart (before the geocoder auto-collapses)
    const captureGeocoderState = () => {
      const el = document.querySelector(".mapboxgl-ctrl-geocoder");
      if (el && !el.classList.contains("mapboxgl-ctrl-geocoder--collapsed")) {
        const input = el.querySelector("input");
        geocoderOpenRef.current = !input?.value;
      } else {
        geocoderOpenRef.current = false;
      }
    };
    document.addEventListener("mousedown", captureGeocoderState, true);
    document.addEventListener("touchstart", captureGeocoderState, true);

    // When user clicks on search result stop tracking bearing and location, clear and collapse search input
    geocoder.on("result", () => {
      console.log("Event > geocoder result > Stop tracking and clear search input");
      if (locationControlRef.current) {
        if (locationControlRef.current.isTrackingBearing() || locationControlRef.current.isTrackingLocation()) {
          locationControlRef.current.stopTrackingLocationAndBearing();
        }
      }

      // Clear and hide geocoder and keyboard
      geocoder.clear();
      const geocoderEl = document.querySelector(".mapboxgl-ctrl-geocoder");
      if (geocoderEl) {
        const input = geocoderEl.querySelector("input");
        input?.blur();
        document.activeElement?.blur();
        geocoderEl.classList.add("mapboxgl-ctrl-geocoder--collapsed");
      }
    });

    // NOTE: intentionally no geocoder.on("clear") auto-collapse. The library
    // fires "clear" whenever the input becomes empty — including when the user
    // backspaces the text away by hand — so collapsing here would close the box
    // mid-edit. Closing is driven explicitly instead: by the X-button capture
    // handler above (clear + collapse), the on("result") handler, and Esc.

    // Initialize custom location control
    locationControlRef.current = new LocationControl(geolocateRef.current, mapRef.current);
    mapRef.current.addControl(locationControlRef.current, "top-right");
    // Move location buttons and map style switcher to bottom-right container
    const locationDiv = locationControlRef.current._locationDiv;
    const mapstyleDiv = locationControlRef.current._container.querySelector(".ctrl-mapstyle-container");
    const bottomRight = mapRef.current.getContainer().querySelector(".mapboxgl-ctrl-bottom-right");
    if (bottomRight) {
      if (locationDiv) bottomRight.appendChild(locationDiv);
      if (mapstyleDiv) {
        bottomRight.appendChild(mapstyleDiv);
        mapstyleDiv.addEventListener("click", locationControlRef.current._handleClick);
      }
    }
    if (isEmbeddedRef.current && !embedGeolocationRef.current) {
      if (locationDiv) locationDiv.style.display = "none";
    }

    // Add compass icon
    const nav = new mapboxgl.NavigationControl({
      showZoom: false,
      visualizePitch: true,
    });
    mapRef.current.addControl(nav, "top-right");

    // Zoom in/out at top-right, in both modes - the hamburger menu that used to
    // stand here in the full app is gone. The compass added just above sits
    // below these, since they are inserted as the container's first child.
    const topRight = mapRef.current.getContainer().querySelector(".mapboxgl-ctrl-top-right");
    if (topRight) {
      const zoomNav = new mapboxgl.NavigationControl({
        showZoom: true,
        showCompass: false,
      });
      mapRef.current.addControl(zoomNav, "top-right");
      topRight.insertBefore(zoomNav._container, topRight.firstChild);

      // Replace zoom icons with Ionic icons
      const zoomInBtn = zoomNav._container.querySelector(".mapboxgl-ctrl-zoom-in");
      const zoomOutBtn = zoomNav._container.querySelector(".mapboxgl-ctrl-zoom-out");
      if (zoomInBtn) {
        zoomInBtn.querySelector("span.mapboxgl-ctrl-icon")?.remove();
        zoomInBtn.appendChild(createIonIcon(addOutline));
        addMapControlTooltip(zoomInBtn, "Zoom In", "left");
      }
      if (zoomOutBtn) {
        zoomOutBtn.querySelector("span.mapboxgl-ctrl-icon")?.remove();
        zoomOutBtn.appendChild(createIonIcon(removeOutline));
        addMapControlTooltip(zoomOutBtn, "Zoom Out", "left");
      }
    }

    scaleControlRef.current = new mapboxgl.ScaleControl({ maxWidth: 100, unit: unitsRef.current });
    mapRef.current.addControl(scaleControlRef.current, "bottom-left");
    // The ruler doubles as the units switch (About says so).
    {
      const scaleEl = scaleControlRef.current._container;
      if (scaleEl) {
        scaleEl.classList.add("scale-units-toggle");
        scaleEl.setAttribute("role", "button");
        scaleEl.setAttribute("tabindex", "0");
        // The same tooltip as About's. Mapbox rewrites the ruler's innerHTML
        // on every move (and on setUnit), which drops the appended tooltip,
        // so it is put back after each rewrite.
        const scaleTip = addMapControlTooltip(scaleEl, "Change Units", "above").tooltip;
        new MutationObserver(() => {
          if (!scaleEl.contains(scaleTip)) scaleEl.appendChild(scaleTip);
        }).observe(scaleEl, { childList: true });
        scaleEl.addEventListener("click", () => toggleUnitsRef.current?.());
        scaleEl.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          toggleUnitsRef.current?.();
        });
      }
    }
    mapRef.current.addControl(new mapboxgl.AttributionControl({ compact: true }), "bottom-left");

    // On small screens, hide scale + logo when attribution is expanded
    const attribEl = mapRef.current.getContainer().querySelector(".mapboxgl-ctrl-attrib");
    if (attribEl) {
      const attribBtn = attribEl.querySelector(".mapboxgl-ctrl-attrib-button");
      const closeAttrib = () => {
        if (attribEl.classList.contains("mapboxgl-compact-show")) {
          attribBtn?.click();
        }
      };
      const onAnyPointerDown = (e) => {
        // Any click/tap outside the expanded attribution collapses it —
        // including the map canvas, nav controls, map-style, menu, etc.
        if (attribEl.contains(e.target)) return;
        closeAttrib();
        // If the dismiss tap lands on the bare map surface (not another
        // control), swallow the click that follows so it only collapses the
        // attribution — without opening the features list or being counted as
        // a double-tap (which would toggle fullscreen).
        const mapContainer = mapRef.current?.getContainer();
        const onMapSurface =
          mapContainer?.contains(e.target) && !e.target.closest(".mapboxgl-control-container");
        if (!onMapSurface) return;
        const swallowClick = (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          document.removeEventListener("click", swallowClick, true);
        };
        document.addEventListener("click", swallowClick, true);
        // Safety net: stop listening if no click follows (e.g. a drag).
        setTimeout(() => document.removeEventListener("click", swallowClick, true), 400);
      };
      const observer = new MutationObserver(() => {
        const open = attribEl.classList.contains("mapboxgl-compact-show");
        mapRef.current?.getContainer()?.classList.toggle("attrib-open", open);
        if (open) {
          document.addEventListener("pointerdown", onAnyPointerDown, true);
          mapRef.current?.on("movestart", closeAttrib);
        } else {
          document.removeEventListener("pointerdown", onAnyPointerDown, true);
          mapRef.current?.off("movestart", closeAttrib);
        }
      });
      observer.observe(attribEl, { attributes: true, attributeFilter: ["class"] });

      if (attribBtn) {
        const { consumeLongPress: attribLongPress } =
          addMapControlTooltip(attribBtn, "About", "above");
        attribBtn.addEventListener("click", (e) => {
          // isTrusted tells a real press from the .click() closeAttrib() uses
          // to collapse the credits - without this, every dismissal elsewhere
          // on the map would pop About open.
          if (!e.isTrusted) return;
          // A long press asked to read the label, not to act on it. Mapbox's own
          // listener still toggles the credits (it is on this button and was
          // registered first), but About stays shut.
          if (attribLongPress()) return;
          setShowAbout(true);
        });
      }
    }

    // The compass stays where addControl put it: the top-right container, which
    // the menu has already claimed as its firstChild - so the compass lands
    // directly below the menu icon, in both modes. Nothing to position by hand,
    // and no absolute offset like the old embedded branch had.
    nav._container.classList.add("ctrl-compass-container");

    // Facing north there is nothing to reset, so the compass goes away. The
    // whole container, not just the button: display:none on the only child does
    // not make the parent :empty, so .mapboxgl-ctrl-group:not(:empty) would keep
    // painting its background and shadow around a zero-sized box, and it would
    // hold a gap in the row besides.
    const compassBtn = nav._container.querySelector(".mapboxgl-ctrl-compass");
    if (compassBtn) {
      const { tooltip: compassTip, consumeLongPress } =
        addMapControlTooltip(compassBtn, "Reset to North", "left");
      // Mapbox titles this button "Reset bearing to north" in onAdd, which the
      // browser then shows as a second, native tooltip next to ours. Note WHERE
      // it puts it: _setButtonTitle sets aria-label on the button but `title` on
      // the button's firstElementChild - the icon span - so removing it from the
      // button itself does nothing at all. The label lives on in aria-label,
      // which we keep up to date below, so screen readers still get it.
      compassBtn.querySelectorAll("[title]").forEach((el) => el.removeAttribute("title"));
      compassBtn.removeAttribute("title");

      const isOffNorth = () => Math.abs(mapRef.current?.getBearing() ?? 0) >= 0.5;
      const isPitched = () => (mapRef.current?.getPitch() ?? 0) >= 0.5;

      const updateCompassVisibility = () => {
        const map = mapRef.current;
        if (!map) return;
        // The control is built with visualizePitch, so it resets the tilt as
        // well as the bearing - which makes it worth showing on a pitched
        // camera even when that camera faces due north.
        const show = isOffNorth() || isPitched();
        const next = show ? "" : "none";
        if (nav._container.style.display !== next) nav._container.style.display = next;
        // The label says which of the two stages the next click will do.
        const label = isOffNorth() ? "Reset to North" : "Reset Pitch";
        if (compassTip.textContent !== label) compassTip.textContent = label;
        if (compassBtn.getAttribute("aria-label") !== label) {
          compassBtn.setAttribute("aria-label", label);
        }
      };

      // Two clicks, two stages: straighten the map first, then flatten it.
      // Mapbox's own handler does both at once (resetNorthPitch, since the
      // control is built with visualizePitch), so it has to be headed off -
      // and in the CAPTURE phase on the container, because at the target itself
      // listeners run in the order they were added and Mapbox's was first.
      // Intercepting rather than replacing the button keeps Mapbox's needle
      // rotation working: it holds its own reference to the icon element.
      nav._container.addEventListener("click", (ev) => {
        const map = mapRef.current;
        if (!map || !ev.target?.closest?.(".mapboxgl-ctrl-compass")) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        // A long press asked what this button does; it did not ask for it to be
        // done. The tooltip is already up, so leave the camera alone.
        if (consumeLongPress()) return;
        // The tooltip is deliberately LEFT up. stopImmediatePropagation already
        // keeps its own hide-on-click listener from firing, and the pointer is
        // still over the button, so it relabels itself to the next stage -
        // "Reset Pitch" - in place, with no need to move away and back.
        // updateCompassVisibility does the relabelling as the camera moves.
        if (isOffNorth()) map.easeTo({ bearing: 0, duration: 400 });
        else if (isPitched()) map.easeTo({ pitch: 0, duration: 400 });
      }, true);
      // "move" as well: a pitch change fires no "rotate", and the middle-drag
      // rotate goes through setFreeCameraOptions, which fires neither of the
      // two specific events. Writing only on a change keeps this cheap enough
      // to hang off every frame of a camera animation.
      mapRef.current.on("move", updateCompassVisibility);
      mapRef.current.on("rotate", updateCompassVisibility);
      mapRef.current.on("pitch", updateCompassVisibility);
      updateCompassVisibility();
    }

    // Enable rotation gestures (right-click drag on desktop, two-finger rotate on mobile)

    // Middle mouse button drag: rotate camera in place (no orbit)
    let middleDrag = false;
    let middleLastX = 0;
    let middleLastY = 0;
    mapRef.current.getCanvas().addEventListener("mousedown", (ev) => {
      if (ev.button === 1) {
        if (offlineFlowActiveRef.current) {
          ev.preventDefault();
          return;
        }
        middleDrag = true;
        middleLastX = ev.clientX;
        middleLastY = ev.clientY;
        mapRef.current.getCanvas().style.cursor = "crosshair";
        ev.preventDefault();
      }
    });
    window.addEventListener("mousemove", (ev) => {
      if (!middleDrag) return;
      if (offlineFlowActiveRef.current) {
        middleDrag = false;
        mapRef.current.getCanvas().style.cursor = "";
        return;
      }
      mapRef.current.getCanvas().style.cursor = "crosshair";
      const dx = ev.clientX - middleLastX;
      const dy = ev.clientY - middleLastY;
      middleLastX = ev.clientX;
      middleLastY = ev.clientY;
      const newBearing = mapRef.current.getBearing() + dx * 0.5;
      const newPitch = Math.max(0, Math.min(85, mapRef.current.getPitch() - dy * 0.5));
      // Use free camera API to rotate in place without orbiting
      const camera = mapRef.current.getFreeCameraOptions();
      camera.setPitchBearing(newPitch, newBearing);
      mapRef.current.setFreeCameraOptions(camera);
    });
    window.addEventListener("mouseup", (ev) => {
      if (ev.button === 1) {
        middleDrag = false;
        mapRef.current.getCanvas().style.cursor = "";
      }
    });

    // Enable pinch-to-zoom and rotate gestures on touch devices
    mapRef.current.touchZoomRotate.enable();

    // Disable one-tap-then-drag-to-zoom gesture
    if (mapRef.current.touchZoomRotate._tapDragZoom) mapRef.current.touchZoomRotate._tapDragZoom.disable();

    // Embedded mode: focus-based interaction gating (skipped when interact=true)
    if (isEmbeddedRef.current) {
      const isTouchDevice = "ontouchstart" in window || navigator.maxTouchPoints > 0;
      const map = mapRef.current;
      const container = map.getContainer();

      const showEmbeddedToast = (msg) => showToast(msg, 2000);

      // Re-applies the handler state for the current embed mode and focus.
      // Kept in a ref so LocationControl.enableUserInteractions() can restore
      // this policy instead of blanket-enabling pan/scroll after a flyTo.
      const applyPolicy = () => {
        map.touchZoomRotate.enable();
        if (map.touchZoomRotate._tapDragZoom) map.touchZoomRotate._tapDragZoom.disable();
        map.touchPitch.enable();
        map.dragRotate.enable();
        map.keyboard.enable();
        map.boxZoom.enable();

        if (embedInteractRef.current) {
          // interact=true: everything live, nothing to activate first
          map.dragPan.enable();
          map.scrollZoom.enable();
          return;
        }
        if (isTouchDevice) {
          // Touch: drag gated by tap-to-activate
          map.scrollZoom.enable();
          if (embeddedFocusedRef.current) map.dragPan.enable();
          else map.dragPan.disable();
        } else {
          // Desktop: scroll zoom gated by focus
          map.dragPan.enable();
          if (embeddedFocusedRef.current) map.scrollZoom.enable();
          else map.scrollZoom.disable();
        }
      };
      applyEmbedInteractionPolicyRef.current = applyPolicy;
      applyPolicy();

      if (embedInteractRef.current) {
        // Nothing left to activate — no gating listeners, no toasts.
        embeddedFocusedRef.current = true;
      } else if (isTouchDevice) {
        // Activating touch: show toast, mark focused, but do NOT enable drag yet
        // so the current gesture can't pan. Drag becomes enabled on touchend.
        container.addEventListener(
          "touchstart",
          () => {
            if (!embeddedFocusedRef.current) {
              embeddedFocusedRef.current = true;
              showEmbeddedToast("Tap first then drag.");
            }
          },
          { passive: true },
        );
        container.addEventListener(
          "touchend",
          () => {
            if (embeddedFocusedRef.current) map.dragPan.enable();
          },
          { passive: true },
        );

        // Browser focus fallback (e.g. user focuses iframe via chrome)
        window.addEventListener("focus", () => {
          embeddedFocusedRef.current = true;
          applyPolicy();
        });
        window.addEventListener("blur", () => {
          embeddedFocusedRef.current = false;
          applyPolicy();
        });
      } else {
        // Track focus to enable/disable scroll zoom
        const enableScroll = () => {
          embeddedFocusedRef.current = true;
          applyPolicy();
        };
        window.addEventListener("focus", enableScroll);
        container.addEventListener("click", enableScroll);
        window.addEventListener("blur", () => {
          embeddedFocusedRef.current = false;
          applyPolicy();
        });

        // Show toast when user tries to scroll zoom while unfocused
        container.addEventListener(
          "wheel",
          () => {
            if (!embeddedFocusedRef.current) {
              showEmbeddedToast("Click first then scroll.");
            }
          },
          { passive: true },
        );
      }

      // interact=true: hover affordance on features. Markers are click-through
      // in embed (pointer-events:none) so DOM hover can't work — hit-test the
      // canvas instead. This one handler owns the cursor for markers and paths.
      if (embedInteractRef.current) {
        let hoverCursor = "";
        const setHoverCursor = (value) => {
          if (value === hoverCursor) return;
          hoverCursor = value;
          map.getCanvas().style.cursor = value;
        };
        map.on("mousemove", (e) => {
          if (map.isMoving()) return; // .map-dragging CSS owns the cursor mid-drag
          let hit = !!findMarkerAtPoint(e.point);
          if (!hit) {
            const hitLayerIds = pathsRef.current
              .filter((p) => p.isFinished && p._hitLayerId && map.getLayer(p._hitLayerId))
              .map((p) => p._hitLayerId);
            hit =
              hitLayerIds.length > 0 && map.queryRenderedFeatures(e.point, { layers: hitLayerIds }).length > 0;
          }
          setHoverCursor(hit ? "alias" : "");
        });
        map.on("mouseout", () => setHoverCursor(""));
      }
    }

    // Import whatever the boot URL carries. The body lives in importFromLink
    // (component scope) so a deep link arriving while the app is already running
    // can re-run it without a page reload — see the rontomap-link-open effect.
    // Note hydration below stays OUT of that function on purpose: re-running it
    // would duplicate every bookmarked feature.
    importFromLinkRef.current?.({
      search: window.location.search,
      hash: window.location.hash,
      mode: "boot",
    });

    // Rehydrate user-saved features from localStorage (after URL imports so
    // shared-link payloads win any id collision). Wait for style load so
    // path layers/sources can be added.
    const runHydrate = () => {
      hydrateSavedFeaturesRef.current?.();
      restoreOpenCollectionRef.current?.();
      hydrationDoneRef.current = true;
      // Writes the hydrated features and anything the boot link imported ahead
      // of this point, whose own persist was held back.
      persistSavedFeaturesRef.current?.();
    };
    if (mapRef.current.isStyleLoaded()) {
      runHydrate();
    } else {
      mapRef.current.once("load", runHydrate);
    }

    // Persist camera on app exit AND on every moveend (debounced). Exit events
    // are unreliable across browsers on refresh, so moveend is the safety net:
    // whatever the user last panned/zoomed to is in localStorage within 500ms.
    let cameraSaveTimer = null;
    const scheduleCameraSave = () => {
      if (cameraSaveTimer) return;
      cameraSaveTimer = setTimeout(() => {
        cameraSaveTimer = null;
        saveCamera();
      }, 500);
    };
    mapRef.current.on("moveend", scheduleCameraSave);
    const onPageHide = () => saveCamera();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveCamera();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (cameraSaveTimer) clearTimeout(cameraSaveTimer);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Handle file open from Android intent (e.g. opening a .gpx from Files app)
  useEffect(() => {
    const handleFileOpen = async () => {
      const fileData = window.__importFileData;
      if (!fileData) return;
      delete window.__importFileData;

      // A cold-start file open is delivered as soon as the page finishes loading,
      // which can be well before the map style is ready — materializeFeatures →
      // ensurePathLayer → addSource/addLayer would throw "Style is not done
      // loading". "style.load" rather than "load" because the app calls setStyle
      // during startup, and "load" only ever fires once.
      const readyMap = mapRef.current;
      if (readyMap && !readyMap.isStyleLoaded()) {
        await new Promise((resolve) => {
          // Time-boxed: if the style never loads (offline with nothing cached),
          // fall through and let the import fail loudly in the catch below rather
          // than hanging with no feedback.
          const timer = setTimeout(resolve, 10000);
          readyMap.once("style.load", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      try {
        const { name, base64 } = fileData;
        // atob() yields a *binary* string — one char per byte. Using it as text
        // mangles every non-ASCII character: UTF-8 "š" (C5 A1) reads back as
        // "Å¡". Rebuild the bytes and decode them as UTF-8, which also strips a
        // BOM (common in GPX/KML written by Windows tools, and fatal to
        // JSON.parse for .rontojson/.geojson).
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const isBinary = name.toLowerCase().endsWith(".fit");
        const content = isBinary ? bytes.buffer : new TextDecoder("utf-8").decode(bytes);

        const { data } = await importFromContent(name, content);
        const createMarker = createMarkerRef.current;
        const beforeM = new Set(markersRef.current);
        const beforeP = new Set(pathsRef.current);
        const result = materializeFeatures(data, { ...materializeDepsRef.current?.(), createMarker });

        // Apply imported camera if present; otherwise fit bounds to all features.
        const map = mapRef.current;
        if (data.camera) {
          applyImportedCamera(data.camera);
          map?.once("moveend", syncLabelsNow);
        } else if (map) {
          const bounds = new mapboxgl.LngLatBounds();
          markersRef.current.forEach(m => bounds.extend(m.getLngLat()));
          pathsRef.current.forEach(p => {
            p.vertices.forEach(v => bounds.extend(v.lngLat));
            if (p.snappedSegments) p.snappedSegments.forEach(s => s.coords.forEach(c => bounds.extend(c)));
          });
          if (!bounds.isEmpty()) {
            map.fitBounds(bounds, { padding: 60, duration: 1000 });
            map.once("moveend", syncLabelsNow);
          }
        }

        const parts = [];
        if (result.markerCount > 0) parts.push(`${result.markerCount} marker${result.markerCount > 1 ? "s" : ""}`);
        if (result.pathCount > 0) parts.push(`${result.pathCount} path${result.pathCount > 1 ? "s" : ""}`);
        let msg = `Imported ${parts.join(", ")}.`;
        if (result.skipped > 0) msg += ` ${result.skipped} feature${result.skipped > 1 ? "s" : ""} skipped.`;
        // An opened file is looked at before it is kept: it replaces whatever
        // link or file was open, and the user's own features stay out of view
        // until it is imported from the list.
        const diff = captureImportDiff(beforeM, beforeP);
        fileIntoOpenedSource({
          ...diff,
          collections: result.collections || [],
          source: openSourceCollection({ kind: "file", label: name }),
          text: msg,
        });
      } catch (e) {
        showToast(e.message, 3000);
      }
    };

    window.addEventListener("rontomap-file-open", handleFileOpen);
    // Also check if data was set before the listener was registered
    if (window.__importFileData) handleFileOpen();

    return () => window.removeEventListener("rontomap-file-open", handleFileOpen);
  }, []);

  // Share link delivered into an already-running app (Android onNewIntent →
  // MainActivity.injectLinkOpen). The page is NOT reloaded, so a path being
  // drawn, unsaved markers, the undo stacks and an active recording all survive
  // — which is the whole point of this path.
  useEffect(() => {
    const handleLinkOpen = () => {
      const payload = window.__rontoLinkOpen;
      if (!payload) return;
      delete window.__rontoLinkOpen;
      // Ack synchronously rather than waiting for the native poll to notice the
      // global disappear — that closes a ~100ms window in which a page reload
      // could make the native side re-deliver a link we already handled.
      try {
        if (payload.token) sessionStorage.setItem("__rontoLinkOpen", payload.token);
      } catch {
        // sessionStorage can be unavailable in some embedded contexts.
      }
      // Importing mid-action would fight the user: the lock sweep would freeze
      // the path being drawn, and a camera fly would yank them off a recording
      // or an active navigation. Refuse and say so instead.
      if (isPathModeRef.current || isRecordingTrackRef.current || isNavigationModeRef.current) {
        showToast("Finish what you're doing first, then open the link again.", 3000);
        return;
      }
      importFromLinkRef.current?.({
        search: payload.search || "",
        hash: payload.hash || "",
        mode: "runtime",
      });
    };

    window.addEventListener("rontomap-link-open", handleLinkOpen);
    // Also take a payload armed before the listener existed.
    if (window.__rontoLinkOpen) handleLinkOpen();

    return () => window.removeEventListener("rontomap-link-open", handleLinkOpen);
  }, [showToast]);

  // Apply the feature-list filter to the map itself: hidden types disappear
  // from the map, not just the list. Sights also hide when their parent path
  // is filtered out. Per-feature `_hidden` always hides, independently of the
  // type filters — the `hidden` filter governs the list only, so a hidden
  // feature stays off the map whether or not the list is showing its row.
  // The filter is read from a ref so this can also run outside React's data
  // flow — notably after a style change, which wipes every custom path layer
  // and re-adds it with the default (visible) layout.
  const featListFilterRef = useRef(featListFilter);
  const applyFeatureVisibility = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const filter = featListFilterRef.current;
    // Hiding a folder hides everything beneath it on the map, at any depth, so
    // what the cascade needs is the closure over parents rather than one flag.
    // Resolved once per call into a flat set of effectively-hidden folder ids:
    // the walk memoises, so a chain is climbed once however many folders hang
    // off it, and `seen` keeps a corrupted parent ring from spinning. Kept
    // self-contained rather than reaching for the tree helpers — this is a
    // useCallback declared long before them, and it runs on every filter
    // change and every style reload.
    //
    // Only _hidden feeds this — a collection pending deletion propagates
    // _pendingDelete to its members at queue time instead, so a "keep features"
    // delete doesn't blink its contents off the map during the undo window.
    // An object, not a Map: this component is itself named Map, which shadows
    // the global for the whole module — `new Map()` would construct the
    // component and throw on its first hook. Ids are uuids, so a null-prototype
    // object is an index either way.
    const byId = Object.create(null);
    for (const c of collectionsRef.current) byId[c._id] = c;
    const hiddenCollectionIds = new Set();
    const settled = new Set();
    const resolveHidden = (c, seen) => {
      if (settled.has(c._id)) return hiddenCollectionIds.has(c._id);
      if (seen.has(c._id)) return false;
      seen.add(c._id);
      const parent = c._parentId ? byId[c._parentId] : null;
      const hidden = !!c._hidden || (!!parent && resolveHidden(parent, seen));
      settled.add(c._id);
      if (hidden) hiddenCollectionIds.add(c._id);
      return hidden;
    };
    for (const c of collectionsRef.current) resolveHidden(c, new Set());
    const inHiddenCollection = (f) =>
      !!f?._collectionId && hiddenCollectionIds.has(f._collectionId);

    // The map shows what the list shows: the features filed directly in the
    // folder the list is drilled into, root meaning "in no folder at all". The
    // same strict equality the list's own inScope uses, so the two can never
    // disagree — and it follows the active folder, which outlives the list
    // panel, rather than whether the panel happens to be open.
    const scopeId = openCollectionIdRef.current ?? null;
    const outOfScope = (f) => (f?._collectionId ?? null) !== scopeId;
    // Three things are drawn whatever the scope says. The feature whose panel is
    // open: the drill effect only ever drills in, so opening a root feature from
    // the map while a folder is open would otherwise hide the very thing being
    // looked at. And a path still being drawn or recorded, or the one carrying a
    // live route — none of those are in the list either, and blanking what the
    // user is in the middle of would be far worse than showing one thing too
    // many.
    //
    // "Live route" has to mean THIS path is the active one, not p.isRoute:
    // isRoute is persisted and restored (see rontoJson's collectPath /
    // materializePathFromShape), so testing it exempted every route ever saved,
    // for the rest of its life. After a reload a route filed in a folder was
    // drawn at root while the feature list correctly left it out - the two
    // disagreeing, which is the one thing the scope rule is meant to prevent.
    //
    // activePathRef is the right handle and covers what !isFinished cannot: a
    // trace in progress is deliberately left finished (see handleStartTracing)
    // yet must stay on the map while it is being walked.
    const shown = selectedFeatureRef.current;
    const shownFeature = shown?.type === "path" ? shown.path : shown?.marker || null;
    const activePath = activePathRef.current;
    const exemptPath = (p) =>
      !p.isFinished || p === activePath || p === shownFeature || p === shownFeature?._sightPath;
    const exemptMarker = (m) =>
      m === shownFeature || (!!m._sightPath && exemptPath(m._sightPath));
    // While the offline maps panel is open the regions are all there is to
    // see: every feature is off the map, save a path being drawn or recorded,
    // or the live route - blanking what the user is in the middle of would be
    // worse than one thing too many.
    const offlineOpen = !!showOfflineMapsPanelRef.current || !!isOfflineDownloadModeRef.current;
    const liveOnly = (p) => !p.isFinished || p === activePath;
    for (const m of markersRef.current) {
      const isSight = !!m._sightPath;
      // A sight has no mode of its own, so it follows its path's - the list
      // collects sights inside the path loop, which does the same.
      const typeAllowed = isSight
        ? (filter.sights && filter.paths && pathModeAllowed(filter, m._sightPath))
        : filter.markers;
      // A sight has no collection of its own — it follows its parent path.
      const owner = isSight ? m._sightPath : m;
      const hidden = !typeAllowed
        || !!m._hidden
        || !!m._pendingDelete
        || inHiddenCollection(owner)
        || (outOfScope(owner) && !exemptMarker(m))
        || (isSight && (!!m._sightPath._hidden || !!m._sightPath._pendingDelete))
        || (offlineOpen && !(isSight && liveOnly(m._sightPath)));
      const el = m.getElement();
      if (el) el.style.display = hidden ? "none" : "";
    }
    for (const p of pathsRef.current) {
      const hidden = !filter.paths || !pathModeAllowed(filter, p) || !!p._hidden || !!p._pendingDelete
        || inHiddenCollection(p)
        || (outOfScope(p) && !exemptPath(p))
        || (offlineOpen && !liveOnly(p));
      const vis = hidden ? "none" : "visible";
      if (map.getLayer(p.layerId)) map.setLayoutProperty(p.layerId, "visibility", vis);
      if (map.getLayer(`${p.layerId}-hit`)) map.setLayoutProperty(`${p.layerId}-hit`, "visibility", vis);
      if (map.getLayer(`${p.layerId}-arrows`)) map.setLayoutProperty(`${p.layerId}-arrows`, "visibility", vis);
      if (p.vertices) {
        // The end vertex of a running recording rides the live position, where it
        // would sit on top of the location icon — it stays hidden until the
        // recording pauses, so unhiding the path must not reveal it.
        const liveEnd =
          p === trackPathRef.current && isRecordingTrackRef.current && !isRecordingPausedRef.current
            ? p.vertices[p.vertices.length - 1]
            : null;
        for (const v of p.vertices) {
          if (v === liveEnd) continue;
          const el = v.marker?.getElement();
          if (el) el.style.display = hidden ? "none" : "";
        }
      }
      if (p.midpoints) {
        for (const mp of p.midpoints) {
          const el = mp.marker?.getElement();
          if (el) el.style.display = hidden ? "none" : "";
        }
      }
    }
  }, []);
  applyFeatureVisibilityRef.current = applyFeatureVisibility;

  // When changing map style preserve the current camera state
  useEffect(() => {
    console.log("useEffect > Change map style:", mapStyle);
    if (!mapRef.current || !mapStyle) return;
    const map = mapRef.current;
    const center = map.getCenter();
    const zoom = map.getZoom();
    const bearing = map.getBearing();
    const pitch = map.getPitch();
    map.setStyle(mapStyle, { diff: false });

    // setStyle({diff:false}) drops every custom layer, so the paths below are
    // what puts them back - and hanging that off a one-shot "style.load" loses
    // them for good whenever the event has already fired by the time we listen.
    // Startup sets the style twice (once empty, once for real), which is enough
    // to hit that: the route would simply never reappear, while the markers,
    // being plain DOM, stayed put and made it look like only paths were broken.
    // "styledata" keeps firing while a style settles and the poll covers the
    // rest; the timeout is the same last resort it always was.
    const onStyleReady = () => {
      map.jumpTo({
        center,
        zoom,
        bearing,
        pitch,
      });
      try {
        setContourUnits(map, unitsRef.current);
      } catch (err) {
        console.warn("Contour labels failed:", err);
      }
      pathsRef.current.forEach((path) => {
        pathHelpersRef.current.ensurePathLayer(path);
        pathHelpersRef.current.updatePathLine(path);
        pathHelpersRef.current.updateVertexStyles(path);
        if (!path.isFinished) pathHelpersRef.current.rebuildMidpoints(path);
      });
      if (featuresLockedRef.current) {
        const container = mapRef.current?.getContainer();
        if (container) container.classList.add("features-locked");
      }
      // Re-enable dragging on the active path being edited
      const active = activePathRef.current;
      if (active && !active.isFinished) {
        active.vertices.forEach((v) => v.marker.setDraggable(true));
        active.midpoints.forEach((mp) => mp.marker.setDraggable(true));
        if (active.sights) active.sights.forEach((m) => m.setDraggable(true));
      }
      // Restore passed path overlay during navigation
      if (active && isNavigationTrackingRef.current && passedPathCoordsRef.current.length >= 2) {
        pathHelpersRef.current.ensurePassedPathLayer(active);
        pathHelpersRef.current.updatePassedPathLine(passedPathCoordsRef.current, active.roadSnap);
      }
      // Restore offline-region rectangle + handles if in download mode
      if (offlineDownloadModeRef.current && rectMethodsRef.current) {
        const bounds = offlineRectBoundsRef.current;
        if (bounds) {
          rectMethodsRef.current.addOverlay();
          rectMethodsRef.current.removeHandles();
          rectMethodsRef.current.addHandles(bounds);
        }
      }
      // The new style dropped every custom layer and the re-added ones default
      // to visible, so re-apply the filter / per-feature hidden state.
      applyFeatureVisibility();
    };

    // The layers can only go back once the new style is actually loaded, and
    // "loaded" here has two traps. Right after setStyle() the OLD style can
    // still report isStyleLoaded(), so a styledata event - which only arrives
    // once the new style has started loading - is required first. And
    // "style.load" fires for the root style before its Standard import has
    // finished, when isStyleLoaded() is still false: re-adding then throws
    // "Style is not done loading" out of addSource, and giving up at that
    // point (as this once did) lost the route for good after every style
    // change while the markers, being plain DOM, stayed put. So nothing
    // here settles until isStyleLoaded() is true; a style that never loads
    // (offline, not swept) just keeps its layers pending, and is logged.
    let styleSettled = false;
    let sawStyleData = false;
    const tryFinish = () => {
      if (styleSettled || !sawStyleData || !map.isStyleLoaded()) return;
      styleSettled = true;
      stopWaiting();
      try {
        onStyleReady();
      } catch (err) {
        console.warn("Change map style > re-adding layers failed:", err);
      }
    };
    const onStyleData = () => {
      sawStyleData = true;
      tryFinish();
    };
    const onStyleLoad = () => {
      sawStyleData = true;
      tryFinish();
    };
    map.on("styledata", onStyleData);
    map.once("style.load", onStyleLoad);
    const stylePoll = setInterval(tryFinish, 100);
    const styleTimer = setTimeout(() => {
      if (!styleSettled) console.warn("Change map style > style still not loaded after 10s, layers pending:", mapStyle);
    }, 10000);
    const stopWaiting = () => {
      clearInterval(stylePoll);
      clearTimeout(styleTimer);
      map.off("styledata", onStyleData);
      map.off("style.load", onStyleLoad);
    };
    // A second change before this one settled must not re-add layers twice.
    return stopWaiting;
  }, [mapStyle, applyFeatureVisibility]);

  // Keep refs in sync with state
  useEffect(() => {
    const previous = idMapStyleRef.current;
    idMapStyleRef.current = idMapStyle;
    // An embedding page that drives the style from its own light/dark theme
    // has to know what the map is showing, so it can leave a deliberate
    // choice such as satellite alone. Held until ready has gone out, since
    // that carries the opening style itself and would otherwise say it twice.
    if (isEmbeddedRef.current && embedReadySentRef.current && previous !== idMapStyle) {
      postEmbeddedEvent("style-change", { styleId: idMapStyle });
    }
  }, [idMapStyle]);
  useEffect(() => {
    isPathModeRef.current = isPathMode;
  }, [isPathMode]);
  // Mirror these pieces of state so the long-lived map click handler (set up
  // once in the setup effect) can branch on the current value.
  const selectedFeatureRef = useRef(null);
  useEffect(() => { selectedFeatureRef.current = selectedFeature; }, [selectedFeature]);
  const showFeaturesListRef = useRef(false);
  useEffect(() => { showFeaturesListRef.current = showFeaturesList; }, [showFeaturesList]);
  const showOfflineMapsPanelRef = useRef(false);
  useEffect(() => { showOfflineMapsPanelRef.current = showOfflineMapsPanel; }, [showOfflineMapsPanel]);
  // Drawing a region's rectangle closes the offline panel, but it is still
  // offline maps: the features stay off the map for it too.
  const isOfflineDownloadModeRef = useRef(false);
  useEffect(() => { isOfflineDownloadModeRef.current = isOfflineDownloadMode; }, [isOfflineDownloadMode]);
  useEffect(() => {
    forceModeRef.current = forceMode;
  }, [forceMode]);
  useEffect(() => {
    cancelPathAlertRef.current = cancelPathAlert;
  }, [cancelPathAlert]);
  useEffect(() => {
    isRecordingTrackRef.current = isRecordingTrack;
  }, [isRecordingTrack]);
  useEffect(() => {
    isRecordingPausedRef.current = isRecordingPaused;
  }, [isRecordingPaused]);
  useEffect(() => {
    cancelNavigationAlertRef.current = cancelNavigationAlert;
  }, [cancelNavigationAlert]);
  useEffect(() => {
    circuitAlertRef.current = circuitAlert;
  }, [circuitAlert]);

  // Keyboard shortcuts: Ctrl+Z undo, Ctrl+Shift+Z/Ctrl+Y redo, ESC cancel/close geocoder, Enter dismiss alert
  useEffect(() => {
    const handler = (e) => {
      if (e.key === "Enter" && circuitAlertRef.current) {
        e.preventDefault();
        setCircuitAlert(false);
        confirmCircuit();
        return;
      }
      if (e.key === "Escape" && circuitAlertRef.current) {
        e.preventDefault();
        setCircuitAlert(false);
        pendingCircuitPathRef.current = null;
        return;
      }
      if (e.key === "Enter" && cancelNavigationAlertRef.current) {
        e.preventDefault();
        setCancelNavigationAlert(false);
        confirmCancelNavigation();
        return;
      }
      if (e.key === "Enter" && cancelPathAlertRef.current) {
        e.preventDefault();
        setCancelPathAlert(false);
        confirmCancelPath();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "z" && !e.shiftKey && isPathModeRef.current) {
        e.preventDefault();
        undoPath();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === "Z" || e.key === "y") && isPathModeRef.current) {
        e.preventDefault();
        redoPath();
        return;
      }
      if (e.key !== "Escape") return;
      const el = document.querySelector(".mapboxgl-ctrl-geocoder");
      if (el && !el.classList.contains("mapboxgl-ctrl-geocoder--collapsed")) {
        e.stopPropagation();
        e.preventDefault();
        if (geocoderRef.current) geocoderRef.current.clear();
        const input = el.querySelector("input");
        if (input) input.blur();
        el.classList.add("mapboxgl-ctrl-geocoder--collapsed");
        geocoderOpenRef.current = false;
        return;
      }
      if (isPathModeRef.current) {
        e.stopPropagation();
        e.preventDefault();
        if (cancelNavigationAlertRef.current) {
          setCancelNavigationAlert(false);
        } else if (cancelPathAlertRef.current) {
          setCancelPathAlert(false);
        } else if (isNavigationModeRef.current) {
          setCancelNavigationAlert(true);
        } else {
          setCancelPathAlert(true);
        }
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);

  // WASD keys for map navigation (mirrors arrow key behavior)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const handler = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const tag = e.target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || e.target.isContentEditable) return;
      if (!map.keyboard.isActive() && !map.keyboard.isEnabled()) return;

      const key = e.key.toLowerCase();
      let xDir = 0,
        yDir = 0,
        bearingDir = 0,
        pitchDir = 0;
      switch (key) {
        case "a":
          e.shiftKey ? (bearingDir = -1) : (xDir = -1);
          break;
        case "d":
          e.shiftKey ? (bearingDir = 1) : (xDir = 1);
          break;
        case "w":
          e.shiftKey ? (pitchDir = 1) : (yDir = -1);
          break;
        case "s":
          e.shiftKey ? (pitchDir = -1) : (yDir = 1);
          break;
        default:
          return;
      }
      e.preventDefault();
      map.easeTo(
        {
          duration: 300,
          easeId: "keyboardHandler",
          easing: (t) => t * (2 - t),
          zoom: map.getZoom(),
          bearing: map.getBearing() + bearingDir * 15,
          pitch: map.getPitch() + pitchDir * 10,
          offset: [-xDir * 100, -yDir * 100],
          center: map.getCenter(),
        },
        { originalEvent: e },
      );
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Warn before leaving page during path editing
  useEffect(() => {
    if (!isPathMode) return;
    const handler = (e) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [isPathMode]);

  // Native Android back button: undo path action via @capacitor/app
  useEffect(() => {
    if (!isPathMode) return;
    if (!Capacitor.isNativePlatform()) return;
    const listener = CapApp.addListener("backButton", () => {
      if (!isPathModeRef.current) return;
      if (pathUndoStackRef.current.length > 0) {
        undoPath();
      } else if (isNavigationModeRef.current) {
        setCancelNavigationAlert(true);
      } else {
        setCancelPathAlert(true);
      }
    });
    return () => { listener.then((l) => l.remove()); };
  }, [isPathMode]);

  // PWA back button: undo path action via popstate history guards (standalone mode only)
  useEffect(() => {
    if (!isPathMode) return;
    if (Capacitor.isNativePlatform()) return;
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    if (!isStandalone) return;
    let active = true;
    let depth = 0;
    for (let i = 0; i < 30; i++) {
      window.history.pushState({ pathEditing: true }, "");
      depth++;
    }
    const handler = () => {
      if (!active || !isPathModeRef.current) return;
      depth--;
      if (pathUndoStackRef.current.length > 0) {
        undoPath();
      } else if (isNavigationModeRef.current) {
        setCancelNavigationAlert(true);
      } else {
        setCancelPathAlert(true);
      }
    };
    window.addEventListener("popstate", handler);
    return () => {
      active = false;
      window.removeEventListener("popstate", handler);
      if (depth > 0) window.history.go(-depth);
    };
  }, [isPathMode]);

  // Show the context dot at the click location while the map context menu is
  // open. Features don't glow on right-click/long-tap — the dot is the only
  // visual indicator, same as clicking an empty spot.
  useEffect(() => {
    if (!mapClickMenu || !mapRef.current) return;
    const el = document.createElement("div");
    el.className = "context-dot";
    const dot = new mapboxgl.Marker({ element: el, anchor: "center" })
      .setLngLat(mapClickMenu.lngLat)
      .addTo(mapRef.current);
    contextDotRef.current = dot;
    return () => {
      longPressHandledRef.current = false;
      if (contextDotRef.current) {
        contextDotRef.current.remove();
        contextDotRef.current = null;
      }
    };
  }, [mapClickMenu]);

  // Glow feature when feature panel is open; also enable feature drag while panel is open
  // (so loaded/imported markers and paths can be edited).
  useEffect(() => {
    if (!selectedFeature || !mapRef.current) return;
    const map = mapRef.current;
    const glowEls = [];
    if (selectedFeature.type === "marker") {
      const m = selectedFeature.marker;
      const el = m.getElement();
      el.classList.add("feature-glow");
      glowEls.push(el);
      const wasDraggable = m.isDraggable();
      if (!wasDraggable) m.setDraggable(true);
      return () => {
        glowEls.forEach((el) => el.classList.remove("feature-glow"));
        if (!wasDraggable) m.setDraggable(false);
      };
    }
    if (selectedFeature.type === "path") {
      const path = selectedFeature.path;
      const layerId = path.layerId;
      // An open path glows whole — its line, its vertices and its sights, all
      // orange. Singling out a sight row takes that glow off the path and
      // gives it to the sight instead: blue for the selected one, grey for
      // the one under the pointer, and both at once when they differ — the
      // same three colours the rows themselves carry. Pointing at the path's
      // own row narrows to the path alone, without its sights.
      // Dragging is untouched by this: only the glow moves.
      const hoveredOne = path.sights?.includes(hoveredSight) ? hoveredSight : null;
      const selectedOne = path.sights?.includes(sightActionsOpen) ? sightActionsOpen : null;
      const solo = hoveredOne || selectedOne;
      const pathOnly = !solo && detailsActionsOpen;
      // With the Elevation row open the path keeps its plain orange look, and
      // the stretch picked on the chart is drawn blue over it (a layer of its
      // own).
      if (!solo && !chartsOpen && map.getLayer(layerId)) {
        map.setPaintProperty(layerId, "line-width", 6);
        map.setPaintProperty(layerId, "line-opacity", 0.8);
      }
      if (!solo && !chartsOpen) {
        path.vertices.forEach((v) => {
          const el = v.marker.getElement();
          el.classList.add("feature-glow");
          glowEls.push(el);
        });
      }
      if (path.sights) {
        path.sights.forEach((m) => {
          const el = m.getElement();
          const singled = m === selectedOne || m === hoveredOne;
          if (solo ? singled : !pathOnly) {
            // A revealed or hovered sight is only being looked at: grey.
            // Without anything singled out the sight is just part of the open
            // path, which glows orange whole.
            el.classList.add(!solo ? "feature-glow" : "feature-glow-grey");
            glowEls.push(el);
          }
          // Not draggable from here: a sight moves only from its own
          // panel, once opened.
        });
      }
      return () => {
        if (map.getLayer(layerId)) {
          map.setPaintProperty(layerId, "line-width", ["coalesce", ["get", "width"], 3]);
          map.setPaintProperty(layerId, "line-opacity", 1);
        }
        glowEls.forEach((el) => el.classList.remove(
          "feature-glow", "feature-glow-blue", "feature-glow-grey"));
      };
    }
  }, [selectedFeature, sightActionsOpen, hoveredSight, detailsActionsOpen, chartsOpen]);

  // Opening a feature that lives in a collection drills the list into that
  // collection, so the list behind the details panel shows the feature where it
  // actually lives — the same view you would get by opening the collection
  // yourself. Only ever drills in: a feature at the root leaves an open
  // collection alone, since that collection is also where new features are filed.
  useEffect(() => {
    if (!selectedFeature) return;
    const target = selectedFeature.type === "path" ? selectedFeature.path : selectedFeature.marker;
    // A sight has no collection of its own — it is filed with its path.
    const owner = target?._sightPath || target;
    const collectionId = owner?._collectionId;
    if (!collectionId || collectionId === openCollectionIdRef.current) return;
    if (!collectionsRef.current.some((c) => c._id === collectionId)) return;
    setOpenCollectionId(collectionId);
  }, [selectedFeature]);

  // When details opens, zoom out if the feature falls outside the unobstructed
  // region (the part of the viewport not covered by the panel). Mirrors the
  // list-click zoom-out so URL-param / programmatic entry points leave the
  // feature centered in the visible area. Direct map clicks are suppressed via
  // skipNextDetailsZoomRef — the user can already see what they tapped.
  useEffect(() => {
    setDetailsActionsOpen(false);
    setDescActionsOpen(false);
    setSightActionsOpen(null);
    setHoveredSight(null);
    setElevationOpen(false);
    // Every path is arrived at collapsed, so the panel opens showing what the
    // path is rather than everything it holds - EXCEPT on the way back from
    // one of its own sights, which is not arriving at the path but returning
    // to it: the group the sight was opened from stays open, so the user lands
    // where they left. Keyed on where the panel came from rather than on the
    // Back button, so the breadcrumb's path step behaves the same way.
    // The sight itself is not re-selected: selecting a sight row frames it,
    // and the way back is no place for the camera to move.
    const prev = prevSelectedFeatureRef.current;
    prevSelectedFeatureRef.current = selectedFeature;
    const backFromOwnSight = !!prev
      && prev.type === "marker"
      && !!prev.marker?._sightPath
      && selectedFeature?.type === "path"
      && selectedFeature.path === prev.marker._sightPath;
    setSightsOpen(backFromOwnSight);
    const revealId = revealTraceRecordRef.current;
    revealTraceRecordRef.current = null;
    // A shared trace opens with its chart showing; anything else arrives with
    // every chart folded.
    const chartId = revealTraceChartRef.current;
    revealTraceChartRef.current = null;
    setOpenTraceCharts(chartId ? new Set([chartId]) : new Set());
    const revealTarget = selectedFeature?.type === "path" ? selectedFeature.path : selectedFeature?.marker;
    if (revealId && revealTarget?._traces?.some((r) => r.id === revealId)) {
      setTracesOpen(true);
      setTraceActionsOpenId(revealId);
    } else {
      setTracesOpen(false);
    }
    if (!selectedFeature || !mapRef.current) return;
    if (skipNextDetailsZoomRef.current) {
      skipNextDetailsZoomRef.current = false;
      return;
    }
    zoomOutToFitCoords(featureMapCoords(selectedFeature));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFeature]);

  // Close the panels whenever a context menu opens — each of
  // those is the user asking for something else.
  //
  // The feature panel (list or details) is the one exception, and only for the
  // map's own right-click / long-press menu: adding a marker or starting a path
  // there is usually the next thing after browsing, and it files into whichever
  // folder the list is showing, so the panel stays and simply switches to the
  // new feature's details. A marker's own menu still closes it.
  useEffect(() => {
    if (markerMenu || mapClickMenu) setShowOfflineMapsPanel(false);
    if (markerMenu) {
      setSelectedFeature(null);
      setOpenFeaturesList(false);
    }
  }, [markerMenu, mapClickMenu]);

  // The map's context menu belongs to the point and the screen it was opened
  // on: turning the phone, resizing the window or pressing Escape closes it
  // rather than leaving it pinned to a spot that no longer means anything.
  useEffect(() => {
    if (!mapClickMenu) return;
    const close = () => {
      longPressHandledRef.current = false;
      setMapClickMenu(null);
    };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    // The panels sit above the menu's overlay, so a press there (dragging a
    // panel's handle, swiping it, tapping a row) never reaches the overlay's
    // own close. Catch it on the way down instead.
    const onPress = (e) => {
      const t = e.target;
      if (t?.closest?.(".marker-menu") || t?.closest?.(".marker-menu-overlay")) return;
      menuClosedAtRef.current = Date.now();
      close();
    };
    window.addEventListener("resize", close);
    window.addEventListener("orientationchange", close);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("orientationchange", close);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress, true);
    };
  }, [mapClickMenu]);

  // A closed list keeps no selected or hovered row.
  useEffect(() => {
    if (!showFeaturesList) {
      setSelectedFeatureListRef(null);
      setHoveredListRef(null);
      setSkipPanelAnim(false);
      // openCollectionId deliberately survives the list closing: it is the
      // active collection, and new markers and paths are filed into it.
    }
    if (showFeaturesList) bumpFeaturesVersion();
  }, [showFeaturesList, bumpFeaturesVersion]);

  // Landing mid-list in an unrelated view is disorienting.
  useEffect(() => {
    if (listScrollRef.current) listScrollRef.current.scrollTop = 0;
  }, [openCollectionId]);

  useEffect(() => {
    openCollectionIdRef.current = openCollectionId;
  }, [openCollectionId]);

  // The folder being stood in is remembered, so a reload or reopening the app
  // comes back to it (restored in the setup effect's runHydrate). Not until
  // hydration has run: before that the id is still the boot-time null, and
  // writing it would forget the folder before it could be restored. An embed's
  // view is its URL's business, so it is left out.
  useEffect(() => {
    if (isEmbeddedRef.current || !hydrationDoneRef.current) return;
    try {
      if (openCollectionId) localStorage.setItem(OPEN_COLLECTION_KEY, openCollectionId);
      else localStorage.removeItem(OPEN_COLLECTION_KEY);
    } catch {
      // Storage can be unavailable (private mode); the view just starts at root.
    }
  }, [openCollectionId]);

  // The map's handlers are installed once and reach the picking mode through
  // this ref: while it is on, a click on a feature ticks it instead of opening
  // it, and a click on bare map asks whether to give up picking.
  useEffect(() => {
    selectModeRef.current = selectMode;
  }, [selectMode]);

  // The panel can still be dismissed outright - swiped aside, or the sheet
  // dragged below its minimum - and a picking mode with no list to pick from
  // would be a mode the user cannot see or leave. The ticks go with it; the
  // Close action is the route that asks first.
  useEffect(() => {
    if (selectMode && !showFeaturesList) leaveSelectFeatures();
  }, [selectMode, showFeaturesList]);

  // Push the current filter / hidden state onto the map. Mirrors the filter
  // into a ref first so the style-change handler sees the latest value.
  useEffect(() => {
    featListFilterRef.current = featListFilter;
    applyFeatureVisibility();
    // openCollectionId and selectedFeature are both read through refs inside,
    // so they have to be listed here or the map would keep drawing the level
    // the user has just left, or hide the feature they have just opened.
    // The offline panel takes every feature off the map while it is open, and
    // so does drawing a region.
  }, [featListFilter, featuresVersion, openCollectionId, selectedFeature, showOfflineMapsPanel, isOfflineDownloadMode, applyFeatureVisibility]);

  // Clear routing sub-selection when the offline panel closes.
  useEffect(() => {
    if (!showOfflineMapsPanel) {
      setSelectedRoutingSubId(null);
      setRoutingExpanded(false);
      setRoutingSuggestions([]);
      setHoveredOfflineRowId(null);
    }
  }, [showOfflineMapsPanel]);

  // A tap revealed the actions on a touch device; a tap anywhere off the rows
  // puts them away again. Mirrors the feature-list rule.
  useEffect(() => {
    if (!hoveredOfflineRowId) return;
    const onDocDown = (e) => {
      if (!e.target?.closest?.(".panel-list-item")) setHoveredOfflineRowId(null);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [hoveredOfflineRowId]);

  // Dynamic toast position: 10px above feature panel in portrait
  const [toastBottom, setToastBottom] = useState(null);
  useEffect(() => {
    const panelOpen = selectedFeature || showFeaturesList || showOfflineMapsPanel;
    if (!panelOpen) {
      setToastBottom(null);
      return;
    }
    const measure = () => {
      if (!featurePanelRef.current) return;
      const rect = featurePanelRef.current.getBoundingClientRect();
      const isPortrait = window.matchMedia("(orientation: portrait)").matches;
      if (isPortrait) {
        setToastBottom(window.innerHeight - rect.top + 10);
      } else {
        setToastBottom(null);
      }
    };
    // Measure immediately for drag-end snaps
    measure();
    // Measure after React commit so ref is assigned on first open
    const raf = requestAnimationFrame(measure);
    // Measure after CSS transition (0.3s) so final position is accurate
    const tid = setTimeout(measure, 320);
    // Re-measure whenever the panel resizes (content added/removed, drag resize)
    let ro = null;
    if (typeof ResizeObserver !== "undefined" && featurePanelRef.current) {
      ro = new ResizeObserver(measure);
      ro.observe(featurePanelRef.current);
    }
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(tid);
      ro?.disconnect();
    };
  }, [selectedFeature, showFeaturesList, showOfflineMapsPanel, sheetLevel]);

  // A menu that is already up has to keep out of the panel's way as the panel
  // moves: the ref callback runs once, on mount, so a sheet dragged to another
  // level, a panel opening late or an orientation change would otherwise leave
  // the menu where it was. Same measuring discipline as the toast above - now,
  // after the commit, and again once the 0.3s sheet transition has settled.
  useEffect(() => {
    if (!mapClickMenu) return;
    const place = () => placeMenu(menuElRef.current);
    place();
    const raf = requestAnimationFrame(place);
    const tid = setTimeout(place, 340);
    let ro = null;
    if (typeof ResizeObserver !== "undefined" && featurePanelRef.current) {
      ro = new ResizeObserver(place);
      ro.observe(featurePanelRef.current);
    }
    window.addEventListener("resize", place);
    window.addEventListener("orientationchange", place);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(tid);
      ro?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("orientationchange", place);
    };
  }, [mapClickMenu, placeMenu, selectedFeature, showFeaturesList, showOfflineMapsPanel, sheetLevel]);

  // Android: paint the system nav-bar background to match the feature panel in
  // portrait mode so the panel appears to extend through the nav buttons area.
  // Transparent otherwise (no panel, or landscape where the panel is a side sheet).
  useEffect(() => {
    if (!isNativeAndroid()) return;
    const apply = () => {
      const isPortrait = window.matchMedia("(orientation: portrait)").matches;
      const isDark = idMapStyle === "rontomap_streets_dark";
      const color = selectedFeature && isPortrait ? (isDark ? "#1a1a1a" : "#ffffff") : "transparent";
      Fullscreen.setNavigationBarColor({ color }).catch(() => {});
    };
    apply();
    const mq = window.matchMedia("(orientation: portrait)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [selectedFeature, idMapStyle, fullscreen]);

  // Reposition marker menu on window resize or map move
  useEffect(() => {
    if (!markerMenu) return;
    const reposition = () => setMenuPos(computeMenuPos(markerMenu.marker));
    window.addEventListener("resize", reposition);
    mapRef.current?.on("moveend", reposition);
    return () => {
      window.removeEventListener("resize", reposition);
      mapRef.current?.off("moveend", reposition);
    };
  }, [markerMenu]);

  // Re-render dist-sorted list panels when the map center changes, and
  // deselect the highlighted feature-list row on user-initiated moves.
  // Programmatic moves triggered by a feature-list click are ignored so that
  // clicking an item doesn't reorder the list under the user's finger.
  useEffect(() => {
    if (!showFeaturesList && !showOfflineMapsPanel && !selectedFeature) return;
    const map = mapRef.current;
    if (!map) return;
    const distSortActive =
      (showFeaturesList && featListSort.startsWith("dist")) ||
      (showOfflineMapsPanel && offlineSort.startsWith("dist"));
    const bump = () => {
      if (skipNextMoveBumpRef.current) {
        skipNextMoveBumpRef.current = false;
        return;
      }
      if (Date.now() < skipMoveBumpUntilRef.current) return;
      // A hand-moved map closes the header's and description's revealed
      // actions. A selected row stays selected: the map is moved to look at
      // what the row selected, or to make room to drag it.
      if (selectedFeature) {
        setDetailsActionsOpen(false);
        setDescActionsOpen(false);
      }
      if (distSortActive) setMapCenterTick((t) => t + 1);
    };
    map.on("moveend", bump);
    return () => map.off("moveend", bump);
  }, [showFeaturesList, showOfflineMapsPanel, featListSort, offlineSort, selectedFeature]);

  useEffect(() => {
    if (!detailsActionsOpen && !descActionsOpen && !traceActionsOpenId && !sightActionsOpen) return;
    const onDocDown = (e) => {
      const t = e.target;
      const inHeader = !!t.closest?.(".panel-list-item-header");
      const inDesc = !!t.closest?.(".panel-description");
      const inTrace = !!t.closest?.(".panel-trace-record");
      const inSight = !!t.closest?.(".panel-detail-sight");
      if (!inHeader) setDetailsActionsOpen(false);
      if (!inDesc) setDescActionsOpen(false);
      if (!inTrace) setTraceActionsOpenId(null);
      // A sight row is selected like a list row: only a press elsewhere in
      // the panel lets it go, never a press on the map to pan or drag.
      if (!inSight && t.closest?.(".panel")) setSightActionsOpen(null);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [detailsActionsOpen, descActionsOpen, traceActionsOpenId, sightActionsOpen]);

  // A selected tracing record - notably the one a completed trace just left -
  // is brought into view in the details list.
  useEffect(() => {
    if (!traceActionsOpenId) return;
    const id = setTimeout(() => {
      document.querySelector(".panel-trace-record.panel-list-item-active")?.scrollIntoView({ block: "nearest" });
    }, 350);
    return () => clearTimeout(id);
  }, [traceActionsOpenId]);

  useEffect(() => {
    if (!selectedFeatureListRef) return;
    const onDocDown = (e) => {
      const t = e.target;
      // Only a press elsewhere in the panel lets a row go. A press on the map
      // pans it or drags the selected feature, and both keep the selection.
      if (t.closest?.(".panel") && !t.closest(".panel-list-item")) {
        resetRowClick();
        setSelectedFeatureListRef(null);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [selectedFeatureListRef]);

  // The same for a selected offline region. Its second click used to deselect
  // it; that click flies to the region now, so letting go has to live where a
  // list row's does - a press elsewhere in the panel. A press on the map still
  // keeps it, so panning to look at the rectangle does not drop it.
  useEffect(() => {
    if (!shownRegionId) return;
    const onDocDown = (e) => {
      const t = e.target;
      if (t.closest?.(".panel") && !t.closest(".panel-list-item")) {
        resetRowClick();
        setShownRegionId(null);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [shownRegionId]);

  const handleCenterToMarker = () => {
    mapRef.current.easeTo({
      center: markerMenu.marker.getLngLat(),
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      duration: 500,
    });
    setMarkerMenu(null);
  };

  const handleFlyToMarker = () => {
    const marker = markerMenu.marker;
    setMarkerMenu(null);
    if (!marker) return;
    const map = mapRef.current;
    map.flyTo({ center: marker.getLngLat(), zoom: 18, duration: 1500 });
  };

  // --- URL builders (centralized; used by all share/embed handlers) ---

  const buildBaseParams = () => {
    const map = mapRef.current;
    const c = map.getCenter();
    return {
      lat: c.lat.toFixed(6),
      long: c.lng.toFixed(6),
      zoom: map.getZoom().toFixed(2),
      bearing: map.getBearing().toFixed(1),
      pitch: map.getPitch().toFixed(1),
    };
  };

  const buildMarkerUrl = (marker) => {
    const base = buildBaseParams();
    const ll = marker.getLngLat();
    const parts = [
      `lat=${base.lat}`,
      `long=${base.long}`,
      `zoom=${base.zoom}`,
      `bearing=${base.bearing}`,
      `pitch=${base.pitch}`,
      `marker=${ll.lat.toFixed(6)}-${ll.lng.toFixed(6)}`,
    ];
    if (marker._markerName) parts.push(`name=${encodeURIComponent(marker._markerName)}`);
    if (marker._description) parts.push(`description=${encodeURIComponent(marker._description)}`);
    return `https://rontomap.web.app/?${parts.join("&")}`;
  };

  const buildPathUrl = (path) => {
    if (!path || path.vertices.length < 2) return null;
    const base = buildBaseParams();
    const parts = [
      `lat=${base.lat}`,
      `long=${base.long}`,
      `zoom=${base.zoom}`,
      `bearing=${base.bearing}`,
      `pitch=${base.pitch}`,
      `path`,
    ];
    if (path.name) parts.push(`name=${encodeURIComponent(path.name)}`);
    parts.push(`road_snap=${path.roadSnap || "free"}`);
    if (path.isCircuit) parts.push(`is_circuit=true`);
    if (path.sights?.length) {
      path.sights.forEach((m) => {
        const encName = m._markerName ? encodeURIComponent(m._markerName).replace(/-/g, "%2D") : "";
        const encDesc = m._description ? encodeURIComponent(m._description).replace(/-/g, "%2D") : "";
        let sight = `${m._segmentIndex}-${m._t.toFixed(4)}`;
        if (encDesc) sight += `-${encName}-${encDesc}`;
        else if (encName) sight += `-${encName}`;
        parts.push(`sight=${sight}`);
      });
    }
    if (path._description) parts.push(`description=${encodeURIComponent(path._description)}`);

    // Hash: vertex polyline + optional extras blob (separated by `!`)
    const vertexPoly = polyline.encode(path.vertices.map((v) => [v.lngLat[1], v.lngLat[0]]));

    const extras = {};
    const fi = path.vertices.map((v, i) => (v.force ? i : -1)).filter((i) => i >= 0);
    if (fi.length) extras.fi = fi;
    if (path.closingForced) extras.cf = true;
    if (path.snappedSegments?.length) {
      extras.sn = path.snappedSegments.map((seg) => {
        const simplified = seg.type === "snapped" ? rdpSimplify(seg.coords, RDP_TOLERANCE) : seg.coords;
        return [SEG_TYPE_TO_CODE[seg.type] || seg.type, polyline.encode(simplified.map(([lng, lat]) => [lat, lng]))];
      });
    }
    if (path.routeDistance != null) extras.rd = path.routeDistance;
    if (path.routeDuration != null) extras.rt = path.routeDuration;

    const hash = Object.keys(extras).length
      ? `${vertexPoly}!${b64uEncode(JSON.stringify(extras))}`
      : vertexPoly;
    return `https://rontomap.web.app/?${parts.join("&")}#${encodeURIComponent(hash)}`;
  };

  const buildEmbedCode = (url) => {
    const u = new URL(url);
    u.searchParams.set("embedded", "true");
    u.searchParams.set("style", idMapStyle);
    return `<iframe style="width: 100%; height: 100%; border: none;" allow="fullscreen" scrolling="no" src="${u.toString()}"></iframe>`;
  };

  // Always copy to clipboard; on native platforms also open the OS share sheet.
  const shareOrCopy = async ({ text, url, kind }) => {
    if (Capacitor.isNativePlatform()) {
      try {
        await Share.share({
          title: "RontoMap",
          text: text || undefined,
          url: url || undefined,
          dialogTitle: `Share ${kind.toLowerCase()}`,
        });
        return;
      } catch (e) {
        console.warn("Share.share failed, falling back to clipboard:", e);
      }
    }

    try {
      await navigator.clipboard.writeText(url || text || "");
    } catch {
      // Clipboard may be unavailable in some embedded contexts.
    }
    showToast(`${kind} copied.`, 2000);
  };

  const handleCopyLinkMarker = () => {
    const url = buildMarkerUrl(markerMenu.marker);
    setMarkerMenu(null);
    shareOrCopy({ url, kind: "Link" });
  };

  const handleCopyMarkerCode = () => {
    const code = buildEmbedCode(buildMarkerUrl(markerMenu.marker));
    setMarkerMenu(null);
    shareOrCopy({ text: code, kind: "Embed code" });
  };

  // The payload behind a multi-feature link: the same scope the export uses,
  // written to Firestore, with the link carrying only the document id. The
  // folder tree rides along in `collections`, so a shared folder arrives as a
  // folder.
  // Guarded, which it was not: offline, a rejected App Check or a document over
  // Firestore's 1 MiB turned into an unhandled rejection with nothing said, and
  // an empty map still wrote an empty document and handed over a link to it.
  // `payload` overrides the scope for the selection's own Share, which has
  // already collected what is ticked.
  const uploadShareFeatures = async (payload) => {
    const data = payload || collectForShare().data;
    if (data.markers.length === 0 && data.paths.length === 0) {
      showToast("No features to share.", 2000);
      return null;
    }
    try {
      const docRef = await addDoc(collection(db, "featuresCollections"), {
        created: serverTimestamp(),
        markers: data.markers,
        paths: data.paths,
        ...(data.collections ? { collections: data.collections } : {}),
        ...(data.sharedTrace ? { sharedTrace: data.sharedTrace } : {}),
      });
      const params = new URLSearchParams(buildBaseParams());
      params.set("features_collection", docRef.id);
      return `https://rontomap.web.app/?${params}`;
    } catch (e) {
      console.warn("[share] features upload failed", e);
      showToast("Could not create the link. Check your connection.", 3000);
      return null;
    }
  };

  // --- Import/Export handlers ---

  const captureCamera = () => {
    const map = mapRef.current;
    if (!map) return null;
    const c = map.getCenter();
    const out = {
      center: [c.lng, c.lat],
      zoom: map.getZoom(),
    };
    const b = map.getBearing();
    if (b) out.bearing = b;
    const p = map.getPitch();
    if (p) out.pitch = p;
    return out;
  };

  const applyImportedCamera = (camera) => {
    if (!camera) return;
    const map = mapRef.current;
    if (!map) return;
    map.flyTo({
      center: camera.center,
      zoom: camera.zoom,
      bearing: camera.bearing || 0,
      pitch: camera.pitch || 0,
      animate: false,
    });
  };

  // Lock every feature on the map — the semantics a share-link import has always
  // had. Replaces three inline sweeps that each iterated a different subset and
  // all omitted midpoints.
  const lockAllFeatures = () => {
    featuresLockedRef.current = true;
    setFeaturesLocked(true);
    mapRef.current?.getContainer().classList.add("features-locked");
    markersRef.current.forEach((m) => m.setDraggable(false));
    pathsRef.current.forEach((p) => {
      p.vertices.forEach((v) => v.marker.setDraggable(false));
      p.midpoints.forEach((mp) => mp.marker.setDraggable(false));
      p.sights?.forEach((m) => m.setDraggable(false));
    });
  };

  // Fly to an explicit camera. Missing zoom falls back to the same default a
  // ?lat/?long link gets; a missing bearing or pitch keeps what the map already
  // has, so a partial camera never snaps the view to north-up and flat.
  // Returns false when there is nothing to fly to.
  const flyToCamera = ({ lat, long, zoom, bearing, pitch, duration = 1000 }) => {
    const map = mapRef.current;
    if (!map) return false;
    if (!Number.isFinite(lat) || !Number.isFinite(long)) return false;
    map.flyTo({
      center: [long, lat],
      zoom: Number.isFinite(zoom) ? zoom : defaultZoomOnQueryParams,
      bearing: Number.isFinite(bearing) ? bearing : map.getBearing(),
      pitch: Number.isFinite(pitch) ? pitch : map.getPitch(),
      duration,
    });
    return true;
  };

  // Fly to the camera baked into a share link. Mirrors the "map already
  // initialized" branch of the setup effect so a link arriving at runtime frames
  // the same view a cold start would. Partial links keep the current
  // bearing/pitch rather than snapping to 0.
  const flyToLinkCamera = (link) =>
    flyToCamera({
      lat: parseFloat(link.get("lat")),
      long: parseFloat(link.get("long")),
      zoom: parseFloat(link.get("zoom")),
      bearing: parseFloat(link.get("bearing")),
      pitch: parseFloat(link.get("pitch")),
    });

  // Commands from the embedding page. The counterpart to postEmbeddedEvent:
  // that reports what happened inside the frame, these aim the camera without
  // reloading the iframe, which is otherwise the only way to change the view a
  // `?lat=&long=` URL set. show-marker names a marker the map already holds, so
  // the embedding page needs no coordinates of its own to send the map to one.
  //
  // Gating: embedded mode only, the message must come from the window that
  // embedded us, and it must carry our own command marker. There is no origin
  // allowlist to check against — the embed code can live on any site — but the
  // surface is deliberately just the camera, which that page could already aim
  // by changing the iframe URL. Never widen this to anything it could not
  // already do from outside.
  useEffect(() => {
    if (!isEmbeddedRef.current) return;

    // null/""/undefined must not become 0 the way Number() would: an absent
    // zoom means "keep the default", not "zoom all the way out".
    const num = (value) =>
      value === null || value === undefined || value === "" ? NaN : Number(value);

    // Materializing into a style that is still loading throws out of
    // ensurePathLayer, and a command can arrive mid style-switch. Time-boxed,
    // like the link importer's copy, so a style that never loads fails loudly.
    const whenStyleReady = (fn) => {
      const map = mapRef.current;
      if (!map) return;
      if (map.isStyleLoaded()) {
        fn();
        return;
      }

      // "style.load" is one-shot, and this helper has more than one caller:
      // the features named by the URL land first, then an embedding page's
      // set-features arrives over postMessage. Whoever runs second attaches
      // after the event has already fired and then waits for one that never
      // comes again, so it used to sit out the whole 10s fallback. Measured
      // offline on a phone: two waits, one starting at 0.5s that "style.load"
      // released, and one starting at 1.75s that did not fire until 12.2s -
      // on a map that had been drawable since 1.0s. "styledata" keeps firing
      // while a style settles, so it still reaches a late listener, and the
      // poll covers a style that goes quiet without emitting either. The
      // timeout stays as the last resort it was always meant to be.
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        map.off("styledata", check);
        fn();
      };
      // isStyleLoaded() can read true for a moment while a style is still
      // settling. Require it to hold for a beat before believing it.
      let steadySince = 0;
      const check = () => {
        if (!map.isStyleLoaded()) {
          steadySince = 0;
          return;
        }
        if (steadySince === 0) {
          steadySince = performance.now();
          return;
        }
        if (performance.now() - steadySince >= 300) finish();
      };

      map.on("styledata", check);
      map.once("style.load", finish);
      const poll = setInterval(check, 100);
      const timer = setTimeout(finish, 10000);
    };

    // Bounding box of every marker and path on the map right now.
    const boundsOfLoadedFeatures = () => {
      const bounds = new mapboxgl.LngLatBounds();
      let any = false;
      (markersRef.current || []).forEach((m) => {
        bounds.extend(m.getLngLat());
        any = true;
      });
      (pathsRef.current || []).forEach((path) => {
        if (path.snappedSegments) {
          path.snappedSegments.forEach((seg) => seg.coords.forEach((c) => { bounds.extend(c); any = true; }));
        } else if (path.vertices) {
          path.vertices.forEach((v) => { bounds.extend(v.lngLat); any = true; });
        }
      });
      return any ? bounds : null;
    };

    const prepareOfflineForEmbed = async () => {
      if (embedOfflineBusyRef.current) return;
      embedOfflineBusyRef.current = true;

      const finish = (type, payload) => {
        embedOfflineBusyRef.current = false;
        postEmbeddedEvent(type, payload || {});
      };

      let swListener = null;
      const detach = () => {
        if (swListener) navigator.serviceWorker.removeEventListener("message", swListener);
        swListener = null;
      };

      try {
        // Let the map finish drawing first. The sweep is hundreds of requests
        // and it starts the moment the embedding page hears "ready", which is
        // while the style, its glyphs and sprites are still arriving - and the
        // embed's own logo is a network-loaded background image. Racing them
        // for the connection is what left the route unstyled and that button
        // blank on a cold start. "idle" is the map saying it has nothing left
        // to fetch or draw; the timeout is there so a map that never settles
        // (an unreachable sprite, say) still gets its tiles.
        await new Promise((resolve) => {
          const map = mapRef.current;
          if (!map) return resolve();
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            map.off("idle", done);
            resolve();
          };
          const timer = setTimeout(done, 15000);
          map.once("idle", done);
        });

        const bounds = boundsOfLoadedFeatures();
        if (!bounds) return finish("offline-error", { message: "no features on the map yet" });

        // Native Android downloads through its own foreground service; this
        // path is for the web/WebView embed, where the service worker is what
        // holds the tiles.
        const sw = await getActiveServiceWorker();
        if (!sw) return finish("offline-error", { message: "no active service worker" });

        const area = {
          north: bounds.getNorth(),
          south: bounds.getSouth(),
          east: bounds.getEast(),
          west: bounds.getWest(),
        };
        const styleConfigs = buildOfflineStyleConfigs();

        let urls;
        try {
          const res = await calculateTileUrls(area, styleConfigs, mapboxgl.accessToken, 2);
          urls = res.urls;
        } catch (err) {
          return finish("offline-error", { message: String(err?.message || err) });
        }
        if (!urls || urls.length === 0) return finish("offline-ready", { total: 0 });

        const region = {
          name: "Embedded map",
          type: "region",
          ...area,
          minZoom: REGION_MIN_ZOOM,
          maxZoom: OFFLINE_MAX_ZOOM,
          styleConfigs,
          tileCount: urls.length,
          sizeBytes: 0,
        };

        // A listener of its own rather than a hook into the panel's handler:
        // this download has no UI inside the map, and its progress belongs to
        // the embedding page.
        swListener = (event) => {
          const msg = event.data;
          if (!msg || !msg.type) return;
          if (msg.type === "DOWNLOAD_PROGRESS") {
            postEmbeddedEvent("offline-progress", {
              done: msg.done,
              total: msg.total,
              failed: msg.failed,
              percent: msg.percent,
            });
            if (msg.complete) {
              detach();
              recordActualDownload(msg.done, msg.sizeBytes || 0, styleConfigs);
              finish("offline-ready", { total: msg.total, sizeBytes: msg.sizeBytes || 0 });
            }
          } else if (msg.type === "DOWNLOAD_ERROR") {
            detach();
            finish("offline-error", { message: msg.message });
          }
        };
        navigator.serviceWorker.addEventListener("message", swListener);

        postEmbeddedEvent("offline-progress", { done: 0, total: urls.length, failed: 0, percent: 0 });
        sw.postMessage({ type: "DOWNLOAD_REGION", region, tileUrls: urls });
      } catch (err) {
        detach();
        finish("offline-error", { message: String(err?.message || err) });
      }
    };

    // Swaps everything on the map for a collection's features. Used by
    // set-features, and when the server answers with a newer copy of what was
    // drawn from the cache. A collection asked for since wins over this one.
    const replaceEmbeddedFeatures = (collectionId, features) => {
      if (collectionId !== embedWantedIdRef.current) return;
      whenStyleReady(() => {
        if (collectionId !== embedWantedIdRef.current) return;
        confirmDeleteAllFeatures();
        const result = materializeFeatures(features, {
          createMarker: createMarkerRef.current,
          pathHelpersRef,
          updateMarkerLabel,
          deserializeSnappedSegments,
          pathsRef,
        });
        syncLabelsNow();
        embedFeaturesIdRef.current = collectionId;
        console.log(`Embed > set-features: ${collectionId} (${result.markerCount} markers, ${result.pathCount} paths)`);
      });
    };
    replaceEmbeddedFeaturesRef.current = replaceEmbeddedFeatures;

    const handleCommand = (event) => {
      if (event.source !== window.parent) return;
      const data = event.data;
      if (!data || data.source !== "rontomap-embed") return;

      if (data.type === "set-features") {
        const collectionId = data.collectionId ? String(data.collectionId) : null;
        if (!collectionId) {
          console.warn("Embed > set-features without a collection id");
          return;
        }
        embedWantedIdRef.current = collectionId;
        if (collectionId === embedFeaturesIdRef.current) return;
        // Fetch first, swap second: a failed read must leave the map holding
        // the features it already has rather than emptying it. The cached
        // copy swaps in at once, and a fresher one from the server after it.
        loadFeaturesCollection(
          collectionId,
          (features) => replaceEmbeddedFeatures(collectionId, features),
          (err) => console.warn("Embed > set-features: no collection", collectionId, err || ""),
        );
        return;
      }

      if (data.type === "show-marker") {
        const sightId = data.sightId === undefined || data.sightId === null ? null : String(data.sightId);
        const marker = sightId
          ? markersRef.current.find((m) => sightIdFromDescription(m._description) === sightId)
          : null;
        // Nothing to show is not an error worth moving the map for: leaving the
        // view alone is better than flying somewhere that only looks right.
        if (!marker) {
          console.warn("Embed > show-marker: no marker carries sight id", sightId);
          return;
        }
        const pos = marker.getLngLat();
        const zoom = num(data.zoom);
        flyToCamera({ lat: pos.lat, long: pos.lng, zoom, duration: num(data.duration) || 1000 });
        console.log(`Embed > show-marker: sight ${sightId} at ${pos.lat}, ${pos.lng}`);
        return;
      }

      // Warm the tile cache for everything currently on the map, so the embed
      // still draws with no network. The embedding page holds no coordinates of
      // its own - the features are the single source of truth for where a sight
      // is - so the area is derived from them here rather than passed in.
      if (data.type === "prepare-offline") {
        prepareOfflineForEmbed();
        return;
      }

      if (data.type === "set-camera") {
        const camera = data.camera || {};
        const duration = num(camera.duration);
        const applied = {
          lat: num(camera.lat),
          long: num(camera.long),
          zoom: num(camera.zoom),
          bearing: num(camera.bearing),
          pitch: num(camera.pitch),
          duration: Number.isFinite(duration) ? duration : 1000,
        };
        if (!flyToCamera(applied)) {
          console.warn("Embed > set-camera without usable coordinates:", camera);
          return;
        }
        console.log(`Embed > set-camera: ${applied.lat}, ${applied.long} @ zoom ${applied.zoom}`);
        return;
      }

      // Warm Firestore's persistent cache with collections the embedding page
      // may switch to later - its other languages, say. Firestore can only
      // serve offline what it has once read online, so without this a
      // set-features with no network finds nothing, and a cold start in that
      // collection shows an empty map. Nothing is put on the map here.
      if (data.type === "prefetch-features") {
        const ids = Array.isArray(data.collectionIds)
          ? data.collectionIds
          : data.collectionId ? [data.collectionId] : [];
        ids.map(String).forEach((id) => {
          getDoc(doc(db, "featuresCollections", id)).catch((err) =>
            console.warn("Embed > prefetch-features failed:", id, err),
          );
        });
        return;
      }

      if (data.type === "set-style") {
        const styleId = data.styleId ? String(data.styleId) : null;
        if (!Object.keys(MAP_STYLE_IDS).includes(styleId)) {
          console.warn("Embed > set-style: unknown style", styleId);
          return;
        }
        if (styleId === idMapStyleRef.current) return;
        // Deliberately not saved to localStorage the way the style control
        // does: this follows the embedding page's theme, and must not
        // overwrite the style someone chose for rontomap on its own.
        setIdMapStyle(styleId);
        console.log("Embed > set-style:", styleId);
        return;
      }

      console.warn("Embed > unknown command:", data.type);
    };

    window.addEventListener("message", handleCommand);
    return () => window.removeEventListener("message", handleCommand);
    // flyToCamera is re-made every render but only ever reads refs, so the
    // listener can keep the first one and stay attached for the frame's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleImportFeatures = async () => {
    setMapClickMenu(null);
    try {
      const { data } = await importFeatures();
      const createMarker = createMarkerRef.current;
      const beforeM = new Set(markersRef.current);
      const beforeP = new Set(pathsRef.current);
      const result = materializeFeatures(data, { ...materializeDeps(), createMarker });
      if (data.camera) applyImportedCamera(data.camera);
      syncLabelsNow();
      const parts = [];
      if (result.markerCount > 0) parts.push(`${result.markerCount} marker${result.markerCount > 1 ? "s" : ""}`);
      if (result.pathCount > 0) parts.push(`${result.pathCount} path${result.pathCount > 1 ? "s" : ""}`);
      let msg = `Imported ${parts.join(", ")}.`;
      if (result.skipped > 0) msg += ` ${result.skipped} feature${result.skipped > 1 ? "s" : ""} skipped.`;
      const diff = captureImportDiff(beforeM, beforeP);
      queueImportUndo({ ...diff, lockToggled: false, text: msg,
        collections: result.collections || [],
        collection: diff.markers.length + diff.paths.length > 0 ? createImportCollection() : null });
    } catch (e) {
      if (e.message === "No file selected.") return;
      showToast(e.message, 3000);
    }
  };

  // The Add menu's "Import features by link": a pasted share link is imported
  // the way a file from the menu is - saved at once in its own folder, with
  // Undo - not opened in the Link view an app-opening link gets.
  const handleImportByLink = (text) => {
    let url;
    try {
      url = new URL((text || "").trim());
    } catch {
      showToast("Not a valid link.", 3000);
      return;
    }
    if (!url.search && !url.hash) {
      showToast("This link has no features.", 3000);
      return;
    }
    if (isPathModeRef.current || isRecordingTrackRef.current || isNavigationModeRef.current) {
      showToast("Finish what you're doing first.", 3000);
      return;
    }
    importFromLinkRef.current?.({ search: url.search, hash: url.hash, mode: "runtime", target: "save" });
  };

  // What the features list's Share and Export act on: the whole map at the
  // root, and the open folder's WHOLE SUBTREE inside one - sub-folders and
  // their features included, since a folder means its contents. The filter is
  // deliberately not applied: it is how the sender happens to be looking at
  // the list, and a link that silently leaves half the data out is a trap.
  // Picking a subset on purpose is what the selection mode is for.
  const collectForShare = () => {
    const id = openCollectionIdRef.current ?? null;
    const folder = id ? collectionsRef.current.find((c) => c._id === id) : null;
    if (!folder) {
      return {
        data: collectFeatures(
          markersRef, pathsRef, serializeSnappedSegments, captureCamera(),
          collectionsRef.current,
        ),
        scope: { type: "all" },
        baseName: "rontomap",
        subject: "features",
      };
    }
    const { markers, paths } = subtreeFeatures(id);
    return {
      data: collectScoped(
        { markers, paths, collections: collectionSubtree(id) },
        serializeSnappedSegments,
        captureCamera(),
      ),
      scope: { type: "collection" },
      baseName: folder.name || "collection",
      subject: `"${folder.name || "Collection"}"`,
    };
  };

  const handleExportPath = () => {
    const path = mapClickMenu?.path;
    setMapClickMenu(null);
    if (!path) return;
    const data = collectPath(path, serializeSnappedSegments, captureCamera());
    const baseName = path.name || (path.isTrack ? "track" : "path");
    setExportAlert({ data, scope: { type: "path", path: data.paths[0] }, baseName });
  };

  const handleExportMarker = () => {
    const marker = markerMenu?.marker;
    setMarkerMenu(null);
    if (!marker) return;
    const data = collectMarker(marker, captureCamera());
    const baseName = marker._markerName || (marker._sightPath ? "sight" : "marker");
    // isSight is carried because the scope's marker is the SERIALISED point,
    // which no longer knows it came off a path - and that is exactly what the
    // user has to be told before the file is written.
    setExportAlert({ data, scope: { type: "marker", marker: data.markers[0] }, baseName });
  };

  // How many sights this export would carry, counted on the paths it actually
  // covers. FIT is offered on a single path, so scope.path is that path.
  const sightsInExport = (data, scope) => {
    const paths = scope?.type === "path" && scope.path
      ? (data.paths || []).filter((p) => p === scope.path || p.id === scope.path.id)
      : (data.paths || []);
    return paths.reduce((n, pathData) => n + (pathData.sights?.length || 0), 0);
  };

  // FIT is the one format with no way to say "sight": its writer emits a run of
  // record messages and nothing else, where RontoJSON keeps them, GPX writes
  // them as waypoints with a rontomap:sight extension, and GeoJSON and KML as
  // linked point features. So FIT is the one format that has to warn.
  const SIGHTLESS_FORMATS = ["fit"];

  const runExport = async (job) => {
    const { data, scope, baseName, format } = job;
    try {
      // The name is the user's - a folder's or a feature's - and goes straight
      // into a filename, so the characters a path is made of cannot stay in it.
      const safeName = (baseName || "rontomap")
        .replace(/[\\/:*?"<>|]+/g, "-")
        .replace(/^\.+/, "")
        .trim() || "rontomap";
      const savedName = await exportFeatures(data, format, scope, safeName);
      if (savedName) {
        showToast(`Saved to Downloads/${savedName}`, 3000);
      }
    } catch (e) {
      showToast(e.message, 3000);
    }
  };

  // Chosen but not yet run: what is lost has to be said BEFORE the file is
  // written, and a second overlay cannot be opened while the first is still
  // dismissing - so the job waits in a ref and the format alert's own
  // onDidDismiss hands it over, the way the chooser hands over a choice.
  const pendingExportLossRef = useRef(null);
  // Continue on the sight warning opens a chooser; one overlay cannot open
  // another while it is still dismissing, so the choice waits here.
  const pendingSightLoneRef = useRef(null);

  // What the chosen FORMAT would lose: FIT dropping a path's sights, as
  // SIGHTLESS_FORMATS says above. A sight going out on its own is not asked
  // about here - that loss is the same in every format, so it is asked at the
  // Share action instead, before any of this (see sightLoneAlert).
  const confirmExport = async (format) => {
    if (!exportAlert) return;
    const job = { ...exportAlert, format };
    const lost = SIGHTLESS_FORMATS.includes(format)
      ? sightsInExport(job.data, job.scope)
      : 0;
    setExportAlert(null);
    if (lost > 0) {
      pendingExportLossRef.current = { ...job, reason: "fit", lost };
      return;
    }
    await runExport(job);
  };

  const confirmDeleteAllFeatures = () => {
    if (pendingDeleteRef.current) {
      clearTimeout(pendingDeleteRef.current.timerId);
      pendingDeleteRef.current = null;
      setToastMsg(null);
    }
    const map = mapRef.current;

    // Remove all paths
    pathsRef.current.forEach((path) => {
      const hitLayerId = `${path.layerId}-hit`;
      const arrowLayerId = `${path.layerId}-arrows`;
      if (map.getLayer(arrowLayerId)) map.removeLayer(arrowLayerId);
      if (map.getLayer(hitLayerId)) map.removeLayer(hitLayerId);
      if (map.getLayer(path.layerId)) map.removeLayer(path.layerId);
      if (map.getSource(path.sourceId)) map.removeSource(path.sourceId);
      path.vertices.forEach((v) => v.marker.remove());
      path.midpoints.forEach((mp) => mp.marker.remove());
      if (path.sights) {
        path.sights.forEach((m) => m.remove());
      }
    });
    pathsRef.current = [];

    // Remove all markers
    markersRef.current.forEach((m) => m.remove());
    markersRef.current = [];

    // If in path mode, stay in it so the next click starts a new path
    if (isPathModeRef.current) {
      activePathRef.current = null;
    }
  };

  const performDeleteMarker = (marker) => {
    if (!marker) return;
    const sightParent = marker._sightPath;
    if (sightParent && sightParent.sights) {
      sightParent.sights = sightParent.sights.filter((m) => m !== marker);
    }
    marker.remove();
    markersRef.current = markersRef.current.filter((m) => m !== marker);
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
  };

  // Removing a collection. In the cascade case paths must go before markers:
  // performDeletePath also strips the path's sights out of markersRef, so a
  // single undifferentiated pass would operate on already-removed objects.
  const performDeleteCollection = (pending) => {
    const { target, cascade, members = [], folders = [] } = pending;
    if (!target) return;
    if (cascade) {
      members.forEach((f) => { delete f._pendingDelete; });
      members.filter((f) => f.vertices).forEach((p) => performDeletePath(p));
      members.filter((f) => !f.vertices).forEach((m) => performDeleteMarker(m));
    }
    // In the keep case the direct children were re-pointed at the parent at
    // queue time, so `folders` is the target alone and its descendants survive
    // underneath whatever moved up.
    const doomed = new Set(folders.length ? folders : [target]);
    doomed.forEach((c) => { delete c._pendingDelete; });
    collectionsRef.current = collectionsRef.current.filter((c) => !doomed.has(c));
    // Standing anywhere inside what just went shows an unexplained empty list
    // and, worse, files new features into a phantom folder — so the view falls
    // back to the retired folder's parent, the nearest level that still exists.
    const doomedIds = new Set([...doomed].map((c) => c._id));
    const fallback = target._parentId ?? null;
    setOpenCollectionId((cur) => (cur && doomedIds.has(cur) ? fallback : cur));
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
  };

  // "Delete everything in here". Unlike performDeleteCollection the folder
  // itself survives, so there is nowhere to move the view to — except out of a
  // sub-folder that just went, and the surviving parent is where that lands.
  const performDeleteContents = (pending) => {
    const { target, members = [], folders = [] } = pending;
    if (!target) return;
    members.forEach((f) => { delete f._pendingDelete; });
    members.filter((f) => f.vertices).forEach((p) => performDeletePath(p));
    members.filter((f) => !f.vertices).forEach((m) => performDeleteMarker(m));
    folders.forEach((c) => { delete c._pendingDelete; });
    const doomed = new Set(folders);
    collectionsRef.current = collectionsRef.current.filter((c) => !doomed.has(c));
    const doomedIds = new Set(folders.map((c) => c._id));
    setOpenCollectionId((cur) => (cur && doomedIds.has(cur) ? target._id : cur));
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
  };

  // "Delete everything ticked." Neither of the two above fits: deleting a
  // collection has one folder at its root and deleting contents keeps one,
  // while a selection has no single target at all - only a flat set of folders
  // and a flat set of features, gathered from wherever in the tree they were
  // ticked. Paths before markers for the usual reason: performDeletePath pulls
  // the path's sights out of markersRef, so a sight deleted first would be
  // deleted twice.
  const performDeleteSelection = (pending) => {
    const { members = [], folders = [] } = pending;
    const doomedIds = new Set(folders.map((c) => c._id));
    // Worked out BEFORE the folders leave collectionsRef: afterwards the chain
    // up from where the user is standing cannot be walked any more.
    const openId = openCollectionIdRef.current ?? null;
    let fallback = openId;
    if (openId && doomedIds.has(openId)) {
      const surviving = collectionPath(openId).filter((c) => !doomedIds.has(c._id));
      fallback = surviving.length ? surviving[surviving.length - 1]._id : null;
    }
    members.forEach((f) => { delete f._pendingDelete; });
    members.filter((f) => f.vertices).forEach((pp) => performDeletePath(pp));
    members.filter((f) => !f.vertices).forEach((m) => performDeleteMarker(m));
    folders.forEach((c) => { delete c._pendingDelete; });
    const doomed = new Set(folders);
    collectionsRef.current = collectionsRef.current.filter((c) => !doomed.has(c));
    if (fallback !== openId) setOpenCollectionId(fallback);
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
  };

  const commitPendingDelete = () => {
    const pending = pendingDeleteRef.current;
    if (!pending) return;
    if (pending.timerId) clearTimeout(pending.timerId);
    pendingDeleteRef.current = null;
    delete pending.target._pendingDelete;
    if (pending.type === "collection") performDeleteCollection(pending);
    else if (pending.type === "contents") performDeleteContents(pending);
    else if (pending.type === "selection") performDeleteSelection(pending);
    else if (pending.type === "path") performDeletePath(pending.target);
    // "sights" acts on the path's sights, never on the path: the members are
    // the victims. performDeleteMarker also strips each from path.sights.
    else if (pending.type === "sights") pending.members.forEach(performDeleteMarker);
    else performDeleteMarker(pending.target);
    setToastMsg((cur) =>
      cur && typeof cur === "object" && cur.__undo === pending.token ? null : cur
    );
  };

  const undoPendingDelete = () => {
    const pending = pendingDeleteRef.current;
    if (!pending) return;
    if (pending.timerId) clearTimeout(pending.timerId);
    pendingDeleteRef.current = null;
    delete pending.target._pendingDelete;
    if (pending.type === "sights") {
      pending.members.forEach((m) => { delete m._pendingDelete; });
    }
    if (pending.type === "contents" || pending.type === "selection") {
      pending.members.forEach((f) => { delete f._pendingDelete; });
      (pending.folders || []).forEach((c) => { delete c._pendingDelete; });
      // The pending state reads as deleted to persistSavedFeatures, so an
      // unrelated save during the window has already written the folder empty.
      persistSavedFeaturesRef.current?.();
    }
    if (pending.type === "collection") {
      (pending.folders || [pending.target]).forEach((c) => { delete c._pendingDelete; });
      if (pending.cascade) {
        pending.members.forEach((f) => { delete f._pendingDelete; });
      } else {
        // Put the lifted children back — features and sub-folders alike. The
        // target was never removed, so re-pointing at it is the whole undo.
        pending.members.forEach((f) => { f._collectionId = pending.target._id; });
        (pending.moved || []).forEach((c) => { c._parentId = pending.target._id; });
      }
      // The keep case mutated membership at queue time, so an unrelated persist
      // during the window has already written the lifted state; without this
      // the undo would only ever hold until the next reload.
      persistSavedFeaturesRef.current?.();
    }
    bumpFeaturesVersion();
    setToastMsg(null);
  };

  useEffect(() => () => {
    if (pendingDeleteRef.current) {
      clearTimeout(pendingDeleteRef.current.timerId);
      pendingDeleteRef.current = null;
    }
  }, []);

  const queueDelete = (target, type, opts = {}) => {
    if (!target) return;
    // The path a trace is following goes only once the trace is stopped -
    // asked first.
    const sessionPath = sessionStashRef.current?.path ?? (isNavigationModeRef.current ? activePathRef.current : null);
    if (sessionPath && target === sessionPath) {
      askStopSession(() => queueDelete(target, type, opts));
      return;
    }
    if (pendingDeleteRef.current) commitPendingDelete();
    target._pendingDelete = true;

    // Preview the outcome for the length of the undo window. Cascade marks the
    // members pending too, which the existing _pendingDelete checks in the list
    // and in applyFeatureVisibility already honour. Keep moves membership now,
    // so the contents pop up one level immediately — exactly what committing
    // will mean.
    let members = [];
    let folders = [];
    let moved = [];
    if (type === "sights") {
      // The path is what was acted on, but only its sights go — so unlike
      // every other target the path itself must not be previewed as deleted.
      delete target._pendingDelete;
      members = (target.sights || []).filter((m) => !m._pendingDelete);
      members.forEach((m) => { m._pendingDelete = true; });
    }
    if (type === "contents") {
      // Everything the folder holds — features and sub-folders — but not the
      // folder: it stays, empty, so the view being stood in survives.
      delete target._pendingDelete;
      folders = collectionSubtree(target._id).filter((c) => c !== target);
      const found = subtreeFeatures(target._id);
      members = [...found.markers, ...found.paths].filter((f) => !f._pendingDelete);
      members.forEach((f) => { f._pendingDelete = true; });
      folders.forEach((c) => { c._pendingDelete = true; });
    }
    if (type === "selection") {
      // There is no one victim, so the caller passes a stand-in as the target
      // purely to give the shared machinery something to flag, and hands the
      // real victims in opts. Already gathered and de-duplicated by
      // selectionVictims - this only has to mark them.
      delete target._pendingDelete;
      folders = (opts.folders || []).filter((c) => !c._pendingDelete);
      members = (opts.members || []).filter((f) => !f._pendingDelete);
      members.forEach((f) => { f._pendingDelete = true; });
      folders.forEach((c) => { c._pendingDelete = true; });
    }
    if (type === "collection") {
      if (opts.cascade) {
        // The whole subtree: hiding and deleting both mean "everything beneath
        // this". Marking the sub-folders pending is what keeps them out of the
        // list and out of persistSavedFeatures during the window too.
        folders = collectionSubtree(target._id);
        const found = subtreeFeatures(target._id);
        members = [...found.markers, ...found.paths];
        members.forEach((f) => { f._pendingDelete = true; });
        folders.forEach((c) => { c._pendingDelete = true; });
      } else {
        // Keep lifts the direct children one level, to the retired folder's
        // parent rather than to the root: a folder three deep has no business
        // jumping to the top of the list. Features and sub-folders alike, and
        // the rest of the subtree rides along underneath them, untouched.
        const parentId = target._parentId ?? null;
        const direct = collectionMembers(target._id);
        members = [...direct.markers, ...direct.paths];
        moved = childCollections(target._id);
        for (const f of members) {
          if (parentId) f._collectionId = parentId;
          else delete f._collectionId;
        }
        for (const c of moved) {
          if (parentId) c._parentId = parentId;
          else delete c._parentId;
        }
        folders = [target];
      }
    }

    const token = Symbol("undo");
    const timerId = setTimeout(() => {
      // Only commit if this pending is still the active one.
      if (pendingDeleteRef.current?.token === token) commitPendingDelete();
    }, UNDO_MS);
    pendingDeleteRef.current = {
      target, type, timerId, token, cascade: !!opts.cascade, members, folders, moved,
    };
    bumpFeaturesVersion();
    const label = type === "path" ? "Path"
      : type === "sight" ? "Sight"
      : type === "sights" ? `${members.length} sight${members.length === 1 ? "" : "s"}`
      : type === "collection" ? "Collection"
      : type === "contents" ? "Collection contents"
      // The toast names what actually went, which for a selection is the only
      // way to say it: "Selection" would be true of one marker and of a tree.
      : type === "selection" ? [
        folders.length ? `${folders.length} collection${folders.length === 1 ? "" : "s"}` : null,
        members.length ? `${members.length} feature${members.length === 1 ? "" : "s"}` : null,
      ].filter(Boolean).join(" and ")
      : "Marker";
    // ms = 0: the pending-delete timer above owns this toast's lifetime, but it
    // still has to cancel any auto-clear left over from an earlier message.
    showToast({
      text: `${label} deleted`,
      action: { label: "Undo", onClick: undoPendingDelete },
      __undo: token,
    }, 0);
  };

  const pendingImportRef = useRef(null);

  const undoPendingImport = () => {
    const pending = pendingImportRef.current;
    if (!pending) return;
    if (pending.timerId) clearTimeout(pending.timerId);
    pendingImportRef.current = null;
    pending.paths.forEach((p) => performDeletePath(p));
    pending.markers.forEach((m) => performDeleteMarker(m));
    // Take the import's folder down with it — but only once nothing is left in
    // it. One link can queue several imports into the same folder, and a
    // feature pointing at a folder that no longer exists would show in neither
    // the root list nor any folder. A sub-folder counts: the create row works
    // inside a folder, so one can be made here inside the undo window.
    // The payload's own folders go first, deepest last out of the array, so the
    // wrapper below can find itself empty. Without this an undone import left
    // empty folders behind and the wrapper could never be removed.
    if (pending.collections?.length) {
      const doomed = new Set(pending.collections);
      collectionsRef.current = collectionsRef.current.filter((c) => !doomed.has(c));
      setOpenCollectionId((cur) => (
        pending.collections.some((c) => c._id === cur) ? (pending.collection?._id ?? null) : cur
      ));
    }
    if (pending.collection) {
      const { markers, paths } = collectionMembers(pending.collection._id);
      if (markers.length === 0
        && paths.length === 0
        && childCollections(pending.collection._id).length === 0) {
        collectionsRef.current = collectionsRef.current.filter((c) => c !== pending.collection);
        setOpenCollectionId((cur) => (cur === pending.collection._id ? null : cur));
      }
    }
    if (pending.lockToggled) {
      featuresLockedRef.current = false;
      setFeaturesLocked(false);
      mapRef.current?.getContainer().classList.remove("features-locked");
    }
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
    setToastMsg(null);
  };

  const commitPendingImport = () => {
    const pending = pendingImportRef.current;
    if (!pending) return;
    if (pending.timerId) clearTimeout(pending.timerId);
    pendingImportRef.current = null;
    setToastMsg((cur) =>
      cur && typeof cur === "object" && cur.__undo === pending.token ? null : cur
    );
  };
  commitPendingImportRef.current = commitPendingImport;

  useEffect(() => () => {
    if (pendingImportRef.current) clearTimeout(pendingImportRef.current.timerId);
  }, []);

  // "Path created" / "… duplicated" toast with a grace period. Everything is
  // saved the moment it exists, so the only thing left to take back is what was
  // just made — Undo removes it outright, the way an undone import does. Takes
  // sets rather than one feature so a duplicated folder — now a whole subtree
  // of them — and its copied contents undo together instead of needing a second
  // mechanism.
  const pendingCreateRef = useRef(null);

  const undoPendingCreate = () => {
    const pending = pendingCreateRef.current;
    if (!pending) return;
    clearTimeout(pending.timerId);
    pendingCreateRef.current = null;
    // Paths first: a path's sights are markers, and deleting the path takes
    // them with it.
    pending.paths.forEach((p) => performDeletePath(p));
    pending.markers.forEach((m) => performDeleteMarker(m));
    if (pending.collections?.length) {
      // A duplicated folder is a whole subtree, so this takes a set. The user
      // can have drilled into the copy during the window, so the list must not
      // be left standing in a folder that has just been removed.
      const doomed = new Set(pending.collections);
      collectionsRef.current = collectionsRef.current.filter((c) => !doomed.has(c));
      const doomedIds = new Set(pending.collections.map((c) => c._id));
      const fallback = pending.collections[0]._parentId ?? null;
      setOpenCollectionId((cur) => (cur && doomedIds.has(cur) ? fallback : cur));
    }
    // Deleting a feature does not clear the selection, so a panel showing what
    // was just removed has to be sent somewhere: back to the original for a
    // duplicate, closed for anything else. A panel on an unrelated feature is
    // left alone.
    const removed = [...pending.paths, ...pending.markers];
    setSelectedFeature((cur) => {
      if (!cur) return cur;
      const shown = cur.type === "path" ? cur.path : cur.marker;
      return removed.includes(shown) ? pending.restore ?? null : cur;
    });
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
    setToastMsg(null);
  };

  const queueCreateUndo = ({ markers = [], paths = [], collections = [], text, restore = null }) => {
    if (!markers.length && !paths.length && !collections.length) return;
    if (pendingCreateRef.current) clearTimeout(pendingCreateRef.current.timerId);
    const token = Symbol("undoCreate");
    const timerId = setTimeout(() => {
      if (pendingCreateRef.current?.token !== token) return;
      pendingCreateRef.current = null;
      setToastMsg((cur) => (cur && typeof cur === "object" && cur.__undo === token ? null : cur));
    }, UNDO_MS);
    pendingCreateRef.current = { markers, paths, collections, timerId, token, restore };
    showToast({
      text,
      action: { label: "Undo", onClick: undoPendingCreate },
      __undo: token,
    }, 0);
  };

  useEffect(() => () => {
    if (pendingCreateRef.current) clearTimeout(pendingCreateRef.current.timerId);
  }, []);

  const captureImportDiff = (beforeM, beforeP) => {
    const newMarkers = markersRef.current.filter((m) => !beforeM.has(m));
    const newPaths = pathsRef.current.filter((p) => !beforeP.has(p));
    const sightSet = new Set(newPaths.flatMap((p) => p.sights || []));
    return { markers: newMarkers.filter((m) => !sightSet.has(m)), paths: newPaths };
  };

  const queueImportUndo = ({ markers, paths, lockToggled, text, collection, collections = [] }) => {
    // Single-slot by design: a new import forfeits the previous one's Undo
    // affordance (the pending features are committed, not lost). Matches the
    // menu and file imports, and the toast only has room for one.
    if (pendingImportRef.current) commitPendingImport();
    const token = Symbol("undoImport");
    // The same UNDO_MS grace period as every other undoable action: the toast
    // goes by itself, and the Undo with it. Dismissing it early commits too.
    const timerId = setTimeout(() => {
      if (pendingImportRef.current?.token === token) commitPendingImportRef.current?.();
    }, UNDO_MS);
    pendingImportRef.current = { markers, paths, lockToggled, timerId, token, collection, collections };
    // The import is stored as it lands — there is nothing to confirm, only
    // something to take back. Filed in its own folder first, so the whole
    // import can be found and removed as a unit.
    // A payload that carried its OWN folders keeps them: those are re-parented
    // under the wrapper, and only the features the payload left unfiled are
    // filed directly into it. Overwriting _collectionId here would flatten the
    // tree the materializer just rebuilt.
    if (collection) {
      for (const c of collections) {
        if (!c._parentId) c._parentId = collection._id;
      }
    }
    for (const feature of [...markers, ...paths]) {
      if (collection && !feature._collectionId) feature._collectionId = collection._id;
      if (!feature._id) feature._id = generateFeatureId();
    }
    // The list follows the import into its folder. The map only draws the
    // folder it is standing in, and an import always files itself in a fresh
    // root folder — so without this the features would land out of sight,
    // whether the user was inside another folder or at the root, and the toast
    // would be announcing something invisible.
    if (collection) setOpenCollectionId(collection._id);
    if (hydrationDoneRef.current) persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
    // Drop the import params now that the features are stored, or a reload
    // would import a second copy on top of them.
    if (window.location.search || window.location.hash) {
      window.history.replaceState({}, "", window.location.pathname);
    }
    showToast({
      text,
      action: { label: "Undo", onClick: undoPendingImport },
      __undo: token,
    }, UNDO_MS);
  };

  /**
   * Import the features encoded in a RontoMap share link.
   *
   * mode "boot":    the document was loaded WITH the link. The camera is already
   *                 baked into the mapboxgl.Map constructor, and
   *                 hydrateSavedFeatures runs right after us.
   * mode "runtime": a deep link was handed to an already-running page (Android
   *                 onNewIntent -> MainActivity.injectLinkOpen). Nothing else
   *                 runs, so we own the camera — and we must NOT hydrate, which
   *                 would duplicate every bookmarked feature. Hydration stays in
   *                 the setup effect precisely so this can't reach it.
   *
   * @param {string} search  raw, still percent-encoded query ("?a=b" or "a=b")
   * @param {string} hash    raw, still percent-encoded fragment ("#x" or "x")
   * @param {"boot"|"runtime"} mode
   */
  // target "source": the link opens in the Link view (the app was opened with
  // it). target "save": it is saved at once in an import folder with Undo (the
  // Add menu's "Import features by link").
  const importFromLink = ({ search = "", hash = "", mode = "boot", target = "source" }) => {
    const link = makeLinkSource(search, hash);
    const createMarker = createMarkerRef.current;
    if (!createMarker || !mapRef.current) return;

    // Shared failure handler for import-from-link: toast only, URL is preserved.
    // Suppressed in embedded mode.
    const onLinkImportFailed = () => {
      if (isEmbeddedRef.current) return;
      showToast("Failed to import from link.", 3000);
    };

    // "style.load" rather than "load": the app calls setStyle during startup and
    // on every style switch, and "load" only ever fires once — a runtime link
    // arriving after a switch would wait on it forever. Time-boxed like the
    // file-open handler so a style that never loads fails loudly instead.
    const whenStyleReady = (fn) => {
      const map = mapRef.current;
      if (!map) return;
      if (map.isStyleLoaded()) {
        fn();
        return;
      }

      // "style.load" is one-shot, and this helper has more than one caller:
      // the features named by the URL land first, then an embedding page's
      // set-features arrives over postMessage. Whoever runs second attaches
      // after the event has already fired and then waits for one that never
      // comes again, so it used to sit out the whole 10s fallback. Measured
      // offline on a phone: two waits, one starting at 0.5s that "style.load"
      // released, and one starting at 1.75s that did not fire until 12.2s -
      // on a map that had been drawable since 1.0s. "styledata" keeps firing
      // while a style settles, so it still reaches a late listener, and the
      // poll covers a style that goes quiet without emitting either. The
      // timeout stays as the last resort it was always meant to be.
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        map.off("styledata", check);
        fn();
      };
      // isStyleLoaded() can read true for a moment while a style is still
      // settling. Require it to hold for a beat before believing it.
      let steadySince = 0;
      const check = () => {
        if (!map.isStyleLoaded()) {
          steadySince = 0;
          return;
        }
        if (steadySince === 0) {
          steadySince = performance.now();
          return;
        }
        if (performance.now() - steadySince >= 300) finish();
      };

      map.on("styledata", check);
      map.once("style.load", finish);
      const poll = setInterval(check, 100);
      const timer = setTimeout(finish, 10000);
    };

    // One link is one opened source, however many of marker / path / collection
    // it carries, so its branches share it. Created on first use, so a link
    // that turns out to carry nothing leaves whatever was open alone.
    let linkCollection = null;
    const getLinkCollection = () => {
      if (!linkCollection) {
        linkCollection = target === "save"
          ? createImportCollection()
          : openSourceCollection({ kind: "link", label: "Link" });
      }
      return linkCollection;
    };

    // Shared tail for all three branches.
    const finishLinkImport = (beforeM, beforeP, text, collections = []) => {
      // Captured BEFORE locking: lockToggled must describe whether THIS import
      // flipped the lock, so undoing a second import can't globally unlock what
      // the first one legitimately locked.
      const wasLocked = featuresLockedRef.current;
      lockAllFeatures();
      syncLabelsNow();
      if (isEmbeddedRef.current) return;
      const diff = captureImportDiff(beforeM, beforeP);
      if (target === "save") {
        const hasFeatures = diff.markers.length + diff.paths.length > 0;
        queueImportUndo({
          ...diff,
          lockToggled: !wasLocked,
          text,
          collections,
          collection: hasFeatures ? getLinkCollection() : null,
        });
        return;
      }
      // A link that brought nothing leaves whatever was open where it was.
      if (diff.markers.length + diff.paths.length === 0 && !collections.length) return;
      fileIntoOpenedSource({ ...diff, collections, source: getLinkCollection(), text });
    };

    if (mode === "runtime") flyToLinkCamera(link);

    // Recreate single marker from URL params
    const markerParam = link.get("marker");
    if (markerParam) {
      const parts = markerParam.split("-");
      const markerLat = parseFloat(parts[0]);
      const markerLng = parseFloat(parts[1]);
      if (!isNaN(markerLat) && !isNaN(markerLng)) {
        const beforeM = new Set(markersRef.current);
        const beforeP = new Set(pathsRef.current);
        const m = createMarker([markerLng, markerLat]);
        const topName = link.get("name");
        const topDesc = link.get("description");
        // New spec: name / description in top-level params.
        // Legacy: name embedded as 3rd+ hyphen-joined segment of `marker=`.
        // No decode here — link.get goes through URLSearchParams, which has
        // already percent-decoded the whole value.
        const markerName = topName != null
          ? topName
          : parts.length > 2 ? parts.slice(2).join("-") : "";
        if (markerName) {
          m._markerName = markerName;
          updateMarkerLabel(m);
        }
        if (topDesc) m._description = topDesc;
        finishLinkImport(beforeM, beforeP, "Imported 1 marker.");
      } else {
        onLinkImportFailed();
      }
    }

    // Recreate path from URL hash (vertex polyline + optional extras blob).
    // Deferred until the map style is loaded — materializePathFromShape calls
    // ensurePathLayer → map.addSource/addLayer, which throw "Style is not done
    // loading" if invoked before the style is ready.
    const runPathFromHash = () => {
      const rawHash = link.rawHash ? decodeURIComponent(link.rawHash) : "";
      // Path intent is signaled by the `path` query param; hash carries the polyline.
      const pathIntent = link.has("path");
      if (!rawHash) {
        if (pathIntent) onLinkImportFailed();
        return;
      }
      const sepIdx = rawHash.indexOf("!");
      const vertexPolyStr = sepIdx >= 0 ? rawHash.slice(0, sepIdx) : rawHash;
      const extrasStr = sepIdx >= 0 ? rawHash.slice(sepIdx + 1) : "";

      let decodedVerts = null;
      try {
        decodedVerts = polyline.decode(vertexPolyStr);
      } catch {
        decodedVerts = null;
      }

      let extras = {};
      if (extrasStr) {
        try {
          extras = JSON.parse(b64uDecode(extrasStr));
        } catch {
          extras = {};
        }
      }

      if (decodedVerts && decodedVerts.length >= 2) {
        const forceSet = new Set(extras.fi || []);
        const coords = decodedVerts.map(([lat, lng], i) => ({
          long: lng,
          lat,
          ...(forceSet.has(i) ? { force: true } : {}),
        }));

        const sightParams = link.raw("sight");
        const sights = sightParams
          .map((s) => {
            const parts = s.split("-");
            const segIdx = parseInt(parts[0]);
            const t = parseFloat(parts[1]);
            if (Number.isNaN(segIdx) || Number.isNaN(t)) return null;
            // New spec: segIdx-t-<encName>-<encDesc>, with hyphens inside name/desc
            // escaped as %2D so split("-") gives at most 4 parts.
            // Legacy: segIdx-t-<encName> where encName may contain literal hyphens →
            // parts.length > 4 means legacy; join everything from index 2.
            let name;
            let description;
            if (parts.length <= 2) {
              // no extra slots
            } else if (parts.length === 3) {
              name = safeDecode(parts[2]) || undefined;
            } else if (parts.length === 4) {
              name = safeDecode(parts[2]) || undefined;
              description = safeDecode(parts[3]) || undefined;
            } else {
              name = safeDecode(parts.slice(2).join("-")) || undefined;
            }
            return {
              segmentIndex: segIdx,
              t,
              ...(name ? { name } : {}),
              ...(description ? { description } : {}),
            };
          })
          .filter(Boolean);

        let snappedSegments;
        if (Array.isArray(extras.sn)) {
          snappedSegments = extras.sn.map(([code, poly]) => ({
            type: CODE_TO_SEG_TYPE[code] || code,
            coords: polyline.decode(poly).map(([lat, lng]) => [lng, lat]),
          }));
        }

        const roadSnapParam = link.get("road_snap");
        // New spec: name / description in top-level params.
        // Legacy: name was emitted as `path=<encName>`.
        const topName = link.get("name");
        const legacyPathName = link.get("path");
        const pathName = topName != null && topName !== ""
          ? topName
          : legacyPathName ? legacyPathName : undefined;
        const pathDesc = link.get("description") || undefined;
        const entry = {
          coords,
          name: pathName,
          description: pathDesc,
          roadSnap: roadSnapParam && roadSnapParam !== "free" ? roadSnapParam : undefined,
          isCircuit: link.get("is_circuit") === "true",
          closingForced: extras.cf === true,
          snappedSegments,
          routeDistance: extras.rd ?? undefined,
          routeDuration: extras.rt ?? undefined,
          sights: sights.length ? sights : undefined,
        };

        const beforeM = new Set(markersRef.current);
        const beforeP = new Set(pathsRef.current);
        materializePathFromShape(entry, {
          createMarker,
          pathHelpersRef,
          updateMarkerLabel,
          deserializeSnappedSegments,
          pathsRef,
        });

        const nSights = sights.length;
        const sightStr = nSights > 0 ? ` with ${nSights} sight${nSights > 1 ? "s" : ""}` : "";
        finishLinkImport(beforeM, beforeP, `Imported 1 path${sightStr}.`);
      } else if (pathIntent) {
        onLinkImportFailed();
      }
    };
    whenStyleReady(runPathFromHash);

    // Recreate markers from a Firebase features collection
    const featuresCollectionId = link.get("features_collection");
    if (featuresCollectionId) {
      const failImport = () => {
        onLinkImportFailed();
        postEmbedReady();
      };
      const drawLinkFeatures = (data) => {
        // The fetch can outrun the style; materializing before it is ready
        // throws "Style is not done loading" out of ensurePathLayer.
        whenStyleReady(() => {
          const beforeM = new Set(markersRef.current);
          const beforeP = new Set(pathsRef.current);
          // Not in an embed: there is no features list in one, so a tree would
          // be built and never seen - and set-features wipes everything anyway.
          const result = materializeFeatures(data, {
            createMarker, pathHelpersRef, updateMarkerLabel, deserializeSnappedSegments, pathsRef,
            ...(isEmbeddedRef.current ? {} : { createCollection: createImportedCollectionRef.current }),
          });
          const parts = [];
          if (result.markerCount > 0) parts.push(`${result.markerCount} marker${result.markerCount > 1 ? "s" : ""}`);
          if (result.pathCount > 0) parts.push(`${result.pathCount} path${result.pathCount > 1 ? "s" : ""}`);
          let msg = parts.length ? `Imported ${parts.join(", ")}.` : "Imported 0 features.";
          if (result.skipped > 0) msg += ` ${result.skipped} skipped.`;
          // A shared tracing record comes with its feature, to be looked at:
          // only when the link is OPENED, never when it is imported straight
          // into the user's own features.
          const shownTrace = data.sharedTrace && target !== "save" && !isEmbeddedRef.current
            ? attachSharedTraces(data, beforeM, beforeP)
            : null;
          finishLinkImport(beforeM, beforeP, msg, result.collections || []);
          if (shownTrace) {
            // After the features list has taken the panel: the shared
            // feature opens instead, its tracing data unfolded, the record's
            // chart showing.
            setTimeout(() => {
              revealTraceRecordRef.current = shownTrace.recId;
              revealTraceChartRef.current = shownTrace.chart ? shownTrace.recId : null;
              setOpenFeaturesList(false);
              setSelectedFeature(shownTrace.feature);
            }, 0);
          }
          // The features are on the map now, so a page waiting on ready can
          // ask for one of them straight away.
          postEmbedReady();
        });
      };

      if (isEmbeddedRef.current) {
        // Drawn from the cache at once, then swapped in place if the server
        // has something newer. Standalone keeps the single read below: its
        // import is undoable, and a later swap would pull it out from under
        // the undo toast.
        let drawn = false;
        loadFeaturesCollection(
          featuresCollectionId,
          (data) => {
            if (!drawn) {
              drawn = true;
              drawLinkFeatures(data);
            } else {
              replaceEmbeddedFeaturesRef.current?.(featuresCollectionId, data);
            }
          },
          failImport,
        );
      } else {
        readFeaturesCollection(featuresCollectionId)
          .then((snap) => (snap.exists() ? drawLinkFeatures(snap.data()) : failImport()))
          .catch(failImport);
      }
    }
  };
  importFromLinkRef.current = importFromLink;

  const handleDeleteMarker = (target) => {
    const marker = target || markerMenu?.marker;
    if (!marker) return;
    const type = marker._sightPath ? "sight" : "marker";
    if (!target) setMarkerMenu(null);
    queueDelete(marker, type);
  };

  // Same operation as the panel's "Detach sight", just reached from the marker
  // menu — defined below in this component, so it is bound by the time a click
  // can run this handler.
  const handleDetachSight = () => {
    const marker = markerMenu?.marker;
    if (!marker) return;
    handleFeatureDetachSight(marker);
    setMarkerMenu(null);
  };

  const confirmAttachSight = () => {
    const pending = pendingAttachSightRef.current;
    if (!pending) return;
    const { marker, path } = pending;
    pendingAttachSightRef.current = null;
    const h = pathHelpersRef.current;
    const pos = marker.getLngLat();
    const snap = h.snapToPath(path, [pos.lng, pos.lat]);
    const sightPos = h.getSightPos(path, { _segmentIndex: snap.segmentIndex, _t: snap.t });
    // Replace marker with sight
    const name = marker._markerName;
    // From the lock, not from the old pin: a selected row or an open panel
    // makes a sight movable only for as long as it is selected.
    const draggable = !featuresLockedRef.current;
    const description = marker._description;
    const hidden = !!marker._hidden;
    marker.remove();
    markersRef.current = markersRef.current.filter((m) => m !== marker);
    const newMarker = createMarkerRef.current(sightPos, "#0091ff");
    h.applySightColors(newMarker, path);
    newMarker._sightPath = path;
    newMarker._segmentIndex = snap.segmentIndex;
    newMarker._t = snap.t;
    if (description) newMarker._description = description;
    if (hidden) newMarker._hidden = true;
    if (name) {
      newMarker._markerName = name;
      updateMarkerLabel(newMarker);
    }
    newMarker.on("drag", () => {
      if (!newMarker._sightPath) return;
      const p = newMarker.getLngLat(),
        lngLat = [p.lng, p.lat];
      const s = h.snapToPath(newMarker._sightPath, lngLat);
      newMarker._segmentIndex = s.segmentIndex;
      newMarker._t = s.t;
      const line = h.getRenderedLine(newMarker._sightPath);
      newMarker.setLngLat(h.closestPointOnLine(line, lngLat));
    });
    if (!draggable) newMarker.setDraggable(false);
    if (!path.sights) path.sights = [];
    path.sights.push(newMarker);
    // The path gained a sight and the marker's own entry has to go — it lives
    // inside the path now.
    persistSavedFeaturesRef.current?.();
    if (selectedFeatureRef.current?.type === "marker" && selectedFeatureRef.current.marker === marker) {
      setSelectedFeature({ type: "marker", marker: newMarker });
    }
    if (selectedFeatureListRef === marker) setSelectedFeatureListRef(newMarker);
    bumpFeaturesVersion();
  };

  const handleSetNameMarker = (target) => {
    const marker = target || markerMenu?.marker;
    if (!marker) return;
    namingTargetRef.current = { type: "marker", target: marker };
    if (!target) setMarkerMenu(null);
    setNameAlert(true);
  };

  const openRenameFromListItem = (item) => {
    if (!item?.ref) return;
    if (item.type === "collection") {
      namingTargetRef.current = { type: "collection", target: item.ref };
    } else if (item.type === "path") {
      namingTargetRef.current = { type: "path", target: item.ref };
    } else {
      namingTargetRef.current = { type: "marker", target: item.ref };
    }
    setNameAlert(true);
  };

  // Each import gets its own folder, so a bulk import can be found and removed
  // as a unit. Deliberately not handleCreateCollection: that one opens the
  // naming dialog, and an import names itself. Same-day imports are numbered
  // rather than merged.
  //
  // Filed at the root whatever folder the list is showing, for the reason a
  // finished recording is: an import arrives from outside the app — the side
  // menu, a link, possibly at boot before the list has ever been opened — so
  // the one obvious place to find it beats wherever the user happened to stand.
  // It also keeps the same-day "(2)" numbering meaning one thing.
  // A folder carried by an imported payload. Named by the file, not dated: the
  // dated one is the wrapper every import lands in, and these go inside it.
  // Fresh local ids, so importing the same file twice makes two trees rather
  // than merging into one.
  const createImportedCollection = ({ name, description }) => {
    const collection = {
      _id: generateFeatureId(),
      name: name || "",
      _isCollection: true,
      createdAt: Date.now(),
      ...(description ? { _description: description } : {}),
    };
    collectionsRef.current.push(collection);
    return collection;
  };

  const createImportCollection = () => {
    // While a link or file is open, the root is out of view, so the import's
    // folder goes inside the opened source and travels with it.
    const parentId = getOpenedSource()?._id ?? null;
    const collection = {
      _id: generateFeatureId(),
      name: uniqueName(
        `Imported on ${formatDateYMD(new Date())}`,
        childCollections(parentId).map((c) => c.name || ""),
      ),
      _isCollection: true,
      createdAt: Date.now(),
      ...(parentId ? { _parentId: parentId } : {}),
    };
    collectionsRef.current.push(collection);
    return collection;
  };

  // === Opened source (a link or file the app was opened with) ===
  //
  // What a link or an opened file carries is looked at before it is kept. It
  // lives in one root collection marked _openedSource, and the features list
  // stands inside it in place of the root: the list and the map only show the
  // folder being stood in, so the user's own features are out of view until
  // the source is imported. It is saved with everything else, so it survives a
  // reload, and the next link or file replaces it.
  const getOpenedSource = () =>
    collectionsRef.current.find((c) => c._openedSource && !c._pendingDelete) || null;

  // Runs right after hydration: back into the collection the list was last
  // standing in, if it still exists. When a link or file the app was opened
  // with is showing, that view stays, and the remembered collection becomes
  // where its "Discard and return" goes back to.
  const restoreOpenCollection = () => {
    let id = null;
    try {
      id = localStorage.getItem(OPEN_COLLECTION_KEY);
    } catch {
      return;
    }
    if (!id || !collectionsRef.current.some((c) => c._id === id && !c._pendingDelete)) return;
    const source = getOpenedSource();
    if (source) {
      if (source._id !== id && !source._openedSource.returnTo
        && collectionPath(id)[0]?._id !== source._id) {
        source._openedSource.returnTo = id;
      }
      return;
    }
    openCollectionIdRef.current = id;
    setOpenCollectionId(id);
  };
  restoreOpenCollectionRef.current = restoreOpenCollection;

  // Replaces whatever source is open with a new, empty one.
  const openSourceCollection = ({ kind, label }) => {
    const old = getOpenedSource();
    // Where "Discard and return" goes back to: the user's own folder that was
    // open before any link or file took over the list. A source replacing
    // another hands that folder on rather than pointing at the old source.
    const returnTo = old ? old._openedSource.returnTo ?? null : openCollectionIdRef.current ?? null;
    if (old) {
      const { markers, paths } = subtreeFeatures(old._id);
      performDeleteCollection({
        target: old,
        cascade: true,
        members: [...paths, ...markers],
        folders: collectionSubtree(old._id),
      });
    }
    const collection = {
      _id: generateFeatureId(),
      name: label || "",
      _isCollection: true,
      createdAt: Date.now(),
      _openedSource: { kind, label: label || "", ...(returnTo ? { returnTo } : {}) },
    };
    collectionsRef.current.push(collection);
    return collection;
  };

  // Files what a link or file brought into its source and shows it there.
  // Folders the payload carried keep their own tree; only its top level is
  // hung under the source.
  const fileIntoOpenedSource = ({ markers, paths, collections = [], source, text }) => {
    for (const c of collections) {
      if (!c._parentId) c._parentId = source._id;
    }
    for (const feature of [...markers, ...paths]) {
      if (!feature._collectionId) feature._collectionId = source._id;
      if (!feature._id) feature._id = generateFeatureId();
    }
    setOpenCollectionId(source._id);
    // A panel left open on something else (a feature's details, the offline
    // maps) gives way to the list, now standing in what was opened, so it can
    // be looked at and imported.
    if (selectedFeatureRef.current || showOfflineMapsPanelRef.current) {
      setSkipPanelAnim(true);
      setSelectedFeature(null);
      setShowOfflineMapsPanel(false);
      setOpenFeaturesList(true);
    }
    if (hydrationDoneRef.current) persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
    // The source is saved now, so the params would only bring a second copy
    // on the next reload.
    if (window.location.search || window.location.hash) {
      window.history.replaceState({}, "", window.location.pathname);
    }
    // The messages are built by the import code they share with the menu's
    // import; here nothing is imported yet, only opened.
    if (text) showToast(text.replace(/^Imported\b/, "Opened"), 3000);
  };

  const defaultImportFolderName = () =>
    uniqueName(
      `Imported on ${formatDateYMD(new Date())}`,
      childCollections(null).filter((c) => !c._openedSource).map((c) => c.name || ""),
    );

  // Undo takes back what the import brought: the imported markers, paths and
  // folders are deleted, and the view stays at the root - the link or file is
  // not reopened.
  const finishOpenedSourceImport = (text, { markers = [], paths = [], folders = [] }) => {
    setSelectedFeatureListRef(null);
    setOpenCollectionId(null);
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
    const undo = () => {
      setToastMsg(null);
      // Folders with everything in them; paths before markers, since
      // performDeletePath also strips its sights out of markersRef.
      for (const folder of folders) {
        if (!collectionsRef.current.includes(folder)) continue;
        const inside = subtreeFeatures(folder._id);
        performDeleteCollection({
          target: folder,
          cascade: true,
          members: [...inside.paths, ...inside.markers],
          folders: collectionSubtree(folder._id),
        });
      }
      paths.filter((p) => pathsRef.current.includes(p)).forEach((p) => performDeletePath(p));
      markers.filter((m) => markersRef.current.includes(m)).forEach((m) => performDeleteMarker(m));
      persistSavedFeaturesRef.current?.();
      bumpFeaturesVersion();
    };
    showToast({ text, action: { label: "Undo", onClick: undo } }, UNDO_MS);
  };

  // Save to root: the source's direct contents move to the root, loose, and
  // the source itself goes.
  // Tracing data that came with a shared link is only ever looked at: what
  // is imported from an opened link keeps its features, never their records.
  const stripOpenedTraces = (source) => {
    const { markers, paths } = subtreeFeatures(source._id);
    const strip = (f) => { delete f._traces; delete f._sharedTraces; };
    markers.forEach(strip);
    paths.forEach((p) => { strip(p); (p.sights || []).forEach(strip); });
  };

  const importOpenedSourceToRoot = () => {
    const source = getOpenedSource();
    if (!source) return;
    stripOpenedTraces(source);
    const markers = markersRef.current.filter((m) => !m._sightPath && m._collectionId === source._id);
    const paths = pathsRef.current.filter((p) => p._collectionId === source._id);
    const folders = collectionsRef.current.filter((c) => c._parentId === source._id);
    markers.forEach((m) => { delete m._collectionId; });
    paths.forEach((p) => { delete p._collectionId; });
    folders.forEach((c) => { delete c._parentId; });
    collectionsRef.current = collectionsRef.current.filter((c) => c !== source);
    finishOpenedSourceImport("Imported to root.", { markers, paths, folders });
  };

  // Save in a folder: the source simply becomes an ordinary root folder.
  const importOpenedSourceToFolder = (name) => {
    const source = getOpenedSource();
    if (!source) return;
    stripOpenedTraces(source);
    source.name = name;
    delete source._openedSource;
    finishOpenedSourceImport(`Imported to "${name}".`, { folders: [source] });
  };

  // Leaving without keeping anything: the opened link or file and everything
  // in it go, and the list is back in the folder that was open before it -
  // or at the root if that folder has gone since.
  const discardOpenedSource = () => {
    const source = getOpenedSource();
    if (!source) return;
    const returnTo = source._openedSource.returnTo;
    const back = returnTo && collectionsRef.current.some((c) => c._id === returnTo && !c._pendingDelete)
      ? returnTo
      : null;
    const { markers, paths } = subtreeFeatures(source._id);
    performDeleteCollection({
      target: source,
      cascade: true,
      members: [...paths, ...markers],
      folders: collectionSubtree(source._id),
    });
    setSelectedFeatureListRef(null);
    setOpenCollectionId(back);
  };

  // Import mode's Import: keep what the link or file brought, loose at the
  // root or in a folder of its own.
  const handleImportOpenedSourceChooser = () => {
    setChooser({
      title: "Import",
      cancelText: "Cancel",
      options: [
        { text: "Save to root", run: importOpenedSourceToRoot },
        { text: "Save in folder", run: () => setImportFolderAlert(true) },
      ],
    });
  };

  // Import mode's Close: throwing the opened link or file away is asked first.
  const handleCloseImport = () => {
    setChooser({
      title: "Discard imported features?",
      cancelText: "Cancel",
      options: [{ text: "Discard", role: "destructive", run: discardOpenedSource }],
    });
  };

  // === Duplicating features ===
  //
  // collect* -> materializeFeatures is the clone engine: it round-trips a live
  // feature into a new one with fresh layer ids. Four fields it does not carry
  // are handled deliberately here:
  //   _traces            left behind on purpose — a record describes one walk of
  //                      the original, and copying it would also lock the copy
  //                      against editing
  //   _collectionId      taken from the SOURCE, so the copy lands in the same
  //                      folder (not fileInActiveCollection, which reads the
  //                      folder the list happens to be showing)
  //   _parentId          taken from the SOURCE too: a copied folder is a
  //                      sibling of its original, not a child of the open one
  //   _pathRecordingMode copied — it is the path's Foot/Bike/Car label
  //   _hidden            NOT copied — a copy sits exactly on its original, so a
  //                      visible one is the only thing that makes duplicating a
  //                      hidden feature legible
  createImportedCollectionRef.current = createImportedCollection;

  const materializeDeps = () => ({
    createMarker: createMarkerRef.current,
    pathHelpersRef,
    updateMarkerLabel,
    deserializeSnappedSegments,
    pathsRef,
    // Folders are rebuilt wherever a payload carries them. Left out of the
    // embedded paths: an embed has no features list to show a tree in.
    createCollection: createImportedCollection,
  });
  materializeDepsRef.current = materializeDeps;

  // The new objects are found by diffing the refs, the same way an import does —
  // materializeFeatures reports counts, not the features it made.
  const materializeAndDiff = (data) => {
    const beforeM = new Set(markersRef.current);
    const beforeP = new Set(pathsRef.current);
    materializeFeatures(data, materializeDeps());
    return captureImportDiff(beforeM, beforeP);
  };

  const siblingNames = (list) => list.map((f) => f._markerName || f.name || "");

  // `intoCollectionId` left out means "beside the original"; passed as null it
  // means the ROOT, which the selection's Copy needs - hence the undefined
  // check rather than ??.
  const duplicateMarker = (src, intoCollectionId) => {
    const { markers } = materializeAndDiff(collectMarker(src));
    const copy = markers[0];
    if (!copy) return null;
    const collectionId = intoCollectionId === undefined
      ? (src._collectionId ?? null)
      : intoCollectionId;
    // Only a named original gets a numbered copy: inventing "Marker (2)" for an
    // unnamed one would name a feature the user never named.
    if (src._markerName) {
      copy._markerName = uniqueName(
        src._markerName,
        siblingNames(markersRef.current.filter((m) => !m._sightPath && (m._collectionId ?? null) === collectionId)),
      );
      updateMarkerLabel(copy);
    }
    if (collectionId) copy._collectionId = collectionId;
    copy._id = generateFeatureId();
    return copy;
  };

  const duplicatePath = (src, intoCollectionId) => {
    const data = collectPath(src, serializeSnappedSegments);
    // serializeSnappedSegments RDP-simplifies a snapped route at ~5 m, which is
    // visible. Hand the materializer the runtime form instead — it sniffs for it
    // and uses it as-is — so the copy traces the same roads as the original.
    if (src.snappedSegments?.length) {
      data.paths[0].snappedSegments = src.snappedSegments.map((seg) => ({
        type: seg.type,
        coords: seg.coords.map((c) => [...c]),
      }));
    }
    const { paths } = materializeAndDiff(data);
    const copy = paths[0];
    if (!copy) return null;
    const collectionId = intoCollectionId === undefined
      ? (src._collectionId ?? null)
      : intoCollectionId;
    copy.name = uniqueName(
      src.name || "Path",
      siblingNames(pathsRef.current.filter((p) => (p._collectionId ?? null) === collectionId)),
    );
    if (collectionId) copy._collectionId = collectionId;
    if (src._pathRecordingMode) copy._pathRecordingMode = src._pathRecordingMode;
    copy._id = generateFeatureId();
    return copy;
  };

  // A sight is not a feature of its own in the interchange — it is persisted
  // inside its path — so this replays handleAddSight's creation block at the
  // source's position instead of going through collect*.
  const duplicateSight = (src) => {
    const path = src._sightPath;
    if (!path) return null;
    const h = pathHelpersRef.current;
    const pos = h.getSightPos(path, { _segmentIndex: src._segmentIndex, _t: src._t });
    const copy = createMarkerRef.current(pos, "#0091ff");
    h.applySightColors(copy, path);
    copy._sightPath = path;
    copy._segmentIndex = src._segmentIndex;
    copy._t = src._t;
    if (src._markerName) {
      copy._markerName = uniqueName(src._markerName, siblingNames(path.sights || []));
      updateMarkerLabel(copy);
    }
    if (src._description) copy._description = src._description;
    copy.on("drag", () => {
      if (!copy._sightPath) return;
      const p = copy.getLngLat(),
        lngLat = [p.lng, p.lat];
      const snap = h.snapToPath(copy._sightPath, lngLat);
      copy._segmentIndex = snap.segmentIndex;
      copy._t = snap.t;
      const line = h.getRenderedLine(copy._sightPath);
      copy.setLngLat(h.closestPointOnLine(line, lngLat));
    });
    if (featuresLockedRef.current) copy.setDraggable(false);
    if (!path.sights) path.sights = [];
    path.sights.push(copy);
    return copy;
  };

  // Copies the folder and everything under it. Parents before children, which
  // is collectionSubtree's order, so each copy can look its new parent up by
  // the source id it was copied from. The subtree is snapshotted before the
  // first push, so iterating while pushing into collectionsRef can neither grow
  // the walk nor let collectionMembers pick up a copy — a copy's members always
  // carry the copy's id.
  const duplicateCollection = (src) => {
    // An object rather than a Map: the component is named Map, so the global is
    // shadowed module-wide (see applyFeatureVisibility).
    const copies = Object.create(null);
    const collections = [];
    const markers = [];
    const paths = [];
    for (const node of collectionSubtree(src._id)) {
      const isRoot = node === src;
      const parentCopy = isRoot ? null : copies[node._parentId];
      // Only a ring the hydrate repair missed reaches this; skip it rather than
      // file a stray copy at the root.
      if (!isRoot && !parentCopy) continue;
      const collection = {
        _id: generateFeatureId(),
        // The copied folder competes for its name with its siblings; everything
        // deeper lands in a folder that is new and empty, so it keeps the name
        // it had — the same argument the features below are named by.
        name: isRoot
          ? uniqueName(
              src.name || "Collection",
              childCollections(src._parentId ?? null).map((c) => c.name || ""),
            )
          : node.name,
        _isCollection: true,
        createdAt: Date.now(),
        ...(isRoot
          ? (src._parentId ? { _parentId: src._parentId } : {})
          : { _parentId: parentCopy._id }),
        ...(node._description ? { _description: node._description } : {}),
      };
      collectionsRef.current.push(collection);
      copies[node._id] = collection;
      collections.push(collection);
      const members = collectionMembers(node._id);
      // Named against the folder they are going into, which is empty — so the
      // copies keep the names they had rather than collecting a "(2)" they do
      // not need. Each duplicator files the copy for us.
      markers.push(...members.markers.map((m) => duplicateMarker(m, collection._id)).filter(Boolean));
      paths.push(...members.paths.map((p) => duplicatePath(p, collection._id)).filter(Boolean));
    }
    return { collections, markers, paths };
  };

  const handleDuplicateFeature = (item) => {
    const src = item?.ref;
    if (!src) return;
    let created = null;
    let label = "";
    let select = null;
    if (item.type === "collection") {
      created = duplicateCollection(src);
      label = "Collection";
    } else if (item.type === "path") {
      const copy = duplicatePath(src);
      created = { paths: copy ? [copy] : [] };
      label = "Path";
      if (copy) select = { type: "path", path: copy };
    } else if (item.type === "sight") {
      const copy = duplicateSight(src);
      created = { markers: copy ? [copy] : [] };
      label = "Sight";
      if (copy) select = { type: "marker", marker: copy };
    } else {
      const copy = duplicateMarker(src);
      created = { markers: copy ? [copy] : [] };
      label = "Marker";
      if (copy) select = { type: "marker", marker: copy };
    }
    if (!created) return;
    persistSavedFeatures();
    bumpFeaturesVersion();
    // The copy only takes over a detail panel that is already open — there it
    // is the obvious next thing to look at, and Undo hands the panel back to
    // the original. From a list row the list stays put instead: opening a panel
    // would close it and lose the user's place.
    const takeOver = !!select && !item.keepPanel;
    queueCreateUndo({
      ...created,
      text: `${label} duplicated.`,
      restore: takeOver
        ? (item.type === "path" ? { type: "path", path: src } : { type: "marker", marker: src })
        : null,
    });
    if (takeOver) setSelectedFeature(select);
  };

  // The collection is built here but deliberately not pushed into
  // collectionsRef — the push happens when the name dialog commits, so
  // cancelling creates nothing.
  const handleCreateCollection = () => {
    // The parent is bound to the folder on screen now, not to whatever is open
    // when the dialog commits: the name dialog can stand open across a pending
    // delete's undo window, and "create a folder in here" means the here the
    // user was looking at. commitCollectionName re-checks that it survived.
    const parentId = openCollectionIdRef.current;
    namingTargetRef.current = {
      type: "collection",
      isNew: true,
      target: {
        _id: generateFeatureId(),
        name: "",
        _isCollection: true,
        createdAt: Date.now(),
        ...(parentId ? { _parentId: parentId } : {}),
      },
    };
    setNameAlert(true);
  };

  // Shared by the name dialog's Save and Clear. For a brand-new collection this
  // is the moment it starts existing; the caller persists straight after.
  const commitCollectionName = (t, name) => {
    t.target.name = name;
    if (t.isNew && !collectionsRef.current.includes(t.target)) {
      // A parent that stopped existing while the dialog was open degrades to
      // root — never to a folder that exists but is reachable from no list.
      if (t.target._parentId
        && !collectionsRef.current.some((c) => c._id === t.target._parentId)) {
        delete t.target._parentId;
      }
      collectionsRef.current.push(t.target);
      t.isNew = false;
    }
  };

  const deleteFromListItem = (item) => {
    if (!item?.ref) return;
    if (item.type === "collection") {
      const { markers, paths } = subtreeFeatures(item.ref._id);
      const count = markers.length + paths.length;
      // Sub-folders are reason enough to ask on their own: delete takes them,
      // keep lifts them to the parent. Asking is pointless only when both
      // answers do the same thing, and the undo toast already covers a mis-tap.
      const folders = collectionSubtree(item.ref._id).length - 1;
      if (count === 0 && folders === 0) {
        queueDelete(item.ref, "collection", { cascade: false });
        return;
      }
      setDeleteCollectionAlert({ collection: item.ref, count, folders });
      return;
    }
    queueDelete(item.ref, item.type);
  };

  const confirmDeleteCollection = (cascade) => {
    const target = deleteCollectionAlert?.collection;
    setDeleteCollectionAlert(null);
    if (target) queueDelete(target, "collection", { cascade });
  };

  // === Saved-feature persistence (localStorage) ===
  const SAVED_FEATURES_KEY = "rontomap_saved_features";

  const generateFeatureId = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `f-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  // Membership is a live query over the feature refs — nothing to keep in sync
  // when a feature is deleted, and a member can never dangle. Sights follow
  // their parent path, so they are never listed independently.
  const collectionMembers = useCallback((id) => ({
    markers: markersRef.current.filter((m) => !m._sightPath && m._collectionId === id),
    paths: pathsRef.current.filter((p) => p._collectionId === id),
  }), []);

  // The folder tree is one pointer per folder, _parentId, the same shape as a
  // feature's _collectionId: nothing to keep in sync when a parent goes, and an
  // unresolvable parent reads as root rather than stranding a folder no list can
  // reach. Absent means root, never null — matching _collectionId, which is
  // deleted rather than nulled.
  //
  // Depth is unlimited, so every walk upward carries a `seen` guard: a
  // hand-edited blob can describe a ring, and a list render must not spin on it.
  //
  // These are called from handlers declared above this point. Those run after
  // mount, so the consts are initialised by then — do not hoist them on that
  // account.
  const childCollections = useCallback(
    (id) => collectionsRef.current.filter((c) => (c._parentId ?? null) === (id ?? null)),
    [],
  );

  // Root first, the folder itself last — the breadcrumb's segments in order.
  // Empty for null or for an id that no longer resolves, which is what makes a
  // vanished open folder degrade to the root list on its own.
  const collectionPath = useCallback((id) => {
    const chain = [];
    const seen = new Set();
    let cur = id ? collectionsRef.current.find((c) => c._id === id) : null;
    while (cur && !seen.has(cur._id)) {
      seen.add(cur._id);
      chain.unshift(cur);
      cur = cur._parentId ? collectionsRef.current.find((c) => c._id === cur._parentId) : null;
    }
    return chain;
  }, []);

  // The crumb's folder steps for a folder id: $root, then each folder down to
  // it. Inside an opened link or file, the source takes the place of $root and
  // is named by what was opened. `lastIsHere` makes the last step plain text.
  const folderCrumbSegments = (id, openAt, { lastIsHere = false } = {}) => {
    const chain = collectionPath(id);
    const segments = chain[0]?._openedSource
      ? []
      : [{ icon: folderOpenOutline, label: "$root", onClick: () => openAt(null) }];
    chain.forEach((c, i) => {
      const src = c._openedSource;
      segments.push({
        icon: !src ? folderOpenOutline : src.kind === "file" ? documentOutline : linkOutline,
        label: !src ? c.name || "Collection" : src.label || (src.kind === "file" ? "File" : "Link"),
        onClick: lastIsHere && i === chain.length - 1 ? undefined : () => openAt(c._id),
      });
    });
    return segments;
  };

  // The folder and everything beneath it, parents before children — the order
  // both delete and duplicate need, so a child is never reached before the
  // parent it hangs off.
  const collectionSubtree = useCallback((id) => {
    const root = collectionsRef.current.find((c) => c._id === id);
    if (!root) return [];
    const out = [root];
    const seen = new Set([root._id]);
    for (let i = 0; i < out.length; i++) {
      for (const c of collectionsRef.current) {
        if (seen.has(c._id) || (c._parentId ?? null) !== out[i]._id) continue;
        seen.add(c._id);
        out.push(c);
      }
    }
    return out;
  }, []);

  // Everything a subtree holds, flat. Markers and paths stay apart because
  // delete has to take the paths first — performDeletePath also strips the
  // path's sights out of markersRef.
  const subtreeFeatures = useCallback((id) => {
    const ids = new Set(collectionSubtree(id).map((c) => c._id));
    return {
      markers: markersRef.current.filter((m) => !m._sightPath && ids.has(m._collectionId)),
      paths: pathsRef.current.filter((p) => ids.has(p._collectionId)),
    };
  }, [collectionSubtree]);

  const persistSavedFeatures = useCallback(() => {
    // An embed shows only what its URL and host commands put on the map; it
    // must not write that into the saved features, which every other embed and
    // the standalone app on the same storage would then restore.
    if (isEmbeddedRef.current) return;
    try {
      const tagCollection = (entry, f) => {
        if (f._collectionId) entry.collectionId = f._collectionId;
      };

      // Everything the user has on the map is written. The two exclusions are
      // not preferences: a sight is persisted inside its own path, and a
      // feature previewing its deletion must not be saved mid-undo-window.
      const savedMarkers = [];
      for (const m of markersRef.current) {
        if (m._sightPath || m._pendingDelete) continue;
        const ll = m.getLngLat();
        const entry = {
          id: m._id || (m._id = generateFeatureId()),
          name: m._markerName || "",
          pos: [ll.lat, ll.lng],
          ...(m._hidden ? { hidden: true } : {}),
          ...(m._description ? { description: m._description } : {}),
          // Visits recorded at this marker, same shape a path's traces take.
          ...(m._traces?.length ? { traces: m._traces } : {}),
          ...(m._sharedTraces ? { sharedTraces: true } : {}),
        };
        tagCollection(entry, m);
        savedMarkers.push(entry);
      }

      const savedPaths = [];
      for (const p of pathsRef.current) {
        // A path being drawn, and a running recording, are both unfinished —
        // half a geometry is not worth restoring, and the recording writes
        // itself when it stops.
        if (!p.isFinished || p._pendingDelete) continue;
        if (!p._id) p._id = generateFeatureId();
        const pathData = {
          id: p._id,
          coords: p.vertices.map((v) => ({
            long: v.lngLat[0],
            lat: v.lngLat[1],
            ...(v.force ? { force: true } : {}),
          })),
        };
        if (p.name) pathData.name = p.name;
        if (p.roadSnap) pathData.roadSnap = p.roadSnap;
        if (p.snappedSegments && p.snappedSegments.length > 0) {
          pathData.snappedSegments = serializeSnappedSegments(p.snappedSegments);
        }
        if (p.routeDistance != null) pathData.routeDistance = p.routeDistance;
        if (p.routeDuration != null) pathData.routeDuration = p.routeDuration;
        if (p.isCircuit) pathData.isCircuit = true;
        if (p.closingForced) pathData.closingForced = true;
        if (p.isRoute) pathData.isRoute = true;
        if (p.isTrack) pathData.isTrack = true;
        if (p._hidden) pathData.hidden = true;
        if (p._description) pathData.description = p._description;
        if (p._traces?.length) pathData.traces = p._traces;
        if (p._sharedTraces) pathData.sharedTraces = true;
        if (p._elevation && p._elevationKey) pathData.elevation = { ...p._elevation, key: p._elevationKey };
        if (p._pathRecordingMode) pathData.pathRecordingMode = p._pathRecordingMode;
        if (p.sights && p.sights.length > 0) {
          pathData.sights = p.sights.map((s) => {
            const am = { segmentIndex: s._segmentIndex, t: s._t };
            if (s._markerName) am.name = s._markerName;
            if (s._hidden) am.hidden = true;
            if (s._description) am.description = s._description;
            // A sight has no entry of its own, so its visits ride inside the
            // path's, like everything else about it.
            if (s._traces?.length) am.traces = s._traces;
            if (s._sharedTraces) am.sharedTraces = true;
            return am;
          });
        }
        tagCollection(pathData, p);
        savedPaths.push(pathData);
      }

      const savedCollections = [];
      for (const c of collectionsRef.current) {
        // A cascading delete marks the whole subtree pending, which is what
        // keeps a sub-folder out of here too: a child written with a parentId
        // its parent did not survive would come back at root on the next load.
        if (c._pendingDelete) continue;
        if (!c._id) c._id = generateFeatureId();
        const entry = { id: c._id, name: c.name || "", createdAt: c.createdAt ?? Date.now() };
        if (c._parentId) entry.parentId = c._parentId;
        if (c._hidden) entry.hidden = true;
        if (c._description) entry.description = c._description;
        if (c._openedSource) entry.openedSource = c._openedSource;
        savedCollections.push(entry);
      }

      localStorage.setItem(
        SAVED_FEATURES_KEY,
        JSON.stringify({ markers: savedMarkers, paths: savedPaths, collections: savedCollections }),
      );
    } catch (e) {
      console.warn("Failed to persist saved features", e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hydrateSavedFeatures = useCallback(() => {
    // Embeds never restore saved features - see persistSavedFeatures.
    if (isEmbeddedRef.current) return;
    try {
      const raw = localStorage.getItem(SAVED_FEATURES_KEY);
      if (!raw) return;
      let data = JSON.parse(raw);
      if (!data || (!data.markers?.length && !data.paths?.length && !data.collections?.length)) return;

      // A link or file the app was booted with has already opened its own
      // source by now, and the next one replaces the last: the saved source and
      // everything filed under it are left out.
      if (collectionsRef.current.some((c) => c._openedSource)) {
        const stale = new Set(
          (data.collections || []).filter((c) => c?.openedSource && c.id).map((c) => c.id),
        );
        for (let grew = stale.size > 0; grew;) {
          grew = false;
          for (const c of data.collections || []) {
            if (c?.id && c.parentId && stale.has(c.parentId) && !stale.has(c.id)) {
              stale.add(c.id);
              grew = true;
            }
          }
        }
        if (stale.size) {
          const keep = (f) => !f?.collectionId || !stale.has(f.collectionId);
          data = {
            ...data,
            markers: (data.markers || []).filter(keep),
            paths: (data.paths || []).filter(keep),
            collections: (data.collections || []).filter((c) => !stale.has(c?.id)),
          };
        }
      }

      // Collections first, and above the map-ready guard below: they hold no
      // Mapbox objects, and a feature can only resolve its collectionId against
      // a collection that actually hydrated.
      const hydratedCollectionIds = new Set();
      for (const c of data.collections || []) {
        if (!c?.id) continue;
        if (!collectionsRef.current.some((x) => x._id === c.id)) {
          collectionsRef.current.push({
            _id: c.id,
            name: c.name || "",
            _isCollection: true,
            createdAt: c.createdAt ?? Date.now(),
            ...(c.hidden ? { _hidden: true } : {}),
            ...(c.description ? { _description: c.description } : {}),
            ...(c.openedSource ? { _openedSource: c.openedSource } : {}),
          });
        }
        hydratedCollectionIds.add(c.id);
      }
      // Parents in a second pass: collections are written in array order, so a
      // child can land before its parent exists to point at. An unresolvable or
      // self-referential parent is simply not applied, which leaves the folder
      // at root — the same rule restoreCollection applies to a feature below.
      for (const c of data.collections || []) {
        if (!c?.parentId || c.parentId === c.id) continue;
        if (!hydratedCollectionIds.has(c.parentId)) continue;
        const obj = collectionsRef.current.find((x) => x._id === c.id);
        if (obj) obj._parentId = c.parentId;
      }
      // A hand-edited blob can describe a ring (A inside B inside A), which
      // would leave both folders reachable from no list and spin every walk up
      // the tree. Break it at the first folder that cannot reach the root:
      // dropping its parent lifts that folder to root, where it is at least
      // reachable, and the rest of the ring then walks out cleanly. Iterating
      // the live array rather than the blob, since a boot link-import may
      // already have pushed a folder of its own.
      for (const c of collectionsRef.current) {
        const seen = new Set();
        let cur = c;
        while (cur?._parentId) {
          if (seen.has(cur._id)) {
            delete c._parentId;
            break;
          }
          seen.add(cur._id);
          cur = collectionsRef.current.find((x) => x._id === cur._parentId);
        }
      }
      // An unresolvable collectionId degrades to "feature sits at root" — never
      // to a feature that exists but can't be reached from any list.
      const restoreCollection = (obj, entry) => {
        if (entry?.collectionId && hydratedCollectionIds.has(entry.collectionId)) {
          obj._collectionId = entry.collectionId;
        }
      };

      const createMarker = createMarkerRef.current;
      if (!createMarker || !pathHelpersRef.current) {
        bumpFeaturesVersion();
        return;
      }

      const markersBefore = markersRef.current.length;
      const pathsBefore = pathsRef.current.length;

      materializeFeatures(data, {
        createMarker,
        pathHelpersRef,
        updateMarkerLabel,
        deserializeSnappedSegments,
        pathsRef,
      });

      // Tag newly-created free markers as saved and assign persisted ids in order.
      const savedMarkerData = data.markers || [];
      let mIdx = 0;
      for (let i = markersBefore; i < markersRef.current.length; i++) {
        const m = markersRef.current[i];
        if (m._sightPath) continue;
        const entry = savedMarkerData[mIdx++];
        if (entry?.id) m._id = entry.id;
        if (entry?.hidden) m._hidden = true;
        if (entry?.traces?.length) m._traces = entry.traces;
        if (entry?.sharedTraces) m._sharedTraces = true;
        if (entry?.description) m._description = entry.description;
        restoreCollection(m, entry);
      }
      const savedPathData = data.paths || [];
      for (let i = pathsBefore; i < pathsRef.current.length; i++) {
        const p = pathsRef.current[i];
        const entry = savedPathData[i - pathsBefore];
        if (entry?.id) p._id = entry.id;
        if (entry?.hidden) p._hidden = true;
        if (entry?.description) p._description = entry.description;
        // Records once carried an elevation of their own; it now belongs to
        // the path, so a stored one is dropped and the next save cleans it.
        // eslint-disable-next-line no-unused-vars
        if (entry?.traces?.length) p._traces = entry.traces.map(({ elevation, ...r }) => r);
        if (entry?.sharedTraces) p._sharedTraces = true;
        if (entry?.pathRecordingMode) p._pathRecordingMode = entry.pathRecordingMode;
        if (entry?.elevation?.key && Array.isArray(entry.elevation.profile)) {
          const { key, ...elevation } = entry.elevation;
          p._elevation = elevation;
          p._elevationKey = key;
        }
        restoreCollection(p, entry);
        if (entry?.sights && p.sights) {
          for (let j = 0; j < Math.min(entry.sights.length, p.sights.length); j++) {
            if (entry.sights[j]?.hidden) p.sights[j]._hidden = true;
            if (entry.sights[j]?.traces?.length) p.sights[j]._traces = entry.sights[j].traces;
            if (entry.sights[j]?.sharedTraces) p.sights[j]._sharedTraces = true;
            if (entry.sights[j]?.description) p.sights[j]._description = entry.sights[j].description;
          }
        }
      }

      bumpFeaturesVersion();
    } catch (e) {
      console.warn("Failed to hydrate saved features", e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bumpFeaturesVersion]);

  persistSavedFeaturesRef.current = persistSavedFeatures;
  hydrateSavedFeaturesRef.current = hydrateSavedFeatures;

  // Every finished path carries its elevation, computed from the terrain model
  // and kept with the geometry it was computed for (_elevationKey). Lazy rather
  // than at each place a path gets finished - drawing, routing, recording,
  // editing, undo, duplicating: whenever the features change, any finished
  // path whose line no longer matches its key is queued, one at a time. A
  // failed key (offline) is not retried until the browser is back online.
  const elevQueueRef = useRef({ running: false, failed: new Set() });
  const [elevPending, setElevPending] = useState(() => new Set());
  const [elevOnlineTick, setElevOnlineTick] = useState(0);
  useEffect(() => {
    const onOnline = () => {
      elevQueueRef.current.failed.clear();
      setElevOnlineTick((t) => t + 1);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);
  useEffect(() => {
    const q = elevQueueRef.current;
    if (q.running) return;
    const lineOf = (p) => {
      try { return pathHelpersRef.current?.getRenderedLine?.(p) || null; } catch { return null; }
    };
    const next = () => {
      for (const p of pathsRef.current) {
        if (!p.isFinished) continue;
        // The path being followed shows the trace's line while it runs.
        if (p === activePathRef.current && isNavigationModeRef.current) continue;
        const line = lineOf(p);
        const key = elevationKey(line);
        if (!key || key === p._elevationKey || q.failed.has(key)) continue;
        return { p, line, key };
      }
      return null;
    };
    const job = next();
    if (!job) return;
    q.running = true;
    setElevPending((prev) => new Set(prev).add(job.p));
    computeLineElevation(job.line)
      .then((elevation) => {
        // Edited or deleted meanwhile: the next pass takes it from the top.
        const stillThere = pathsRef.current.includes(job.p) && elevationKey(lineOf(job.p)) === job.key;
        if (!elevation) { q.failed.add(job.key); return; }
        if (!stillThere) return;
        job.p._elevation = elevation;
        job.p._elevationKey = job.key;
        persistSavedFeaturesRef.current?.();
      })
      .catch(() => q.failed.add(job.key))
      .finally(() => {
        q.running = false;
        setElevPending((prev) => { const n = new Set(prev); n.delete(job.p); return n; });
        bumpFeaturesVersion();
      });
  }, [featuresVersion, elevOnlineTick, bumpFeaturesVersion]);

  // Localhost only (the dev build): a browser records no traces, so the
  // tracing rows, the gold ribbon and the pace charts would have nothing to
  // show. Every finished path with no records gets three made-up traces in
  // its own mode - slower uphill, a little uneven - with the visits they
  // leave on its sights, and every marker with none two visits. Done once per
  // feature (remembered across reloads), so deleting them keeps them gone.
  useEffect(() => {
    if (!import.meta.env.DEV || isEmbeddedRef.current) return;
    const h = pathHelpersRef.current;
    if (!h) return;
    const DONE_KEY = "rontomap_dev_demo_traces";
    let done;
    try { done = new Set(JSON.parse(localStorage.getItem(DONE_KEY) || "[]")); } catch { done = new Set(); }
    const source = getOpenedSource();
    const opened = source ? new Set([...subtreeFeatures(source._id).markers, ...subtreeFeatures(source._id).paths]) : new Set();
    const rand = (seedStr) => {
      let a = 0;
      for (let i = 0; i < seedStr.length; i++) a = (a * 31 + seedStr.charCodeAt(i)) | 0;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };
    const DAY = 86400000;
    const BASE_PACE = { foot: 11, bike: 3.2, car: 1.3 }; // min/km on the flat
    let changed = false;
    for (const p of pathsRef.current) {
      if (!p.isFinished || !p._id || done.has(p._id) || p._traces?.length || p._sharedTraces || opened.has(p)) continue;
      let line;
      try { line = h.getRenderedLine(p); } catch { line = null; }
      if (!line || line.length < 2) continue;
      // Waits for the path's elevation while it can still come, so the
      // made-up pace can follow the hills.
      if (!p._elevation && navigator.onLine && !elevQueueRef.current.failed.has(elevationKey(line))) continue;
      const cum = cumulativeDistances(line);
      const total = cum[cum.length - 1];
      if (total < 20) continue;
      const prof = p._elevation?.profile || [];
      const hAt = (d) => {
        if (prof.length < 2) return 0;
        if (d <= prof[0][0]) return prof[0][1];
        for (let i = 1; i < prof.length; i++) {
          if (d <= prof[i][0]) {
            const [a, ha] = prof[i - 1];
            const [b, hb] = prof[i];
            return b === a ? hb : ha + ((d - a) / (b - a)) * (hb - ha);
          }
        }
        return prof[prof.length - 1][1];
      };
      const mode = p.roadSnap || null;
      const base = BASE_PACE[mode || "foot"];
      const sightDs = (p.sights || []).map((s) => {
        const ll = s.getLngLat();
        const hit = h.closestPointOnLineWithIndex(line, [ll.lng, ll.lat]);
        return distanceAtSegment(line, cum, hit.segmentIndex, hit.t);
      });
      const traces = [];
      for (let k = 0; k < 3; k++) {
        const rnd = rand(`${p._id}:${k}`);
        const form = 0.85 + rnd() * 0.35; // how quick that day was
        const startedAt = Date.now() - (3 - k) * 7 * DAY - Math.round(rnd() * 6 * 3600000);
        const samples = [[0, 0]];
        let t = 0;
        let wobble = 0;
        for (let d = 10; d < total + 10; d += 10) {
          const dd = Math.min(d, total);
          const step = dd - samples[samples.length - 1][0];
          if (step <= 0) break;
          const grade = ((hAt(dd) - hAt(dd - step)) / step) * 100;
          wobble = wobble * 0.8 + (rnd() - 0.5) * 0.3;
          const pace = base * form * (1 + Math.max(-0.25, Math.min(0.3, grade * 0.04)) + wobble);
          t += (Math.max(base * 0.3, pace) * 60 * step) / 1000;
          samples.push([Math.round(dd), Math.round(t)]);
        }
        const durationMs = Math.round(t * 1000);
        const rec = {
          id: generateFeatureId(),
          name: formatDateYMD(new Date(startedAt)),
          startedAt,
          finishedAt: startedAt + durationMs,
          durationMs,
          ...(mode ? { mode } : {}),
          samples: downsample(samples, 1500),
        };
        traces.push(rec);
        // The visit each sight got as the trace went by it.
        (p.sights || []).forEach((s, j) => {
          const d = sightDs[j];
          let at = 0;
          for (let i = 1; i < samples.length; i++) {
            if (samples[i][0] >= d) {
              const [d0, t0] = samples[i - 1];
              const [d1, t1] = samples[i];
              at = d1 === d0 ? t1 : t0 + ((d - d0) / (d1 - d0)) * (t1 - t0);
              break;
            }
          }
          if (!s._traces) s._traces = [];
          s._traces.push(makeVisitRecord(startedAt + Math.round(at * 1000)));
        });
      }
      p._traces = traces;
      done.add(p._id);
      changed = true;
    }
    for (const m of markersRef.current) {
      if (m._sightPath || !m._id || done.has(m._id) || m._traces?.length || m._sharedTraces || opened.has(m)) continue;
      const rnd = rand(`${m._id}:visit`);
      m._traces = [0, 1].map((k) => makeVisitRecord(Date.now() - (2 - k) * 5 * DAY - Math.round(rnd() * 8 * 3600000)));
      done.add(m._id);
      changed = true;
    }
    if (!changed) return;
    try { localStorage.setItem(DONE_KEY, JSON.stringify([...done])); } catch { /* storage full or blocked */ }
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [featuresVersion]);

  // The blue dot on the map that stands for the chart's blue line. It lives
  // while the Elevation row is open, starts at the path's start, and is held
  // to the same line the profile was sampled from: dragged, it snaps to the
  // path and reports its distance along it; the chart moving the cursor moves
  // it there.
  // The stretches of a path drawn purple on the map - forced straight, off
  // the roads - as [from, to] distances along the line its profile was
  // sampled on, so the chart can draw them purple too. Same rules as
  // updatePathLine's colouring.
  const forcedRanges = (path) => {
    if (!path) return [];
    const out = [];
    const add = (d0, d1) => {
      const last = out[out.length - 1];
      if (last && Math.abs(last[1] - d0) < 0.01) last[1] = d1;
      else out.push([d0, d1]);
    };
    let along = 0;
    if (path.roadSnap && path.snappedSegments) {
      for (const seg of path.snappedSegments) {
        if (!seg.coords || seg.coords.length < 2) continue;
        const cum = cumulativeDistances(seg.coords);
        const len = cum[cum.length - 1];
        if (seg.type === "direct" || seg.type === "offset") add(along, along + len);
        along += len;
      }
      return out;
    }
    const verts = path.vertices || [];
    const n = verts.length;
    const segs = [];
    for (let i = 0; i < n - 1; i++) segs.push([verts[i], verts[i + 1], verts[i].force || verts[i + 1].force]);
    if (path.isCircuit && n >= 2) segs.push([verts[n - 1], verts[0], verts[n - 1].force || verts[0].force || path.closingForced]);
    for (const [a, b, forced] of segs) {
      const len = cumulativeDistances([a.lngLat, b.lngLat])[1];
      if (forced) add(along, along + len);
      along += len;
    }
    return out;
  };
  // Where a path's shown sights sit along it, for the chart's pins: each
  // snapped to the same line the profile was sampled on.
  const sightMarks = (path) => {
    const h = pathHelpersRef.current;
    if (!path || !h) return [];
    let line;
    try { line = h.getRenderedLine(path); } catch { return []; }
    if (!line || line.length < 2) return [];
    const cum = cumulativeDistances(line);
    return visibleSights(path)
      .filter((s) => !s._hidden)
      .map((s) => {
        const ll = s.getLngLat();
        const hit = h.closestPointOnLineWithIndex(line, [ll.lng, ll.lat]);
        return { d: distanceAtSegment(line, cum, hit.segmentIndex, hit.t), name: s._markerName || "Sight" };
      });
  };
  const elevDotRef = useRef(null); // { marker, line, cum }
  // Zooming any chart zooms them all, and the map's blue stretch with them. A
  // blue line left outside the zoomed stretch would not show: it starts it.
  const onChartRange = (r) => {
    setElevRange(r);
    if (r && (elevCursorD == null || elevCursorD < r[0] || elevCursorD > r[1])) setElevCursorD(r[0]);
  };
  // Lives while any chart of the path is open: its elevation, or one of its
  // tracing records' pace.
  const elevDotPath = selectedFeature?.type === "path"
    && ((elevationOpen && selectedFeature.path._elevation) || openTraceCharts.size > 0)
    ? selectedFeature.path
    : null;
  useEffect(() => {
    const map = mapRef.current;
    const h = pathHelpersRef.current;
    if (!elevDotPath || !map || !h) {
      setElevCursorD(null);
      setElevRange(null);
      return;
    }
    let line = null;
    try { line = h.getRenderedLine(elevDotPath); } catch { line = null; }
    if (!line || line.length < 2) {
      setElevCursorD(null);
      setElevRange(null);
      return;
    }
    const cum = cumulativeDistances(line);
    const total = cum[cum.length - 1];
    // A draggable marker held to the line: dragged, it snaps to the path and
    // reports its distance along it.
    const snapMarker = (className, at, onDist) => {
      const el = document.createElement("div");
      el.className = className;
      const m = new mapboxgl.Marker({ element: el, draggable: true })
        .setLngLat(at)
        .addTo(map);
      m.on("drag", () => {
        const ll = m.getLngLat();
        const hit = h.closestPointOnLineWithIndex(line, [ll.lng, ll.lat]);
        m.setLngLat(hit.point);
        onDist(distanceAtSegment(line, cum, hit.segmentIndex, hit.t));
      });
      return m;
    };
    // The stretch's ends on the path: an orange round start and square end,
    // at the path's ends while the whole path is shown. Dragging one picks a
    // stretch from the map (the chart zooms into it); both back at the path's
    // ends is the whole path again. Added before the blue dot, so the dot
    // stays on top of them.
    const setEnd = (i, d) => {
      const cur = elevDotRef.current?.range || [0, total];
      const n = [cur[0], cur[1]];
      n[i] = d;
      const lo = Math.min(n[0], n[1]);
      const hi = Math.max(n[0], n[1]);
      setElevRange(lo <= 0.5 && hi >= total - 0.5 ? null : n);
    };
    const rangeMarkers = [
      snapMarker("elev-range-start", line[0], (d) => setEnd(0, d)),
      snapMarker("elev-range-end", line[line.length - 1], (d) => setEnd(1, d)),
    ];
    // The blue dot. Under the finger while dragged, so in view: the effect
    // below must not move the map for it (fromMap).
    const marker = snapMarker("elev-cursor-dot", line[0], (d) => {
      if (elevDotRef.current) elevDotRef.current.fromMap = true;
      setElevCursorD(d);
    });
    // The range is a blue line of its own, just over the path's line (and
    // under its invisible hit layer, so clicks still find the path). A style
    // change drops it, so it is put back whenever the style settles again.
    const GLOW = "elev-range-line";
    const ensureGlow = () => {
      try {
        if (!map.getSource(GLOW)) {
          map.addSource(GLOW, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
        }
        if (!map.getLayer(GLOW)) {
          map.addLayer({
            id: GLOW,
            type: "line",
            source: GLOW,
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": "#0091ff",
              "line-width": 4,
              "line-emissive-strength": 1,
            },
          }, map.getLayer(`${elevDotPath.layerId}-hit`) ? `${elevDotPath.layerId}-hit` : undefined);
        }
        return true;
      } catch {
        return false;
      }
    };
    const setGlow = (r) => {
      if (!ensureGlow()) return;
      const coords = r ? sliceLine(line, cum, r[0], r[1]) : [];
      map.getSource(GLOW)?.setData(coords.length >= 2
        ? { type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: {} }
        : { type: "FeatureCollection", features: [] });
    };
    const onStyle = () => {
      const cur = elevDotRef.current;
      if (cur && !map.getLayer(GLOW)) setGlow(cur.range);
    };
    map.on("styledata", onStyle);
    elevDotRef.current = { marker, rangeMarkers, line, cum, total, setGlow, range: null };
    // The path being traced starts the blue line where the trace has got to;
    // any other path, at its start.
    const tracing = elevDotPath === (sessionStashRef.current?.path ?? activePathRef.current)
      && (sessionStashRef.current ? sessionStashRef.current.isTracing : isTracingPathRef.current);
    const reached = tracing ? Math.min(total, haversineDistance(passedPathCoordsRef.current || [])) : 0;
    setElevCursorD(reached);
    setElevRange(null);
    setElevBrush(null);
    return () => {
      marker.remove();
      rangeMarkers.forEach((m) => m.remove());
      map.off("styledata", onStyle);
      try {
        if (map.getLayer(GLOW)) map.removeLayer(GLOW);
        if (map.getSource(GLOW)) map.removeSource(GLOW);
      } catch { /* style mid-change: gone with it */ }
      elevDotRef.current = null;
    };
  }, [elevDotPath]);

  // Moving the blue dot from the chart can carry it off the map
  // or behind the panel: the map moves (no zoom) just enough to bring it back
  // into the part the panel leaves uncovered. A move made while the map is
  // still moving is checked once it stops, against wherever the point is by
  // then. Not when the panel leaves next to nothing uncovered.
  const followIntoView = (getLngLat) => {
    const map = mapRef.current;
    const dot = elevDotRef.current;
    if (!map || !dot) return;
    const pan = () => {
      if (!elevDotRef.current) return;
      const pp = getPanelPadding();
      const { clientWidth: vw, clientHeight: vh } = map.getContainer();
      const left = (pp.left || 0) + 40;
      const right = vw - (pp.right || 0) - 40;
      const top = (pp.top || 0) + 40;
      const bottom = vh - (pp.bottom || 0) - 40;
      if (right - left < 40 || bottom - top < 40) return;
      const p = map.project(getLngLat());
      const dx = p.x < left ? p.x - left : p.x > right ? p.x - right : 0;
      const dy = p.y < top ? p.y - top : p.y > bottom ? p.y - bottom : 0;
      if (dx || dy) map.panBy([dx, dy], { duration: 250 });
    };
    if (!map.isEasing()) {
      pan();
    } else {
      dot.followNext = getLngLat;
      if (!dot.followPending) {
        dot.followPending = true;
        map.once("moveend", () => {
          dot.followPending = false;
          if (elevDotRef.current === dot) followIntoView(dot.followNext);
        });
      }
    }
  };
  useEffect(() => {
    const dot = elevDotRef.current;
    if (!dot || elevCursorD == null) return;
    const p = pointAtDistance(dot.line, dot.cum, elevCursorD);
    if (!p) return;
    dot.marker.setLngLat(p);
    if (dot.fromMap) {
      dot.fromMap = false;
      return;
    }
    followIntoView(() => dot.marker.getLngLat());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elevCursorD]);
  // The stretch picked on the chart (or being picked) is drawn blue over the
  // path; with none the path is plain orange. It never moves the map.
  useEffect(() => {
    const dot = elevDotRef.current;
    if (!dot) return;
    dot.range = elevBrush || elevRange;
    dot.setGlow(dot.range);
    // The orange ends sit at the stretch's ends, or the path's.
    const ends = dot.range || [0, dot.total];
    ends.forEach((d, i) => {
      const p = pointAtDistance(dot.line, dot.cum, d);
      if (p) dot.rangeMarkers[i].setLngLat(p);
    });
  }, [elevRange, elevBrush]);

  // While a link or file is open, it stands in for the root: the list and the
  // map never step out of it until it is imported. Every way of going "up" or
  // of falling back to the root (a deleted folder, the crumb) lands here and is
  // turned back into the source - including the first render after a reload.
  useEffect(() => {
    const source = getOpenedSource();
    if (!source) return;
    if (collectionPath(openCollectionId)[0]?._id === source._id) return;
    setOpenCollectionId(source._id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openCollectionId, featuresVersion]);

  // === Feature panel action handlers ===
  const getPanelPadding = () => {
    const panel = featurePanelRef.current;
    if (!panel) return {};
    const rect = panel.getBoundingClientRect();
    const isPortrait = window.matchMedia("(orientation: portrait)").matches;
    if (isPortrait) {
      const bottom = Math.round(window.innerHeight - rect.top);
      return bottom > 0 ? { bottom } : {};
    }
    const left = Math.round(rect.right);
    return left > 0 ? { left } : {};
  };

  // Safety-clamp of the raw panel padding for fitBounds callers only: leaves at
  // least MIN_FIT px of unpadded viewport on each axis so a 75dvh sheet on a
  // small screen can't collapse the target rectangle to zero or negative size.
  const getPanelPaddingForFitBounds = () => {
    const pp = getPanelPadding();
    const map = mapRef.current;
    if (!map) return pp;
    const { clientWidth: vw, clientHeight: vh } = map.getContainer();
    const MIN_FIT = 120;
    const out = {};
    if (pp.top != null) out.top = Math.min(pp.top, Math.max(0, vh - MIN_FIT));
    if (pp.bottom != null) out.bottom = Math.min(pp.bottom, Math.max(0, vh - MIN_FIT));
    if (pp.left != null) out.left = Math.min(pp.left, Math.max(0, vw - MIN_FIT));
    if (pp.right != null) out.right = Math.min(pp.right, Math.max(0, vw - MIN_FIT));
    return out;
  };

  // Geo currently rendered at the center of the visible (non-panel) region.
  // Used to anchor zoom animations so the focal pixel doesn't drift. Uses the
  // raw panel rect — any cap would shift the target away from the true center.
  const getUnobstructedCenterLL = () => {
    const map = mapRef.current;
    const pp = getPanelPadding();
    const { clientWidth: vw, clientHeight: vh } = map.getContainer();
    const x = ((pp.left || 0) + vw - (pp.right || 0)) / 2;
    const y = ((pp.top || 0) + vh - (pp.bottom || 0)) / 2;
    return map.unproject([x, y]);
  };

  // Screen-pixel offset from container center to the unobstructed-area center.
  // Passed as easeTo/flyTo `offset` so the target lands at the visible midpoint
  // without triggering Mapbox's padding-change world-bounds clamp at low zoom.
  const getPanelOffset = () => {
    const pp = getPanelPadding();
    return [((pp.left || 0) - (pp.right || 0)) / 2, ((pp.top || 0) - (pp.bottom || 0)) / 2];
  };

  const asLngLat = (ll) => (Array.isArray(ll) ? [ll[0], ll[1]] : [ll.lng, ll.lat]);

  // Every coordinate a path occupies on screen: its snapped geometry when it has
  // one, its own vertices otherwise — the same choice the path line itself makes.
  const pathMapCoords = (path) => {
    const out = [];
    if (path?.snappedSegments && path.snappedSegments.length > 0) {
      path.snappedSegments.forEach((seg) => seg.coords.forEach((c) => out.push(asLngLat(c))));
    } else if (path?.vertices) {
      path.vertices.forEach((v) => out.push(asLngLat(v.lngLat)));
    }
    return out;
  };

  // Fly or ease to anything a panel or a menu can point at, given its
  // coordinates: one coordinate is dived at, a set is framed. Panel-aware
  // through getPanelOffset, so the target lands in the middle of the part of
  // the map the panel does NOT cover - which is the whole point of having one
  // of these rather than a bare easeTo at the container centre.
  // padding is zeroed rather than left alone: nothing sets map.padding today,
  // but a stale value would silently fight the offset, and the map context
  // menu's handlers have always cleared it.
  const NO_PADDING = { top: 0, bottom: 0, left: 0, right: 0 };

  const coordsBounds = (coords) => {
    const bounds = new mapboxgl.LngLatBounds();
    coords.forEach((c) => bounds.extend(c));
    return bounds;
  };

  const flyToCoords = (coords, { zoom = 18, duration = 1500 } = {}) => {
    const map = mapRef.current;
    if (!map || !coords?.length) return;
    // The move is ours, not the user's: a distance-sorted list must not
    // reorder its rows under the pointer when the camera lands.
    suppressMoveBump(duration);
    if (coords.length === 1) {
      map.flyTo({ center: coords[0], zoom, offset: getPanelOffset(), padding: NO_PADDING, duration });
      return;
    }
    // Compute the target camera with cameraForBounds, then flyTo that camera
    // with `offset` instead of `padding`. fitBounds animates the padding
    // transition itself, which collides with the fly-arc's low-zoom apex and
    // makes the map glitch - mirroring the single-coordinate path sidesteps it.
    const pp = getPanelPaddingForFitBounds();
    const cam = map.cameraForBounds(coordsBounds(coords), {
      padding: { top: 60, bottom: (pp.bottom || 0) + 60, left: (pp.left || 0) + 60, right: 60 },
      bearing: map.getBearing(),
      pitch: map.getPitch(),
    });
    if (!cam) return;
    map.flyTo({
      center: cam.center,
      zoom: cam.zoom,
      bearing: cam.bearing,
      pitch: cam.pitch,
      offset: getPanelOffset(),
      padding: NO_PADDING,
      duration,
    });
  };

  // Centring holds the zoom; several coordinates are centred on their middle.
  const centerToCoords = (coords, { duration = 500 } = {}) => {
    const map = mapRef.current;
    if (!map || !coords?.length) return;
    suppressMoveBump(duration);
    const center = coords.length === 1 ? coords[0] : coordsBounds(coords).getCenter();
    map.easeTo({ center, offset: getPanelOffset(), padding: NO_PADDING, duration });
  };

  // What the details panel has to keep in view. A sight selects as a marker, so
  // it needs no case of its own.
  const featureMapCoords = (feature) => {
    if (feature?.type === "marker") {
      const ll = feature.marker.getLngLat();
      return [[ll.lng, ll.lat]];
    }
    if (feature?.type === "path") return pathMapCoords(feature.path);
    return [];
  };

  // A region occupies its rectangle. The base map covers the world and a
  // download in flight has no bounds yet, so both frame nothing - the same
  // "nothing to show" a folder row gives back.
  const regionMapCoords = (region) => {
    if (!region || region.id === "__base__") return [];
    // A stopped region is deliberately not drawn, so framing or flying to it
    // would land the user on blank map.
    if (region.incomplete === "stopped") return [];
    if (region.north != null) {
      return [
        [region.west, region.north],
        [region.east, region.north],
        [region.east, region.south],
        [region.west, region.south],
      ];
    }
    if (region.bbox) {
      const [w, so, e, n] = region.bbox;
      return [[w, n], [e, n], [e, so], [w, so]];
    }
    return [];
  };

  // What a features-list row has to show. A folder has no geometry of its own,
  // so it stands for its direct features — collectionMembers rather than
  // subtreeFeatures: the row was clicked to see what is in THIS folder.
  // Anything not actually drawn is left out, or the camera would pull back to
  // take in something the user cannot see.
  const rowMapCoords = (row) => {
    if (!row?.ref) return [];
    // A folder frames nothing: its contents are not on the map while the list
    // is outside it, so there is nothing to bring into view — and the camera
    // staying put is what makes running the pointer over folders quiet.
    if (row.type === "collection") return [];
    if (row.type === "path") return pathMapCoords(row.ref);
    const ll = row.ref.getLngLat();
    return [[ll.lng, ll.lat]];
  };

  // Zoom out — only ever out — until every coordinate sits inside the part of
  // the viewport the panel does not cover. Shared by the details panel opening
  // and by a list row being clicked, so both frame a feature the same way:
  // never panning, so the user keeps their bearings, and never zooming in, so
  // clicking a single marker does not dive at it.
  const zoomOutToFitCoords = (coords) => {
    const map = mapRef.current;
    if (!map || !coords || coords.length === 0) return;
    const pp = getPanelPadding();
    const rect = map.getContainer().getBoundingClientRect();
    const MARGIN = 40;
    const aroundLL = getUnobstructedCenterLL();
    const cPx = map.project(aroundLL);
    const availW = Math.max(20, (rect.width - (pp.left || 0) - (pp.right || 0)) / 2 - MARGIN);
    const availH = Math.max(20, (rect.height - (pp.top || 0) - (pp.bottom || 0)) / 2 - MARGIN);
    let ratio = 1;
    let outside = false;
    for (const [lng, lat] of coords) {
      const p = map.project([lng, lat]);
      const dx = Math.abs(p.x - cPx.x);
      const dy = Math.abs(p.y - cPx.y);
      if (dx > availW) { ratio = Math.max(ratio, dx / availW); outside = true; }
      if (dy > availH) { ratio = Math.max(ratio, dy / availH); outside = true; }
    }
    // Only arm the move-bump guard when a move actually follows: it holds for
    // as long as the move lasts, and a move that never happens would leave it
    // to swallow the user's next real pan.
    if (!outside) return;
    const dz = Math.log2(ratio);
    const newZoom = Math.max(map.getMinZoom(), map.getZoom() - dz - 0.1);
    suppressMoveBump(500);
    // Zoom around the unobstructed-center pixel without touching center or
    // padding — avoids the low-zoom clamping jolt that a padding change
    // causes when the world bounds are already in view.
    map.easeTo({
      zoom: newZoom,
      around: aroundLL,
      duration: 500,
      bearing: map.getBearing(),
      pitch: map.getPitch(),
    });
  };

  const handleFeatureFlyTo = () => {
    if (!selectedFeature) return;
    flyToCoords(featureMapCoords(selectedFeature));
  };

  const handleFeatureCenterTo = () => {
    if (!selectedFeature) return;
    centerToCoords(featureMapCoords(selectedFeature));
  };

  // A trace or navigation under way is stopped first - asked.
  const handleFeatureNavigateTo = () => {
    if (!selectedFeature) return;
    if (isNavigationModeRef.current || sessionStashRef.current) {
      const feature = selectedFeature;
      askStopSession(() => navigateToFeature(feature));
      return;
    }
    navigateToFeature(selectedFeature);
  };
  const navigateToFeature = (selectedFeature) => {
    if (!selectedFeature) return;
    if (selectedFeature.type === "marker") {
      const pos = selectedFeature.marker.getLngLat();
      startNavigation([pos.lng, pos.lat]);
    } else if (selectedFeature.type === "path") {
      const path = selectedFeature.path;
      if (path.vertices.length === 0) return;
      startNavigation(path.vertices[0].lngLat);
    }
    setSelectedFeature(null);
  };

  const handleFeatureShare = () => {
    if (!selectedFeature) return;
    let url = null;
    if (selectedFeature.type === "marker") {
      url = buildMarkerUrl(selectedFeature.marker);
    } else if (selectedFeature.type === "path") {
      url = buildPathUrl(selectedFeature.path);
    }
    if (!url) return;
    shareOrCopy({ url, kind: "Link" });
  };

  const handleFeatureEmbed = () => {
    if (!selectedFeature) return;
    let url = null;
    if (selectedFeature.type === "marker") {
      url = buildMarkerUrl(selectedFeature.marker);
    } else if (selectedFeature.type === "path") {
      url = buildPathUrl(selectedFeature.path);
    }
    if (!url) return;
    shareOrCopy({ text: buildEmbedCode(url), kind: "Embed code" });
  };

  const handleFeatureExport = () => {
    if (!selectedFeature) return;
    if (selectedFeature.type === "marker") {
      const marker = selectedFeature.marker;
      const data = collectMarker(marker, captureCamera());
      const baseName = marker._markerName || (marker._sightPath ? "sight" : "marker");
      setExportAlert({ data, scope: { type: "marker", marker: data.markers[0] }, baseName });
    } else if (selectedFeature.type === "path") {
      const path = selectedFeature.path;
      const data = collectPath(path, serializeSnappedSegments, captureCamera());
      const baseName = path.name || (path.isTrack ? "track" : "path");
      setExportAlert({ data, scope: { type: "path", path: data.paths[0] }, baseName });
    }
  };

  const handleFeatureRename = () => {
    if (!selectedFeature) return;
    if (selectedFeature.type === "path") {
      namingTargetRef.current = { type: "path", target: selectedFeature.path };
    } else {
      namingTargetRef.current = { type: "marker", target: selectedFeature.marker };
    }
    setNameAlert(true);
  };

  const handleFeatureToggleVisibility = (itemOrEvent) => {
    let target = null;
    if (itemOrEvent && itemOrEvent.ref) target = itemOrEvent.ref;
    else if (selectedFeature?.type === "path") target = selectedFeature.path;
    else if (selectedFeature?.type === "marker") target = selectedFeature.marker;
    if (!target) return;
    target._hidden = !target._hidden;
    bumpFeaturesVersion();
    persistSavedFeatures();
  };

  // The sights a path still has: one pending deletion is already off the map
  // for the undo window, so the panel must not go on listing or counting it.
  const livingSights = (path) => (path?.sights || []).filter((s) => !s._pendingDelete);

  // Which of the two hidden rows a thing answers to. Every list test used to
  // read "not hidden, or not filtered out" - with two rows the question is
  // simply which row governs THIS thing, and whether that row is on.
  const hiddenAllowed = (f) => (f?._hidden ? featListFilter.hidden : featListFilter.unhidden);

  // The sights the panel may SHOW. The path's own panel was the one place a
  // filtered-out sight still appeared, which made the filter look broken: the
  // same sight was gone from the map and from the features list but still
  // listed here. The type test is the one the map uses (a sight has no mode of
  // its own, so it follows its path's); the hidden test is the one the features
  // list uses, since hiding is about listing, not about drawing.
  const visibleSights = (path) => {
    const f = featListFilter;
    if (!f.sights || !f.paths || !pathModeAllowed(f, path)) return [];
    return livingSights(path).filter((s) => (s._hidden ? f.hidden : f.unhidden));
  };

  // True when every one of the path's sights is hidden, which is what decides
  // whether the group action shows them or hides them. Not a per-sight toggle in
  // a loop: that would invert a half-hidden group into another half-hidden one.
  const allSightsHidden = (path) => {
    const sights = livingSights(path);
    return sights.length > 0 && sights.every((s) => !!s._hidden);
  };

  const toggleAllSights = (path) => {
    const sights = livingSights(path);
    if (!sights.length) return;
    const hide = !allSightsHidden(path);
    sights.forEach((s) => {
      if (hide) s._hidden = true;
      else delete s._hidden;
    });
    bumpFeaturesVersion();
    persistSavedFeatures();
  };

  // Deleting the feature the panel is showing leaves the panel with nothing to
  // show, so it has to go somewhere - and the one place that follows from the
  // deletion is where the thing was LISTED. That is the same step Back takes,
  // for the same reason: a sight is listed inside its path, everything else at
  // the level of the collection it was filed in.
  //  - the level is read from the deleted feature's own _collectionId rather
  //    than from whatever the list happens to be showing: those are usually the
  //    same, but the feature is the thing that was deleted, so it is the thing
  //    that says where the answer is. openListAt also puts the list back where
  //    it was scrolled.
  //  - only when the list is OPEN behind the details, which is what "opened
  //    from the list" means. A feature opened from the map has no list to go
  //    back to, and conjuring one would be answering a question nobody asked:
  //    there the panel just closes, as it always did.
  //  - a sight whose path is going too (deleting the path takes its sights
  //    with it) has no path to return to, so it falls through to the level.
  const handleFeatureDelete = () => {
    if (!selectedFeature) return;
    const isPath = selectedFeature.type === "path";
    const target = isPath ? selectedFeature.path : selectedFeature.marker;
    const sightPath = isPath ? null : target._sightPath;
    // Decided before the delete runs, while the feature can still say where it
    // lived.
    const home = target?._collectionId ?? null;
    const goBack = () => {
      if (sightPath && !sightPath._pendingDelete) {
        setSelectedFeature({ type: "path", path: sightPath });
        return;
      }
      if (!showFeaturesListRef.current) {
        setSelectedFeature(null);
        return;
      }
      openListAt(home && collectionsRef.current.some((c) => c._id === home) ? home : null);
    };
    goBack();
    queueDelete(target, isPath ? "path" : (sightPath ? "sight" : "marker"));
  };

  const handleFeatureDetachSight = (markerArg) => {
    const marker = markerArg ?? (selectedFeature?.type === "marker" ? selectedFeature.marker : null);
    if (!marker) return;
    const path = marker._sightPath;
    if (!path) return;
    if (path.sights) path.sights = path.sights.filter((m) => m !== marker);
    const pos = marker.getLngLat();
    const name = marker._markerName;
    // From the lock, not from the old pin: a selected row or an open panel
    // makes a sight movable only for as long as it is selected.
    const draggable = !featuresLockedRef.current;
    const description = marker._description;
    const hidden = !!marker._hidden;
    marker.remove();
    markersRef.current = markersRef.current.filter((m) => m !== marker);
    const newMarker = createMarkerRef.current(pos, "#ff6f00");
    if (description) newMarker._description = description;
    if (hidden) newMarker._hidden = true;
    // A sight inherits its collection from its path; leaving the path must not
    // silently eject it from the folder it was showing in.
    if (path._collectionId) newMarker._collectionId = path._collectionId;
    if (name) {
      newMarker._markerName = name;
      updateMarkerLabel(newMarker);
    }
    if (!draggable) newMarker.setDraggable(false);
    // The sight was persisted inside its path; as a free marker it needs its
    // own entry, and the path's has to lose it.
    if (!newMarker._id) newMarker._id = generateFeatureId();
    persistSavedFeaturesRef.current?.();
    if (!markerArg) {
      setSelectedFeature({ type: "marker", marker: newMarker });
    }
    bumpFeaturesVersion();
    // Handed back for the selection's Move, which files it in the destination:
    // a sight picked without its path becomes exactly this marker.
    return newMarker;
  };

  // A fresh trace is anchored to the path start; a resumed one picks up where it
  // stopped, which is the last point of the traced overlay. The overlay only
  // counts for the path it was traced on — another path's progress is not ours.
  const traceAnchorPos = (path) => {
    const passed = passedPathCoordsRef.current;
    if (activePathRef.current === path && passed.length > 0) {
      return { pos: passed[passed.length - 1], resuming: true };
    }
    return { pos: path?.vertices?.[0]?.lngLat ?? null, resuming: false };
  };

  // A trace whose split has already reached the end of the line (the same
  // along-line test the geolocate handler completes on). A paused trace in this
  // state has nothing left to walk, so Resume or Pause finish it instead.
  const traceFullyPassed = () => {
    if (!isTracingPathRef.current) return false;
    const passed = passedPathCoordsRef.current;
    const path = activePathRef.current;
    if (!path || !passed?.length) return false;
    let line;
    try { line = pathHelpersRef.current?.getRenderedLine?.(path); } catch { line = null; }
    if (!line || line.length < 2) return false;
    const si = routeSplitIndexRef.current ?? 0;
    return haversineDistance([passed[passed.length - 1], ...line.slice(si + 1)]) <= TRACE_NEAR_M;
  };

  // Guard for Start/Resume. Returns true when the user is close enough, and
  // toasts the reason when they are not.
  const isUserNearTraceAnchor = (path) => {
    const ctrl = locationControlRef.current;
    if (!ctrl || ctrl._lastPostionLat == null || ctrl._lastPostionLong == null) {
      showToast("Enable location to trace path.", 3000);
      return false;
    }
    const { pos: anchor, resuming } = traceAnchorPos(path);
    if (!anchor) return false;
    const userPos = [ctrl._lastPostionLong, ctrl._lastPostionLat];
    if (haversineDistance([userPos, anchor]) > TRACE_NEAR_M) {
      showToast(resuming ? "You need to be near the last traced point." : "You need to be near the path start point.", 3000);
      return false;
    }
    return true;
  };

  // The same questions asked quietly, for dimming the controls that would
  // refuse. A missing fix counts as "not near": the click then explains why.
  const nearLngLat = (pos) =>
    !!userFix && !!pos && haversineDistance([userFix, pos]) <= TRACE_NEAR_M;
  const nearTraceAnchor = (path) => !!path && nearLngLat(traceAnchorPos(path).pos);
  const nearPoint = (target) => {
    const p = target?.getLngLat?.();
    return !!p && nearLngLat([p.lng, p.lat]);
  };

  // Entering trace mode asks nothing of the user's position itself. The detail
  // panel's Trace icon only calls it near the trace anchor (see the ribbon
  // there); Start checks the start point again, and says so if it is missed.
  // Reached from the Trace side action in either the features list or the
  // detail panel, so the path is the row's when it has one and the selected one
  // otherwise.
  const handleFeatureTrace = (pathArg) => {
    const path = pathArg ?? (selectedFeature?.type === "path" ? selectedFeature.path : null);
    if (!path || path.vertices.length < 2) return;
    // A trace or navigation under way is stopped first - asked.
    if (isNavigationModeRef.current || sessionStashRef.current) {
      askStopSession(() => handleFeatureTrace(path));
      return;
    }
    const go = (mode) => {
      // The trace takes over the map, so the panel goes — same as entering path
      // editing.
      setSelectedFeature(null);
      setOpenFeaturesList(false);
      // Traced in the mode just chosen. The path is snapped to it for the
      // trace only: the pre-trace snapshot puts it back afterwards.
      confirmTracePath(mode, path);
    };
    // Traced the way the path was made: its own snapping, or straight lines
    // for a free path. In a browser, which records nothing, the user is asked
    // first whether to go on anyway - BEFORE anything is given up, so Cancel
    // leaves them exactly where they were, panel and all.
    const mode = path.roadSnap || null;
    if (!canRecordWalks()) {
      setTraceWebAlert({ run: () => go(mode) });
      return;
    }
    go(mode);
  };

  // A RECORD is a claim about where its owner was, so it is only made where
  // that claim can be checked: the app, on a phone whose fixes the system
  // flags when they are mocked (see the watcher's `simulated` test). A browser
  // hands the page whatever position its dev tools are set to, one menu away,
  // so a record made there would prove nothing - and a record that proves
  // nothing is worse than none, because it still looks like one.
  // Tracing itself still works in a browser; only the recording is withheld,
  // and the user is told before starting (see traceWebAlert).
  const canRecordWalks = () => Capacitor.isNativePlatform();

  // One visit: the same shape a trace leaves, minus the span. A trace covers a
  // stretch of time, a visit is a moment, so finishedAt and durationMs are
  // simply absent and the record row leaves the range and duration off.
  const makeVisitRecord = (at) => ({
    id: generateFeatureId(),
    name: formatDateYMD(new Date(at)),
    startedAt: at,
  });

  // The freeze lives in createMarker's setDraggable wrapper, which only
  // re-evaluates when something calls setDraggable - and the panel called it
  // when it opened, before this record existed. Without re-asserting here, a
  // marker stays draggable for as long as its panel stays open after recording:
  // precisely the moment the user is holding it. recordVisit and its Undo are
  // only reachable from an open panel, where the intent is "draggable", so
  // re-asserting that intent lets the veto (and the cursor) take hold now.
  const reapplyDragFreeze = (target) => {
    if (target?.setDraggable) target.setDraggable(true);
  };

  // Add a visit to a marker or sight, but only from where it actually is. The
  // position handling mirrors isUserNearTraceAnchor, down to the voice of the
  // messages, because this is the same question asked of a different feature.
  const recordVisit = (target) => {
    if (!target) return;
    const noun = target._sightPath ? "sight" : "marker";
    // Said before the position is even looked at: being in the right place is
    // not the question in a browser, since nothing would be kept either way.
    if (!canRecordWalks()) {
      showToast(`Visits are recorded in the app. Nothing is kept for a ${noun} here.`, 3000);
      return;
    }
    const ctrl = locationControlRef.current;
    if (!ctrl || ctrl._lastPostionLat == null || ctrl._lastPostionLong == null) {
      showToast("Enable location to record a visit.", 3000);
      return;
    }
    const pos = target.getLngLat();
    const userPos = [ctrl._lastPostionLong, ctrl._lastPostionLat];
    if (haversineDistance([userPos, [pos.lng, pos.lat]]) > TRACE_NEAR_M) {
      showToast(`You need to be near the ${noun} to record a visit.`, 3000);
      return;
    }
    const rec = makeVisitRecord(Date.now());
    if (!target._traces) target._traces = [];
    target._traces.push(rec);
    reapplyDragFreeze(target);
    const save = () => {
      persistSavedFeatures();
      bumpFeaturesVersion();
    };
    save();
    const name = target._markerName || (noun === "sight" ? "Sight" : "Marker");
    showToast({
      text: `${name} recorded.`,
      action: {
        label: "Undo",
        onClick: () => {
          const list = target._traces;
          const idx = list ? list.findIndex((r) => r.id === rec.id) : -1;
          if (idx >= 0) list.splice(idx, 1);
          if (list && list.length === 0) delete target._traces;
          reapplyDragFreeze(target);
          save();
          setToastMsg(null);
        },
      },
    }, UNDO_MS);
  };

  // A tracing record is pure data — no map layers or markers to keep alive during
  // a pending window — so unlike queueDelete this applies straight away and Undo
  // puts the record back where it was.
  const deleteTraceRecord = (path, recId) => {
    const list = path?._traces;
    const idx = list ? list.findIndex((r) => r.id === recId) : -1;
    if (idx < 0) return;
    const [removed] = list.splice(idx, 1);
    if (list.length === 0) delete path._traces;
    setTraceActionsOpenId(null);
    const save = () => {
      persistSavedFeatures();
      bumpFeaturesVersion();
    };
    save();

    showToast({
      text: "Tracing record deleted",
      action: {
        label: "Undo",
        onClick: () => {
          if (!path._traces) path._traces = [];
          path._traces.splice(Math.min(idx, path._traces.length), 0, removed);
          save();
          setToastMsg(null);
        },
      },
    }, UNDO_MS);
  };

  // Clearing the whole history is the one way back to editing a path that has
  // been traced. Reached deliberately, from the tracing row's own Delete all,
  // and it still both asks first and offers the records back afterwards.
  const confirmDeleteAllTraces = () => {
    const path = deleteTracesAlert;
    setDeleteTracesAlert(null);
    const removed = path?._traces;
    if (!removed?.length) return;
    delete path._traces;
    setTraceActionsOpenId(null);
    const save = () => {
      persistSavedFeatures();
      bumpFeaturesVersion();
    };
    save();
    showToast({
      text: "Tracing data deleted.",
      action: {
        label: "Undo",
        onClick: () => {
          path._traces = removed;
          save();
          setToastMsg(null);
        },
      },
    }, UNDO_MS);
  };

  // === Features list handlers ===
  const toggleFeatListSort = (field) => {
    setFeatListSort((prev) => (prev === `${field}-asc` ? `${field}-desc` : `${field}-asc`));
  };

  // Persist the chosen sort so reopening the list — or the app — keeps it.
  useEffect(() => {
    try {
      localStorage.setItem("rontomap_feat_list_sort", featListSort);
    } catch {
      /* storage unavailable (private mode) — the sort just won't be remembered */
    }
  }, [featListSort]);

  const featuresListAll = useMemo(() => {
    const map = mapRef.current;
    if (!map) return [];
    // Distance sort is measured from the centre of the VISIBLE area - the part
    // of the map in front of the user, the panel's half of it being no use for
    // judging what is near. Re-runs on moveend via mapCenterTick, so panning
    // re-orders the list, and on sheetLevel, since dragging the sheet changes
    // what is visible without moving the map at all.
    const ref = getUnobstructedCenterLL();
    const refLat = ref.lat;
    const refLng = ref.lng;
    const items = [];

    // The root list shows features that belong to no collection; a drilled-in
    // list shows only that collection's own members, not its descendants' —
    // the view is one level deep whatever the depth. `?? null` on both sides so
    // an absent _collectionId reads as root.
    const scopeId = openCollectionId ?? null;
    const inScope = (f) => (f._collectionId ?? null) === scopeId;

    // Standing inside a hidden folder with hidden items filtered out: nothing
    // here is effectively visible, so nothing is listed. Keeps the cascade
    // honest at depth, the way the root list's hidden folder already is.
    if (!featListFilter.hidden && collectionPath(scopeId).some((c) => c._hidden)) return [];

    if (featListFilter.markers) {
      for (const m of markersRef.current) {
        if (m._sightPath) continue;
        if (m._pendingDelete) continue;
        if (!inScope(m)) continue;
        if (!hiddenAllowed(m)) continue;
        const ll = m.getLngLat();
        items.push({
          type: "marker",
          name: m._markerName || "Marker",
          lngLat: ll,
          dist: haversinePoint(refLat, refLng, ll.lat, ll.lng),
          length: 0,
          ref: m,
        });
      }
    }

    if (featListFilter.paths) {
      for (const p of pathsRef.current) {
        if (!p.isFinished) continue;
        if (p._pendingDelete) continue;
        if (!inScope(p)) continue;
        if (!hiddenAllowed(p)) continue;
        // Its sights go with it: they are collected inside this loop.
        if (!pathModeAllowed(featListFilter, p)) continue;
        if (!p.vertices || p.vertices.length === 0) continue;
        const bounds = new mapboxgl.LngLatBounds();
        let extended = false;
        if (p.snappedSegments && p.snappedSegments.length > 0) {
          p.snappedSegments.forEach((seg) => seg.coords.forEach((c) => { bounds.extend(c); extended = true; }));
        }
        if (!extended) {
          p.vertices.forEach((v) => { bounds.extend(v.lngLat); extended = true; });
        }
        if (!extended) continue;
        const c = bounds.getCenter();
        let dist = p.routeDistance;
        if (dist == null && p.vertices.length >= 2) {
          dist = haversineDistance(p.vertices.map((v) => v.lngLat));
        }
        // A path's sights ride along under it, indented, in the path's own
        // order rather than the list's sort — they belong to the path, not to
        // the level. The same filters as on the map: no sights without paths.
        const sights = featListFilter.sights
          ? (p.sights || [])
              .filter((sm) => !sm._pendingDelete && hiddenAllowed(sm))
              .map((sm) => ({
                type: "sight",
                name: sm._markerName || "Sight",
                lngLat: sm.getLngLat(),
                ref: sm,
              }))
          : [];
        items.push({
          type: "path",
          name: p.name || "Path",
          lngLat: c,
          dist: haversinePoint(refLat, refLng, c.lat, c.lng),
          length: dist || 0,
          snap: pathDisplayMode(p),
          duration: p.routeDuration,
          ref: p,
          sights,
        });
      }
    }

    const [field, dir] = featListSort.split("-");
    const mul = dir === "desc" ? -1 : 1;
    items.sort((a, b) => {
      if (field === "name") return mul * a.name.localeCompare(b.name);
      if (field === "dist") return mul * (a.dist - b.dist);
      return 0;
    });

    // Collections are always name-ascending among themselves — they have no
    // location, so the distance sort can say nothing meaningful about them.
    // They lead the list when sorting by name, where they belong to the same
    // ordering as the features, and trail it when sorting by distance, where
    // they don't. That was never a rule about the root, so it holds at every
    // depth. The type filters deliberately do not apply: a folder is a
    // container, and hiding the only door to its contents would strand them.
    // The hidden filter does apply, with the same inverted sense as features:
    // hiding cascades, so a folder and its contents leave the list together.
    //
    // Feature counts are tallied per folder once and then rolled up the tree:
    // asking for a folder's whole subtree per row would re-walk the same
    // folders once per sibling. A count describes contents, not the current
    // view, so the type and hidden filters leave it alone — but _pendingDelete
    // does not, since that is a preview of the deletion.
    // Objects rather than Maps: the component is named Map, so the global is
    // shadowed module-wide (see applyFeatureVisibility).
    const directCount = Object.create(null);
    const bump = (id) => { if (id) directCount[id] = (directCount[id] || 0) + 1; };
    for (const m of markersRef.current) {
      if (m._sightPath || m._pendingDelete) continue;
      bump(m._collectionId);
    }
    for (const p of pathsRef.current) {
      if (!p.isFinished || p._pendingDelete || !p.vertices?.length) continue;
      bump(p._collectionId);
    }
    const subtotal = Object.create(null);
    const countIn = (id, seen) => {
      if (subtotal[id] !== undefined) return subtotal[id];
      if (seen.has(id)) return 0;
      seen.add(id);
      let n = directCount[id] || 0;
      for (const kid of childCollections(id)) n += countIn(kid._id, seen);
      subtotal[id] = n;
      return n;
    };

    // Folders are listed only when their own row says so - and then they
    // answer the hidden pair like everything else.
    const collectionRows = [];
    for (const c of featListFilter.collections ? childCollections(scopeId) : []) {
      if (c._pendingDelete) continue;
      if (!hiddenAllowed(c)) continue;
      collectionRows.push({
        type: "collection",
        name: c.name || "Collection",
        dist: 0,
        length: 0,
        ref: c,
        // Sub-folders are the direct children — what opening this row shows.
        // Features are the whole subtree — what deleting it would take and what
        // hiding it hides; a folder of folders holding thirty markers must not
        // advertise itself as empty.
        folderCount: childCollections(c._id).filter((k) => !k._pendingDelete).length,
        count: countIn(c._id, new Set()),
      });
    }
    // Under the name sort collections share the features' ordering, so they
    // follow its direction too. Under the distance sort there is no direction
    // to follow — they have no location — so they stay name-ascending.
    const collMul = field === "name" ? mul : 1;
    collectionRows.sort((a, b) => collMul * a.name.localeCompare(b.name));

    // Each path is followed by its sights only now, after sorting, so the sort
    // moves a path and its sights together.
    const rows = items.flatMap((it) => (it.sights?.length ? [it, ...it.sights] : [it]));
    return field === "name" ? [...collectionRows, ...rows] : [...rows, ...collectionRows];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [featListFilter, featListSort, mapCenterTick, featuresVersion, openCollectionId, sheetLevel]);

  // Selection mode has no Filter of its own - the slot is Delete selected -
  // so nothing narrows the list while picking any more, and the rows shown are
  // simply the rows there are. Kept as its own name because everything that
  // reads the list on screen reads it through here.
  const featuresListItems = featuresListAll;

  // Opening a row: a feature opens its details panel, a collection is entered.
  // It is the second click on a row, the first having selected it, or the
  // row's own Open action. The list stays mounted (hidden via CSS) so its
  // scroll position is preserved, and the details panel inherits the current
  // sheet level.
  const openFeatureListItem = (item) => {
    resetRowClick();
    setSelectedFeatureListRef(null);
    setHoveredListRef(null);
    // Activating a collection means entering it, not opening a details panel.
    if (item.type === "collection") {
      setOpenCollectionId(item.ref._id);
      return;
    }
    listRestoreRef.current = {
      scrollTop: listScrollRef.current?.scrollTop || 0,
    };
    setSkipPanelAnim(true);
    if (item.type === "path") {
      setSelectedFeature({ type: "path", path: item.ref });
    } else {
      setSelectedFeature({ type: "marker", marker: item.ref });
    }
  };

  // Lights a feature on the map and returns what puts it out again. A path
  // lights whole — line, vertices and sights; a marker or a sight its own pin.
  // A folder has no map presence, so it lights nothing.
  // `includeSight` narrows which of a path's sights are lit with it - the
  // selection's blue passes the ticks, so a sight un-ticked under a ticked path
  // goes dark with its box. Left out everywhere else, where a path lights whole.
  const glowFeature = (ref, glowClass, includeSight) => {
    const map = mapRef.current;
    if (!map || !ref || ref._isCollection) return () => {};
    const els = [];
    let layerId = null;
    if (ref.vertices) {
      layerId = ref.layerId;
      if (map.getLayer(layerId)) {
        map.setPaintProperty(layerId, "line-width", 6);
        map.setPaintProperty(layerId, "line-opacity", 0.8);
      }
      ref.vertices.forEach((v) => els.push(v.marker.getElement()));
      (ref.sights || []).forEach((sm) => {
        if (!includeSight || includeSight(sm)) els.push(sm.getElement());
      });
    } else {
      els.push(ref.getElement());
    }
    els.forEach((el) => el.classList.add(glowClass));
    return () => {
      if (layerId && map.getLayer(layerId)) {
        map.setPaintProperty(layerId, "line-width", ["coalesce", ["get", "width"], 3]);
        map.setPaintProperty(layerId, "line-opacity", 1);
      }
      els.forEach((el) => el.classList.remove(glowClass));
    };
  };

  // REVEALING a row: its side actions show, its feature glows grey and the map
  // zooms out until it is clear of the panel. A mouse reveals by hovering (the
  // zoom waits for the pointer to rest, see hoverRevealProps); touch, having
  // no hover, by the row's ellipsis button. A click on the row itself opens it.
  // Moving the map leaves the revealed row alone.
  const selectFeatureListRow = (row) => {
    setSelectedFeatureListRef(row.ref);
    const coords = rowMapCoords(row);
    if (coords.length) zoomOutToFitCoords(coords);
  };

  // While picking, a click on a FOLDER opens it - walking into folders is how
  // the list reaches a destination for Move or Copy - and its tick box ticks
  // it. A click on a FEATURE ticks it (or unticks it). Nothing opens a detail
  // panel: that would abandon the mode and the selection with it.
  const handlePickRowClick = (row) => {
    if (row.type === "collection") {
      openFeatureListItem(row);
      return;
    }
    toggleAddSelection(row.ref);
  };

  // A click opens: a feature's detail panel, or the folder itself. Revealing
  // the side actions is the hover's (mouse) or the ellipsis's (touch) job.
  const handleRowClick = (row) => {
    openFeatureListItem(row);
  };

  // Mouse hover reveals a row's actions and grey glow at once, and after the
  // pointer has rested a moment zooms the map out to the row's feature - so
  // sweeping across the list does not shake the map. Shared by the list's rows
  // (setHover = setHoveredListRef) and the offline panel's.
  const hoverZoomTimerRef = useRef(null);
  const HOVER_ZOOM_MS = 300;
  const hoverRevealProps = (key, coordsOf, setHover) => ({
    onPointerEnter: (e) => {
      if (e.pointerType !== "mouse") return;
      setHover(key);
      clearTimeout(hoverZoomTimerRef.current);
      hoverZoomTimerRef.current = setTimeout(() => {
        const coords = coordsOf();
        if (coords.length) zoomOutToFitCoords(coords);
      }, HOVER_ZOOM_MS);
    },
    onPointerLeave: (e) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(hoverZoomTimerRef.current);
      setHover((cur) => (cur === key ? null : cur));
    },
  });

  // The lit state of the list's rows, held here rather than set and unset by
  // the handlers, so it can never outlive its row. Only while the list is what
  // the panel shows: the details view lights its own feature.
  //
  // Selecting a row lights and frames it, and nothing more. Dragging belongs to
  // the open detail panel — a feature you can move by accident while merely
  // picking it out of a list is a feature you can move without meaning to.
  //
  // Grey for the row under the pointer, blue for the selected one, which is the
  // colour each row shows. The selected row wins when it is also the hovered
  // one, so resting on it does not quieten its glow.
  useEffect(() => {
    if (!showFeaturesList || selectedFeature) return;
    const cleanups = [];
    // While picking, blue is what TICKED looks like - on the rows and on the
    // map alike - so every ticked feature glows, not just one. A collection
    // glows nothing of its own (glowFeature says so), which is right: a folder
    // is not a thing on the map.
    if (selectMode) {
      addSelection.forEach((ref) => cleanups.push(
        glowFeature(ref, "feature-glow-blue", (sm) => addSelection.has(sm)),
      ));
      // Grey for the row being looked at - the one the pointer is on, and the
      // one the last click framed, which is the same thing said with the
      // camera. A ticked row is already blue, and one ref cannot be both, so
      // the two are de-duplicated before they are lit.
      const greys = new Set(
        [selectedFeatureListRef, hoveredListRef].filter((r) => r && !addSelection.has(r)),
      );
      greys.forEach((ref) => cleanups.push(glowFeature(ref, "feature-glow-grey")));
      return () => cleanups.forEach((c) => c());
    }
    // Outside picking, revealed (by the ellipsis) and hovered rows are both
    // only being looked at: grey. Blue is kept for ticked.
    new Set([selectedFeatureListRef, hoveredListRef].filter(Boolean))
      .forEach((ref) => cleanups.push(glowFeature(ref, "feature-glow-grey")));
    return () => cleanups.forEach((c) => c());
  }, [selectedFeatureListRef, hoveredListRef, showFeaturesList, selectedFeature, selectMode, addSelection]);

  // A sight row inside a path's detail panel follows the same steps as a list
  // row. The lighting is the panel's own glow effect, which narrows to the
  // hovered or selected sight instead of the whole path; the sights of an open
  // path are already movable.
  // As a list row: a click opens the sight. Revealing its actions (grey glow,
  // map fitted) is the hover's or, on touch, the ellipsis's job.
  const handleSightRowClick = (sight) => {
    openSightRow(sight);
  };

  const revealSightRow = (sight) => {
    setSightActionsOpen(sight);
    const ll = sight.getLngLat();
    zoomOutToFitCoords([[ll.lng, ll.lat]]);
  };

  const openSightRow = (sight) => {
    resetRowClick();
    setSightActionsOpen(null);
    setHoveredSight(null);
    setSelectedFeature({ type: "marker", marker: sight });
  };

  // Touch has no hover, so the first tap on a row reveals its side actions and
  // only a tap on an already revealed row does what a click does. A scroll never
  // gets this far — the browser fires no click after a drag — so a tap needs no
  // slop or timer of its own. The click handler tells the two input kinds apart
  // by the pointer that went down last: a mouse click always acts at once, its
  // hover having revealed the row already.
  const lastPointerTypeRef = useRef("mouse");
  const noteRowPointer = (e) => { lastPointerTypeRef.current = e.pointerType; };

  // A second click on an already selected row means two different things, told
  // apart by nothing but the gap since the click that selected it: inside the
  // double-click window it OPENS the row, after it the camera FLIES to what the
  // row stands for. Read at the moment of the second click, so neither action
  // waits on a timer - and the same from a mouse as from a finger, where the
  // double tap is the same gesture.
  // 300 ms is the window the rest of the file already uses (useDoubleTap, and
  // the marker element's own click debounce).
  const ROW_DBL_MS = 300;
  const lastRowClickRef = useRef({ key: null, at: 0 });
  const isFastSecondClick = (key) => {
    const now = Date.now();
    const prev = lastRowClickRef.current;
    lastRowClickRef.current = { key, at: now };
    return prev.key === key && now - prev.at <= ROW_DBL_MS;
  };
  const resetRowClick = () => { lastRowClickRef.current = { key: null, at: 0 }; };

  // True when the click was the touch tap that revealed the row, in which case
  // it has done its job and the row's own action must not run.
  const consumeRevealTap = (revealed, reveal) => {
    if (lastPointerTypeRef.current === "mouse" || revealed) return false;
    reveal();
    return true;
  };

  // Offline rows reveal their side actions on hover / first tap like feature
  // rows do. Kept separate from shownRegionId and selectedRoutingSubId, which
  // still mean "highlighted on the map" and "selected routing row" — a click on
  // an offline row keeps flying to its region or expanding its list.
  const offlineRowRevealProps = (id) => ({
    onPointerEnter: (e) => { if (e.pointerType === "mouse") setHoveredOfflineRowId(id); },
    onPointerLeave: (e) => { if (e.pointerType === "mouse") setHoveredOfflineRowId((cur) => (cur === id ? null : cur)); },
    onPointerDown: noteRowPointer,
    onContextMenu: (e) => e.preventDefault(),
  });

  // An offline row's click, gated so that on touch the first tap only reveals.
  const offlineRowClick = (id, run) => () => {
    if (consumeRevealTap(hoveredOfflineRowId === id, () => setHoveredOfflineRowId(id))) return;
    run();
  };

  // Bottom sheet drag handlers (portrait + desktop mouse)
  // The features list and a feature's details are one panel showing two views,
  // so closing either view closes the panel.
  const closeFeaturePanel = () => {
    setSelectedFeature(null);
    setOpenFeaturesList(false);
  };
  // From details back to the list view of the same panel. Returning to the
  // level the list was left at puts it back where it was scrolled; any other
  // level starts at the top anyway.
  const openListAt = (collectionId) => {
    const restore = collectionId === openCollectionId ? listRestoreRef.current : null;
    setSkipPanelAnim(true);
    setSelectedFeature(null);
    setOpenCollectionId(collectionId);
    setOpenFeaturesList(true);
    if (restore?.scrollTop != null) {
      requestAnimationFrame(() => {
        if (listScrollRef.current) listScrollRef.current.scrollTop = restore.scrollTop;
      });
    }
  };
  // One step up from the open details, the same step the breadcrumb's last link
  // takes: a sight goes back to its path, anything else to the collection it
  // is filed in (the root when that is gone).
  const handleDetailsBack = () => {
    if (!selectedFeature) return;
    const sightPath = selectedFeature.type === "marker" ? selectedFeature.marker._sightPath : null;
    if (sightPath) {
      setSelectedFeature({ type: "path", path: sightPath });
      return;
    }
    const target = selectedFeature.type === "path" ? selectedFeature.path : selectedFeature.marker;
    const id = target?._collectionId;
    openListAt(id && collectionsRef.current.some((c) => c._id === id) ? id : null);
  };
  const dismissPanel = () => {
    if (showOfflineMapsPanel) setShowOfflineMapsPanel(false);
    else closeFeaturePanel();
  };
  const getSheetPeekHeight = () => Math.round(window.innerHeight * 0.25);

  const sheetDragStart = (clientY) => {
    sheetDragRef.current.startY = clientY;
    sheetDragRef.current.dragging = true;
    sheetDragRef.current.startLevel = sheetLevel;
    const panel = featurePanelRef.current;
    if (panel) {
      panel.style.transition = "none";
      sheetDragRef.current.startHeight = panel.offsetHeight;
    }
  };
  const sheetDragMove = (clientY) => {
    if (!sheetDragRef.current.dragging || !featurePanelRef.current) return;
    const deltaY = clientY - sheetDragRef.current.startY;
    const panel = featurePanelRef.current;
    const isList = panel.classList.contains("panel-list");

    if (isList) {
      const vh = window.innerHeight;
      const minH = vh * 0.25;
      const maxH = vh * 0.75;
      const newH = Math.min(maxH, sheetDragRef.current.startHeight - deltaY);
      if (newH >= minH) {
        panel.style.height = `${newH}px`;
        panel.style.maxHeight = "none";
        panel.style.transform = "";
      } else {
        panel.style.height = `${minH}px`;
        panel.style.maxHeight = "none";
        panel.style.transform = `translateY(${minH - newH}px)`;
      }
    } else {
      const vh = window.innerHeight;
      const minH = vh * 0.25;
      const maxH = vh * 0.75;
      const newH = Math.min(maxH, sheetDragRef.current.startHeight - deltaY);
      if (newH >= minH) {
        panel.style.height = `${newH}px`;
        panel.style.maxHeight = "none";
        panel.style.transform = "translateY(0)";
      } else {
        panel.style.height = `${minH}px`;
        panel.style.maxHeight = "none";
        panel.style.transform = `translateY(${minH - newH}px)`;
      }
    }
  };
  const sheetDragEnd = () => {
    if (!sheetDragRef.current.dragging || !featurePanelRef.current) return;
    sheetDragRef.current.dragging = false;
    const panel = featurePanelRef.current;
    panel.style.transition = "";

    const cleanupPanel = () => {
      if (featurePanelRef.current) {
        featurePanelRef.current.style.transform = "";
        featurePanelRef.current.style.height = "";
        featurePanelRef.current.style.maxHeight = "";
      }
    };

    const vh = window.innerHeight;
    const finalH = panel.offsetHeight;
    const translateMatch = panel.style.transform.match(/translateY\((.+?)px\)/);
    const belowMin = (translateMatch && parseFloat(translateMatch[1]) > 0) || finalH < vh * 0.15;

    // Close only when dragged down past the min from level 0. From levels 1/2,
    // a big down-flick just collapses to level 0.
    if (belowMin && sheetDragRef.current.startLevel === 0) {
      preferredSheetLevel.current = 0;
      panel.style.height = "";
      panel.style.transform = "translateY(100%)";
      setTimeout(() => { dismissPanel(); cleanupPanel(); }, 300);
      return;
    }

    // Snap to the closest level based on final height, not drag delta, so a long
    // flick can jump multiple levels.
    let targetLevel;
    if (finalH < vh * 0.375) targetLevel = 0;
    else if (finalH < vh * 0.625) targetLevel = 1;
    else targetLevel = 2;

    setSheetLevel(targetLevel);
    preferredSheetLevel.current = targetLevel;
    cleanupPanel();
  };

  // Touch handlers
  const handleSheetDragStart = (e) => sheetDragStart(e.touches[0].clientY);
  const handleSheetDragMove = (e) => sheetDragMove(e.touches[0].clientY);
  const handleSheetDragEnd = (e) => sheetDragEnd(e.changedTouches[0].clientY);

  // Mouse handlers (desktop)
  const handleSheetMouseDown = (e) => {
    e.preventDefault();
    sheetDragStart(e.clientY);
    const onMove = (ev) => { ev.preventDefault(); sheetDragMove(ev.clientY); };
    const onUp = (ev) => {
      sheetDragEnd(ev.clientY);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  // This menu deliberately leaves the features list and the detail panel open,
  // so its camera actions run with the panel on screen and have to account for
  // it exactly as the in-panel ones do - otherwise "centre here" puts the
  // clicked point under the bottom sheet or behind the sidebar.
  const handleCenterHere = () => {
    const ll = mapClickMenu.lngLat;
    centerToCoords([[ll.lng, ll.lat]]);
    setMapClickMenu(null);
  };

  const handleFlyHere = () => {
    const map = mapRef.current;
    const z = map.getZoom();
    const targetZoom =
      z < 8 ? 10 :
      z < 12 ? 14 :
      z < 16 ? 18 :
      z < 20 ? 22 :
      z;
    const ll = mapClickMenu.lngLat;
    flyToCoords([[ll.lng, ll.lat]], { zoom: targetZoom });
    setMapClickMenu(null);
  };

  // A folder stands for everything inside it: ticking one ticks its whole
  // subtree - sub-folders and features alike - which is also what makes those
  // features glow wherever they are drawn. subtreeFeatures skips sights, a
  // sight having no collection of its own, so each path hands over its own:
  // a path stands for its sights the way a folder stands for its contents.
  const subtreeRefs = (collection) => [
    ...collectionSubtree(collection._id),
    ...(() => {
      const { markers, paths } = subtreeFeatures(collection._id);
      return [...markers, ...paths, ...paths.flatMap((p) => p.sights || [])];
    })(),
  ];

  // What a ticked thing would travel INSIDE, innermost first - the question
  // both the un-tick cascade and topLevelPicks ask. A sight's innermost parent
  // is its PATH, not a folder: ancestorCollections reads _collectionId, which a
  // sight has not got, so without this a sight would look parentless and a
  // ticked path would try to move its own sights out of itself.
  const pickParents = (ref) => {
    const sightPath = ref && !ref._isCollection ? ref._sightPath : null;
    if (sightPath) return [sightPath, ...ancestorCollections(sightPath)];
    return ancestorCollections(ref);
  };

  // The folders a thing sits inside, innermost first.
  const ancestorCollections = (ref) => {
    const out = [];
    let id = ref?._isCollection ? (ref._parentId ?? null) : (ref?._collectionId ?? null);
    const seen = new Set();
    while (id && !seen.has(id)) {
      seen.add(id);
      const c = collectionsRef.current.find((x) => x._id === id);
      if (!c) break;
      out.push(c);
      id = c._parentId ?? null;
    }
    return out;
  };

  // Can this be ticked at all? Said once, because three routes ask: a row's
  // Select action, a click on the feature out on the map, and Select all.
  // Everything listed can, sights included: one picked without its path becomes
  // a marker when it is moved or copied, which is the only thing a sight can
  // honestly be once it is off its line.
  const canTickForAdd = (ref) => !!ref && !!selectModeRef.current;

  // What one tick reaches: a folder brings its subtree, a PATH brings its
  // sights, and anything else is only itself - ticking a container means
  // ticking what is in it. Said once, because a tick can be made two ways: the
  // row's action, and the gesture that enters the mode on a row.
  const tickGroup = (ref) => (ref._isCollection
    ? subtreeRefs(ref)
    : (ref.vertices ? [ref, ...(ref.sights || [])] : [ref]));

  // A PATH with sights cycles through three states rather than toggling, because
  // "the path and its sights" and "the path" are two different answers once a
  // sight can be acted on by itself:
  //    off  ->  the path and every sight on it  ->  the path alone  ->  off
  // The middle state is the only way to say "this path, not its sights as items
  // of their own", and it is the state a file is pruned to (see collectSelection).
  // One box cannot show three states, so the LABEL says what the next press
  // does; the path's box is ticked for both of the on states, and what tells
  // them apart is the sights' own boxes going empty.
  const pathTickState = (path, set) => {
    if (!path?.vertices) return null;
    const sights = path.sights || [];
    if (!sights.length) return set.has(path) ? "on" : "off";
    if (!set.has(path)) return "off";
    return sights.some((sm) => set.has(sm)) ? "with-sights" : "path-only";
  };

  // Set when a single untick leaves nothing ticked; see the effect below
  // leaveSelectFeatures.
  const emptiedByClickRef = useRef(false);
  const toggleAddSelection = (ref) => {
    if (!canTickForAdd(ref)) return;
    setAddSelection((cur) => {
      const next = new Set(cur);
      const state = pathTickState(ref, next);
      if (state === "with-sights") {
        // Middle step: the sights go, the path stays - so nothing above it is
        // freed either, it still claims to travel.
        (ref.sights || []).forEach((sm) => next.delete(sm));
        return next;
      }
      const wasOn = state ? state !== "off" : next.has(ref);
      const group = tickGroup(ref);
      if (wasOn) group.forEach((r) => next.delete(r));
      else group.forEach((r) => next.add(r));
      // Letting one thing go frees the FOLDERS it sits in: a ticked folder
      // claims "all of this travels", and that stops being true the moment a
      // piece of it is unticked. Its siblings keep their ticks and are then
      // acted on one by one.
      // A SIGHT is the exception, and answers for itself alone: its path keeps
      // its tick (and so do the folders above it), because the path carries the
      // sight whatever the sight's own box says - un-ticking one is how a file
      // is told to leave it out, not a way to drop the path the user aimed past.
      if (wasOn && !(!ref._isCollection && ref._sightPath)) {
        pickParents(ref).forEach((r) => next.delete(r));
      }
      emptiedByClickRef.current = cur.size > 0 && next.size === 0;
      return next;
    });
  };
  toggleAddSelectionRef.current = toggleAddSelection;

  // Whether the rows ON SCREEN are all ticked - "all" being what is in front
  // of the user, the list going a folder at a time. Sights do not count: they
  // cannot be ticked at all. An empty list is not "all ticked".
  const listedTickable = selectMode ? featuresListItems : [];
  const allListedTicked = listedTickable.length > 0
    && listedTickable.every((item) => addSelection.has(item.ref));

  // What actually moves on Save: a thing inside a ticked folder travels with
  // that folder, so moving it on its own would flatten the subtree.
  const topLevelPicks = (() => {
    if (!selectMode) return [];
    return [...addSelection].filter(
      (r) => !pickParents(r).some((x) => addSelection.has(x)),
    );
  })();

  // The list stays exactly where it is: the mode is about the rows in front of
  // the user. `seed` is the row a long press started on, which is ticked at
  // once - that press is the whole gesture, and a mode that opened with
  // nothing chosen would make the user press twice.
  const startSelectFeatures = (seed) => {
    setSelectMode(true);
    // The seed is ticked the way the row's own action would tick it, contents
    // and all: entering the mode ON something should leave the same selection
    // as entering it and then ticking that thing.
    setAddSelection(seed ? new Set(tickGroup(seed)) : new Set());
    setSelectedFeatureListRef(null);
    setHoveredListRef(null);
  };

  // Close: the mode ends and the ticks are dropped, without asking. The list
  // stays put: there is no folder the mode came from any more.
  const leaveSelectFeatures = () => {
    setSelectMode(false);
    setAddSelection(new Set());
  };

  // Unticking the last ticked row, one click at a time, ends the mode as if
  // Close had been pressed. Emptied any other way - Deselect all, or a delete
  // that took what was ticked - the mode stays.
  useEffect(() => {
    if (!emptiedByClickRef.current) return;
    emptiedByClickRef.current = false;
    if (selectMode && addSelection.size === 0) setSelectMode(false);
  }, [selectMode, addSelection]);

  // Everything the ticks come to, as two flat sets. topLevelPicks has already
  // dropped anything whose parent is ticked as well, so a folder and the things
  // inside it cannot both arrive - and the Sets make a second pass harmless.
  // A ticked PATH goes in alone: performDeletePath takes its sights with it. A
  // sight ticked without its path goes in on its own, as the marker it would
  // have become anywhere else.
  const selectionVictims = () => {
    const members = new Set();
    const folders = new Set();
    for (const r of topLevelPicks) {
      if (r._isCollection) {
        collectionSubtree(r._id).forEach((c) => folders.add(c));
        const { markers, paths } = subtreeFeatures(r._id);
        [...markers, ...paths].forEach((f) => members.add(f));
      } else {
        members.add(r);
      }
    }
    return { members: [...members], folders: [...folders] };
  };

  const runDeleteSelection = (victims) => {
    if (!victims.members.length && !victims.folders.length) return;
    queueDelete({}, "selection", victims);
    // What was ticked is gone; the mode is still what the user is doing, so it
    // stays, with nothing in it. The toolbar greys itself out again on its own.
    setAddSelection(new Set());
  };

  const handleDeleteSelection = () => {
    if (!topLevelPicks.length) return;
    const victims = selectionVictims();
    // Asked for exactly the reason a row's own Delete asks (deleteFromListItem):
    // a folder with something in it takes more than it names. A selection of
    // plain features - or of empty folders - goes on the undo toast alone, the
    // same as deleting one of them from its row.
    const takesMore = topLevelPicks.some((r) => {
      if (!r._isCollection) return false;
      const { markers, paths } = subtreeFeatures(r._id);
      return markers.length + paths.length > 0 || collectionSubtree(r._id).length > 1;
    });
    if (takesMore) {
      setDeleteSelectionAlert(victims);
      return;
    }
    runDeleteSelection(victims);
  };

  // Everything the list is showing right now, ticked - a folder bringing its
  // whole subtree and a path its sights, as either does when ticked by hand.
  const selectAllListed = () => {
    setAddSelection((cur) => {
      const next = new Set(cur);
      for (const item of featuresListItems) {
        if (!canTickForAdd(item.ref)) continue;
        if (item.ref._isCollection) subtreeRefs(item.ref).forEach((r) => next.add(r));
        else {
          next.add(item.ref);
          (item.ref.sights || []).forEach((sm) => next.add(sm));
        }
      }
      return next;
    });
  };

  // Two ways into selection mode from a row, one per input: a RIGHT CLICK with
  // a mouse, and a long press with a finger. A mouse has a second button and a
  // right click is instant, so making a mouse user hold still for half a second
  // was asking them to wait for something they can simply click; touch has no
  // second button, so the press stays its way in.
  // The press IS the whole gesture: the click it ends with must not also frame
  // or open the row, which is what the capture handler below is for. 500 ms is
  // the window ActionIconButton's own long press uses for its tooltip, so the
  // two gestures feel the same.
  const ROW_PRESS_MS = 500;
  const rowPressRef = useRef({ timerId: null, x: 0, y: 0, fired: false });

  const cancelRowPress = () => {
    const st = rowPressRef.current;
    if (st.timerId) clearTimeout(st.timerId);
    st.timerId = null;
  };

  const rowLongPressProps = (ref) => ({
    onPointerDown: (e) => {
      // A long press on a touch screen often ends with no click at all, so
      // the swallow it armed for its own click would otherwise eat the next
      // tap - on any row - and the first tick after entering the mode would
      // take two. A new press starts clean.
      rowPressRef.current.fired = false;
      noteRowPointer(e);
      cancelRowPress();
      // A mouse has the right click instead - see onContextMenu below.
      if (e.pointerType === "mouse") return;
      // A press on one of the row's own buttons belongs to the button, which
      // shows its tooltip on exactly this gesture.
      if (e.target?.closest?.("button")) return;
      // Nothing to turn on: already picking.
      if (selectModeRef.current) return;
      if (!ref) return;
      const st = rowPressRef.current;
      st.x = e.clientX;
      st.y = e.clientY;
      st.fired = false;
      st.timerId = setTimeout(() => {
        st.timerId = null;
        st.fired = true;
        startSelectFeatures(ref);
      }, ROW_PRESS_MS);
    },
    // A scroll is not a press.
    onPointerMove: (e) => {
      const st = rowPressRef.current;
      if (!st.timerId) return;
      if (Math.abs(e.clientX - st.x) > 6 || Math.abs(e.clientY - st.y) > 6) cancelRowPress();
    },
    onPointerUp: cancelRowPress,
    onPointerCancel: cancelRowPress,
    onClickCapture: (e) => {
      if (!rowPressRef.current.fired) return;
      rowPressRef.current.fired = false;
      e.stopPropagation();
      e.preventDefault();
    },
    // The mouse's way in - and, once in, its way to tick anything else without
    // aiming at the checkbox. The map's own context menu must not open on top
    // of the panel either way, which is why this is preventDefault'd whatever
    // it ends up doing.
    onContextMenu: (e) => {
      e.preventDefault();
      // A long press on a touch screen fires contextmenu too, and acting on it
      // would undo the tick the press has just made.
      if (lastPointerTypeRef.current !== "mouse") return;
      if (!ref) return;
      if (selectModeRef.current) {
        toggleAddSelection(ref);
        return;
      }
      startSelectFeatures(ref);
    },
  });

  // Save: everything ticked is FILED into the folder the picking began in. A
  // feature lives in exactly one collection, so this is a move - it leaves
  // wherever it was. A collection moves with its whole subtree, which is why a
  // folder cannot be dropped into itself or into one of its own descendants:
  // that would cut the subtree out of the tree, and the only honest thing to do
  // with such a pick is to leave it where it is.
  // The folder the list is showing: the destination for Move and Copy, read
  // now rather than when the mode started, so the user walks to it and then
  // acts. Named for the choosers and the toasts.
  const saveTarget = () => {
    const id = openCollectionIdRef.current ?? null;
    const folder = id ? collectionsRef.current.find((c) => c._id === id) : null;
    return {
      id: folder ? folder._id : null,
      name: folder ? `"${folder.name || "Collection"}"` : "the root",
    };
  };

  const handleSaveSelection = () => {
    const { id: target, name: targetName } = saveTarget();
    // Only the topmost picks: a folder carries its contents, so moving those
    // contents as well would take them out of it and flatten the subtree.
    const picked = topLevelPicks;
    const collections = picked.filter((r) => r._isCollection);
    const features = picked.filter((r) => !r._isCollection);
    let moved = 0;
    let refused = 0;
    for (const c of collections) {
      const inside = new Set(collectionSubtree(c._id).map((x) => x._id));
      if (target && inside.has(target)) { refused += 1; continue; }
      if ((c._parentId ?? null) === (target ?? null)) continue;
      c._parentId = target ?? null;
      if (!target) delete c._parentId;
      moved += 1;
    }
    let detached = 0;
    for (const f of features) {
      // A SIGHT cannot be filed anywhere as a sight - it lives on its path, at
      // a position along it - so moving one without its path means detaching
      // it: it becomes a marker where it stands and is filed like any other.
      // Before the "already there" test below, because a sight has no
      // _collectionId at all: at the root that test would read "nothing to do"
      // although sight-to-marker is the whole point of the move.
      if (f._sightPath) {
        const m = handleFeatureDetachSight(f);
        if (!m) continue;
        if (target) m._collectionId = target;
        else delete m._collectionId;
        moved += 1;
        detached += 1;
        continue;
      }
      if ((f._collectionId ?? null) === (target ?? null)) continue;
      if (target) f._collectionId = target;
      else delete f._collectionId;
      moved += 1;
    }
    // leaveSelectFeatures lands the list in the folder that was being filled,
    // which is where the answer is now.
    leaveSelectFeatures();
    bumpFeaturesVersion();
    persistSavedFeatures();
    applyFeatureVisibility();
    if (moved === 0) {
      showToast(refused ? "A collection cannot be added to itself." : "Nothing to add.", 3000);
      return;
    }
    const tail = refused
      ? ` ${refused} could not be added to ${refused === 1 ? "itself" : "themselves"}.`
      : "";
    // Said out loud: a sight that travelled alone is not a sight any more, and
    // finding a marker where one expected a sight is worse than being told.
    const note = detached
      ? ` ${detached === 1 ? "A sight became a marker" : `${detached} sights became markers`}.`
      : "";
    showToast(`${moved} moved to ${targetName}.${tail}${note}`, 3000);
  };

  // Copy, rather than move: the originals stay where they are. A ticked folder
  // is copied whole - duplicateCollection walks its subtree - and its copy is
  // then re-parented and re-named for the destination, which the duplicator
  // cannot know about. One create-undo covers the lot, as a duplicated folder
  // already does.
  const handleCopySelection = () => {
    const { id: target, name: targetName } = saveTarget();
    const picks = topLevelPicks;
    const created = { collections: [], markers: [], paths: [] };
    let copied = 0;
    let copiedSights = 0;
    for (const r of picks) {
      if (r._isCollection) {
        const out = duplicateCollection(r);
        const root = out.collections[0];
        if (!root) continue;
        if (target) root._parentId = target;
        else delete root._parentId;
        root.name = uniqueName(
          r.name || "Collection",
          childCollections(target ?? null)
            .filter((c) => c !== root)
            .map((c) => c.name || ""),
        );
        created.collections.push(...out.collections);
        created.markers.push(...out.markers);
        created.paths.push(...out.paths);
        copied += 1;
        continue;
      }
      // A SIGHT copies as a MARKER, and needs nothing special to do it:
      // duplicateMarker runs the source through collectMarker, which writes a
      // sight as a plain point, so what comes back is a free marker filed in
      // the destination. The original stays on its path.
      if (!r.vertices && r._sightPath) copiedSights += 1;
      const copy = r.vertices
        ? duplicatePath(r, target ?? null)
        : duplicateMarker(r, target ?? null);
      if (!copy) continue;
      if (r.vertices) created.paths.push(copy);
      else created.markers.push(copy);
      copied += 1;
    }
    leaveSelectFeatures();
    persistSavedFeatures();
    bumpFeaturesVersion();
    applyFeatureVisibility();
    if (copied === 0) {
      showToast("Nothing to copy.", 3000);
      return;
    }
    const note = copiedSights
      ? ` ${copiedSights === 1 ? "A sight was copied as a marker" : `${copiedSights} sights were copied as markers`}.`
      : "";
    queueCreateUndo({
      ...created,
      text: `${copied} copied to ${targetName}.${note}`,
      restore: null,
    });
  };

  // What the selection's Share and Export carry: every ticked feature, plus
  // every ticked folder's WHOLE subtree and the folders themselves. The
  // topmost-pick rule de-duplicates, a folder's contents being ticked with it.
  const collectSelection = () =>
    collectPicks(topLevelPicks, (sm) => addSelection.has(sm), "selection");

  // The list's own Share: what is LISTED right now, the filter included. A
  // listed folder brings its whole subtree, a listed path all of its sights;
  // a sight listed under its listed path is not a pick of its own.
  const collectListed = () => {
    const refs = featuresListItems.map((row) => row.ref);
    const listed = new Set(refs);
    const picks = refs.filter((r) => !(r._sightPath && listed.has(r._sightPath)));
    const name = collectionPath(openCollectionIdRef.current).slice(-1)[0]?.name;
    return collectPicks(picks, () => true, name || "features");
  };

  // picks: features and folders, topmost only. keepSight(sight) says which of
  // a path's sights go with it.
  const collectPicks = (picks, keepSight, fallbackName) => {
    const folders = [];
    const markers = [];
    const paths = [];
    const seen = new Set();
    // A sight reaching this point is one ticked WITHOUT its path - a path's own
    // sights are not top-level picks and travel inside it. collectScoped drops
    // anything carrying a _sightPath, so it goes in as what it would become if
    // it were moved: a marker where it stands, in its path's folder. The
    // wrapper is the whole surface collectScoped reads, so the converter is
    // untouched.
    const asFreeMarker = (sight) => ({
      getLngLat: () => sight.getLngLat(),
      _markerName: sight._markerName,
      _description: sight._description,
      _collectionId: sight._sightPath?._collectionId ?? null,
    });
    // A path whose sights are not all ticked goes in as a COPY with the rest
    // left out, so the file says what the ticks said. Only collectScoped reads
    // it, and only by property, so a spread carries everything it needs - the
    // stored path is untouched. Move and Copy cannot do this: a sight lives on
    // its path and travels wherever the path goes.
    const prunedPath = (path) => {
      const sights = path.sights || [];
      if (!sights.length) return path;
      const kept = sights.filter(keepSight);
      return kept.length === sights.length ? path : { ...path, sights: kept };
    };
    const take = (f) => {
      if (seen.has(f)) return;
      seen.add(f);
      if (f.vertices) paths.push(prunedPath(f));
      else markers.push(f._sightPath ? asFreeMarker(f) : f);
    };
    for (const r of picks) {
      if (r._isCollection) {
        collectionSubtree(r._id).forEach((c) => { if (!seen.has(c)) { seen.add(c); folders.push(c); } });
        const found = subtreeFeatures(r._id);
        [...found.markers, ...found.paths].forEach(take);
      } else take(r);
    }
    const one = picks.length === 1 ? picks[0] : null;
    return {
      data: collectScoped(
        { markers, paths, collections: folders },
        serializeSnappedSegments,
        captureCamera(),
      ),
      // Only a payload that carries folders is held to the two formats that can
      // say what a folder is.
      scope: folders.length ? { type: "collection" } : { type: "all" },
      baseName: (one && (one.name || one._markerName)) || fallbackName,
    };
  };

  const shareCollected = async (collect) => {
    const { data } = collect();
    const url = await uploadShareFeatures(data);
    if (url) shareOrCopy({ url, kind: "Link" });
  };
  const embedCollected = async (collect) => {
    const { data } = collect();
    const url = await uploadShareFeatures(data);
    if (url) shareOrCopy({ text: buildEmbedCode(url), kind: "Embed code" });
  };
  const exportCollected = (collect) => {
    const { data, scope, baseName } = collect();
    if (data.markers.length === 0 && data.paths.length === 0) {
      showToast("No features to export.", 2000);
      return;
    }
    setExportAlert({ data, scope, baseName });
  };

  const openShareListedChooser = () => {
    setChooser({
      title: "Share listed features",
      options: [
        { text: "Copy link to listed features", run: () => shareCollected(collectListed) },
        { text: "Copy embed code for listed features", run: () => embedCollected(collectListed) },
        { text: "Export listed features to file", run: () => exportCollected(collectListed) },
      ],
    });
  };

  const handleShareSelectionLink = async () => {
    const { data } = collectSelection();
    const url = await uploadShareFeatures(data);
    if (url) shareOrCopy({ url, kind: "Link" });
  };

  // A shared-trace link has just been drawn: its features are the ones not in
  // beforeM / beforeP. Their records are put back on them, marked as shared
  // (looked at, never edited, shared on or imported). Returns what to open.
  const attachSharedTraces = (data, beforeM, beforeP) => {
    const newPaths = pathsRef.current.filter((p) => !beforeP.has(p));
    const newMarkers = markersRef.current.filter((m) => !beforeM.has(m));
    const decode = (list) => (Array.isArray(list) ? list.map(traceFromShare).filter(Boolean) : []);
    const { kind, recId } = data.sharedTrace || {};
    let feature = null;
    let rec = null;
    if (kind === "marker") {
      const m = newMarkers[0];
      const t = decode(data.markers?.[0]?.traces);
      if (m && t.length) {
        m._traces = t;
        m._sharedTraces = true;
        feature = { type: "marker", marker: m };
        rec = t.find((r) => r.id === recId) || t[0];
      }
    } else {
      const p = newPaths[0];
      const entry = data.paths?.[0];
      if (p && entry) {
        const t = decode(entry.traces);
        if (t.length) {
          p._traces = t;
          p._sharedTraces = true;
        }
        (entry.sights || []).forEach((s, j) => {
          const st = decode(s.traces);
          const sm = p.sights?.[j];
          if (sm && st.length) {
            sm._traces = st;
            sm._sharedTraces = true;
          }
        });
        if (kind === "sight") {
          const sm = p.sights?.[0];
          if (sm?._traces?.length) {
            feature = { type: "marker", marker: sm };
            rec = sm._traces.find((r) => r.id === recId) || sm._traces[0];
          }
        } else if (t.length) {
          feature = { type: "path", path: p };
          rec = t.find((r) => r.id === recId) || t[0];
        }
      }
    }
    if (!feature || !rec) return null;
    return { feature, recId: rec.id, chart: feature.type === "path" && rec.samples?.length >= 2 };
  };

  // Tracing data shared by link: one record (rec), or all of a feature's
  // records (rec null). The feature they belong to goes with them - a path
  // with all its sights (and the visits they got on the shared traces), a
  // marker, or a sight on its path - so the records have somewhere to be
  // drawn. Whoever opens the link sees them, but cannot import them (see
  // stripOpenedTraces).
  const shareTraceRecord = async (target, rec = null) => {
    if (!target) return;
    const recs = rec ? [rec] : (target._traces || []);
    if (!recs.length) return;
    // The record the link opens on: the one shared, or the newest of all.
    const lead = rec || recs.reduce((m, r) => (r.startedAt > m.startedAt ? r : m), recs[0]);
    let data;
    let kind;
    if (target.vertices) {
      kind = "path";
      data = collectPicks([target], () => true, target.name || "path").data;
      const entry = data.paths[0];
      if (!entry) return;
      entry.traces = recs.map(traceForShare);
      const sights = target.sights || [];
      if (entry.sights && entry.sights.length === sights.length) {
        // With one trace, only the visits it left on the sights; with all,
        // every visit they have.
        const during = (v) => !rec || (v.startedAt >= rec.startedAt && v.startedAt <= (rec.finishedAt ?? rec.startedAt));
        entry.sights.forEach((sEntry, j) => {
          const visits = (sights[j]._traces || []).filter(during);
          if (visits.length) sEntry.traces = visits.map(traceForShare);
        });
      }
    } else if (target._sightPath) {
      kind = "sight";
      data = collectPicks([target._sightPath], (sm) => sm === target, target._sightPath.name || "path").data;
      const sightEntry = data.paths[0]?.sights?.[0];
      if (!sightEntry) return;
      sightEntry.traces = recs.map(traceForShare);
    } else {
      kind = "marker";
      data = collectPicks([target], () => true, target._markerName || "marker").data;
      if (!data.markers[0]) return;
      data.markers[0].traces = recs.map(traceForShare);
    }
    data.sharedTrace = { kind, recId: lead.id };
    const url = await uploadShareFeatures(data);
    if (url) shareOrCopy({ url, kind: "Link" });
  };

  const handleShareSelectionEmbed = async () => {
    const { data } = collectSelection();
    const url = await uploadShareFeatures(data);
    if (url) shareOrCopy({ text: buildEmbedCode(url), kind: "Embed code" });
  };

  const handleExportSelection = () => {
    const { data, scope, baseName } = collectSelection();
    if (data.markers.length === 0 && data.paths.length === 0) {
      showToast("No features to export.", 2000);
      return;
    }
    setExportAlert({ data, scope, baseName });
  };

  // Sights ticked WITHOUT their path - a path's own sights are not picks of
  // their own and travel inside it. Asked by both Save and Share, so counted
  // once.
  const lonePickedSights = () =>
    topLevelPicks.filter((r) => !r._isCollection && r._sightPath).length;

  // Save asks WHAT to do, and says WHERE while asking: the folder the list is
  // showing right now, so the way to choose a destination is to walk there
  // first. Discard is the way out that keeps nothing.
  const openSaveSelectionChooser = () => {
    const { name } = saveTarget();
    const openChooser = () => setChooser({
      title: "Save selection",
      options: [
        { text: `Move selection to ${name}`, run: handleSaveSelection },
        { text: `Copy selection to ${name}`, run: handleCopySelection },
      ],
      cancelText: "Cancel",
    });
    // Both ways of filing turn such a sight into a marker, so the question
    // comes before the choice between them.
    const lone = lonePickedSights();
    if (lone > 0) {
      setSightLoneAlert({ run: openChooser, count: lone, kind: "save" });
      return;
    }
    openChooser();
  };

  const openShareSelectionChooser = () => {
    const openChooser = () => setChooser({
      title: "Share selection",
      options: [
        { text: "Copy link to selection", run: handleShareSelectionLink },
        { text: "Copy embed code for selection", run: handleShareSelectionEmbed },
        { text: "Export selection to file", run: handleExportSelection },
      ],
    });
    const lone = lonePickedSights();
    if (lone > 0) {
      setSightLoneAlert({ run: openChooser, count: lone, kind: "share" });
      return;
    }
    openChooser();
  };

  // A newly added marker or path joins whichever collection the features list
  // is currently showing, so opening a folder and adding to it needs no
  // separate move step. Guarded on the collection still existing — deleting it
  // while it is open would otherwise file new features into a phantom folder.
  // Only for features the user creates deliberately: path vertices, midpoints
  // and sights are not features in their own right, and a recorded track goes
  // to the root by design.
  const fileInActiveCollection = (feature) => {
    const id = openCollectionIdRef.current;
    if (id && collectionsRef.current.some((c) => c._id === id)) {
      feature._collectionId = id;
    }
  };

  // A newly added marker is written straight away and announced the way a new
  // path is — "Marker created." with Undo — since most of the time no panel
  // opens on it. `restore` is the details the new marker took over, which Undo
  // hands the panel back to.
  const saveNewMarker = (m, restore = null) => {
    if (!m._id) m._id = generateFeatureId();
    persistSavedFeatures();
    bumpFeaturesVersion();
    queueCreateUndo({ markers: [m], text: "Marker created.", restore });
  };

  // Same rule as a new path: an open list stays put, the marker showing up in
  // it; open details switch to the new marker in place; with no panel open the
  // marker's details open. The selectedFeature effect handles drag enable.
  const handleAddMarkerHere = () => {
    const m = createMarkerRef.current(mapClickMenu.lngLat);
    fileInActiveCollection(m);
    saveNewMarker(m, selectedFeature);
    setMapClickMenu(null);
    if (showFeaturesList && !selectedFeature) return;
    if (!selectedFeature) setSheetLevel(preferredSheetLevel.current);
    setSelectedFeature({ type: "marker", marker: m });
  };

  // "At the centre" means the centre of what can be SEEN, not of the canvas:
  // with the list open the lower half of the map is behind the sheet (the left
  // edge behind the sidebar in landscape), and a marker placed there arrives
  // under the panel - asked for in front of the user and delivered out of
  // sight. getUnobstructedCenterLL returns the plain centre when no panel is
  // up, so nothing changes when nothing is in the way.
  const handleAddMarkerAtCenter = () => {
    const map = mapRef.current;
    if (!map) return;
    const center = getUnobstructedCenterLL();
    const m = createMarkerRef.current(center);
    fileInActiveCollection(m);
    saveNewMarker(m);
    setSelectedFeature({ type: "marker", marker: m });
    setSheetLevel(preferredSheetLevel.current);
  };

  // Drawing a path runs alongside a recording: the recording owns trackPathRef
  // and its own dock, the drawn path owns activePathRef and the path bar.
  const handleCreatePath = (opts) => {
    // Determine starting location and whether to auto-create the first vertex.
    // - From context menu (no opts): use mapClickMenu.lngLat and adopt the context dot as the start vertex.
    // - With opts.overrideLngLat: start there. Both "New path" entries pass the
    //   centre of the visible area, so a path begins where a new marker would.
    // - With opts.noAutoVertex: no starting point at all, the user must click
    //   the map. Nothing passes it any more; kept for a caller that wants it.
    const fromContextMenu = !opts || (!opts.noAutoVertex && !opts.overrideLngLat);
    let ll = null;
    let adoptedDot = null;
    if (fromContextMenu) {
      if (!mapClickMenu) return;
      ll = mapClickMenu.lngLat;
      // Detach the context dot so the mapClickMenu cleanup effect won't remove it.
      adoptedDot = contextDotRef.current;
      contextDotRef.current = null;
    } else if (opts && opts.overrideLngLat) {
      ll = opts.overrideLngLat;
    }
    setMapClickMenu(null);
    // From the map's context menu the path is drawn on the map itself, so the
    // panels make way for it.
    if (fromContextMenu) closeAllPanels();
    // A paused trace or navigation steps aside for the new path, and comes
    // back when it is done.
    suspendSession();

    // Finish any active unfinished path
    if (activePathRef.current && !activePathRef.current.isFinished) {
      const prev = activePathRef.current;
      prev.isFinished = true;
      pathHelpersRef.current.hideIntermediateVertices(prev);
      prev.midpoints.forEach((mp) => mp.marker.remove());
      prev.midpoints = [];
      prev.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      if (prev.sights)
        prev.sights.forEach((m) => {
          m.getElement().classList.remove("active-path-feature");
          m.setDraggable(false);
        });
    }

    const id = `path-${Date.now()}`;
    const newPath = {
      id,
      sourceId: `path-line-source-${id}`,
      layerId: `path-line-layer-${id}`,
      vertices: [],
      midpoints: [],
      isFinished: false,
    };
    fileInActiveCollection(newPath);
    pathsRef.current.push(newPath);
    activePathRef.current = newPath;
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);

    newPath._wasLocked = featuresLockedRef.current;

    setIsPathMode(true);
    isPathModeRef.current = true;
    pathPointToastShownRef.current = false;
    setSnapMode(null);
    setForceMode(false);

    const h = pathHelpersRef.current;
    h.ensurePathLayer(newPath);

    if (ll) {
      // Create first vertex — adopt the context dot's DOM element when available
      // so the dot visually transforms into the start point.
      const lngLat = [ll.lng, ll.lat];
      let marker;
      if (adoptedDot) {
        const el = adoptedDot.getElement();
        // Reuse the same element but swap classes to path-vertex
        el.className = "path-vertex active-path-feature";
        adoptedDot.remove();
        marker = new mapboxgl.Marker({ element: el, draggable: true, anchor: "center" })
          .setLngLat(lngLat)
          .addTo(mapRef.current);
        const origSetDraggable = marker.setDraggable.bind(marker);
        marker.setDraggable = (v) => {
          origSetDraggable(v);
          if (v) el.classList.remove("not-draggable");
          else el.classList.add("not-draggable");
        };
      } else {
        marker = h.createPathVertex(lngLat);
      }
      const vertex = { lngLat, marker, path: newPath };
      newPath.vertices.push(vertex);
      setPathVertexCount(1);
      h.attachVertexDragHandler(vertex);
      h.attachFinishHandler(vertex);
      h.updatePathLine(newPath);
      h.updateVertexStyles(newPath);
    } else {
      setPathVertexCount(0);
    }

    showToast("Click on map to add path points.", 2000);
  };

  // ---------------------------------------------------------------------------
  // The shared background location watcher
  //
  // A path recording and a navigation/trace can run at the same time, and both
  // need location while the app is off screen. They share ONE watcher, because
  // the plugin cannot sensibly hold two:
  //
  //   - its service keeps a single foreground notification (id 28351) and calls
  //     startForeground() again for every watcher added, so a second watcher's
  //     notification would overwrite the first's - and the first's is the one
  //     RecordingNotification has taken over to show the live clock;
  //   - removeWatcher() only demotes the service once no watcher is left, so
  //     reference counting is what the plugin already expects.
  //
  // This is also what makes background location work at all without
  // ACCESS_BACKGROUND_LOCATION: the watcher runs a foregroundServiceType
  // "location" service, always started from a user tap while the app is
  // visible, which Android exempts from that permission.
  const BG_WATCHER_DISTANCE_FILTER = 2; // m - the finer of the two users' needs
  const NAV_POLL_STALE_MS = 2500;

  // A recorded fix: extend the track, the live distance and the end vertex.
  // The watcher is set to 2 m for the trace's benefit, so the thinning the
  // recorded line used to get from the watcher itself comes from
  // recordingStepTooSmall instead - the geometry comes out as before.
  const onRecordingFix = (location) => {
    if (!location || !isRecordingTrackRef.current || isRecordingPausedRef.current || !trackPathRef.current) return;
    const coord = [location.longitude, location.latitude];
    if (recordingStepTooSmall(coord)) return;
    trackCoordsRef.current.push(coord);
    setRecordingDistance(haversineDistance(trackCoordsRef.current));
    // Feed the live distance to the native notification (it ticks the time itself).
    RecordingNotification.setStats({
      distanceText: formatDistance(haversineDistance(trackCoordsRef.current)),
    }).catch(() => {});
    const path = trackPathRef.current;
    const source = mapRef.current?.getSource(path.sourceId);
    if (source && trackCoordsRef.current.length >= 2) {
      source.setData({
        type: "FeatureCollection",
        features: [pathHelpersRef.current.makeFeature(trackCoordsRef.current, "#ff0000")],
      });
    }
    // Update end vertex position (hidden while recording, shown on pause/stop)
    const h = pathHelpersRef.current;
    if (path.vertices.length === 1) {
      const endMarker = h.createPathVertex(coord);
      endMarker.setDraggable(false);
      endMarker.getElement().classList.remove("active-path-feature");
      endMarker.getElement().style.display = "none";
      path.vertices.push({ lngLat: coord, marker: endMarker, path });
      h.updateVertexStyles(path);
    } else if (path.vertices.length >= 2) {
      const endV = path.vertices[path.vertices.length - 1];
      endV.lngLat = coord;
      endV.marker.setLngLat(coord);
      endV.marker.getElement().style.display = "none";
    }
  };

  // A fix for a navigation or trace in progress. Everything downstream - the
  // camera, road snapping, passed path, off-path detection and the trace's own
  // completion test - hangs off the control's "geolocate" event, so this feeds
  // the same event rather than duplicating any of it.
  //
  // It is a failover, not a second source. The WebView's 500 ms poll is twice
  // the watcher's 1 Hz and keeps the camera smooth, so while that poll is
  // delivering this stays out. It takes over as soon as the poll goes quiet,
  // which is what a hidden WebView does to its timers. Gating on staleness
  // rather than document.hidden also covers the throttling that sets in after a
  // few minutes in the background.
  const feedNavigationFix = (location) => {
    const ctrl = geolocateRef.current;
    if (!ctrl || ctrl._watchState === "OFF") return;
    if (Date.now() - lastPollFixAtRef.current < NAV_POLL_STALE_MS) return;
    // Marked as ours so the _onSuccess wrapper does not stamp the poll clock
    // with a fix the poll never produced.
    bgInjectingRef.current = true;
    try {
      ctrl._onSuccess({
        coords: {
          longitude: location.longitude,
          latitude: location.latitude,
          accuracy: location.accuracy ?? 0,
          altitude: location.altitude ?? null,
          altitudeAccuracy: location.altitudeAccuracy ?? null,
          // The plugin calls it bearing; the browser calls it heading.
          heading: location.bearing ?? null,
          speed: location.speed ?? null,
        },
        timestamp: location.time ?? Date.now(),
      });
    } finally {
      bgInjectingRef.current = false;
    }
  };

  // Claim the watcher for "recording" or "route", starting it if nobody held it.
  const acquireBgWatcher = async (user) => {
    if (!Capacitor.isNativePlatform()) return;
    bgWatcherUsersRef.current.add(user);
    if (bgWatcherIdRef.current != null) return;
    if (bgWatcherStartingRef.current) { await bgWatcherStartingRef.current.catch(() => {}); return; }
    const starting = BackgroundGeolocation.addWatcher(
      {
        backgroundTitle: "RontoMap",
        // Replaced in place by RecordingNotification as soon as its slot starts;
        // this is only what shows in the gap before that.
        backgroundMessage: user === "recording" ? "Recording your track..." : "Following your route...",
        requestPermissions: true,
        stale: false,
        distanceFilter: BG_WATCHER_DISTANCE_FILTER,
      },
      (location, error) => {
        // The error was dropped here, which is why switching location off
        // mid-trace produced nothing at all on screen.
        if (error) {
          noteLocationBlocked(/denied|authoriz|permission/i.test(error?.code || error?.message || "")
            ? "noperm"
            : "locoff");
          return;
        }
        if (!location) return;
        // The one place a mocked fix can be seen: this callback runs for every
        // native fix, whether or not feedNavigationFix decides to inject it,
        // and `simulated` is isFromMockProvider() straight from the plugin.
        if (location.simulated) {
          noteMockedFix();
          return;
        }
        mockedFixRunRef.current = 0;
        if (locBlockedRef.current) {
          locBlockedRef.current = null;
          syncTrackStatus();
        }
        onRecordingFix(location);
        if (isNavigationTrackingRef.current) feedNavigationFix(location);
      },
    );
    bgWatcherStartingRef.current = starting;
    try {
      bgWatcherIdRef.current = await starting;
    } catch {
      // Permission refused or location off - the watcher's own callback reports
      // it; there is simply no background feed.
    } finally {
      bgWatcherStartingRef.current = null;
    }
  };

  // Give the watcher up. It only really goes when the other user has gone too.
  // Returns whether it did, because the foreground service's notification must
  // not be cancelled while the service is still up - see the call sites.
  const releaseBgWatcher = async (user) => {
    bgWatcherUsersRef.current.delete(user);
    if (bgWatcherUsersRef.current.size > 0) return false;
    if (bgWatcherStartingRef.current) { await bgWatcherStartingRef.current.catch(() => {}); }
    const id = bgWatcherIdRef.current;
    if (id == null) return false;
    bgWatcherIdRef.current = null;
    await BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
    return true;
  };

  // Whether a recording currently holds the watcher, and with it the foreground
  // service's notification. When it does not, a route takes that notification
  // over instead of posting a second one of its own.
  const recordingHoldsBgWatcher = () => bgWatcherUsersRef.current.has("recording");

  // Nothing is asked first: recording begins as Free, which is what every mode
  // but Foot/Bike/Car amounted to anyway. There is still a way straight back
  // out - the recording bar's Stop button ends it, and
  // handleStopPathRecording leaves the mode silently when nothing was started.
  const handleRecordPath = () => {
    setMapClickMenu(null);
    enterPathRecordingMode();
  };

  const enterPathRecordingMode = async () => {
    // Finish any active unfinished path - but not a paused navigation's route,
    // which is unfinished only so it can be reshaped: a recording runs
    // alongside a navigation and leaves it as it is.
    if (activePathRef.current && !activePathRef.current.isFinished && !isNavigationModeRef.current) {
      const prev = activePathRef.current;
      prev.isFinished = true;
      pathHelpersRef.current.hideIntermediateVertices(prev);
      prev.midpoints.forEach((mp) => mp.marker.remove());
      prev.midpoints = [];
      prev.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      if (prev.sights)
        prev.sights.forEach((m) => {
          m.getElement().classList.remove("active-path-feature");
          m.setDraggable(false);
        });
      activePathRef.current = null;
      isPathModeRef.current = false;
      setIsPathMode(false);
    }

    setIsRecordingRoute(true);
    isRecordingTrackRef.current = true;
    setIsRecordingStarted(false);
    setIsRecordingPaused(false);
    isRecordingPausedRef.current = false;
    setIsRecordingPathHidden(false);
    setRecordingElapsed(0);
    setRecordingDistance(0);
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);

    await handleStartRecording();
  };

  const handleStartRecording = async () => {
    const ctrl = locationControlRef.current;

    // Request location permissions
    if (Capacitor.isNativePlatform()) {
      const permissionStatus = await Geolocation.checkPermissions();
      if (permissionStatus.location !== "granted") {
        const permissions = await Geolocation.requestPermissions();
        if (permissions.location !== "granted" && permissions.location !== "limited") {
          showToast("Location permission denied.", 2000);
          handleStopPathRecording();
          return;
        }
      }
    }

    // Get current user position
    let userLng = ctrl._lastPostionLong;
    let userLat = ctrl._lastPostionLat;

    if (userLat == null || userLng == null) {
      showToast("Getting your location...", 0);
      try {
        ctrl._geolocate.trigger();
        const pos = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve(p),
            (err) => reject(err),
            { enableHighAccuracy: true, timeout: 10000 },
          );
        });
        userLng = pos.coords.longitude;
        userLat = pos.coords.latitude;
        ctrl._lastPostionLong = userLng;
        ctrl._lastPostionLat = userLat;
        noteUserFix(userLng, userLat);
      } catch (err) {
        showToast("Could not get your location.", 2000);
        handleStopPathRecording();
        return;
      }
    } else {
      ctrl._geolocate.trigger();
    }

    setToastMsg(null);

    // Create the recording path
    const id = `rec-${Date.now()}`;
    const newPath = {
      id,
      sourceId: `path-line-source-${id}`,
      layerId: `path-line-layer-${id}`,
      vertices: [],
      midpoints: [],
      isFinished: false,
      isTrack: true,
      // Deliberately not roadSnap: the recorded trail is measured, never routed.
      // No _pathRecordingMode either: recording is always Free, and Free is the
      // absence of a mode. Paths saved before that, and imported ones, still
      // carry one and are still read - only this write went.
    };
    pathsRef.current.push(newPath);
    trackPathRef.current = newPath;
    trackCoordsRef.current = [[userLng, userLat]];

    const h = pathHelpersRef.current;
    h.ensurePathLayer(newPath);

    // Create start vertex marker
    const startMarker = h.createPathVertex([userLng, userLat]);
    startMarker.setDraggable(false);
    startMarker.getElement().classList.remove("active-path-feature");
    newPath.vertices.push({ lngLat: [userLng, userLat], marker: startMarker, path: newPath });
    h.updateVertexStyles(newPath);

    warnIfGpsSaver("recording");
    setIsRecordingStarted(true);

    // Recording is independent of bearing tracking — it never moves the camera,
    // but it does need the screen to stay awake, so take the wake lock itself.
    await ctrl._requestWakeLock();

    // Start elapsed timer
    recordingStartTimeRef.current = Date.now();
    recordingPauseAccumulatedRef.current = 0;
    recordingPauseStartRef.current = null;
    // On-screen elapsed timer (the notification's elapsed is ticked natively by
    // RecordingNotification so it keeps counting per-second while backgrounded).
    recordingTimerRef.current = setInterval(() => {
      const now = Date.now();
      const totalPaused = recordingPauseAccumulatedRef.current +
        (recordingPauseStartRef.current ? now - recordingPauseStartRef.current : 0);
      const elapsedMs = now - recordingStartTimeRef.current - totalPaused;
      setRecordingElapsed(Math.max(0, Math.floor(elapsedMs / 1000)));
    }, 1000);

    // On native platforms, take a share of the background watcher. A route
    // running at the same time already holds it, and with it the foreground
    // service's notification, which this recording is about to take over.
    if (Capacitor.isNativePlatform()) {
      const routeHeldService = !recordingHoldsBgWatcher() && bgWatcherUsersRef.current.has("route");
      await acquireBgWatcher("recording");
      // Start the native per-second elapsed ticker on the recording notification.
      await RecordingNotification.start({
        title: "Recording track",
        distanceText: formatDistance(recordingDistance),
      }).catch(() => {});
      // Only now move the route onto a notification of its own: this recording's
      // slot is already posting to the service's id, so that id is never left
      // empty while the service behind it is running.
      if (routeHeldService) {
        RecordingNotification.ownService({ slot: "route", own: false }).catch(() => {});
      }
    }

    showToast("Recording path is started.", 2000);
  };

  // The end vertex follows the user's live position while recording, where it would
  // sit on top of the location icon — it stays hidden until the recording is paused.
  const setRecordingEndVertexVisible = (visible) => {
    const path = trackPathRef.current;
    if (!path || path.vertices.length < 2) return;
    path.vertices[path.vertices.length - 1].marker.getElement().style.display = visible ? "" : "none";
  };

  // The recorded line can be taken off the map while the recording keeps
  // running — it reuses the same per-feature `_hidden` flag the feature list
  // uses, so the map filter pass handles line, arrows and vertices in one place.
  const handleToggleRecordingPathVisible = () => {
    const path = trackPathRef.current;
    if (!path) return;
    path._hidden = !path._hidden;
    setIsRecordingPathHidden(!!path._hidden);
    bumpFeaturesVersion();
  };

  const handlePauseRecording = () => {
    setIsRecordingPaused(true);
    isRecordingPausedRef.current = true;
    recordingPauseStartRef.current = Date.now();
    RecordingNotification.pause().catch(() => {});
    setRecordingEndVertexVisible(true);
    showToast("Recording path is paused.", 2000);
  };

  const handleResumeRecording = () => {
    if (recordingPauseStartRef.current) {
      recordingPauseAccumulatedRef.current += Date.now() - recordingPauseStartRef.current;
      recordingPauseStartRef.current = null;
    }
    setIsRecordingPaused(false);
    isRecordingPausedRef.current = false;
    RecordingNotification.resume().catch(() => {});
    setRecordingEndVertexVisible(false);
    showToast("Recording path is resumed.", 2000);
  };

  const handleStopPathRecording = () => {
    setMapClickMenu(null);
    // If recording was never started, just exit recording mode
    if (!trackPathRef.current) {
      setIsRecordingRoute(false);
      isRecordingTrackRef.current = false;
      setIsRecordingStarted(false);
      setIsRecordingPaused(false);
      isRecordingPausedRef.current = false;
      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
      setRecordingElapsed(0);
      setRecordingDistance(0);
      return;
    }
    setStopRecordingAlert(true);
  };

  const confirmStopTrackRecording = () => {
    setStopRecordingAlert(false);
    if (!trackPathRef.current) return;

    const path = trackPathRef.current;
    const h = pathHelpersRef.current;
    const coords = trackCoordsRef.current;

    // Read the clock before the teardown below nulls it. The recording becomes a
    // record on the path, the same one a completed trace leaves — so the walk
    // that created the geometry is kept alongside later walks of it.
    const startedAt = recordingStartTimeRef.current;
    const finishedAt = Date.now();
    const pausedMs =
      recordingPauseAccumulatedRef.current +
      (recordingPauseStartRef.current ? finishedAt - recordingPauseStartRef.current : 0);

    // Remove live start/end markers from recording
    path.vertices.forEach((v) => v.marker.remove());
    path.vertices = [];

    // Apply RDP simplification to reduce point density
    const simplified = coords.length >= 2 ? rdpSimplify(coords, RDP_TOLERANCE) : coords;

    // Create proper vertex objects from simplified coordinates
    simplified.forEach((coord, i) => {
      const marker = h.createPathVertex(coord);
      marker.setDraggable(false);
      marker.getElement().classList.remove("active-path-feature");
      // Hide intermediate vertices, show only start and end
      if (i > 0 && i < simplified.length - 1) {
        marker.getElement().style.display = "none";
      }
      const vertex = { lngLat: coord, marker, path };
      path.vertices.push(vertex);
      h.attachVertexDragHandler(vertex);
      h.attachFinishHandler(vertex);
    });

    path.isFinished = true;
    delete path.isTrack;
    // The dock's eye toggle only governs the live recording view: the finished
    // track always lands on the map, and is hidden again from the feature list.
    delete path._hidden;
    setIsRecordingPathHidden(false);
    // A recording is started from the map, not from inside a folder, so it is
    // filed at the root regardless of which collection the list is showing —
    // and it names itself, since there is no naming step when a recording ends.
    if (!path.name) path.name = `Path created at ${formatDateYMD(new Date())}`;
    delete path._collectionId;
    h.updatePathLine(path);
    h.updateVertexStyles(path);

    // Update arrow color to orange (was blue for track)
    const map = mapRef.current;
    if (map && path._arrowLayerId && map.getLayer(path._arrowLayerId)) {
      map.setPaintProperty(path._arrowLayerId, "text-color", "#ff6f00");
    }

    // Give up this recording's share of the background watcher. The notification
    // is the location service's own, and taking the service down takes it with
    // it — so the ticker has to be silent BEFORE that: a tick landing after the
    // service is gone would put the notification back as a plain one nothing
    // ever clears. The final clear is for whatever slipped through regardless.
    if (bgWatcherUsersRef.current.has("recording")) {
      RecordingNotification.stop()
        .catch(() => {})
        .then(() => releaseBgWatcher("recording"))
        .then((serviceWentDown) => {
          // A route still tracing keeps the watcher, so the service and its
          // notification are still up. Cancelling that notification would pull
          // it out from under a live foreground service, so the route takes it
          // over instead — and gets its clock back in the bargain.
          if (serviceWentDown) return RecordingNotification.stop({ clear: true });
          if (bgWatcherUsersRef.current.has("route")) {
            return RecordingNotification.ownService({ slot: "route", own: true });
          }
          return undefined;
        })
        .catch(() => {});
    }

    // Bearing tracking is independent of recording — leave it as the user set it,
    // and only drop the wake lock if it isn't still needed for tracking.
    const ctrl = locationControlRef.current;
    if (!ctrl?.isTrackingBearing()) {
      ctrl?._releaseWakeLock();
    }

    setIsRecordingRoute(false);
    isRecordingTrackRef.current = false;
    trackPathRef.current = null;
    trackCoordsRef.current = [];

    // Clean up recording mode state
    setIsRecordingStarted(false);
    setIsRecordingPaused(false);
    isRecordingPausedRef.current = false;
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    recordingStartTimeRef.current = null;
    recordingPauseAccumulatedRef.current = 0;
    recordingPauseStartRef.current = null;
    setRecordingElapsed(0);
    setRecordingDistance(0);
    // The undo stacks belong to a path being drawn, which now runs alongside a
    // recording — only clear them when there is no such path to undo.
    if (!isPathModeRef.current) {
      pathUndoStackRef.current = [];
      pathRedoStackRef.current = [];
      setCanUndo(false);
      setCanRedo(false);
    }

    // Skip degenerate one-point tracks: they have no geometry to restore on
    // reload.
    if (path.vertices.length > 1) {
      if (!path._id) path._id = generateFeatureId();
      // The record goes on with the save, after the path is back to its finished
      // shape, so nothing transient reaches storage.
      if (startedAt != null) {
        if (!path._traces) path._traces = [];
        path._traces.push({
          id: generateFeatureId(),
          name: formatDateYMD(new Date(startedAt)),
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt - pausedMs),
        });
      }
      persistSavedFeatures();
      bumpFeaturesVersion();
      queueCreateUndo({ paths: [path], text: "Track created." });
    } else {
      showToast("Track recorded.", 3000);
    }
  };

  const handleFinishPath = () => {
    const path = activePathRef.current;
    if (path && !path.isFinished && path.vertices.length > 1) {
      path.isFinished = true;
      isPathModeRef.current = false;
      setIsPathMode(false);
      pathHelpersRef.current.hideIntermediateVertices(path);
      path.midpoints.forEach((mp) => mp.marker.remove());
      path.midpoints = [];
      setToastMsg(null);
      path.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      if (path.sights)
        path.sights.forEach((m) => {
          m.getElement().classList.remove("active-path-feature");
          m.setDraggable(false);
        });
      delete path._wasLocked;
      // Only an edit carries this, which is what tells the two cases apart.
      const wasEdit = !!path._preEditSnapshot;
      delete path._preEditSnapshot;
      pathUndoStackRef.current = [];
      pathRedoStackRef.current = [];
      setCanUndo(false);
      setCanRedo(false);
      setNavRouteDistance(null);
      setNavRouteDuration(null);
      if (wasEdit) {
        // Editing changes a path, it does not save it: an unsaved path stays
        // unsaved, a saved one gets its new geometry written back. Nothing was
        // bookmarked, so there is no save to undo either.
        persistSavedFeatures();
        bumpFeaturesVersion();
        showToast("Path is changed.", 3000);
        // The edit took the details away; the changed path gets them back.
        // The camera stays on what the user just edited.
        if (!selectedFeatureRef.current) setSheetLevel(preferredSheetLevel.current);
        setOpenFeaturesList(false);
        skipNextDetailsZoomRef.current = true;
        setSelectedFeature({ type: "path", path });
      } else {
        if (!path._id) path._id = generateFeatureId();
        persistSavedFeatures();
        bumpFeaturesVersion();
        // Undo hands details taken over below back to what they showed.
        queueCreateUndo({ paths: [path], text: "Path created.", restore: selectedFeatureRef.current });
        // An open list stays put, the path showing up in it; details left open
        // while drawing switch to the new path in place; with no panel open
        // the path's details open. Read through refs: finishing can also come
        // from a map handler. The camera stays — the user is looking at what
        // they just drew.
        if (selectedFeatureRef.current || !showFeaturesListRef.current) {
          if (!selectedFeatureRef.current) setSheetLevel(preferredSheetLevel.current);
          skipNextDetailsZoomRef.current = true;
          setSelectedFeature({ type: "path", path });
        }
      }
      // A paused trace or navigation put aside for this editing comes back.
      restoreSession();
    }
  };

  const snapshotPath = (path) => ({
    vertices: path.vertices.map((v) => ({ lngLat: [...v.lngLat], force: v.force || false })),
    roadSnap: path.roadSnap || null,
    snappedSegments: path.snappedSegments ? JSON.parse(JSON.stringify(path.snappedSegments)) : null,
    isCircuit: path.isCircuit || false,
  });

  const pushPathSnapshot = (path) => {
    pathUndoStackRef.current.push(snapshotPath(path));
    pathRedoStackRef.current = [];
    setCanUndo(true);
    setCanRedo(false);
  };

  const restorePathFromSnapshot = (path, snapshot) => {
    const h = pathHelpersRef.current;
    path.vertices.forEach((v) => v.marker.remove());
    path.midpoints.forEach((mp) => mp.marker.remove());
    path.midpoints = [];
    path.vertices = [];
    snapshot.vertices.forEach((sv) => {
      const marker = h.createPathVertex(sv.lngLat);
      const vertex = { lngLat: sv.lngLat, marker, path };
      if (sv.force) vertex.force = true;
      path.vertices.push(vertex);
      h.attachVertexDragHandler(vertex);
      h.attachFinishHandler(vertex);
    });
    path.roadSnap = snapshot.roadSnap;
    path.snappedSegments = snapshot.snappedSegments;
    path.isCircuit = snapshot.isCircuit || false;
    h.updatePathLine(path);
    h.updateVertexStyles(path);
    if (!path.isFinished) h.rebuildMidpoints(path);
    if (path.sights) h.updateSights(path);
    setPathVertexCount(path.vertices.length);
    setSnapMode(path.roadSnap || null);
  };

  const undoPath = () => {
    const path = activePathRef.current;
    if (!path || pathUndoStackRef.current.length === 0) return;
    pathRedoStackRef.current.push(snapshotPath(path));
    const snapshot = pathUndoStackRef.current.pop();
    restorePathFromSnapshot(path, snapshot);
    setCanUndo(pathUndoStackRef.current.length > 0);
    setCanRedo(true);
  };

  const redoPath = () => {
    const path = activePathRef.current;
    if (!path || pathRedoStackRef.current.length === 0) return;
    pathUndoStackRef.current.push(snapshotPath(path));
    const snapshot = pathRedoStackRef.current.pop();
    restorePathFromSnapshot(path, snapshot);
    setCanUndo(true);
    setCanRedo(pathRedoStackRef.current.length > 0);
  };

  // What editing this path would cost: its own tracing records, and the visits
  // its sights carry. The old lock counted only the first, which is how a path
  // full of recorded sights could be edited with every one of them held still
  // while the geometry moved under them.
  const pathRecordCounts = (p) => ({
    pathCount: p?._traces?.length ?? 0,
    sightCount: (p?.sights || []).reduce((n, s) => n + (s._traces?.length ?? 0), 0),
  });

  const handleEditPath = (pathArg) => {
    const path = pathArg || mapClickMenu?.path;
    if (!pathArg) setMapClickMenu(null);
    if (!path) return;
    // The path being traced is not edited under the trace: stopping it is
    // asked first. Any other path is edited with the session put aside.
    const sessionPath = sessionStashRef.current?.path ?? (isNavigationModeRef.current ? activePathRef.current : null);
    if (sessionPath && path === sessionPath) {
      askStopSession(() => handleEditPath(path));
      return;
    }
    // A record describes a walk of this exact geometry, so editing has to take
    // the records with it - but it asks first, and a cancelled edit hands them
    // back along with the geometry.
    const counts = pathRecordCounts(path);
    if (counts.pathCount || counts.sightCount) {
      setDiscardRecordsAlert({ kind: "edit", path, ...counts });
      return;
    }
    startPathEdit(path);
  };

  // stashed: the records confirmDiscardRecords has just taken off, so the
  // snapshot can carry them. They cannot be read off the path here - by this
  // point they are already gone.
  const startPathEdit = (path, stashed) => {
    // A paused trace or navigation steps aside for the edit, and comes back
    // when it is done.
    suspendSession();
    setSelectedFeature(null);
    setOpenFeaturesList(false);
    // The camera stays where it is: editing starts from whatever the user is
    // already looking at, so no fitBounds on the path here.
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);

    // Finish any other active unfinished path
    if (activePathRef.current && !activePathRef.current.isFinished && activePathRef.current !== path) {
      const prev = activePathRef.current;
      prev.isFinished = true;
      pathHelpersRef.current.hideIntermediateVertices(prev);
      prev.midpoints.forEach((mp) => mp.marker.remove());
      prev.midpoints = [];
      prev.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      if (prev.sights)
        prev.sights.forEach((m) => {
          m.getElement().classList.remove("active-path-feature");
          m.setDraggable(false);
        });
    }

    path.isFinished = false;
    activePathRef.current = path;
    path._wasLocked = featuresLockedRef.current;

    // Snapshot for cancel/revert
    path._preEditSnapshot = {
      vertices: path.vertices.map((v) => ({ lngLat: [...v.lngLat], force: v.force || false })),
      roadSnap: path.roadSnap || null,
      snappedSegments: path.snappedSegments ? JSON.parse(JSON.stringify(path.snappedSegments)) : null,
      isCircuit: path.isCircuit || false,
      // The records were stripped to get here; this is where they wait. Cancel
      // restores the geometry they describe, so it restores them too. Marker
      // objects survive an edit - updateSights repositions, it never recreates -
      // so the sight itself is the key.
      traces: stashed?.traces ?? path._traces ?? null,
      sightTraces: stashed?.sightTraces
        ?? (path.sights || []).map((s) => ({ sight: s, traces: s._traces || null })),
    };

    pathHelpersRef.current.showAllVertices(path);
    pathHelpersRef.current.rebuildMidpoints(path);
    // Enable dragging only for this path's features and tag them
    path.vertices.forEach((v) => {
      v.marker.setDraggable(true);
      v.marker.getElement().classList.add("active-path-feature");
    });
    path.midpoints.forEach((mp) => {
      mp.marker.setDraggable(true);
      mp.marker.getElement().classList.add("active-path-feature");
    });
    if (path.sights)
      path.sights.forEach((m) => {
        m.setDraggable(true);
        m.getElement().classList.add("active-path-feature");
      });
    pathHelpersRef.current.updateVertexStyles(path);
    setIsPathMode(true);
    isPathModeRef.current = true;
    setPathVertexCount(path.vertices.length);
    setSnapMode(path.roadSnap || null);
    setForceMode(false);
    pathPointToastShownRef.current = false;
    if (path.roadSnap) {
      pathHelpersRef.current.fetchRoadSnap(path);
    } else if (path.vertices.length >= 2) {
      const coords = path.vertices.map((v) => v.lngLat);
      setNavRouteDistance(haversineDistance(coords));
      setNavRouteDuration(null);
    } else {
      setNavRouteDistance(null);
      setNavRouteDuration(null);
    }
    showToast("Click on map to add path points.", 2000);
  };

  // Continue, from either gate. The edit case strips the records and starts
  // editing - the snapshot holds them, so cancelling puts them back. A drag has
  // nothing to revert to, so there its Continue is final; that asymmetry is
  // what the two messages differ about.
  const confirmDiscardRecords = () => {
    const req = discardRecordsAlert;
    setDiscardRecordsAlert(null);
    if (!req) return;
    if (req.kind === "edit") {
      const path = req.path;
      if (!path) return;
      // Captured BEFORE the delete and handed to startPathEdit, which puts it in
      // the pre-edit snapshot: by the time that snapshot is built there is
      // nothing left on the path to read.
      const stashed = {
        traces: path._traces || null,
        sightTraces: (path.sights || []).map((s) => ({ sight: s, traces: s._traces || null })),
      };
      delete path._traces;
      (path.sights || []).forEach((sight) => { delete sight._traces; });
      // Not saved here on purpose: startPathEdit is about to mark the path
      // unfinished, which persistSavedFeatures skips - a save at this moment
      // would drop the path from storage rather than write the deletion. Done
      // and Cancel each save afterwards, as they already do.
      bumpFeaturesVersion();
      startPathEdit(path, stashed);
      return;
    }
    const target = req.target;
    if (!target) return;
    delete target._traces;
    // Re-runs setDraggable(true), which the override now allows - and with it
    // the cursor goes from alias back to grab.
    reapplyDragFreeze(target);
    persistSavedFeatures();
    bumpFeaturesVersion();
  };

  const handleDeletePath = (pathArg) => {
    const path = pathArg || mapClickMenu?.path;
    if (!pathArg) setMapClickMenu(null);
    if (!path) return;
    setDeletePathAlert(path);
  };

  const handleNavigateToMarker = () => {
    const marker = markerMenu.marker;
    setMarkerMenu(null);
    if (!marker) return;
    const pos = marker.getLngLat();
    startNavigation([pos.lng, pos.lat]);
  };

  const handleNavigateToPath = () => {
    const path = mapClickMenu.path;
    setMapClickMenu(null);
    if (!path || path.vertices.length === 0) return;
    startNavigation(path.vertices[0].lngLat);
  };

  const handleNavigateHere = () => {
    const lngLat = mapClickMenu.lngLat;
    setMapClickMenu(null);
    if (!lngLat) return;
    // A trace or navigation under way is stopped first - asked.
    askStopSession(() => {
      closeAllPanels();
      startNavigation([lngLat.lng, lngLat.lat]);
    });
  };

  // The features list, a feature's details and the offline panel all go.
  const closeAllPanels = () => {
    setSelectedFeature(null);
    setOpenFeaturesList(false);
    setShowOfflineMapsPanel(false);
  };

  const handleTracePath = () => {
    const path = mapClickMenu.path;
    setMapClickMenu(null);
    if (!path || path.vertices.length < 2) return;
    if (!isUserNearTraceAnchor(path)) return;
    // A trace keeps the path's own snapping — a free-drawn path is traced free.
    const go = () => confirmTracePath(path.roadSnap ?? null, path);
    if (!canRecordWalks()) {
      setTraceWebAlert({ run: go });
      return;
    }
    go();
  };

  const confirmTracePath = async (mode, path) => {
    if (!path) return;

    // Finish any active unfinished path
    if (activePathRef.current && !activePathRef.current.isFinished && activePathRef.current !== path) {
      const prev = activePathRef.current;
      prev.isFinished = true;
      pathHelpersRef.current.hideIntermediateVertices(prev);
      prev.midpoints.forEach((mp) => mp.marker.remove());
      prev.midpoints = [];
      prev.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      if (prev.sights)
        prev.sights.forEach((m) => {
          m.getElement().classList.remove("active-path-feature");
          m.setDraggable(false);
        });
    }

    // Save pre-trace state so we can restore on cancel
    path._preTraceSnapshot = {
      isRoute: path.isRoute || false,
      roadSnap: path.roadSnap || null,
      snappedSegments: path.snappedSegments ? JSON.parse(JSON.stringify(path.snappedSegments)) : null,
      routeDistance: path.routeDistance ?? null,
      routeDuration: path.routeDuration ?? null,
    };

    // Style path as route
    path.isRoute = true;
    path.roadSnap = mode;
    const h = pathHelpersRef.current;
    h.updateVertexStyles(path);

    // Recolor sights to route colors
    if (path.sights) {
      path.sights.forEach((m) => h.applySightColors(m, path));
    }

    // Update arrow color to route color
    const map = mapRef.current;
    if (map && path._arrowLayerId && map.getLayer(path._arrowLayerId)) {
      map.setPaintProperty(path._arrowLayerId, "text-color", "#0091ff");
    }

    // Enter navigation-like mode (but don't start tracking yet — user clicks "Start").
    // The path is left finished: every editing affordance — midpoints, vertex
    // drag and removal, click-to-add, the style-reload re-enabling drag — keys
    // off an unfinished path, and a trace must not offer any of them.
    activePathRef.current = path;
    isPathModeRef.current = true;
    setIsPathMode(true);
    isNavigationModeRef.current = true;
    setIsNavigationMode(true);
    isTracingPathRef.current = true;
    setIsTracingPath(true);
    setIsNavigationPaused(false);
    setSnapMode(mode);
    setForceMode(false);
    setPathVertexCount(path.vertices.length);

    // Apply snap mode
    if (mode) {
      await h.fetchRoadSnap(path);
    } else {
      path.snappedSegments = null;
      path.routeDistance = null;
      path.routeDuration = null;
      const coords = path.vertices.map((v) => v.lngLat);
      if (path.isCircuit) coords.push(coords[0]);
      setNavRouteDistance(haversineDistance(coords));
      setNavRouteDuration(null);
      h.updatePathLine(path);
    }
  };

  const startNavigation = async (destinationLngLat) => {
    // A running recording is left alone: it keeps logging the track while the
    // route is laid out and followed.
    const ctrl = locationControlRef.current;

    // Finish any active unfinished path
    if (activePathRef.current && !activePathRef.current.isFinished) {
      const prev = activePathRef.current;
      prev.isFinished = true;
      pathHelpersRef.current.hideIntermediateVertices(prev);
      prev.midpoints.forEach((mp) => mp.marker.remove());
      prev.midpoints = [];
      prev.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      if (prev.sights)
        prev.sights.forEach((m) => {
          m.getElement().classList.remove("active-path-feature");
          m.setDraggable(false);
        });
    }

    let userLng = ctrl._lastPostionLong;
    let userLat = ctrl._lastPostionLat;

    // If no position available, request it
    if (userLat == null || userLng == null) {
      showToast("Getting your location...", 0);
      try {
        if (Capacitor.isNativePlatform()) {
          const permissionStatus = await Geolocation.checkPermissions();
          if (permissionStatus.location !== "granted") {
            const permissions = await Geolocation.requestPermissions();
            if (permissions.location !== "granted" && permissions.location !== "limited") {
              showToast("Location permission denied.", 2000);
              return;
            }
          }
        }
        // Start geolocate control in parallel so user dot appears immediately
        ctrl._geolocate.trigger();
        const pos = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve(p),
            (err) => reject(err),
            { enableHighAccuracy: true, timeout: 10000 }
          );
        });
        userLng = pos.coords.longitude;
        userLat = pos.coords.latitude;
        ctrl._lastPostionLong = userLng;
        ctrl._lastPostionLat = userLat;
        noteUserFix(userLng, userLat);
        if (pos.coords.heading) ctrl._lastPositionBearing = pos.coords.heading;
      } catch (err) {
        showToast("Could not get your location.", 2000);
        return;
      }
    } else {
      // Ensure geolocate control is active so user dot is visible
      ctrl._geolocate.trigger();
    }

    setToastMsg(null);

    const userLngLat = [userLng, userLat];
    const id = `nav-${Date.now()}`;
    const newPath = {
      id,
      sourceId: `path-line-source-${id}`,
      layerId: `path-line-layer-${id}`,
      vertices: [],
      midpoints: [],
      isFinished: false,
      isRoute: true,
    };
    pathsRef.current.push(newPath);
    activePathRef.current = newPath;
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);

    newPath._wasLocked = featuresLockedRef.current;

    setIsPathMode(true);
    isPathModeRef.current = true;
    setIsNavigationMode(true);
    isNavigationModeRef.current = true;
    setIsNavigationPaused(false);
    pathPointToastShownRef.current = false;
    setSnapMode(null);
    setForceMode(false);
    setNavRouteDistance(null);
    setNavRouteDuration(null);

    const h = pathHelpersRef.current;
    h.ensurePathLayer(newPath);

    // Create start vertex (user position)
    const startMarker = h.createPathVertex(userLngLat);
    const startVertex = { lngLat: userLngLat, marker: startMarker, path: newPath };
    newPath.vertices.push(startVertex);
    h.attachVertexDragHandler(startVertex);
    h.attachFinishHandler(startVertex);

    // Create end vertex (destination)
    const endMarker = h.createPathVertex(destinationLngLat);
    const endVertex = { lngLat: destinationLngLat, marker: endMarker, path: newPath };
    newPath.vertices.push(endVertex);
    h.attachVertexDragHandler(endVertex);
    h.attachFinishHandler(endVertex);

    setPathVertexCount(2);
    h.updatePathLine(newPath);
    h.updateVertexStyles(newPath);
    h.rebuildMidpoints(newPath);

    // Fit map to show all path points without changing bearing or pitch
    const bounds = new mapboxgl.LngLatBounds();
    bounds.extend(userLngLat);
    bounds.extend(destinationLngLat);
    mapRef.current.fitBounds(bounds, {
      padding: 80,
      bearing: mapRef.current.getBearing(),
      pitch: mapRef.current.getPitch(),
      duration: 1000,
    });

    showToast("Adjust route or press Start to navigate.", 3000);
  };

  // The live notification while a route is followed: elapsed hh:mm, ticked
  // natively, plus the distance passed along the route. It is the "route" slot,
  // a notification of its own, so a track recording running at the same time
  // keeps its own one alongside.
  const navNotifTitle = (paused) =>
    isTracingPathRef.current
      ? (paused ? "Tracing paused" : "Tracing path")
      : (paused ? "Navigation paused" : "Navigating");

  // The notification's line, the same figures as the live box: a trace shows
  // its first row - walked · time on the clock · pace (speed on a bike or in
  // a car) - and navigation its second - distance left · time left · arrival.
  // "{time}" is filled in natively each second as hh:mm:ss, so it is sent only
  // to a build that says it does that; an older one gets the distance alone.
  // distanceText stays for builds that do not know `text` at all.
  const routeNotifStats = (walked, remainingM, remainingS) => {
    const imperial = unitsRef.current === "imperial";
    if (isTracingPathRef.current) {
      const elapsedS = routeElapsedS();
      const pace = walked >= 20 && elapsedS > 0
        ? paceOrSpeed(activePathRef.current?.roadSnap || null, elapsedS / walked, imperial)
        : null;
      return {
        distanceText: formatDistance(walked),
        text: notifTimeTokensRef.current
          ? [formatDistance(walked), "{time}", pace].filter(Boolean).join(" · ")
          : formatDistance(walked),
      };
    }
    const now = Date.now();
    const line = [
      remainingM != null ? formatDistance(remainingM) : null,
      remainingS != null ? formatHMS(remainingS) : null,
      remainingS != null ? clockWithDay(now + remainingS * 1000, now, imperial) : null,
    ].filter(Boolean).join(" · ");
    return { distanceText: line, text: line };
  };
  routeNotifStatsRef.current = routeNotifStats;

  const handleStartNavigation = ({ resume = false, startBearing = true } = {}) => {
    const path = activePathRef.current;
    if (!path || path.vertices.length < 2) return;
    // A paused trace that was already walked to the end just completes.
    if (resume && traceFullyPassed()) {
      completeTracing();
      return;
    }
    // A trace can only be joined where it left off (or at the path start).
    if (isTracingPathRef.current && !isUserNearTraceAnchor(path)) return;

    // The route clock (the pill's and the notification's) starts with the
    // first Start; a resume folds navigation's pause into it.
    if (!resume || routeStartAtRef.current == null) {
      warnIfGpsSaver(isTracingPathRef.current ? "tracing" : "navigation");
      routeStartAtRef.current = Date.now();
      routePauseAccRef.current = 0;
      routePauseStartRef.current = null;
      routePassedBaseRef.current = 0;
      setRoutePassed(0);
    } else if (routePauseStartRef.current) {
      routePauseAccRef.current += Date.now() - routePauseStartRef.current;
      routePauseStartRef.current = null;
    }

    // The recorded clock starts here, past the anchor guard that can still abort
    // the start. Resuming folds the paused span into the accumulator instead.
    if (isTracingPathRef.current) {
      if (!resume || traceStartTimeRef.current == null) {
        traceStartTimeRef.current = Date.now();
        tracePauseAccumulatedRef.current = 0;
        tracePauseStartRef.current = null;
        traceSamplesRef.current = [[0, 0]];
      } else if (tracePauseStartRef.current) {
        tracePauseAccumulatedRef.current += Date.now() - tracePauseStartRef.current;
        tracePauseStartRef.current = null;
      }
    }

    // Finish the path visually
    path.isFinished = true;
    pathHelpersRef.current.hideIntermediateVertices(path);
    path.midpoints.forEach((mp) => mp.marker.remove());
    path.midpoints = [];
    path.vertices.forEach((v) => v.marker.getElement().classList.remove("active-path-feature"));

    // Enter navigation tracking mode
    setIsNavigationTracking(true);
    isNavigationTrackingRef.current = true;
    setIsNavigationPaused(false);

    // Initialize passed path layer. Resuming keeps the progress made so far —
    // only a fresh start rewinds it.
    pathHelpersRef.current.ensurePassedPathLayer(path);
    if (!resume) {
      passedPathCoordsRef.current = [];
      routeSplitIndexRef.current = 0;
      routeSplitTRef.current = 0;
    }
    isOffPathRef.current = false;
    offPathCoordsRef.current = [];
    traceLostPointRef.current = null;
    isRenavigatingRef.current = false;
    offPathTimerRef.current = null;
    offPathVertexSegRef.current = 0;
    // The total the remaining distance counts down from. A snapped route has the
    // router's distance; a free path has none, so it is measured along the line
    // as drawn — the same line the passed distance is measured on, so the two
    // agree and the count-down ends at zero.
    routeTotalDistanceRef.current =
      path.routeDistance ?? haversineDistance(pathHelpersRef.current.getRenderedLine(path));

    // The route's notification owns the foreground service's one unless a
    // recording is already holding it, in which case it posts its own alongside
    // — two activities, two notifications, as each has its own clock.
    const routeOwnsService = !recordingHoldsBgWatcher();
    (resume
      ? RecordingNotification.resume({ slot: "route", title: navNotifTitle(false), own: routeOwnsService })
      : RecordingNotification.start({
          slot: "route",
          title: navNotifTitle(false),
          distanceText: formatDistance(haversineDistance(passedPathCoordsRef.current)),
          own: routeOwnsService,
        })
        .then(() => {
          // The first line, before any fix: a trace's walked so far and the
          // clock; navigation's whole route still ahead.
          const walked = haversineDistance(passedPathCoordsRef.current);
          const leftM = routeTotalDistanceRef.current != null ? Math.max(0, routeTotalDistanceRef.current - walked) : null;
          const leftS = path.routeDuration != null && routeTotalDistanceRef.current > 0 && leftM != null
            ? path.routeDuration * (leftM / routeTotalDistanceRef.current)
            : null;
          return RecordingNotification.setStats({ slot: "route", ...routeNotifStats(walked, leftM, leftS) });
        })
        .then((r) => { if (r?.timeTokens) notifTimeTokensRef.current = true; })
    ).catch(() => {});

    // Take the shared background watcher, so the route keeps being followed with
    // the app off screen. Without it the only source of fixes is the WebView's
    // poll, which a hidden WebView throttles and then stops.
    acquireBgWatcher("route");

    // Start bearing tracking, unless the bearing control is what got us here.
    if (startBearing) {
      const ctrl = locationControlRef.current;
      ctrl.hideTrackingIcons();
      ctrl._handleTrackBearing();
    }

    showToast(isTracingPathRef.current ? "Click pause icon to pause tracing." : "Click pause icon to pause navigation.", 3000);
  };

  // Put the route back into its editable state — the shape the bar is in before
  // Start, and the one it returns to on Pause.
  // A paused trace or navigation is put aside while another path is created
  // or edited: its controls go, the editing bar takes their place, and Done or
  // Cancel brings them back (restoreSession). Only what the bar shows is put
  // aside - its clock, notification, location watcher and walked line carry
  // on as they are, paused.
  const suspendSession = () => {
    if (!pausedSession()) return;
    const path = activePathRef.current;
    const isTracing = !!isTracingPathRef.current;
    sessionStashRef.current = {
      path,
      isTracing,
      snapMode,
      forceMode: !!forceModeRef.current,
      undo: pathUndoStackRef.current,
      redo: pathRedoStackRef.current,
      routeDistance,
      routeDuration,
    };
    // A paused route is editable; it is held still while the other path is
    // drawn, so it is not changed by a stray drag.
    if (path && !isTracing) {
      path.midpoints.forEach((mp) => mp.marker.remove());
      path.midpoints = [];
      path.vertices.forEach((v) => v.marker.setDraggable(false));
    }
    activePathRef.current = null;
    isPathModeRef.current = false;
    setIsPathMode(false);
    isNavigationModeRef.current = false;
    setIsNavigationMode(false);
    isTracingPathRef.current = false;
    setIsTracingPath(false);
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);
    setNavRouteDistance(null);
    setNavRouteDuration(null);
  };
  const restoreSession = () => {
    const st = sessionStashRef.current;
    if (!st) return;
    sessionStashRef.current = null;
    activePathRef.current = st.path;
    isPathModeRef.current = true;
    setIsPathMode(true);
    isNavigationModeRef.current = true;
    setIsNavigationMode(true);
    isTracingPathRef.current = st.isTracing;
    setIsTracingPath(st.isTracing);
    setIsNavigationPaused(true);
    setSnapMode(st.snapMode);
    forceModeRef.current = st.forceMode;
    setForceMode(st.forceMode);
    pathUndoStackRef.current = st.undo;
    pathRedoStackRef.current = st.redo;
    setCanUndo(st.undo.length > 0);
    setCanRedo(st.redo.length > 0);
    setNavRouteDistance(st.routeDistance);
    setNavRouteDuration(st.routeDuration);
    if (st.path) {
      setPathVertexCount(st.path.vertices.length);
      if (!st.isTracing) restoreRouteEditing(st.path);
    }
  };

  const restoreRouteEditing = (path) => {
    if (!path) return;
    const h = pathHelpersRef.current;
    path.isFinished = false;
    h.showAllVertices(path);
    h.rebuildMidpoints(path);
    path.vertices.forEach((v) => {
      v.marker.setDraggable(true);
      v.marker.getElement().classList.add("active-path-feature");
    });
    h.updateVertexStyles(path);
    if (path.sights) {
      path.sights.forEach((m) => {
        delete m._passed;
        h.applySightColors(m, path);
      });
    }
  };

  // Pause stops following the route but keeps everything else: the traced overlay
  // stays on the map and a navigation route becomes editable again, with the start
  // button now reading Resume. A trace is never editable, so it is left exactly as
  // it is. Bearing tracking is left as the user set it — it is an independent
  // control, same as during a path recording.
  const handlePauseNavigation = () => {
    if (!isNavigationTrackingRef.current) return;
    // Pausing a trace that has been walked to the end finishes it instead.
    if (traceFullyPassed()) {
      completeTracing();
      return;
    }
    if (offPathTimerRef.current) { clearTimeout(offPathTimerRef.current); offPathTimerRef.current = null; }
    isOffPathRef.current = false;
    offPathCoordsRef.current = [];
    traceLostPointRef.current = null;
    isRenavigatingRef.current = false;
    if (!isTracingPathRef.current) restoreRouteEditing(activePathRef.current);
    if (isTracingPathRef.current && traceStartTimeRef.current != null && !tracePauseStartRef.current) {
      tracePauseStartRef.current = Date.now();
    }
    if (routeStartAtRef.current != null && !routePauseStartRef.current) routePauseStartRef.current = Date.now();
    // A trace's clock keeps running through a pause (its time is Start to
    // end), so only the notification's title says paused; navigation's clock
    // stops.
    (isTracingPathRef.current
      ? RecordingNotification.setStats({ slot: "route", title: navNotifTitle(true) })
      : RecordingNotification.pause({ slot: "route", title: navNotifTitle(true) })
    ).catch(() => {});
    setIsNavigationTracking(false);
    isNavigationTrackingRef.current = false;
    setIsNavigationPaused(true);
    showToast(isTracingPathRef.current ? "Tracing is paused." : "Navigation is paused.", 2000);
  };
  // Reached from the stop-bearing control, which is wired up once at map setup.
  pauseNavigationRef.current = handlePauseNavigation;

  // The start-bearing control doubles as Start/Resume while a route is laid out.
  resumeNavigationRef.current = () => {
    if (!isNavigationModeRef.current || isNavigationTrackingRef.current) return;
    handleStartNavigation({ resume: isNavigationPaused, startBearing: false });
  };

  const handleRenavigate = async () => {
    const path = activePathRef.current;
    if (!path) return;
    const ctrl = locationControlRef.current;
    const userLng = ctrl._lastPostionLong;
    const userLat = ctrl._lastPostionLat;
    if (userLat == null || userLng == null) return;

    const userLngLat = [userLng, userLat];
    const h = pathHelpersRef.current;
    // Use current position to determine passed vertices (not the stale value from
    // when off-path was first detected — user may have passed more vertices during
    // the renavigate delay)
    const currentSnap = h.snapToPath(path, userLngLat);
    const segIdx = Math.max(offPathVertexSegRef.current, currentSnap.segmentIndex);

    // Remove passed vertices (indices 0..segIdx) and their markers
    const removeCount = Math.min(segIdx + 1, path.vertices.length);
    for (let i = 0; i < removeCount; i++) {
      path.vertices[i].marker.remove();
    }
    // Adjust sights: remove those on passed segments, shift indices for remaining
    if (path.sights) {
      path.sights = path.sights.filter((m) => {
        const si = m._segmentIndex ?? m.segmentIndex;
        if (si <= segIdx) { m.remove(); return false; }
        m._segmentIndex = si - removeCount;
        if (m.segmentIndex != null) m.segmentIndex = m._segmentIndex;
        return true;
      });
    }
    path.vertices.splice(0, removeCount);

    // Insert user's current position as new first vertex
    const newMarker = h.createPathVertex(userLngLat);
    newMarker.getElement().classList.remove("active-path-feature");
    if (path.isRoute) newMarker.getElement().classList.add("route-path-vertex");
    path.vertices.unshift({ lngLat: userLngLat, marker: newMarker, force: false });
    h.updateVertexStyles(path);

    // Snap the off-path segment and merge into passed path
    const offCoords = offPathCoordsRef.current;
    if (path.roadSnap && offCoords.length >= 2) {
      const profile = { foot: "walking", bike: "cycling", car: "driving" }[path.roadSnap] || "driving";
      try {
        const waypoints = offCoords.map((c) => c.join(",")).join(";");
        const res = await fetch(
          `https://api.mapbox.com/directions/v5/mapbox/${profile}/${waypoints}?geometries=geojson&overview=full&access_token=${mapboxgl.accessToken}`,
        );
        const data = await res.json();
        if (data.routes && data.routes.length > 0) {
          passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...data.routes[0].geometry.coordinates];
        } else {
          passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...offCoords];
        }
      } catch {
        if (isNativeAndroid()) {
          try {
            const waypoints = offCoords.map((c) => ({ lng: c[0], lat: c[1] }));
            const result = await OfflineRouting.route({
              profile,
              waypoints: JSON.stringify(waypoints),
            });
            const data = JSON.parse(result.data);
            if (data?.routes?.[0]) {
              passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...data.routes[0].geometry.coordinates];
            } else {
              passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...offCoords];
            }
          } catch {
            passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...offCoords];
          }
        } else {
          passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...offCoords];
        }
      }
    } else {
      passedPathCoordsRef.current = [...passedPathCoordsRef.current, ...offCoords];
    }

    // What was walked on the route left behind - its passed part and the
    // detour - stays walked: the new route's passed line starts from zero.
    routePassedBaseRef.current += haversineDistance(passedPathCoordsRef.current);

    // Reset off-path state
    isOffPathRef.current = false;
    offPathCoordsRef.current = [];
    routeSplitIndexRef.current = 0;
    routeSplitTRef.current = 0;

    // Re-snap remaining path from user's position forward
    if (path.roadSnap) {
      await h.fetchRoadSnap(path);
    } else {
      h.updatePathLine(path);
    }

    // Update total distance and passed path display. A free route has no
    // router distance: its line is measured, so the count-down goes on.
    routeTotalDistanceRef.current = path.routeDistance ?? haversineDistance(h.getRenderedLine(path));
    h.updatePassedPathLine(passedPathCoordsRef.current, path.roadSnap);
  };

  const handleCancelNavigation = () => {
    setCancelNavigationAlert(true);
  };

  // Tear down navigation/tracing and hand the path back to the map. Shared by
  // cancelling and by a trace that reached its end point.
  const endNavigation = () => {
    if (offPathTimerRef.current) { clearTimeout(offPathTimerRef.current); offPathTimerRef.current = null; }
    locBlockedRef.current = null;
    lastBlockCauseRef.current = null;
    mockedFixRunRef.current = 0;
    // A cancelled tracing records nothing - the rule the path's own record has
    // always followed. Anything still listed here belongs to a trace that did
    // not finish, because completeTracing claims its records before calling us.
    const unclaimed = traceSightRecordsRef.current;
    traceSightRecordsRef.current = [];
    unclaimed.forEach(({ sight, recId }) => {
      const list = sight._traces;
      const idx = list ? list.findIndex((r) => r.id === recId) : -1;
      if (idx >= 0) list.splice(idx, 1);
      if (list && list.length === 0) delete sight._traces;
    });
    // Silence the ticker, then give up the watcher, then clear — in that order,
    // because this notification may BE the foreground service's own (it is
    // whenever no recording is running), and a tick or a cancel landing on the
    // wrong side of the service going down leaves a notification behind.
    RecordingNotification.stop({ slot: "route" })
      .catch(() => {})
      .then(() => releaseBgWatcher("route"))
      .then(() => RecordingNotification.stop({ slot: "route", clear: true }))
      .catch(() => {});
    pathHelpersRef.current.removePassedPathLayer();

    const path = activePathRef.current;
    if (path && isTracingPathRef.current) {
      // Restore path to its pre-trace state
      const snap = path._preTraceSnapshot;
      if (snap) {
        path.isRoute = snap.isRoute || false;
        if (!path.isRoute) delete path.isRoute;
        path.roadSnap = snap.roadSnap;
        path.snappedSegments = snap.snappedSegments;
        path.routeDistance = snap.routeDistance;
        path.routeDuration = snap.routeDuration;
        delete path._preTraceSnapshot;
      } else {
        delete path.isRoute;
        path.roadSnap = null;
        path.snappedSegments = null;
        path.routeDistance = null;
        path.routeDuration = null;
      }
      path.isFinished = true;
      pathHelpersRef.current.hideIntermediateVertices(path);
      path.midpoints.forEach((mp) => mp.marker.remove());
      path.midpoints = [];
      path.vertices.forEach((v) => {
        v.marker.getElement().classList.remove("active-path-feature");
        v.marker.setDraggable(false);
      });
      pathHelpersRef.current.updateVertexStyles(path);
      pathHelpersRef.current.updatePathLine(path);
      // Restore sight colors for passed sights
      if (path.sights) {
        path.sights.forEach((m) => {
          delete m._passed;
          pathHelpersRef.current.applySightColors(m, path);
        });
      }
      const mainColor = path.isRoute ? "#0091ff" : path.isTrack ? "#ff0000" : "#ff6f00";
      const map = mapRef.current;
      if (map && path._arrowLayerId && map.getLayer(path._arrowLayerId)) {
        map.setPaintProperty(path._arrowLayerId, "text-color", mainColor);
      }
    } else if (path) {
      path.vertices.forEach((v) => v.marker.remove());
      path.midpoints.forEach((mp) => mp.marker.remove());
      const map = mapRef.current;
      const hitLayerId = `${path.layerId}-hit`;
      const arrowLayerId = `${path.layerId}-arrows`;
      if (map.getLayer(arrowLayerId)) map.removeLayer(arrowLayerId);
      if (map.getLayer(hitLayerId)) map.removeLayer(hitLayerId);
      if (map.getLayer(path.layerId)) map.removeLayer(path.layerId);
      if (map.getSource(path.sourceId)) map.removeSource(path.sourceId);
      pathsRef.current = pathsRef.current.filter((p) => p !== path);
    }

    activePathRef.current = null;
    isPathModeRef.current = false;
    setIsPathMode(false);
    setIsNavigationMode(false);
    isNavigationModeRef.current = false;
    setIsNavigationTracking(false);
    isNavigationTrackingRef.current = false;
    isTracingPathRef.current = false;
    setIsTracingPath(false);
    traceStartTimeRef.current = null;
    tracePauseAccumulatedRef.current = 0;
    tracePauseStartRef.current = null;
    routeStartAtRef.current = null;
    routePauseAccRef.current = 0;
    routePauseStartRef.current = null;
    routePassedBaseRef.current = 0;
    setRoutePassed(null);
    setIsNavigationPaused(false);
    setToastMsg(null);
    // Blanking the toast is not enough on its own: the status would put itself
    // straight back on the next tick if the state behind it still stood.
    trackStatusRef.current = null;
    setTrackStatus(null);
    setSnapMode(null);
    setForceMode(false);
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);
    setNavRouteDistance(null);
    setNavRouteDuration(null);

    // Nothing is being followed any more, so leave bearing tracking too — that
    // restores the zoom and pitch the map had before it started.
    const ctrl = locationControlRef.current;
    if (ctrl?.isTrackingBearing()) {
      ctrl.hideTrackingIcons();
      ctrl._handleStopTrackingBearing();
    }
  };

  const confirmCancelNavigation = () => {
    endNavigation();
  };

  // Reaching the end point finishes a trace on its own: the path goes back to
  // being an ordinary path and the user is told it is done. The toast is set
  // after the teardown, which clears any standing message.
  // noteMockedFix is defined far above and has to reach this - assigned here,
  // below the declaration, so the component body never reads it too early.
  endNavigationRef.current = endNavigation;

  const completeTracing = () => {
    // Read the path and the clock before the teardown, which clears both.
    const path = activePathRef.current;
    const startedAt = traceStartTimeRef.current;
    let recId = null;
    if (path && startedAt != null && canRecordWalks()) {
      const finishedAt = Date.now();
      if (!path._traces) path._traces = [];
      recId = generateFeatureId();
      // A trace's time is the clock's, from Start to the end: pausing does
      // not stop it.
      const durationMs = Math.max(0, finishedAt - startedAt);
      // The samples end where the trace did: the path's end, at the full
      // time. Measured on the line as traced, before the teardown puts the
      // path's own snapping back.
      const samples = traceSamplesRef.current.slice();
      let total = null;
      try { total = haversineDistance(pathHelpersRef.current.getRenderedLine(path)); } catch { total = null; }
      const lastS = samples[samples.length - 1];
      if (total != null && lastS && total > lastS[0]) samples.push([Math.round(total), Math.max(lastS[1], Math.round(durationMs / 1000))]);
      traceSamplesRef.current = [];
      path._traces.push({
        id: recId,
        name: formatDateYMD(new Date(startedAt)),
        startedAt,
        finishedAt,
        durationMs,
        // How it was travelled: the trace's own snapping, read before the
        // teardown puts the path's back.
        ...(path.roadSnap ? { mode: path.roadSnap } : {}),
        ...(samples.length >= 2 ? { samples: downsample(samples, 1500) } : {}),
      });
    }
    // Claimed BEFORE the teardown: endNavigation drops whatever is still
    // listed, on the grounds that reaching it with records outstanding means
    // the trace ended without completing.
    traceSightRecordsRef.current = [];
    // endNavigation leaves bearing tracking, whose own 1 s camera move puts
    // back the pitch the map had before - so the reset below waits it out.
    const wasTrackingBearing = !!locationControlRef.current?.isTrackingBearing?.();
    endNavigation();
    // Persist only now: the teardown has just put the path back to its
    // pre-trace self. Doing it before would save the trace's route styling
    // and snapping, and the path would come back blue on the next start.
    if (path) persistSavedFeatures();
    bumpFeaturesVersion();
    // Show what was just recorded: the path's details, its tracing data
    // expanded and the new record selected.
    if (path) {
      // Nothing to reveal when nothing was written; the details panel still
      // opens, showing the path and whatever history it already had.
      revealTraceRecordRef.current = recId;
      setOpenFeaturesList(false);
      setSheetLevel(preferredSheetLevel.current);
      // The camera is handled here, not by the details panel's own framing:
      // first the map is laid flat again, then the walked path is framed.
      skipNextDetailsZoomRef.current = true;
      setSelectedFeature({ type: "path", path });
    }
    setTimeout(() => {
      const map = mapRef.current;
      if (!map) return;
      const frame = () => { if (path) zoomOutToFitCoords(featureMapCoords({ type: "path", path })); };
      if (map.getPitch() === 0) { frame(); return; }
      map.once("moveend", frame);
      map.easeTo({ pitch: 0, duration: 500 });
    }, wasTrackingBearing ? 1100 : 0);
    // Not a congratulation it cannot back up: in a browser the walk happened
    // and nothing was kept, and the message says which.
    showToast(
      canRecordWalks()
        ? "Tracing completed."
        : "Tracing completed - walks are recorded in the app only.",
      canRecordWalks() ? 3000 : 4000,
    );
  };
  // Reached from the geolocate handler, which is wired up once at map setup.
  completeTracingRef.current = completeTracing;

  // A navigation that has reached its destination ends by itself, as a trace
  // does at its end point - the route goes, the map is laid flat again and the
  // user is told. The toast comes after the teardown, which clears toasts.
  const completeNavigation = () => {
    if (!isNavigationModeRef.current || isTracingPathRef.current || !isNavigationTrackingRef.current) return;
    endNavigation();
    showToast("You have arrived.", 3000);
  };
  completeNavigationRef.current = completeNavigation;

  const confirmTrackBearing = () => {
    const ctrl = locationControlRef.current;
    if (!ctrl) return;
    ctrl._finishPathForBearing();
    ctrl.hideTrackingIcons();
    ctrl._handleTrackBearing();
  };

  const performDeletePath = (path) => {
    if (!path) return;
    const map = mapRef.current;
    const hitLayerId = `${path.layerId}-hit`;
    const arrowLayerId = `${path.layerId}-arrows`;
    if (map.getLayer(arrowLayerId)) map.removeLayer(arrowLayerId);
    if (map.getLayer(hitLayerId)) map.removeLayer(hitLayerId);
    if (map.getLayer(path.layerId)) map.removeLayer(path.layerId);
    if (map.getSource(path.sourceId)) map.removeSource(path.sourceId);

    path.vertices.forEach((v) => v.marker.remove());
    path.midpoints.forEach((mp) => mp.marker.remove());
    if (path.sights) {
      path.sights.forEach((m) => {
        m.remove();
        markersRef.current = markersRef.current.filter((mk) => mk !== m);
      });
    }

    pathsRef.current = pathsRef.current.filter((p) => p !== path);

    if (activePathRef.current === path) {
      activePathRef.current = null;
      isPathModeRef.current = false;
      setIsPathMode(false);
      setToastMsg(null);
    }
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
  };

  const handleCancelPathRequest = () => {
    setCancelPathAlert(true);
  };

  const confirmCircuit = () => {
    const path = pendingCircuitPathRef.current;
    if (!path || path.vertices.length < 3) return;
    pushPathSnapshot(path);
    path.isCircuit = true;
    if (forceModeRef.current) path.closingForced = true;
    // Remove the dropped vertex — the circuit closes from the previous vertex back to start
    const lastV = path.vertices.pop();
    lastV.marker.remove();
    setPathVertexCount(path.vertices.length);
    pathHelpersRef.current.updatePathLine(path);
    pathHelpersRef.current.rebuildMidpoints(path);
    pathHelpersRef.current.updateVertexStyles(path);
    if (path.roadSnap) pathHelpersRef.current.fetchRoadSnap(path);
    pendingCircuitPathRef.current = null;
  };

  const confirmCancelPath = () => {
    const path = activePathRef.current;
    if (!path) {
      isPathModeRef.current = false;
      setIsPathMode(false);
      setToastMsg(null);
      setSnapMode(null);
      setForceMode(false);
      pathUndoStackRef.current = [];
      pathRedoStackRef.current = [];
      setCanUndo(false);
      setCanRedo(false);
      setNavRouteDistance(null);
      setNavRouteDuration(null);
      restoreSession();
      return;
    }
    const h = pathHelpersRef.current;
    const map = mapRef.current;
    const snapshot = path._preEditSnapshot;

    if (!snapshot) {
      // NEW path — delete entirely
      path.vertices.forEach((v) => v.marker.remove());
      path.midpoints.forEach((mp) => mp.marker.remove());
      if (path.sights) {
        path.sights.forEach((m) => {
          m.remove();
          markersRef.current = markersRef.current.filter((mk) => mk !== m);
        });
      }
      const hitLayerId = `${path.layerId}-hit`;
      const arrowLayerId = `${path.layerId}-arrows`;
      if (map.getLayer(arrowLayerId)) map.removeLayer(arrowLayerId);
      if (map.getLayer(hitLayerId)) map.removeLayer(hitLayerId);
      if (map.getLayer(path.layerId)) map.removeLayer(path.layerId);
      if (map.getSource(path.sourceId)) map.removeSource(path.sourceId);
      pathsRef.current = pathsRef.current.filter((p) => p !== path);
    } else {
      // EXISTING path — restore to pre-edit state
      path.vertices.forEach((v) => v.marker.remove());
      path.midpoints.forEach((mp) => mp.marker.remove());
      path.midpoints = [];

      path.vertices = [];
      snapshot.vertices.forEach((sv) => {
        const marker = h.createPathVertex(sv.lngLat);
        const vertex = { lngLat: sv.lngLat, marker, path };
        if (sv.force) vertex.force = true;
        path.vertices.push(vertex);
        h.attachVertexDragHandler(vertex);
        h.attachFinishHandler(vertex);
      });

      path.roadSnap = snapshot.roadSnap;
      path.snappedSegments = snapshot.snappedSegments;
      path.isCircuit = snapshot.isCircuit || false;
      path.isFinished = true;

      h.updatePathLine(path);
      h.hideIntermediateVertices(path);
      h.updateVertexStyles(path);
      if (path.sights) h.updateSights(path);

      // The records came off when the edit started. A sight deleted during the
      // edit stays deleted - as the sights themselves do in this branch - so
      // only ones still on the path get theirs back, and each is run through
      // setDraggable again, which is what re-holds it in place.
      if (snapshot.traces) path._traces = snapshot.traces;
      (snapshot.sightTraces || []).forEach(({ sight, traces }) => {
        if (!traces || !(path.sights || []).includes(sight)) return;
        sight._traces = traces;
        sight.setDraggable(!!sight._dragWanted);
      });

      if (path._wasLocked) {
        delete path._wasLocked;
        path.vertices.forEach((v) => v.marker.setDraggable(false));
        if (path.sights) path.sights.forEach((m) => m.setDraggable(false));
      }
      path.vertices.forEach((v) => v.marker.getElement().classList.remove("active-path-feature"));
      if (path.sights)
        path.sights.forEach((m) => m.getElement().classList.remove("active-path-feature"));
      delete path._preEditSnapshot;
    }

    activePathRef.current = null;
    isPathModeRef.current = false;
    setIsPathMode(false);
    setToastMsg(null);
    setSnapMode(null);
    setForceMode(false);
    pathUndoStackRef.current = [];
    pathRedoStackRef.current = [];
    setCanUndo(false);
    setCanRedo(false);
    setNavRouteDistance(null);
    setNavRouteDuration(null);
    // A paused trace or navigation put aside for this editing comes back.
    restoreSession();
  };

  const handleCenterToPath = () => {
    const path = mapClickMenu.path;
    setMapClickMenu(null);
    centerToCoords(pathMapCoords(path));
  };

  const handleFlyToPath = () => {
    const path = mapClickMenu.path;
    setMapClickMenu(null);
    flyToCoords(pathMapCoords(path));
  };

  const handleAddSight = () => {
    const path = mapClickMenu.path;
    const lngLat = mapClickMenu.lngLat;
    setMapClickMenu(null);
    if (!path || path.vertices.length < 2) return;
    const h = pathHelpersRef.current;
    const snap = h.snapToPath(path, [lngLat.lng, lngLat.lat]);
    const markerPos = h.getSightPos(path, { _segmentIndex: snap.segmentIndex, _t: snap.t });
    const marker = createMarkerRef.current(markerPos, "#0091ff");
    pathHelpersRef.current.applySightColors(marker, path);
    marker._sightPath = path;
    marker._segmentIndex = snap.segmentIndex;
    marker._t = snap.t;
    marker.on("drag", () => {
      if (!marker._sightPath) return;
      const p = marker.getLngLat(),
        lngLat = [p.lng, p.lat];
      const s = h.snapToPath(marker._sightPath, lngLat);
      marker._segmentIndex = s.segmentIndex;
      marker._t = s.t;
      const line = h.getRenderedLine(marker._sightPath);
      marker.setLngLat(h.closestPointOnLine(line, lngLat));
    });
    if (featuresLockedRef.current) marker.setDraggable(false);
    if (!path.sights) path.sights = [];
    path.sights.push(marker);
    // Sights live inside their path's entry, so the path has to be re-persisted
    // or the new sight is gone on reload.
    persistSavedFeaturesRef.current?.();
    bumpFeaturesVersion();
  };

  const handleSetPathName = (pathArg) => {
    const path = pathArg || mapClickMenu?.path;
    if (!pathArg) setMapClickMenu(null);
    if (path && path.vertices.length > 0) {
      namingTargetRef.current = { type: "path", target: path };
      setNameAlert(true);
    }
  };

  const handleCopyLinkPath = () => {
    const path = mapClickMenu?.path;
    setMapClickMenu(null);
    if (!path) return;
    const url = buildPathUrl(path);
    if (url) shareOrCopy({ url, kind: "Link" });
  };

  const handleCopyEmbeddedPath = () => {
    const path = mapClickMenu?.path;
    setMapClickMenu(null);
    if (!path) return;
    const url = buildPathUrl(path);
    if (url) shareOrCopy({ text: buildEmbedCode(url), kind: "Embed code" });
  };


  // ---- Offline maps ----

  const refreshOfflineRegions = useCallback(async () => {
    const processList = (list) => {
      const base = list.find((r) => r.type === "base") || null;
      const userRegions = list.filter((r) => r.type !== "base");
      userRegions.forEach((r) => {
        const maxByStyle = {};
        if (Array.isArray(r.styleConfigs)) {
          for (const c of r.styleConfigs) {
            maxByStyle[c.styleId] = Math.max(maxByStyle[c.styleId] ?? 0, c.maxZoom);
          }
        }
        const outdated =
          !r.styleConfigs ||
          buildOfflineStyleConfigs().some(
            (c) => (maxByStyle[c.styleId] ?? 0) < c.maxZoom,
          );
        if (outdated) {
          console.warn(
            `[offline] region '${r.name}' is outdated \u2014 delete and re-download for full coverage`,
          );
        }
      });
      setOfflineBaseMap(base);
      offlineBaseMapRef.current = base;
      setOfflineRegions(userRegions);
      offlineRegionsRef.current = userRegions;
      return userRegions;
    };
    try {
      // Native Android: regions come from the TileDownload plugin (no SW).
      if (isNativeAndroid()) {
        const res = await TileDownload.getRegions();
        return processList(res?.regions || []);
      }
      if (!("serviceWorker" in navigator)) return [];
      const sw = await getActiveServiceWorker();
      if (!sw) return [];
      return await new Promise((resolve) => {
        const ch = new MessageChannel();
        const t = setTimeout(() => resolve([]), 3000);
        ch.port1.onmessage = (e) => {
          clearTimeout(t);
          resolve(processList(e.data?.regions || []));
        };
        sw.postMessage({ type: "GET_REGIONS" }, [ch.port2]);
      });
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    refreshOfflineRegions();
  }, [refreshOfflineRegions]);

  useEffect(() => {
    if (!showOfflineMapsPanel) {
      setShownRegionId(null);
      setHoveredRegionId(null);
    }
  }, [showOfflineMapsPanel]);

  useEffect(() => {
    // Unified offline-download event handler, fed by BOTH the service worker
    // (web) and the native TileDownload plugin's "tileProgress" events
    // (Android). Both backends emit the same message shapes.
    const resolveBase = (ok) => {
      if (baseDownloadResolveRef.current) {
        baseDownloadResolveRef.current(ok);
        baseDownloadResolveRef.current = null;
      }
    };
    const resolveRegion = (ok) => {
      if (regionDownloadResolveRef.current) {
        regionDownloadResolveRef.current(ok);
        regionDownloadResolveRef.current = null;
      }
    };
    const handleOfflineEvent = (data) => {
      if (!data || !data.type) return;
      if (data.type === "DOWNLOAD_PROGRESS") {
        if (data.complete || data.done === 0 || (data.done % 100 === 0)) {
          console.info(
            `[offline ${data.isBase ? "base" : "region"}] progress ${data.done}/${data.total} (${data.percent?.toFixed(1)}%) failed=${data.failed} complete=${!!data.complete}`,
          );
        }
        setDownloadProgress(data);
        if (data.regionId != null && !data.isBase) setCurrentDownloadRegionId(data.regionId);
        // The base map's id, which currentDownloadRegionId deliberately skips -
        // it means "the region being downloaded". Without it, Stop on a base
        // download told the backend nothing and only cleared the panel, leaving
        // the download running unseen.
        if (data.regionId != null && data.isBase) baseDownloadIdRef.current = data.regionId;
        if (data.complete) {
          if (data.isBase) {
            // Base map finished — let ensureBaseMap's promise proceed.
            setDownloadingRegion(null);
            setDownloadProgress(null);
            refreshOfflineRegions();
            resolveBase(true);
          } else if (isEmbeddedRef.current) {
            // Embedded: this sweep was asked for with prepare-offline, and it
            // is the embedding page that reports it - none of the offline-maps
            // UI belongs inside someone else's page, and opening the panel over
            // their map (or toasting into it) is not ours to do. The recording
            // is left to prepareOfflineForEmbed, which is the only side that
            // knows which style configs the sweep actually used.
            downloadingRegionRef.current = null;
            setIsDownloading(false);
            setDownloadProgress(null);
            setCurrentDownloadRegionId(null);
            setDownloadingRegion(null);
          } else {
            const r = downloadingRegionRef.current;
            recordActualDownload(data.done, data.sizeBytes, r?.styleConfigs);
            downloadingRegionRef.current = null;
            setIsDownloading(false);
            setDownloadProgress(null);
            setCurrentDownloadRegionId(null);
            setDownloadingRegion(null);
            showToast("Offline map ready.", 3000);
            refreshOfflineRegions().then(() => setShowOfflineMapsPanel(true));
            resolveRegion(true);
          }
        }
      } else if (data.type === "DOWNLOAD_CANCELLED") {
        console.info(`[offline] download cancelled id=${data.regionId}`);
        downloadingRegionRef.current = null;
        setIsDownloading(false);
        setDownloadProgress(null);
        setCurrentDownloadRegionId(null);
        setDownloadingRegion(null);
        resolveBase(false);
        // A cancelled download stops an Update all run rather than rolling on
        // into the next region: Stop meant stop.
        resolveRegion(false);
        refreshOfflineRegions();
      } else if (data.type === "DOWNLOAD_ERROR") {
        console.warn(
          `[offline ${data.isBase ? "base" : "region"}] error: ${data.message || "(no message)"} regionId=${data.regionId}`,
        );
        downloadingRegionRef.current = null;
        setIsDownloading(false);
        setDownloadProgress(null);
        setCurrentDownloadRegionId(null);
        setDownloadingRegion(null);
        resolveBase(false);
        resolveRegion(false);
        // The backend has just marked the record "failed"; without this the
        // row would simply vanish and only come back the next time something
        // else refreshed the list.
        refreshOfflineRegions();
        showToast("Download failed.", 3000);
      } else if (data.type === "REGION_DELETED") {
        console.info(`[offline] region deleted id=${data.regionId}`);
        refreshOfflineRegions();
      } else if (data.type === "BASE_DELETED") {
        console.info(`[offline] base deleted (cascade)`);
      } else if (data.type === "REGION_RENAMED") {
        console.info(`[offline] region renamed id=${data.regionId} name=${data.name}`);
        refreshOfflineRegions();
      } else if (data.type === "RENAME_ERROR") {
        console.warn(`[offline] rename failed id=${data.regionId}: ${data.message}`);
        showToast("Rename failed.", 3000);
      }
    };

    const swHandler = (event) => handleOfflineEvent(event.data);
    const hasSW = "serviceWorker" in navigator;
    if (hasSW) navigator.serviceWorker.addEventListener("message", swHandler);

    let nativeListener = null;
    if (isNativeAndroid()) {
      TileDownload.addListener("tileProgress", (ev) => handleOfflineEvent(ev)).then(
        (h) => { nativeListener = h; },
      );
    }
    return () => {
      if (hasSW) navigator.serviceWorker.removeEventListener("message", swHandler);
      if (nativeListener) nativeListener.remove();
    };
  }, [refreshOfflineRegions, showToast]);

  // ---- Offline routing (Android-only) ----
  const refreshRoutingRegions = useCallback(async () => {
    if (!isNativeAndroid()) return;
    try {
      const res = await OfflineRouting.hasRoutingData();
      setRoutingRegions(Array.isArray(res?.regions) ? res.regions : []);
    } catch (err) {
      console.warn("hasRoutingData failed", err);
    }
  }, []);

  useEffect(() => {
    refreshRoutingRegions();
  }, [refreshRoutingRegions]);

  useEffect(() => {
    if (!isNativeAndroid()) return;
    let listener = null;
    (async () => {
      listener = await OfflineRouting.addListener("routingProgress", (ev) => {
        setRoutingProgress(ev);
        if (ev?.phase === "done") {
          setTimeout(() => {
            refreshRoutingRegions();
            setRoutingProgress(null);
          }, 600);
        } else if (ev?.phase === "error") {
          showToast(`Routing import failed: ${ev.message || "unknown error"}`, 15000);
          setTimeout(() => setRoutingProgress(null), 1500);
        } else if (ev?.phase === "cancelled") {
          showToast("Routing download cancelled.", 3000);
          setRoutingProgress(null);
          refreshRoutingRegions();
        }
      });
    })();
    return () => { if (listener && listener.remove) listener.remove(); };
  }, [refreshRoutingRegions, showToast]);

  const handleSuggestRoutingRegions = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    const mb = map.getBounds();
    const bounds = {
      west: mb.getWest(),
      south: mb.getSouth(),
      east: mb.getEast(),
      north: mb.getNorth(),
    };
    setRoutingSuggestLoading(true);
    try {
      const suggestions = await suggestGeofabrikRegions(bounds);
      const withSizes = await Promise.all(suggestions.map(async (s) => ({
        ...s,
        sizeBytes: await headPbfSize(s.pbfUrl),
      })));
      setRoutingSuggestions((prev) => {
        // Keep an in-progress download/import in the list even if it's not in
        // the new suggestions for the current view.
        const activeId = routingProgressRef.current?.regionId;
        if (!activeId) return withSizes;
        if (withSizes.some((s) => s.id === activeId)) return withSizes;
        const carry = prev.find((s) => s.id === activeId);
        return carry ? [...withSizes, carry] : withSizes;
      });
      if (withSizes.length === 0) {
        showToast("No Geofabrik region covers the current view.", 3000);
      }
    } catch (err) {
      console.warn("suggestGeofabrikRegions failed", err);
      showToast(`Suggest failed: ${err.message || err}`, 3000);
    } finally {
      setRoutingSuggestLoading(false);
    }
  }, [showToast]);

  const handleDownloadRoutingRegion = useCallback(async (region) => {
    if (!isNativeAndroid()) {
      showToast("Offline routing is Android-only for now.", 3000);
      return;
    }
    try {
      setRoutingActiveRegion(region);
      setRoutingProgress({ regionId: region.id, phase: "downloading", pct: 0 });
      await OfflineRouting.downloadRoutingData({
        regionId: region.id,
        pbfUrl: region.pbfUrl,
      });
    } catch (err) {
      console.warn("downloadRoutingData failed", err);
      showToast(`Routing download failed: ${err.message || err}`, 3000);
      setRoutingProgress(null);
    }
  }, [showToast]);

  const handleDeleteRoutingRegion = useCallback(async (regionId) => {
    if (!isNativeAndroid()) return;
    try {
      await OfflineRouting.deleteRoutingData({ regionId });
      refreshRoutingRegions();
    } catch (err) {
      console.warn("deleteRoutingData failed", err);
    }
  }, [refreshRoutingRegions]);

  const handleCancelRoutingDownload = useCallback(async () => {
    if (!isNativeAndroid()) return;
    try {
      await OfflineRouting.cancelRoutingImport();
    } catch (err) {
      console.warn("cancelRoutingImport failed", err);
    }
  }, []);

  const handleUpdateRoutingRegion = useCallback(async (regionId) => {
    if (!isNativeAndroid()) return;
    try {
      const pbfUrl = await pbfUrlForRegion(regionId);
      if (!pbfUrl) {
        showToast("Could not look up region URL for update.", 3000);
        return;
      }
      setRoutingProgress({ regionId, phase: "downloading", pct: 0 });
      await OfflineRouting.downloadRoutingData({ regionId, pbfUrl });
    } catch (err) {
      console.warn("updateRoutingRegion failed", err);
      showToast(`Routing update failed: ${err.message || err}`, 3000);
      setRoutingProgress(null);
    }
  }, [showToast]);

  const boundsToPolygon = (b) => ({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [b.west, b.south],
              [b.east, b.south],
              [b.east, b.north],
              [b.west, b.north],
              [b.west, b.south],
            ],
          ],
        },
      },
    ],
  });

  const readMapBounds = () => {
    const map = mapRef.current;
    if (!map) return null;
    const canvas = map.getCanvas();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    const probe = document.createElement("div");
    probe.style.cssText =
      "position:fixed;top:0;left:0;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);pointer-events:none;visibility:hidden";
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe);
    const safeTop = parseFloat(cs.paddingTop) || 0;
    const safeBottom = parseFloat(cs.paddingBottom) || 0;
    probe.remove();
    const insetTop = 102 + safeTop;
    const insetBottom = 102 + safeBottom;
    const insetX = 56;
    const x1 = Math.min(insetX, w / 2 - 1);
    const y1 = Math.min(insetTop, h / 2 - 1);
    const x2 = Math.max(w - insetX, w / 2 + 1);
    const y2 = Math.max(h - insetBottom, h / 2 + 1);
    const nw = map.unproject([x1, y1]);
    const se = map.unproject([x2, y2]);
    return {
      north: nw.lat,
      south: se.lat,
      east: se.lng,
      west: nw.lng,
    };
  };

  const getOfflineRectBounds = () => {
    if (offlineRectDetachedRef.current && offlineRectBoundsRef.current) {
      return offlineRectBoundsRef.current;
    }
    return readMapBounds();
  };

  const computeOfflineEstimate = useCallback(() => {
    const b = getOfflineRectBounds();
    if (!b) return;
    const cfgs = buildOfflineStyleConfigs();
    const { tileCount, estimatedBytes } = estimateOfflineDownload(b, cfgs);
    setOfflineTileEstimate({ tileCount, estimatedBytes });
  }, []);

  // Flatten the map (north + 0 pitch) and disable rotate/tilt gestures while
  // the panel is open or the user is drawing an offline region, so the region
  // box math stays aligned. On close, leave the camera where it is — no
  // restore. Background downloads do not lock the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const offlineFlowActive = showOfflineMapsPanel || isOfflineDownloadMode;
    offlineFlowActiveRef.current = offlineFlowActive;
    if (!offlineFlowActive) return;

    map.easeTo({ bearing: 0, pitch: 0, duration: 200 });
    try { map.dragRotate?.disable(); } catch {}
    try { map.touchZoomRotate?.disableRotation(); } catch {}
    try { map.touchPitch?.disable?.(); } catch {}
    try { map.keyboard?.disableRotation?.(); } catch {}

    return () => {
      offlineFlowActiveRef.current = false;
      try { map.dragRotate?.enable(); } catch {}
      try { map.touchZoomRotate?.enableRotation(); } catch {}
      try { map.touchPitch?.enable?.(); } catch {}
      try { map.keyboard?.enableRotation?.(); } catch {}
    };
  }, [showOfflineMapsPanel, isOfflineDownloadMode]);

  useEffect(() => {
    offlineDownloadModeRef.current = isOfflineDownloadMode;
    const map = mapRef.current;
    if (!isOfflineDownloadMode || !map) return;

    const HANDLE_KEYS = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
    const handleLngLat = (b, key) => {
      const midLng = (b.west + b.east) / 2;
      const midLat = (b.north + b.south) / 2;
      switch (key) {
        case "nw": return [b.west, b.north];
        case "n":  return [midLng, b.north];
        case "ne": return [b.east, b.north];
        case "e":  return [b.east, midLat];
        case "se": return [b.east, b.south];
        case "s":  return [midLng, b.south];
        case "sw": return [b.west, b.south];
        case "w":  return [b.west, midLat];
        default:   return [midLng, midLat];
      }
    };

    const addOverlay = () => {
      const b = getOfflineRectBounds();
      if (!b) return;
      const data = boundsToPolygon(b);
      // The Mapbox Standard dark style uses lightPreset "night", which darkens
      // developer-added fill/line layers. Set emissive-strength: 1 so the
      // overlay is self-lit and renders the literal orange in every style.
      const rectColor = "#ff6f00";
      if (!map.getSource("offline-region-preview")) {
        map.addSource("offline-region-preview", { type: "geojson", data });
        map.addLayer({
          id: "offline-region-preview-fill",
          type: "fill",
          source: "offline-region-preview",
          paint: {
            "fill-color": rectColor,
            "fill-emissive-strength": 1,
            "fill-opacity": 0.12,
          },
        });
        map.addLayer({
          id: "offline-region-preview-line",
          type: "line",
          source: "offline-region-preview",
          paint: {
            "line-color": rectColor,
            "line-emissive-strength": 1,
            "line-width": 2,
            "line-dasharray": [2, 2],
          },
        });
      } else {
        map.getSource("offline-region-preview").setData(data);
        map.setPaintProperty("offline-region-preview-fill", "fill-color", rectColor);
        map.setPaintProperty("offline-region-preview-line", "line-color", rectColor);
      }
    };

    const removeOverlay = () => {
      if (map.getLayer("offline-region-preview-line")) map.removeLayer("offline-region-preview-line");
      if (map.getLayer("offline-region-preview-fill")) map.removeLayer("offline-region-preview-fill");
      if (map.getSource("offline-region-preview")) map.removeSource("offline-region-preview");
    };

    const syncHandlePositions = (bounds) => {
      offlineRectHandlesRef.current.forEach((m, i) => {
        const [lng, lat] = handleLngLat(bounds, HANDLE_KEYS[i]);
        m.setLngLat([lng, lat]);
      });
    };

    const removeHandles = () => {
      offlineRectHandlesRef.current.forEach((m) => m.remove());
      offlineRectHandlesRef.current = [];
    };

    const addHandles = (bounds) => {
      if (!bounds) return;
      HANDLE_KEYS.forEach((key) => {
        const el = document.createElement("div");
        el.className = `offline-rect-handle offline-rect-handle-${key}`;
        if (offlineRectDetachedRef.current) {
          el.classList.add("offline-rect-handle--anchored");
        }
        const [lng, lat] = handleLngLat(bounds, key);
        const marker = new mapboxgl.Marker({ element: el, draggable: true })
          .setLngLat([lng, lat])
          .addTo(map);
        marker.on("dragstart", () => {
          const firstDetach = !offlineRectDetachedRef.current;
          offlineRectDetachedRef.current = true;
          if (!offlineRectBoundsRef.current) {
            offlineRectBoundsRef.current = { ...readMapBounds() };
          }
          if (firstDetach) {
            offlineRectHandlesRef.current.forEach((m) => {
              m.getElement().classList.add("offline-rect-handle--anchored");
            });
          }
        });
        marker.on("drag", () => {
          const b = offlineRectBoundsRef.current;
          if (!b) return;
          const { lng: mLng, lat: mLat } = marker.getLngLat();
          if (key.includes("n")) b.north = mLat;
          if (key.includes("s")) b.south = mLat;
          if (key.includes("e")) b.east = mLng;
          if (key.includes("w")) b.west = mLng;
          if (b.north <= b.south) b.north = b.south + 1e-6;
          if (b.east <= b.west) b.east = b.west + 1e-6;
          const src = map.getSource("offline-region-preview");
          if (src) src.setData(boundsToPolygon(b));
          syncHandlePositions(b);
          computeOfflineEstimate();
        });
        offlineRectHandlesRef.current.push(marker);
      });
    };

    // Seed bounds on first entry so style-switch restore has something to draw
    if (!offlineRectBoundsRef.current) {
      offlineRectBoundsRef.current = { ...readMapBounds() };
    }

    rectMethodsRef.current = { addHandles, removeHandles, syncHandlePositions, addOverlay };

    const onMove = () => {
      setCurrentMapZoom(map.getZoom());
      if (offlineRectDetachedRef.current) {
        computeOfflineEstimate();
        return;
      }
      const b = readMapBounds();
      if (!b) return;
      offlineRectBoundsRef.current = { ...b };
      const src = map.getSource("offline-region-preview");
      if (src) src.setData(boundsToPolygon(b));
      syncHandlePositions(b);
      computeOfflineEstimate();
    };

    addOverlay();
    addHandles(getOfflineRectBounds());
    setCurrentMapZoom(map.getZoom());
    computeOfflineEstimate();
    map.on("move", onMove);
    map.on("zoom", onMove);
    return () => {
      map.off("move", onMove);
      map.off("zoom", onMove);
      removeOverlay();
      removeHandles();
      rectMethodsRef.current = null;
      offlineRectBoundsRef.current = null;
      offlineRectDetachedRef.current = false;
    };
  }, [isOfflineDownloadMode, computeOfflineEstimate]);

  const handleOpenOfflineMaps = () => {
    refreshOfflineRegions();
    setSelectedFeature(null);
    // The offline panel renders on showOfflineMapsPanel && !selectedFeature,
    // and the features list on showFeaturesList alone - so without this the two
    // stack. Clearing it here covers the list's own
    // offline button.
    setOpenFeaturesList(false);
    setSheetLevel(preferredSheetLevel.current);
    setShowOfflineMapsPanel(true);
    showToast("Map view prepared for offline maps.", 3000);
  };

  // Every panel makes way for the rectangle; the map then takes no clicks or
  // right-clicks until the region is downloaded or cancelled.
  const handleStartOfflineDownload = () => {
    closeAllPanels();
    setMapClickMenu(null);
    setIsOfflineDownloadMode(true);
  };

  const handleCancelOfflineDownload = () => {
    setIsOfflineDownloadMode(false);
    setShowOfflineMapsPanel(true);
  };

  // Chains onto the tail of the queue and hands back the job's own result, so
  // every caller still awaits its own download exactly as it did.
  const enqueueDownload = ({ name, run }) => {
    const id = `q${++queueSeqRef.current}`;
    setQueuedDownloads((q) => [...q, { id, name }]);
    const task = downloadQueueRef.current.then(async () => {
      setQueuedDownloads((q) => q.filter((j) => j.id !== id));
      // Stopped while it was still waiting: nothing has reached a backend, so
      // there is nothing to undo - it simply never runs.
      if (droppedQueueRef.current.has(id)) {
        droppedQueueRef.current.delete(id);
        return false;
      }
      return run();
    });
    // The tail must not inherit a rejection, or every later job would be
    // skipped by it.
    downloadQueueRef.current = task.then(() => {}, () => {});
    return task;
  };

  const dropQueuedDownload = (id) => {
    droppedQueueRef.current.add(id);
    setQueuedDownloads((q) => q.filter((j) => j.id !== id));
  };

  const startRegionDownload = async (region, tileUrls, opts = {}) => {
    if (isNativeAndroid()) {
      try {
        await TileDownload.downloadRegion({ region, tileUrls, isUpdate: !!opts.isUpdate });
        return true;
      } catch (e) {
        console.warn("[offline region] native start failed", e);
        setIsDownloading(false);
        setDownloadProgress(null);
        showToast("Download failed to start.", 2500);
        return false;
      }
    }
    const sw = await getActiveServiceWorker();
    if (!sw) {
      setIsDownloading(false);
      setDownloadProgress(null);
      showToast("Service worker not ready.", 2500);
      return false;
    }
    sw.postMessage({
      type: "DOWNLOAD_REGION",
      region,
      tileUrls,
      isUpdate: !!opts.isUpdate,
    });
    return true;
  };

  const ensureBaseMap = useCallback(async ({ force = false } = {}) => {
    const present = offlineBaseMapRef.current ?? offlineBaseMap;
    if (!force && present && present.version === BASE_MAP_VERSION) {
      console.info(`[offline base] already present v${present.version}, skipping`);
      return true;
    }
    if (force) {
      console.info(`[offline base] forced update requested, re-downloading v${BASE_MAP_VERSION}`);
    } else if (offlineBaseMap) {
      console.info(
        `[offline base] stale (stored v${offlineBaseMap.version ?? "?"}, need v${BASE_MAP_VERSION}), re-downloading`,
      );
    } else {
      console.info(`[offline base] not present, downloading v${BASE_MAP_VERSION}`);
    }
    // Backend readiness (web only — native uses the TileDownload plugin).
    if (!isNativeAndroid()) {
      const swReady = await getActiveServiceWorker();
      if (!swReady) {
        console.warn("[offline base] no active service worker");
        return false;
      }
    }
    let urls;
    try {
      const t0 = performance.now();
      const res = await calculateTileUrls(
        WORLD_BOUNDS,
        buildBaseMapStyleConfigs(),
        mapboxgl.accessToken,
      );
      urls = res.urls;
      console.info(
        `[offline base] enumerated ${urls.length} urls in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
      );
    } catch (err) {
      console.warn("[offline base] calculateTileUrls failed", err);
      return false;
    }
    const baseRegion = {
      name: "Base map",
      type: "base",
      version: BASE_MAP_VERSION,
      north: WORLD_BOUNDS.north,
      south: WORLD_BOUNDS.south,
      east: WORLD_BOUNDS.east,
      west: WORLD_BOUNDS.west,
      minZoom: 0,
      maxZoom: BASE_MAP_MAX_ZOOM,
      styleConfigs: buildBaseMapStyleConfigs(),
      styleIds: ["rontomap_streets_light", "rontomap_streets_dark", "rontomap_satellite"],
      tileCount: urls.length,
      sizeBytes: 0,
    };
    setDownloadingRegion(baseRegion);
    setShowOfflineMapsPanel(true);
    // Resolution is driven by the unified offline-event handler (which calls
    // baseDownloadResolveRef on base complete/error), so this works for both
    // the SW and the native backend.
    const ok = await new Promise((resolve) => {
      baseDownloadResolveRef.current = resolve;
      if (isNativeAndroid()) {
        TileDownload.downloadBaseMap({ region: baseRegion, tileUrls: urls }).catch((e) => {
          console.warn("[offline base] native start failed", e);
          baseDownloadResolveRef.current = null;
          resolve(false);
        });
      } else {
        getActiveServiceWorker().then((sw) => {
          if (!sw) {
            baseDownloadResolveRef.current = null;
            resolve(false);
            return;
          }
          sw.postMessage({ type: "DOWNLOAD_BASE_MAP", region: baseRegion, tileUrls: urls });
        });
      }
    });
    // Known the instant it lands, rather than when the list refresh gets back:
    // an Update all asks for the next region immediately, and that region's own
    // check would otherwise still see no base map and download it all again.
    if (ok) offlineBaseMapRef.current = { ...baseRegion, updatedAt: Date.now() };
    return ok;
  }, [offlineBaseMap, refreshOfflineRegions]);

  const handleConfirmOfflineDownload = async () => {
    const b = getOfflineRectBounds();
    if (!b) return;
    setIsOfflineDownloadMode(false);
    setShowOfflineMapsPanel(true);
    // Named before it is queued, so a row can say what is waiting; the same
    // name the region itself will carry.
    const queuedName = `Region ${((b.north + b.south) / 2).toFixed(3)}, ${((b.east + b.west) / 2).toFixed(3)}`;
    return enqueueDownload({
      name: queuedName,
      run: () => runOfflineDownload(b),
    });
  };

  // One new region, from the rectangle just drawn. Runs when the queue says so.
  const runOfflineDownload = async (b) => {
    const selectedKeys = Object.keys(MAP_STYLE_IDS);
    const styleConfigs = buildOfflineStyleConfigs();

    try { await navigator.storage?.persist?.(); } catch {}

    setIsDownloading(true);
    setDownloadProgress({ done: 0, total: 1, percent: 0 });

    const baseOk = await ensureBaseMap();
    if (!baseOk) {
      setIsDownloading(false);
      setDownloadProgress(null);
      showToast("Base map download failed.", 2500);
      return false;
    }

    let urls = [];
    let estimatedSize = 0;
    try {
      console.info(
        `[offline region] enumerating tiles bounds=N${b.north.toFixed(3)} S${b.south.toFixed(3)} E${b.east.toFixed(3)} W${b.west.toFixed(3)}`,
      );
      const t0 = performance.now();
      const res = await calculateTileUrls(b, styleConfigs, mapboxgl.accessToken, 2);
      urls = res.urls;
      estimatedSize = res.estimatedSize;
      console.info(
        `[offline region] enumerated ${urls.length} urls in ${((performance.now() - t0) / 1000).toFixed(1)}s (est size ${(estimatedSize / 1024 / 1024).toFixed(1)} MB)`,
      );
    } catch (err) {
      console.warn("[offline region] calculateTileUrls failed", err);
      setIsDownloading(false);
      setDownloadProgress(null);
      showToast("Failed to prepare download.", 2500);
      return false;
    }

    const centerLat = (b.north + b.south) / 2;
    const centerLng = (b.east + b.west) / 2;
    const region = {
      name: `Region ${centerLat.toFixed(3)}, ${centerLng.toFixed(3)}`,
      north: b.north,
      south: b.south,
      east: b.east,
      west: b.west,
      minZoom: 0,
      maxZoom: OFFLINE_MAX_ZOOM,
      styleConfigs,
      styleIds: selectedKeys,
      tileCount: urls.length,
      sizeBytes: estimatedSize,
    };

    setDownloadingRegion(region);
    downloadingRegionRef.current = region;
    setShowOfflineMapsPanel(true);

    // Waits for the tiles to land, not just for the download to be handed over,
    // so the next job in the queue cannot start on top of this one.
    const ok = await new Promise((resolve) => {
      regionDownloadResolveRef.current = resolve;
      startRegionDownload(region, urls).then((started) => {
        if (!started) {
          regionDownloadResolveRef.current = null;
          resolve(false);
        }
      });
    });
    if (!ok) {
      setDownloadingRegion(null);
      return false;
    }
    return true;
  };

  // A click on a region row or its rectangle selects it, zooming out — only
  // ever out — until it is clear of the panel. Clicking the selected one again
  // lets it go. The base map covers the world, so it selects without moving.
  // A region row follows the features list: the first click selects it and
  // frames its rectangle, a slow second click flies to it. There is nothing to
  // open, so a double click does nothing - and since the second click no longer
  // deselects, letting a region go is a press elsewhere in the panel, as it is
  // for a list row.
  const selectOfflineRegion = (region) => {
    const fast = isFastSecondClick(region.id);
    setSelectedRoutingSubId(null);
    setRoutingExpanded(false);
    if (shownRegionId === region.id) {
      if (!fast) flyToCoords(regionMapCoords(region));
      return;
    }
    setShownRegionId(region.id);
    zoomOutToFitCoords(regionMapCoords(region));
  };
  selectOfflineRegionRef.current = (id) => {
    const region = id === "__downloading__"
      ? (downloadingRegion && { ...downloadingRegion, id })
      : offlineRegions.find((r) => r.id === id);
    if (region) selectOfflineRegion(region);
  };

  useEffect(() => {
    try {
      localStorage.setItem("rontomap_offline_hidden_regions", JSON.stringify([...hiddenRegionIds]));
    } catch {
      /* storage unavailable — hiding just won't survive a reload */
    }
  }, [hiddenRegionIds]);

  const toggleRegionHidden = (id) => {
    setHiddenRegionIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Every region that is not hidden is drawn while the panel is open, and so is
  // the one still downloading, as an orange rectangle that glows grey under the
  // pointer and blue while selected — the colours of the features list's glow.
  // The fill is nearly clear; it is there so a click inside a rectangle can
  // find it, and so the pointer can say a click there selects.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !showOfflineMapsPanel) return;
    const SRC = "offline-regions";
    const LAYERS = ["offline-regions-fill", "offline-regions-glow", "offline-regions-line"];
    const regions = offlineRegions.filter(
      // A stopped download left its rectangle behind as a row, not as a
      // thing on the map: there are no tiles under it. Hidden regions are
      // off the map as they always were. The region being downloaded is
      // drawn once, as the downloading one.
      (r) => !hiddenRegionIds.has(r.id) && r.incomplete !== "stopped" &&
        !(downloadingRegion && (r.id === downloadingRegion.id || r.id === currentDownloadRegionId)),
    );
    if (downloadingRegion) regions.push({ ...downloadingRegion, id: "__downloading__" });
    const data = {
      type: "FeatureCollection",
      features: regions.map((r) => ({
        type: "Feature",
        geometry: boundsToPolygon({ north: r.north, south: r.south, east: r.east, west: r.west }).features[0].geometry,
        properties: {
          id: r.id,
          state: shownRegionId === r.id ? "selected" : hoveredRegionId === r.id ? "hover" : "idle",
          // Smaller first, so where rectangles overlap a click takes the inner.
          area: Math.abs((r.north - r.south) * (r.east - r.west)),
        },
      })),
    };
    // The rectangle itself stays orange; only the glow around it says grey
    // (under the pointer) or blue (selected).
    const glowColor = ["match", ["get", "state"], "selected", "#0091ff", "#828282"];
    const draw = () => {
      if (map.getSource(SRC)) {
        map.getSource(SRC).setData(data);
        return;
      }
      map.addSource(SRC, { type: "geojson", data });
      map.addLayer({
        id: "offline-regions-fill",
        type: "fill",
        source: SRC,
        paint: { "fill-color": "#ff6f00", "fill-opacity": 0.04, "fill-emissive-strength": 1 },
      });
      map.addLayer({
        id: "offline-regions-glow",
        type: "line",
        source: SRC,
        filter: ["!=", ["get", "state"], "idle"],
        paint: {
          "line-color": glowColor,
          "line-width": 10,
          "line-blur": 5,
          "line-opacity": 0.8,
          "line-emissive-strength": 1,
        },
      });
      map.addLayer({
        id: "offline-regions-line",
        type: "line",
        source: SRC,
        paint: { "line-color": "#ff6f00", "line-width": 2, "line-emissive-strength": 1 },
      });
    };
    if (map.isStyleLoaded()) draw();
    else map.once("idle", draw);
    // A style change drops every custom layer; put these back on top of it.
    map.on("style.load", draw);
    return () => {
      map.off("style.load", draw);
      map.off("idle", draw);
    };
  }, [showOfflineMapsPanel, offlineRegions, downloadingRegion, currentDownloadRegionId, hiddenRegionIds, shownRegionId, hoveredRegionId]);

  // Inside a rectangle the pointer turns to the alias cursor: a click there
  // selects that region rather than closing the panel.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !showOfflineMapsPanel) return;
    const canvas = map.getCanvas();
    const onEnter = () => { canvas.style.cursor = "alias"; };
    const onLeave = () => { canvas.style.cursor = ""; };
    map.on("mouseenter", "offline-regions-fill", onEnter);
    map.on("mouseleave", "offline-regions-fill", onLeave);
    return () => {
      map.off("mouseenter", "offline-regions-fill", onEnter);
      map.off("mouseleave", "offline-regions-fill", onLeave);
      if (canvas.style.cursor === "alias") canvas.style.cursor = "";
    };
  }, [showOfflineMapsPanel]);

  // A press elsewhere in the panel lets the selected region go, the way it lets
  // a features list row go. A press on the map is the map click's to handle.
  useEffect(() => {
    if (!shownRegionId) return;
    const onDocDown = (e) => {
      const t = e.target;
      if (t.closest?.(".panel") && !t.closest(".panel-list-item")) setShownRegionId(null);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [shownRegionId]);

  // Opening a feature — a marker or a path clicked on the map — closes the
  // offline panel rather than leaving it waiting behind the details.
  useEffect(() => {
    if (selectedFeature) setShowOfflineMapsPanel(false);
  }, [selectedFeature]);

  // Off the map again once the panel closes.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || showOfflineMapsPanel) return;
    ["offline-regions-line", "offline-regions-glow", "offline-regions-fill"].forEach((id) => {
      if (map.getLayer(id)) map.removeLayer(id);
    });
    if (map.getSource("offline-regions")) map.removeSource("offline-regions");
  }, [showOfflineMapsPanel]);

  // isUpdate false is a RETRY of a region that never finished downloading:
  // there is no complete record to update, so the backends must treat it as a
  // fresh download - which is also what clears its failed/stopped mark.
  const handleUpdateOfflineRegion = (region, { isUpdate = true } = {}) =>
    enqueueDownload({
      name: region?.name || "Offline map",
      run: () => runRegionUpdate(region, isUpdate),
    });

  const runRegionUpdate = async (region, isUpdate) => {
    const b = {
      north: region.north,
      south: region.south,
      east: region.east,
      west: region.west,
    };
    if (!region.styleIds || region.styleIds.length === 0) {
      showToast("Region has no styles to update.", 2500);
      return;
    }
    const styleConfigs = buildOfflineStyleConfigs();
    setIsDownloading(true);
    setCurrentDownloadRegionId(region.id);
    setDownloadProgress({ done: 0, total: 1, percent: 0 });
    const baseOk = await ensureBaseMap();
    if (!baseOk) {
      setIsDownloading(false);
      setDownloadProgress(null);
      setCurrentDownloadRegionId(null);
      showToast("Base map download failed.", 2500);
      return;
    }
    let urls = [];
    let estimatedSize = 0;
    try {
      const res = await calculateTileUrls(b, styleConfigs, mapboxgl.accessToken, 2);
      urls = res.urls;
      estimatedSize = res.estimatedSize;
    } catch (err) {
      console.warn("calculateTileUrls failed", err);
      setIsDownloading(false);
      setDownloadProgress(null);
      showToast("Failed to prepare update.", 2500);
      return;
    }
    const updated = {
      ...region,
      minZoom: 0,
      maxZoom: OFFLINE_MAX_ZOOM,
      styleConfigs,
      tileCount: urls.length,
      sizeBytes: estimatedSize,
      // A retry must not carry the old failed/stopped mark back to the
      // backend; whether this attempt finishes is for the backend to say.
      incomplete: null,
    };
    setDownloadingRegion(updated);
    setShowOfflineMapsPanel(true);
    // Wait for the tiles to actually land, not just for the download to be
    // handed over - that is what lets Update all take the regions in turn.
    const started = await new Promise((resolve) => {
      regionDownloadResolveRef.current = resolve;
      startRegionDownload(updated, urls, { isUpdate }).then((ok) => {
        if (!ok) {
          regionDownloadResolveRef.current = null;
          resolve(false);
        }
      });
    });
    if (isNativeAndroid()) {
      try {
        await OfflineRouting.downloadRoutingData({
          bounds: b,
          regionName: region.name,
        });
      } catch {}
    }
    return started;
  };

  // Every region, one after another. Sequential on purpose: the progress ring,
  // the downloadingRegion rectangle and the backends themselves all speak about
  // one download at a time, and a phone updating six regions at once would be
  // the worst way to find that out. A region with no styles to update toasts
  // and is skipped, as it does on its own; a cancelled download ends the run.
  const handleUpdateAllRegions = async () => {
    if (updatingAllRegions) return;
    const total = offlineRegions.length;
    if (!total && !offlineBaseMap) return;
    setUpdatingAllRegions(true);
    const runStart = Date.now();
    // The base map is what every region sits on, so it goes first - and once it
    // is current, each region's own ensureBaseMap() call skips instead of
    // re-downloading. Through the queue like everything else, since this is a
    // caller rather than a job.
    const baseOk = await enqueueDownload({
      name: "Base map",
      run: () => ensureBaseMap({ force: true }),
    });
    if (!baseOk) {
      setUpdatingAllRegions(false);
      showToast("Base map update failed.", 3000);
      return;
    }
    // One region per turn, taken from the CURRENT list rather than a snapshot,
    // and enqueued one at a time: that is what lets a region added meanwhile
    // download as soon as the region in flight is finished, before the rest of
    // this run. It also means Stop ends the run without discarding work the
    // user queued themselves - the run's remaining regions were never queued.
    const handled = new Set();
    let done = 0;
    let stopped = false;
    for (;;) {
      const next = (offlineRegionsRef.current || []).find((r) => {
        if (handled.has(r.id)) return false;
        // Anything downloaded or updated since this run began is already
        // current - a region the user added mid-run has just arrived complete.
        const stamp = r.updatedAt || r.createdAt || 0;
        return stamp < runStart;
      });
      if (!next) break;
      handled.add(next.id);
      // A region that never finished downloading has nothing to update; it is
      // retried as a fresh download instead.
      const ok = await handleUpdateOfflineRegion(next, { isUpdate: !next.incomplete });
      if (!ok) { stopped = true; break; }
      done += 1;
    }
    setUpdatingAllRegions(false);
    if (stopped) {
      showToast(`Update stopped after ${done} of ${total}.`, 3000);
    } else {
      showToast(
        `Base map and ${done} offline map${done === 1 ? "" : "s"} updated.`,
        3000,
      );
    }
  };

  const handleDeleteOfflineRegion = (region) => {
    setOfflineDeleteAlert(region);
  };

  // Removes one region's tiles and routing data; the caller refreshes the list.
  const deleteOfflineRegionData = async (region, { keepRouting = false } = {}) => {
    if (isNativeAndroid()) {
      try { await TileDownload.deleteRegion({ regionId: region.id }); } catch {}
      if (!keepRouting) {
        try { await OfflineRouting.deleteRoutingData({ regionId: region.id }); } catch {}
      }
    } else {
      const sw = await getActiveServiceWorker();
      if (sw) sw.postMessage({ type: "DELETE_REGION", regionId: region.id });
    }
    setHiddenRegionIds((cur) => {
      if (!cur.has(region.id)) return cur;
      const next = new Set(cur);
      next.delete(region.id);
      return next;
    });
  };

  const confirmDeleteOfflineRegion = async (region) => {
    if (!region) {
      setOfflineDeleteAlert(null);
      return;
    }
    await deleteOfflineRegionData(region);
    if (shownRegionId === region.id) setShownRegionId(null);
    setOfflineDeleteAlert(null);
    setTimeout(() => refreshOfflineRegions(), 300);
  };

  // The base map, and with it every region - their tiles sit on top of it.
  const deleteOfflineBase = async ({ keepRouting = false } = {}) => {
    if (isNativeAndroid()) {
      try { await TileDownload.deleteBase(); } catch {}
      if (!keepRouting) {
        for (const r of offlineRegions) {
          try { await OfflineRouting.deleteRoutingData({ regionId: r.id }); } catch {}
        }
      }
    } else {
      const sw = await getActiveServiceWorker();
      if (sw) sw.postMessage({ type: "DELETE_BASE_MAP" });
    }
    setShownRegionId((cur) => (cur === "__downloading__" ? cur : null));
    setTimeout(() => refreshOfflineRegions(), 500);
  };

  // The panel's Delete all: every offline region and the base map go, the
  // routing data stays - it has its own row and its own delete.
  const runOfflineDeleteAll = async () => {
    if (offlineBaseMap) {
      await deleteOfflineBase({ keepRouting: true });
    } else {
      for (const r of offlineRegions) await deleteOfflineRegionData(r, { keepRouting: true });
      setShownRegionId((cur) => (cur === "__downloading__" ? cur : null));
      setTimeout(() => refreshOfflineRegions(), 300);
    }
  };
  const askOfflineDeleteAll = () => {
    if (!offlineRegions.length && !offlineBaseMap) return;
    const n = offlineRegions.length;
    const parts = [
      n ? `${n} offline region${n === 1 ? "" : "s"}` : null,
      offlineBaseMap ? "the base map" : null,
    ].filter(Boolean).join(" and ");
    setChooser({
      title: "Delete offline regions?",
      message: `This deletes ${parts}.${isNativeAndroid() ? " Routing data is kept." : ""}`,
      cancelText: "Close",
      options: [{ text: "Delete", role: "destructive", run: runOfflineDeleteAll }],
    });
  };

  // Saved through the same channel whether a new name or a cleared one.
  const saveRegionName = async (target, name) => {
    if (isNativeAndroid()) {
      try { await TileDownload.renameRegion({ regionId: target.id, name }); } catch {}
      refreshOfflineRegions();
    } else {
      const sw = await getActiveServiceWorker();
      if (sw) sw.postMessage({ type: "RENAME_REGION", regionId: target.id, name });
    }
  };

  const handleCancelDownload = async () => {
    // A base map download is cancelled by its own id: it never passes through
    // currentDownloadRegionId, which is about regions.
    const regionId = downloadingRegionRef.current?.type === "base" || downloadingRegion?.type === "base"
      ? baseDownloadIdRef.current
      : currentDownloadRegionId;
    if (isNativeAndroid()) {
      try { await TileDownload.cancel({ regionId }); } catch {}
      if (regionId != null) {
        try { await OfflineRouting.deleteRoutingData({ regionId }); } catch {}
      }
    } else {
      const sw = await getActiveServiceWorker();
      if (sw && regionId != null) {
        sw.postMessage({ type: "CANCEL_DOWNLOAD", regionId });
      }
    }
    setIsDownloading(false);
    setDownloadProgress(null);
    setCurrentDownloadRegionId(null);
    setDownloadingRegion(null);
    if (shownRegionId === "__downloading__") setShownRegionId(null);
  };

  // Every dialog but the two Yes/No questions wears the chooser row style, so
  // the class list is built here once rather than spelled out fourteen times.
  const alertClass = (extra) =>
    `${extra ? `${extra} ` : ""}choice-alert${idMapStyle === "rontomap_streets_dark" ? " alert-dark" : ""}`;
  // A question with two answers is not a menu with a way out: Circular path and
  // Attach to path keep Ionic's own plain two-button look.
  const plainAlertClass = idMapStyle === "rontomap_streets_dark" ? "alert-dark" : "";

  // Import mode: the features list is standing in an opened link or file.
  // What it holds is only looked at until imported, so nothing is added to it,
  // its rows keep only Hide/Show, and its rows do not start selecting.
  const inImportMode = !!collectionPath(openCollectionId)[0]?._openedSource;
  // The context menu's create entries are off while picking and while
  // importing.
  const menuNoAdd = selectMode || inImportMode;

  return (
    <PageFixedLayout name="map">
      <IonAlert
        isOpen={showAbout}
        cssClass={alertClass("alert-about")}
        onDidDismiss={() => setShowAbout(false)}
        header="RontoMap"
        message={
          // Embedded, most of the full app's instructions are untrue: there is no
          // context menu to add features with and no detail panels.
          // About is reachable there at all only because the attribution icon
          // opens it. So an embed gets its own, shorter list.
          isEmbeddedRef.current
            ? [
                "Tilt the map: Use two fingers in parallel on a touchscreen, or right/wheel-click and drag with a mouse.",
                KEYBOARD_HELP,
                "Full screen: Double-click to enter/exit.",
                "Units: Change by clicking on the ruler.",
                "Open the full app: Click the RontoMap logo, top left.",
              ].join("\n\n")
            : "Add features: Long-press or right-click on the map to add a marker or path.\n\n" +
              "Tilt the map: Use two fingers in parallel on touchscreen or right/wheel-click and drag with mouse.\n\n" +
              `${KEYBOARD_HELP}\n\n` +
              "Full screen: Double-click to enter/exit.\n\n" +
              "Units: Change by clicking on the ruler."
        }
        buttons={[
          // The other way of having RontoMap: in the app, the web app in the
          // browser; in a browser on Android, the app from Google Play.
          ...(Capacitor.isNativePlatform()
            ? [{
                text: "Open Web App",
                // Not window.open: rontomap.web.app is this app's own App
                // Link, so that would only open the app again. The plugin
                // hands it to the browser by name.
                handler: () => {
                  ExternalBrowser.open({ url: "https://rontomap.web.app" })
                    .catch(() => window.open("https://rontomap.web.app", "_blank"));
                },
              }]
            : /Android/i.test(navigator.userAgent)
              ? [{
                  text: "Get it on Google Play",
                  handler: () => {
                    window.open("https://play.google.com/store/apps/details?id=hr.strukovnasamobor.rontomap", "_blank");
                  },
                }]
              : []),
          {
            text: "Source",
            handler: () => {
              window.open("https://github.com/strukovnasamobor/rontomap", "_blank");
            },
          },
          {
            text: "Support",
            handler: () => {
              window.open("https://www.paypal.com/ncp/payment/ZRBQZMWTCJYFE", "_blank");
            },
          },
          {
            text: "Close",
            role: "cancel",
          },
        ]}
      ></IonAlert>
      <RenameModal
        isOpen={nameAlert}
        isDark={idMapStyle === "rontomap_streets_dark"}
        title={
          namingTargetRef.current?.type === "collection"
            ? (namingTargetRef.current?.isNew ? "New collection" : "Collection name")
            : namingTargetRef.current?.type === "path" ? "Path name"
            : namingTargetRef.current?.type === "trace" ? "Tracing record name"
            : "Marker name"
        }
        maxLength={50}
        initialValue={
          namingTargetRef.current?.type === "path"
          || namingTargetRef.current?.type === "collection"
          || namingTargetRef.current?.type === "trace"
            ? namingTargetRef.current?.target?.name ?? ""
            : namingTargetRef.current?.target?._markerName ?? ""
        }
        onCancel={() => {
          setNameAlert(false);
          persistSavedFeaturesRef.current?.();
          bumpFeaturesVersion();
        }}
        onClear={() => {
          const t = namingTargetRef.current;
          if (t) {
            if (t.type === "collection") {
              commitCollectionName(t, "");
            } else if (t.type === "path" || t.type === "trace") {
              t.target.name = "";
            } else {
              t.target._markerName = "";
              updateMarkerLabel(t.target);
            }
          }
          setNameAlert(false);
          persistSavedFeaturesRef.current?.();
          bumpFeaturesVersion();
        }}
        onSave={(name) => {
          const t = namingTargetRef.current;
          if (t) {
            if (t.type === "collection") {
              commitCollectionName(t, name);
            } else if (t.type === "path" || t.type === "trace") {
              t.target.name = name;
            } else {
              t.target._markerName = name;
              updateMarkerLabel(t.target);
            }
          }
          setNameAlert(false);
          persistSavedFeaturesRef.current?.();
          bumpFeaturesVersion();
        }}
      />
      <RenameModal
        isOpen={descAlert}
        isDark={idMapStyle === "rontomap_streets_dark"}
        title="Description"
        placeholder="Enter description"
        multiline
        maxLength={500}
        initialValue={
          descTargetRef.current?.type === "path"
            ? descTargetRef.current?.path?._description ?? ""
            : descTargetRef.current?.marker?._description ?? ""
        }
        onCancel={() => setDescAlert(false)}
        onClear={() => {
          const t = descTargetRef.current;
          const target = t?.type === "path" ? t.path : t?.marker;
          if (target) target._description = "";
          setDescAlert(false);
          persistSavedFeaturesRef.current?.();
          bumpFeaturesVersion();
        }}
        onSave={(val) => {
          const t = descTargetRef.current;
          const target = t?.type === "path" ? t.path : t?.marker;
          if (target) target._description = val;
          setDescAlert(false);
          persistSavedFeaturesRef.current?.();
          bumpFeaturesVersion();
        }}
      />
      <IonAlert
        isOpen={stopRecordingAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setStopRecordingAlert(false)}
        header="Stop recording"
        message="Are you sure you want to stop recording?"
        buttons={[
          { text: "Stop", handler: confirmStopTrackRecording },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={!!deleteSightsAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setDeleteSightsAlert(null)}
        header="Delete all sights"
        message={(() => {
          // Every sight the path still has, which is what the action takes -
          // the group row's count can be smaller when the filter is hiding
          // some, so this is the number that has to be said out loud.
          const n = livingSights(deleteSightsAlert).length;
          return `Are you sure you want to delete all ${n} sight${n === 1 ? "" : "s"} of this path?`;
        })()}
        buttons={[
          {
            text: "Delete",
            role: "destructive",
            handler: () => {
              const path = deleteSightsAlert;
              setDeleteSightsAlert(null);
              if (path) queueDelete(path, "sights");
            },
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={!!deleteTracesAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setDeleteTracesAlert(null)}
        header="Delete all tracing data"
        message={(() => {
          const n = deleteTracesAlert?._traces?.length ?? 0;
          return `Are you sure you want to delete all ${n} tracing record${n === 1 ? "" : "s"} of this path?`;
        })()}
        buttons={[
          { text: "Delete", role: "destructive", handler: confirmDeleteAllTraces },
          { text: "Close", role: "cancel" },
        ]}
      />
      {/* One question, no keep/delete choice: ticking a folder in selection
          mode ticks everything under it, so the ticks have already answered
          it. The message names the whole damage, sub-folders included. */}
      {/* Nothing to decide - the trace is already over by the time this opens.
          It is here to say why, since the alternative is a path that simply
          stops tracing with no explanation. */}
      <IonAlert
        isOpen={mockedTraceAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setMockedTraceAlert(false)}
        header="Tracing stopped"
        message={"The location coming from this phone is being faked, so the walk cannot be recorded. Turn off the app that is setting a mock location and start the trace again."}
        buttons={[{ text: "Close", role: "cancel" }]}
      />
      <IonAlert
        isOpen={!!deleteTraceAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setDeleteTraceAlert(null)}
        header="Delete tracing record"
        message={(() => {
          const rec = deleteTraceAlert?.rec;
          const name = rec ? rec.name || formatDateYMD(new Date(rec.startedAt)) : "";
          return `Are you sure you want to delete "${name}"?`;
        })()}
        buttons={[
          {
            text: "Delete",
            role: "destructive",
            handler: () => {
              const a = deleteTraceAlert;
              if (a) deleteTraceRecord(a.target, a.rec.id);
            },
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      {/* Continue starts the trace from onDidDismiss: the start shows toasts
          of its own, and they must not land while this is still closing. */}
      <IonAlert
        isOpen={!!traceWebAlert}
        cssClass={alertClass()}
        onDidDismiss={() => {
          setTraceWebAlert(null);
          const run = pendingTraceRef.current;
          pendingTraceRef.current = null;
          run?.();
        }}
        header="Tracing is not recorded here"
        message={"A walk is recorded in the RontoMap app only, where the phone's own location can be checked. You can trace the path here to follow it, but nothing will be saved - no trace record, and no visits to the sights along it. Continue?"}
        buttons={[
          {
            text: "Continue",
            handler: () => { pendingTraceRef.current = traceWebAlert?.run ?? null; },
          },
          { text: "Cancel", role: "cancel" },
        ]}
      />
      {/* Battery Saver set to cut GPS with the screen off: said when a
          recording, trace or navigation starts, with a way to the setting. */}
      <IonAlert
        isOpen={!!gpsSaverAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setGpsSaverAlert(null)}
        header="Battery saver is on"
        message={`Battery saver turns GPS off while the screen is off, so the ${gpsSaverAlert === "recording" ? "recording" : gpsSaverAlert === "tracing" ? "tracing" : "navigation"} will stop following you whenever the phone is locked. Turn battery saver off to keep it going in your pocket.`}
        buttons={[
          {
            text: "Open settings",
            handler: () => { PowerStatus.openBatterySaverSettings().catch(() => {}); },
          },
          { text: "Continue", role: "cancel" },
        ]}
      />
      {/* Something that would replace the trace or navigation under way asks
          first. Stop ends it, then the action runs - from onDidDismiss, so
          its own toasts and panels land after this has closed. */}
      <IonAlert
        isOpen={!!stopSessionAlert}
        cssClass={alertClass()}
        onDidDismiss={() => {
          const run = pendingStopRunRef.current;
          pendingStopRunRef.current = null;
          setStopSessionAlert(null);
          if (run) {
            if (sessionStashRef.current) restoreSession();
            endNavigation();
            setTimeout(run, 0);
          }
        }}
        header={stopSessionAlert?.tracing ? "Stop tracing" : "Stop navigation"}
        message={stopSessionAlert?.tracing
          ? "This would stop the tracing that is under way. Stop tracing and continue?"
          : "This would stop the navigation that is under way. Stop navigation and continue?"}
        buttons={[
          {
            text: stopSessionAlert?.tracing ? "Stop tracing" : "Stop navigation",
            handler: () => { pendingStopRunRef.current = stopSessionAlert?.run ?? null; },
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={!!deleteSelectionAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setDeleteSelectionAlert(null)}
        header="Delete selected"
        message={(() => {
          const { members = [], folders = [] } = deleteSelectionAlert || {};
          const parts = [];
          if (folders.length) parts.push(`${folders.length} ${folders.length === 1 ? "collection" : "collections"}`);
          if (members.length) parts.push(`${members.length} ${members.length === 1 ? "feature" : "features"}`);
          return `This deletes ${parts.join(" and ")}.`;
        })()}
        buttons={[
          {
            text: "Delete",
            role: "destructive",
            handler: () => {
              const victims = deleteSelectionAlert;
              setDeleteSelectionAlert(null);
              if (victims) runDeleteSelection(victims);
            },
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={!!deleteCollectionAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setDeleteCollectionAlert(null)}
        header="Delete collection"
        message={(() => {
          const { collection, count = 0, folders = 0 } = deleteCollectionAlert || {};
          const parts = [];
          if (folders) parts.push(`${folders} ${folders === 1 ? "collection" : "collections"}`);
          if (count) parts.push(`${count} ${count === 1 ? "feature" : "features"}`);
          return `"${collection?.name || "Collection"}" contains ${parts.join(" and ")}.`;
        })()}
        buttons={[
          // "features" would under-describe the choice once sub-folders are
          // moving with them — either answer acts on everything inside.
          {
            text: deleteCollectionAlert?.folders ? "Keep contents" : "Keep features",
            handler: () => confirmDeleteCollection(false),
          },
          {
            text: deleteCollectionAlert?.folders ? "Delete contents" : "Delete features",
            role: "destructive",
            handler: () => confirmDeleteCollection(true),
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={!!discardRecordsAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setDiscardRecordsAlert(null)}
        header={(() => {
          const r = discardRecordsAlert;
          if (!r) return "";
          if (r.kind === "edit") return "Edit traced path";
          return r.target?._sightPath ? "Move recorded sight" : "Move recorded marker";
        })()}
        message={(() => {
          const r = discardRecordsAlert;
          if (!r) return "";
          if (r.kind === "edit") {
            const parts = [];
            if (r.pathCount) {
              parts.push(`${r.pathCount} tracing record${r.pathCount === 1 ? "" : "s"}`);
            }
            if (r.sightCount) {
              parts.push(`${r.sightCount} sight visit${r.sightCount === 1 ? "" : "s"}`);
            }
            const one = r.pathCount + r.sightCount === 1;
            return `This path has ${parts.join(" and ")}. Editing deletes ${one ? "it" : "them"}.`;
          }
          const noun = r.target?._sightPath ? "sight" : "marker";
          const one = r.count === 1;
          return `This ${noun} has ${r.count} visit${one ? "" : "s"} recorded at this spot.`
            + ` Moving it deletes ${one ? "that record" : "them"}.`;
        })()}
        buttons={[
          { text: "Continue and delete records data", role: "destructive", handler: confirmDiscardRecords },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={cancelPathAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setCancelPathAlert(false)}
        header="Cancel path editing"
        message="Are you sure you want to cancel? All changes will be lost."
        buttons={[
          { text: "Discard changes", role: "destructive", handler: confirmCancelPath },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={circuitAlert}
        cssClass={plainAlertClass}
        onDidDismiss={() => { setCircuitAlert(false); pendingCircuitPathRef.current = null; }}
        header="Circular path"
        message="Close this path into a circuit?"
        buttons={[
          { text: "No", role: "cancel" },
          { text: "Yes", handler: confirmCircuit },
        ]}
      />
      <IonAlert
        isOpen={trackBearingAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setTrackBearingAlert(false)}
        header="Start bearing tracking"
        message="The current path will be saved before starting bearing tracking."
        buttons={[
          { text: "OK", handler: confirmTrackBearing },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={attachSightAlert}
        cssClass={plainAlertClass}
        onDidDismiss={() => { setAttachSightAlert(false); pendingAttachSightRef.current = null; }}
        header="Attach to path"
        message="Attach this marker to the path as a sight?"
        buttons={[
          { text: "No", role: "cancel" },
          { text: "Yes", handler: confirmAttachSight },
        ]}
      />
      <IonAlert
        isOpen={cancelNavigationAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setCancelNavigationAlert(false)}
        header={isTracingPathRef.current ? "Cancel tracing" : "Cancel navigation"}
        message={isTracingPathRef.current ? "Are you sure you want to cancel tracing?" : "Are you sure you want to cancel navigation?"}
        buttons={[
          { text: isTracingPathRef.current ? "Cancel tracing" : "Cancel navigation", handler: confirmCancelNavigation },
          { text: "Close", role: "cancel" },
        ]}
      />
      <FilterModal
        isOpen={filterAlert}
        isDark={idMapStyle === "rontomap_streets_dark"}
        value={featListFilter}
        onCancel={() => setFilterAlert(false)}
        onApply={(next) => { setFeatListFilter(next); setFilterAlert(false); }}
      />
      <ChooserModal
        chooser={chooser}
        isDark={idMapStyle === "rontomap_streets_dark"}
        onClose={() => setChooser(null)}
        // The choice runs only once the chooser is gone: most choices open an
        // overlay of their own, and two must never be on screen at once.
        onChoose={(o) => {
          setChooser(null);
          pendingChoiceRef.current = o.run;
          setTimeout(() => {
            const run = pendingChoiceRef.current;
            pendingChoiceRef.current = null;
            run?.();
          }, 0);
        }}
      />
      <RenameModal
        isOpen={importFolderAlert}
        isDark={idMapStyle === "rontomap_streets_dark"}
        title="Folder name"
        placeholder="Enter folder name"
        maxLength={50}
        clearsField
        initialValue={importFolderAlert ? defaultImportFolderName() : ""}
        onCancel={() => setImportFolderAlert(false)}
        onSave={(name) => {
          setImportFolderAlert(false);
          importOpenedSourceToFolder(name || defaultImportFolderName());
        }}
      />
      <RenameModal
        isOpen={importLinkAlert}
        isDark={idMapStyle === "rontomap_streets_dark"}
        title="Import by link"
        placeholder="Paste link"
        initialValue=""
        clearsField
        onCancel={() => setImportLinkAlert(false)}
        onSave={(text) => {
          setImportLinkAlert(false);
          handleImportByLink(text);
        }}
      />
      <IonAlert
        isOpen={!!exportAlert}
        cssClass={alertClass()}
        onDidDismiss={() => {
          setExportAlert(null);
          const held = pendingExportLossRef.current;
          pendingExportLossRef.current = null;
          if (held) setExportLossAlert(held);
        }}
        header="Export format"
        buttons={[
          { text: "RontoJSON", handler: () => confirmExport("rontoJson") },
          { text: "GeoJSON", handler: () => confirmExport("geoJson") },
          // A folder can only be said in these two: GPX 1.1 and FIT have no
          // folder concept at all, and KML's writer emits a flat document
          // though <Folder> exists. RontoJSON keeps the tree; GeoJSON records
          // each feature's folder path as a property.
          ...(exportAlert?.scope?.type === "collection" ? [] : [
            { text: "GPX", handler: () => confirmExport("gpx") },
            { text: "KML", handler: () => confirmExport("kml") },
          ]),
          ...(exportAlert?.scope?.type === "path"
            ? [{ text: "FIT", handler: () => confirmExport("fit") }]
            : []),
          { text: "Close", role: "cancel" },
        ]}
      />
      {/* Continue opens the Share chooser, which is another overlay, so the
          choice is run from onDidDismiss rather than from the button - the same
          discipline the chooser itself uses. */}
      <IonAlert
        isOpen={!!sightLoneAlert}
        cssClass={alertClass()}
        onDidDismiss={() => {
          setSightLoneAlert(null);
          const run = pendingSightLoneRef.current;
          pendingSightLoneRef.current = null;
          run?.();
        }}
        header={(() => {
          const verb = sightLoneAlert?.kind === "save" ? "Save" : "Share";
          return (sightLoneAlert?.count ?? 1) === 1
            ? `${verb} sight as a marker without path`
            : `${verb} sights as markers without path`;
        })()}
        message={(() => {
          const n = sightLoneAlert?.count ?? 1;
          const one = n === 1;
          const subject = one
            ? "A sight is a position along its path"
            : `${n} of the selected sights have no path with them, and a sight is a position along its path`;
          // Said in terms of what each road actually does with it: a file
          // cannot describe a lone sight, and a collection cannot hold one.
          const why = sightLoneAlert?.kind === "save"
            ? `which no collection can hold on its own. ${one ? "It is moved or copied as a marker" : "They are moved or copied as markers"}`
            : `which nothing it is shared or exported in can say about a feature on its own. ${one ? "It goes out as a marker" : "They go out as markers"}`;
          return `${subject}, ${why} where ${one ? "it stands" : "they stand"}, without ${one ? "its path" : "their paths"}. Continue?`;
        })()}
        buttons={[
          {
            text: "Continue",
            handler: () => { pendingSightLoneRef.current = sightLoneAlert?.run ?? null; },
          },
          { text: "Cancel", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={!!exportLossAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setExportLossAlert(null)}
        header="Sights will be left out"
        message={(() => {
          const n = exportLossAlert?.lost ?? 0;
          return `FIT has no way to carry a sight, so ${n === 1 ? "the sight" : `all ${n} sights`} of this path will not be in the file. The path itself is exported as it is. Export anyway?`;
        })()}
        buttons={[
          {
            text: "Export",
            handler: () => {
              const job = exportLossAlert;
              setExportLossAlert(null);
              if (job) runExport(job);
            },
          },
          { text: "Cancel", role: "cancel" },
        ]}
      />
      {mapClickMenu && (
        <>
          <div
            className="marker-menu-overlay"
            // Anything done outside the menu closes it: a click, the start of
            // a drag, a press held down, a wheel turn. (Resize, rotation and
            // Escape are handled in an effect.) The overlay still takes the
            // gesture itself, so a click that only meant "close" never lands
            // on the map underneath and opens something else.
            onPointerDown={(e) => {
              if (e.button === 2) return;
              const start = { x: e.clientX, y: e.clientY };
              const close = () => {
                longPressHandledRef.current = false;
                // The release that ends this gesture can land on the map once
                // the overlay is gone; it belongs to closing, not to the map.
                menuClosedAtRef.current = Date.now();
                setMapClickMenu(null);
              };
              const timer = setTimeout(close, 400);
              const onMove = (ev) => {
                if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 6) done(true);
              };
              const done = (shouldClose) => {
                clearTimeout(timer);
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                if (shouldClose) close();
              };
              // A plain click is closed by onClick below, which also keeps
              // that click off the map.
              const onUp = () => done(false);
              window.addEventListener("pointermove", onMove);
              window.addEventListener("pointerup", onUp);
              window.addEventListener("pointercancel", onUp);
            }}
            onClick={() => {
              longPressHandledRef.current = false;
              setMapClickMenu(null);
            }}
            onWheel={() => {
              longPressHandledRef.current = false;
              setMapClickMenu(null);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              if (!mapRef.current) {
                setMapClickMenu(null);
                return;
              }
              const rect = mapRef.current.getContainer().getBoundingClientRect();
              const point = new mapboxgl.Point(e.clientX - rect.left, e.clientY - rect.top);
              const lngLat = mapRef.current.unproject(point);
              setMapClickMenu({ lngLat, x: e.clientX, y: e.clientY });
            }}
          />
          <div
            key={`${mapClickMenu.x}-${mapClickMenu.y}`}
            ref={menuRefCallback}
            className={`marker-menu${idMapStyle === "rontomap_streets_dark" ? " marker-menu-dark" : ""}`}
            style={{ left: mapClickMenu.x, top: mapClickMenu.y }}
            onContextMenu={(e) => e.preventDefault()}
          >
            <button onClick={handleCenterHere}>Center here</button>
            <button onClick={handleFlyHere}>Fly here</button>
            <button onClick={handleNavigateHere}>Navigate here</button>
            {/* Nothing is created while features are being picked: the mode is
                about filing what already exists, and a new marker would arrive
                in the middle of it. The camera entries stay - looking around
                for what to pick is exactly what one does here. */}
            {/* Nor while an opened link or file is being looked at: what it
                holds is not the user's yet, so nothing is added to it. */}
            {!menuNoAdd && <button onClick={handleAddMarkerHere}>Add marker here</button>}
            {!menuNoAdd && mapClickMenu.path && <button onClick={handleAddSight}>Add sight here</button>}
            {!menuNoAdd && <button onClick={handleCreatePath}>Create path here</button>}
            {/* No "here": every other entry acts on the clicked point, but a
                recording starts from the user's live position and ignores it.
                Hidden while one is running: stopping it is the recording bar's
                job, and has no business in a menu about a place. */}
            {!isRecordingTrack && !menuNoAdd && <button onClick={handleRecordPath}>Record path</button>}
          </div>
        </>
      )}
      {isPathMode && (
        <div className={`path-actions${idMapStyle === "rontomap_streets_dark" ? " path-actions-dark" : ""}`}>
          {!isNavigationTracking && (
            // The buttons and the mode toggle form one joined block; the info
            // pill below stays a separate row.
            <div className="path-actions-block">
              <div className="actions-group">
                {!isTracingPath && (
                  <>
                    <button className="undo-btn" disabled={!canUndo} onClick={undoPath}>
                      Undo
                    </button>
                    <button className="redo-btn" disabled={!canRedo} onClick={redoPath}>
                      Redo
                    </button>
                  </>
                )}
                <button
                  // Set as small as "Resume" beside it while paused, so the
                  // pair match.
                  className={`cancel-btn${isNavigationMode && isNavigationPaused ? " btn-small-label" : ""}`}
                  onClick={isNavigationMode ? handleCancelNavigation : handleCancelPathRequest}
                >
                  Cancel
                </button>
                {isNavigationMode ? (
                  <button
                    // "Resume" is set smaller, so it stays on one line in the
                    // button's width.
                    className={`start-btn${isNavigationPaused ? " btn-small-label" : ""}`}
                    // A trace starts (or resumes) only where it is anchored, so
                    // away from that point the button dims; a click still says
                    // why (handleStartNavigation -> isUserNearTraceAnchor).
                    style={pathVertexCount < 2 || (isTracingPath && !traceFullyPassed() && !nearTraceAnchor(activePathRef.current)) ? { opacity: 0.3, cursor: "default" } : {}}
                    onClick={() => {
                      if (pathVertexCount < 2) {
                        showToast("Route needs at least 2 points.", 2000);
                        return;
                      }
                      handleStartNavigation({ resume: isNavigationPaused });
                    }}
                  >
                    {isNavigationPaused ? "Resume" : "Start"}
                  </button>
                ) : (
                  <button
                    className="save-btn"
                    style={pathVertexCount < 2 ? { opacity: 0.3, cursor: "default" } : {}}
                    onClick={() => {
                      if (pathVertexCount < 2) {
                        showToast("Path needs to have at least 2 points.", 2000);
                        return;
                      }
                      handleFinishPath();
                    }}
                  >
                    Done
                  </button>
                )}
              </div>
              {!isTracingPath && (
                <div className={`snap-toggle${isNavigationMode ? " route-snap-toggle" : ""}`}>
                  {[null, "foot", "bike", "car"].map((mode) => (
                    <button
                      key={mode ?? "none"}
                      className={snapMode === mode ? "active" : ""}
                      onClick={() => {
                        setSnapMode(mode);
                        setForceMode(false);
                        const path = activePathRef.current;
                        if (!path) return;
                        pushPathSnapshot(path);
                        path.roadSnap = mode;
                        if (mode) {
                          pathHelpersRef.current.fetchRoadSnap(path);
                        } else {
                          path.snappedSegments = null;
                          pathHelpersRef.current.updatePathLine(path);
                          pathHelpersRef.current.updateSights(path);
                          if (!path.isFinished) pathHelpersRef.current.rebuildMidpoints(path);
                          if (path.isRoute && mapRef.current) {
                            const b = new mapboxgl.LngLatBounds();
                            path.vertices.forEach((v) => b.extend(v.lngLat));
                            mapRef.current.fitBounds(b, {
                              padding: 80,
                              bearing: mapRef.current.getBearing(),
                              pitch: mapRef.current.getPitch(),
                              duration: 1000,
                            });
                          }
                        }
                      }}
                    >
                      {mode === null ? "Free" : mode === "foot" ? "Foot" : mode === "bike" ? "Bike" : "Car"}
                    </button>
                  ))}
                  <div className="force-divider" />
                  <button
                    className={forceMode ? "force-active" : ""}
                    onClick={() => setForceMode((f) => !f)}
                  >
                    Force
                  </button>
                </div>
              )}
            </div>
          )}
          {routePassed != null && isNavigationMode ? (() => {
            // After Start: what is done - walked, time on the clock, pace
            // (speed on a bike or in a car) - and what is left - distance,
            // estimated time and arrival. routeTick keeps the clock moving.
            void routeTick;
            const elapsedS = routeElapsedS();
            const mode = activePathRef.current?.roadSnap || null;
            const imperial = units === "imperial";
            // Time left to travel. Standing still must not count it down: a
            // snapped route keeps the router's estimate for the distance left
            // (set at each fix); a free one is the distance left at the
            // average speed so far, recomputed every second, so it grows a
            // little while you stand. The arrival moves later either way.
            const leftS = activePathRef.current?.routeDuration != null
              ? routeDuration
              : routeDistance != null && elapsedS >= FREE_ETA_MIN_S && routePassed >= FREE_ETA_MIN_M
                ? routeDistance / (routePassed / elapsedS)
                : null;
            return (
              <div className="route-info route-info-live">
                <div className="route-info-row">
                  <span>{formatDistance(routePassed)}</span>
                  <span className="route-info-separator">&middot;</span>
                  <span>{formatHMS(elapsedS)}</span>
                  <span className="route-info-separator">&middot;</span>
                  <span>{(() => {
                    if (!(routePassed >= 20 && elapsedS > 0)) return "–";
                    // The unit set smaller than the figure: "12:34 min/km".
                    const p = paceOrSpeed(mode, elapsedS / routePassed, imperial);
                    const i = p.indexOf(" ");
                    return i < 0 ? p : <>{p.slice(0, i)} <span className="route-info-unit">{p.slice(i + 1)}</span></>;
                  })()}</span>
                </div>
                {/* No location shows only here: what is left can no longer be
                    told, while what is done - walked, the clock, the pace - stands.
                    Named for its cause where the device told it. */}
                {noLocationLabel(trackStatus, gpsLost) ? (
                  <div className="route-info-row route-info-row-lost">
                    <span>{noLocationLabel(trackStatus, gpsLost)}</span>
                  </div>
                ) : (
                  <div className="route-info-row">
                    <span>{routeDistance != null ? formatDistance(routeDistance) : "–"}</span>
                    <span className="route-info-separator">&middot;</span>
                    <span>{leftS != null ? formatHMS(leftS) : "–"}</span>
                    <span className="route-info-separator">&middot;</span>
                    <span>{leftS != null ? formatETA(leftS) : "–"}</span>
                  </div>
                )}
              </div>
            );
          })() : routeDistance != null && (
            <div className="route-info">
              <span>{gpsLost ? "GPS lost" : formatDistance(routeDistance)}</span>
              {!gpsLost && routeDuration != null && (
                <>
                  <span className="route-info-separator">&middot;</span>
                  <span>{formatDuration(routeDuration)}</span>
                  {isNavigationMode && (
                    <>
                      <span className="route-info-separator">&middot;</span>
                      <span>{formatETA(routeDuration)}</span>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
      {showFeaturesList && (() => {
        const items = featuresListItems;
        const [sortField, sortDir] = featListSort.split("-");
        const darkClass = idMapStyle === "rontomap_streets_dark" ? " panel-dark" : "";
        // Resolve the open collection once. If the id no longer resolves the
        // view degrades to root rather than showing an unexplained empty list.
        const openCollection =
          collectionsRef.current.find((c) => c._id === openCollectionId) || null;
        // Moving to another level, by the crumb or by a row. The glow cleanup
        // is openFeatureListItem's: leaving a level can otherwise strand a
        // highlight on a feature the new view does not list.
        const openCollectionAt = (id) => {
          setSelectedFeatureListRef(null);
          setOpenCollectionId(id);
        };
        // Every row in this view shares the same ancestors, so the inherited
        // half of "looks hidden" is resolved once. A child folder inherits it
        // exactly as a feature does — the open folder's own _hidden is the last
        // link in that chain.
        const ancestorsHidden = collectionPath(openCollectionId).some((c) => !!c._hidden);
        // "2 folders · 5 features"; a zero side is dropped, and a folder with
        // nothing at all still reads "Empty" — the one state where deleting it
        // skips its dialog, so it is worth naming.
        const collectionInfo = (row) => {
          const parts = [];
          if (row.folderCount > 0) {
            parts.push(`${row.folderCount} folder${row.folderCount === 1 ? "" : "s"}`);
          }
          if (row.count > 0) parts.push(`${row.count} feature${row.count === 1 ? "" : "s"}`);
          return parts.length ? parts.join(" · ") : "Empty";
        };
        // Keep the list mounted while details are shown so scroll position
        // is preserved — just hide it visually.
        const hiddenClass = selectedFeature ? " panel-hidden" : "";
        return (
          <div
            {...(selectedFeature ? {} : featurePanelSwipe)}
            ref={(el) => { if (!selectedFeature) { featurePanelRef.current = el; featurePanelSwipe.ref(el); } }}
            className={`panel panel-list${darkClass}${sheetLevel > 0 ? ` sheet-level-${sheetLevel}` : ""}${hiddenClass}${skipPanelAnim ? " panel-no-anim" : ""}`}
          >
            <div
              className="panel-handle"
              onTouchStart={handleSheetDragStart}
              onTouchMove={handleSheetDragMove}
              onTouchEnd={handleSheetDragEnd}
              onMouseDown={handleSheetMouseDown}
            >
              <div className="panel-handle-bar" />
            </div>
            <div className="panel-actions">
              {selectMode ? (
                // Picking: Save · Sort · Sort · Share · Select all · Delete
                // selected · Close. Close always leaves the mode, dropping the
                // ticks without asking - the folders are walked by the crumb.
                <>
                  {/* Save: where the ticked things GO is asked here, not when
                      the mode started, so the list can be walked to the
                      destination first. The chooser names it. */}
                  <ActionIconButton
                    label={topLevelPicks.length === 0 ? "Nothing selected" : "Save"}
                    onClick={() => { if (topLevelPicks.length) openSaveSelectionChooser(); }}
                    className={`action-icon-btn${topLevelPicks.length ? "" : " panel-filter-off"}`}
                  >
                    <IonIcon icon={saveOutline} />
                  </ActionIconButton>
                  <ActionIconButton label={`Sort by distance${sortField === "dist" ? (sortDir === "asc" ? " (nearest)" : " (farthest)") : ""}`} onClick={() => toggleFeatListSort("dist")}>
                    <IonIcon icon={radioOutline} />
                    {sortField === "dist" && <IonIcon icon={sortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
                  </ActionIconButton>
                  <ActionIconButton label={`Sort by name${sortField === "name" ? (sortDir === "asc" ? " (A-Z)" : " (Z-A)") : ""}`} onClick={() => toggleFeatListSort("name")}>
                    <IonIcon icon={textOutline} />
                    {sortField === "name" && <IonIcon icon={sortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
                  </ActionIconButton>
                  <ActionIconButton
                    label={topLevelPicks.length === 0 ? "Nothing selected" : "Share selected features"}
                    onClick={() => { if (topLevelPicks.length) openShareSelectionChooser(); }}
                    className={`action-icon-btn${topLevelPicks.length ? "" : " panel-filter-off"}`}
                  >
                    <IonIcon icon={shareSocialOutline} />
                  </ActionIconButton>
                  {/* One button for both, reading the rows ON SCREEN: an empty
                      box while something there is still unticked, a ticked one
                      once they all are - and then it clears the lot. */}
                  <ActionIconButton
                    label={allListedTicked ? "Deselect all" : "Select all"}
                    onClick={() => { if (allListedTicked) setAddSelection(new Set()); else selectAllListed(); }}
                  >
                    <IonIcon icon={allListedTicked ? checkboxOutline : squareOutline} />
                  </ActionIconButton>
                  {/* Greyed with nothing ticked, like Save and Share. */}
                  <ActionIconButton
                    label={topLevelPicks.length === 0 ? "Nothing selected" : "Delete selected"}
                    onClick={() => { if (topLevelPicks.length) handleDeleteSelection(); }}
                    className={`action-icon-btn${topLevelPicks.length ? "" : " panel-filter-off"}`}
                  >
                    <IonIcon icon={trashOutline} />
                  </ActionIconButton>
                  <ActionIconButton label="Close" onClick={leaveSelectFeatures}>
                    <IonIcon icon={closeOutline} />
                  </ActionIconButton>
                </>
              ) : (
              <>
              {/* Import mode (an opened link or file) puts Import where Add is:
                  nothing is added to what is only being looked at, and keeping
                  it is the first thing on offer. */}
              {inImportMode ? (
                <ActionIconButton label="Import" onClick={handleImportOpenedSourceChooser}>
                  <IonIcon icon={downloadOutline} />
                </ActionIconButton>
              ) : (
                <ActionIconButton
                  label="Add"
                  onClick={() => setChooser({
                    title: "Add",
                    options: [
                      { text: "New marker", run: handleAddMarkerAtCenter },
                      { text: "New path", run: () => handleCreatePath({ overrideLngLat: getUnobstructedCenterLL() }) },
                      { text: "Record path", run: handleRecordPath },
                      { text: "Import features from file", run: handleImportFeatures },
                      { text: "Import features by link", run: () => setImportLinkAlert(true) },
                      { text: "New collection", run: handleCreateCollection },
                    ],
                  })}
                >
                  <IonIcon icon={addOutline} />
                </ActionIconButton>
              )}
              <ActionIconButton label={`Sort by distance${sortField === "dist" ? (sortDir === "asc" ? " (nearest)" : " (farthest)") : ""}`} onClick={() => toggleFeatListSort("dist")}>
                <IonIcon icon={radioOutline} />
                {sortField === "dist" && <IonIcon icon={sortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
              </ActionIconButton>
              <ActionIconButton label={`Sort by name${sortField === "name" ? (sortDir === "asc" ? " (A-Z)" : " (Z-A)") : ""}`} onClick={() => toggleFeatListSort("name")}>
                <IonIcon icon={textOutline} />
                {sortField === "name" && <IonIcon icon={sortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
              </ActionIconButton>
              {/* Share carries what is LISTED - the filter narrows it. */}
              <ActionIconButton
                label={items.length === 0 ? "Nothing listed" : "Share listed features"}
                onClick={() => { if (items.length) openShareListedChooser(); }}
                className={`action-icon-btn${items.length ? "" : " panel-filter-off"}`}
              >
                <IonIcon icon={shareSocialOutline} />
              </ActionIconButton>
              <ActionIconButton label="Offline map" onClick={handleOpenOfflineMaps}>
                <IonIcon icon={globeOutline} />
              </ActionIconButton>
              <ActionIconButton
                label={featuresFiltered ? "Filter (on)" : "Filter"}
                onClick={() => setFilterAlert(true)}
              >
                <IonIcon icon={filterOutline} className={featuresFiltered ? "filter-icon-active" : undefined} />
              </ActionIconButton>
              {/* The way out. Importing: Close, which asks before throwing the
                  opened link or file away. Otherwise Close closes the list, at
                  any level - going up a folder is the breadcrumb's job. (The
                  details panel ends with Back instead: it returns to here.) */}
              {inImportMode ? (
                <ActionIconButton label="Close" onClick={handleCloseImport}>
                  <IonIcon icon={closeOutline} />
                </ActionIconButton>
              ) : (
                <ActionIconButton label="Close" onClick={closeFeaturePanel}>
                  <IonIcon icon={closeOutline} />
                </ActionIconButton>
              )}
              </>
              )}
            </div>
            <div className="panel-list-items" ref={listScrollRef}>
              <CollectionCrumb
                // The last step is where you already are. Said here rather
                // than leaning on "last renders as text", so it stays true the
                // day a step is appended after it.
                segments={collapseCrumb(
                  folderCrumbSegments(openCollectionId, openCollectionAt, { lastIsHere: true }),
                )}
              />
              {items.map((item, i) => {
                const renderRow = (row) => {
                  const isCollection = row.type === "collection";
                  const isSight = row.type === "sight";
                  const iconIcon = isCollection
                    ? folderOpenOutline
                    : row.type === "path" ? pathIconFor(row.snap)
                    : isSight ? pinOutline : locationOutline;
                  const selected = row.ref === selectedFeatureListRef;
                  // While picking, blue means TICKED - the one state the mode is
                  // Said of the row itself, with no help from its path: a
                  // sight under a ticked path reads empty once its own tick has
                  // been taken off, which is the only place the path's middle
                  // state can be seen.
                  const ticked = !!selectMode && addSelection.has(row.ref);
                  // Everything listed is tickable while picking, sights included.
                  // canTickForAdd says the same thing for the map and for
                  // Select all.
                  const tickable = !!selectMode;
                  // Blue is TICKED, and only while picking. A row revealed by
                  // its ellipsis is merely being looked at: grey, the colour
                  // the pointer gives. Ticked wins.
                  const rowBlue = ticked;
                  const rowGrey = selected && !ticked;
                  // Side actions show on a revealed row: hovered with a mouse,
                  // or opened by the ellipsis on touch.
                  const showActions = selected || row.ref === hoveredListRef;
                  // A sight is out of sight with its path, as the path is with
                  // its folders.
                  const rowHidden = !!row.ref._hidden || ancestorsHidden
                    || (isSight && !!row.ref._sightPath?._hidden);
                  return (
                    <div
                      className={`panel-list-item${rowBlue ? " panel-list-item-selected" : ""}${rowGrey ? " panel-list-item-active" : ""}${rowHidden ? " panel-list-item-hidden" : ""}`}
                      // Indented under its path, as in the path's own panel.
                      style={isSight ? { paddingLeft: 28 } : undefined}
                      {...hoverRevealProps(row.ref, () => rowMapCoords(row), setHoveredListRef)}
                      // Long press / right-click is a way into selection mode,
                      // alongside the row's own Select action. Not while
                      // importing: what is only being looked at is not picked.
                      {...(inImportMode
                        ? { onPointerDown: noteRowPointer, onContextMenu: (e) => e.preventDefault() }
                        : rowLongPressProps(row.ref))}
                      onClick={() => {
                        if (selectMode) { handlePickRowClick(row); return; }
                        handleRowClick(row);
                      }}
                    >
                      {/* The icon carries no click of its own: it is part of the
                          row, and the row's select-then-open is the only way in. */}
                      <IonIcon
                        icon={iconIcon}
                        className={`panel-list-icon panel-list-icon-${row.type}`}
                      />
                      <div className="panel-list-text">
                        <span className="panel-list-name">{row.name}</span>
                        <span className="panel-list-info">
                          {isCollection
                            ? collectionInfo(row)
                            : row.type === "path"
                            ? [
                                row.snap === "foot" ? "Foot" : row.snap === "bike" ? "Bike" : row.snap === "car" ? "Car" : "Free",
                                row.length > 0 ? formatDistance(row.length) : null,
                                row.duration != null ? formatDuration(row.duration) : null,
                                row.ref?._elevation ? `↑ ${formatElevation(row.ref._elevation.ascent)}` : null,
                              ].filter(Boolean).join(" \u00b7 ")
                            : `${row.lngLat.lat.toFixed(6)}, ${row.lngLat.lng.toFixed(6)}`}
                        </span>
                      </div>
                      {/* The icon marks only what was hidden itself; a row hidden
                          through its folder is just dimmed. */}
                      {/* In selection mode the pointer reveals no actions, so
                          the mark stays put under it too. */}
                      {!!row.ref._hidden && !(showActions && !selectMode) &&
                        hiddenMark(() => handleFeatureToggleVisibility(row))}
                      {selectMode && (
                        <>
                          {/* The tick is ALWAYS there while picking: it is what
                              the mode is for, and a choice that has to be
                              hunted for by hovering is a choice the user cannot
                              see the state of. The box SHOWS that state -
                              ticked or empty - while the label says what
                              pressing it does. */}
                          {tickable && (
                            <ActionIconButton
                              label={(() => {
                                // A path's three states need three labels: the
                                // box can only say whether the path itself is
                                // ticked, so the words carry the rest.
                                const st = pathTickState(row.ref, addSelection);
                                if (st === "with-sights") return "Deselect sights";
                                if (st === "path-only") return "Deselect path";
                                return ticked ? `Deselect ${row.type}` : `Select ${row.type}`;
                              })()}
                              onClick={(e) => { e.stopPropagation(); toggleAddSelection(row.ref); }}
                            >
                              <IonIcon icon={ticked ? checkboxOutline : squareOutline} />
                            </ActionIconButton>
                          )}
                        </>
                      )}
                      {/* Touch: the ellipsis is always there while the row's
                          actions are not - a tap on it reveals them, with the
                          grey glow and the map fitted to the feature. A tap on
                          the row itself opens it. */}
                      {touchUI && !selectMode && !showActions && (
                        <ActionIconButton
                          className="action-icon-btn row-dots-btn" label="Show actions"
                          onClick={(e) => { e.stopPropagation(); selectFeatureListRow(row); }}
                        >
                          <IonIcon icon={ellipsisVerticalOutline} />
                        </ActionIconButton>
                      )}
                      {/* Importing: only Hide / Show. What an opened link or
                          file holds is not the user's yet, so it is not
                          renamed, copied, deleted or picked. */}
                      {showActions && !selectMode && inImportMode && (
                        <ActionIconButton
                          label={row.ref._hidden ? `Show ${row.type}` : `Hide ${row.type}`}
                          onClick={(e) => { e.stopPropagation(); handleFeatureToggleVisibility(row); }}
                        >
                          <IonIcon icon={row.ref._hidden ? eyeOffOutline : eyeOutline} />
                        </ActionIconButton>
                      )}
                      {showActions && !selectMode && !inImportMode && (
                        <>
                          {row.type === "path" && (
                            <ActionIconButton
                              label="Edit path"
                              onClick={(e) => { e.stopPropagation(); handleEditPath(row.ref); }}
                            >
                              <IonIcon icon={createOutline} />
                            </ActionIconButton>
                          )}
                          {isSight && (
                            <ActionIconButton
                              label="Detach sight"
                              onClick={(e) => { e.stopPropagation(); handleFeatureDetachSight(row.ref); }}
                            >
                              <IonIcon icon={gitMergeOutline} />
                            </ActionIconButton>
                          )}
                          <ActionIconButton
                            label={`Set name to ${row.type}`}
                            onClick={(e) => { e.stopPropagation(); openRenameFromListItem(row); }}
                          >
                            <IonIcon icon={pencilOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label={`Duplicate ${row.type}`}
                            onClick={(e) => { e.stopPropagation(); handleDuplicateFeature({ ...row, keepPanel: true }); }}
                          >
                            <IonIcon icon={duplicateOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label={`Delete ${row.type}`}
                            onClick={(e) => { e.stopPropagation(); deleteFromListItem(row); }}
                          >
                            <IonIcon icon={trashOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label={row.ref._hidden ? `Show ${row.type}` : `Hide ${row.type}`}
                            onClick={(e) => { e.stopPropagation(); handleFeatureToggleVisibility(row); }}
                          >
                            <IonIcon icon={row.ref._hidden ? eyeOffOutline : eyeOutline} />
                          </ActionIconButton>
                          {/* Rightmost: into selection mode with this row
                              ticked - the same as a long press or right-click,
                              said out loud. */}
                          <ActionIconButton
                            label={`Select ${row.type}`}
                            onClick={(e) => { e.stopPropagation(); startSelectFeatures(row.ref); }}
                          >
                            <IonIcon icon={checkboxOutline} />
                          </ActionIconButton>
                        </>
                      )}
                    </div>
                  );
                };
                // Key on the view too: drilling in or out swaps the whole list,
                // and a plain index would let React reuse a collection row's
                // DOM as a feature row (stale tooltip, stale glow class).
                return (
                  <Fragment key={`${openCollectionId ?? "root"}-${item.type}-${i}`}>
                    {renderRow(item)}
                  </Fragment>
                );
              })}
              {items.length === 0 && (() => {
                // Inside a collection neither of the root messages is true —
                // except that a folder can now hold things the filters are
                // keeping off the list, so "empty" has to mean actually empty.
                if (openCollection) {
                  const inside = subtreeFeatures(openCollection._id);
                  const hasAny = inside.markers.length > 0
                    || inside.paths.length > 0
                    || childCollections(openCollection._id).length > 0;
                  if (hasAny) {
                    return (
                      <div className="panel-list-empty">
                        Features are hidden by filters.
                      </div>
                    );
                  }
                  return (
                    <div className="panel-list-empty">
                      {openCollection.name
                        ? `"${openCollection.name}" is empty.`
                        : "This collection is empty."}
                    </div>
                  );
                }
                const hasAnyFeatures =
                  markersRef.current.some((m) => !m._sightPath && !m._pendingDelete) ||
                  pathsRef.current.some((p) => !p._pendingDelete && p.isFinished);
                if (hasAnyFeatures) {
                  return (
                    <div className="panel-list-empty">
                      Features are hidden by filters.
                    </div>
                  );
                }
                return (
                  <div className="panel-list-empty">
                    No features yet.<br />
                    {("ontouchstart" in window || navigator.maxTouchPoints > 0)
                      ? "Long tap to add."
                      : "Right-click to add."}
                  </div>
                );
              })()}
            </div>
          </div>
        );
      })()}
      {showOfflineMapsPanel && !selectedFeature && (() => {
        const darkClass = idMapStyle === "rontomap_streets_dark" ? " panel-dark" : "";
        const [offSortField, offSortDir] = offlineSort.split("-");
        const toggleOfflineSort = (field) =>
          setOfflineSort((p) => (p === `${field}-asc` ? `${field}-desc` : `${field}-asc`));
        const mapCenter = mapRef.current?.getCenter?.();
        const regionCenterLatLng = (r) => [(r.north + r.south) / 2, (r.east + r.west) / 2];
        const distToCenter = (r) => {
          if (!mapCenter) return 0;
          const [lat, lng] = regionCenterLatLng(r);
          return haversinePoint(mapCenter.lat, mapCenter.lng, lat, lng);
        };
        const dir = offSortDir === "asc" ? 1 : -1;
        // A base map download belongs in the base map's OWN row, progress and
        // all: it used to get the generic downloading row as well, so the panel
        // showed "Base map" twice - once stored, once downloading. A region
        // never had that trouble, its stored row being dropped by id while the
        // downloading row stands in for it.
        const baseDownloading = downloadingRegion?.type === "base";
        // While the first ever base map is downloading there is nothing stored
        // yet, so the row has to be allowed into the sort on the strength of
        // the download alone - otherwise it would appear from nowhere when the
        // download finished.
        const baseSortItem =
          offlineBaseMap || baseDownloading
            ? {
                __isBase: true,
                name: "Base map",
                updatedAt: offlineBaseMap?.updatedAt,
                createdAt: offlineBaseMap?.createdAt,
              }
            : null;
        // A hidden region stays LISTED and dimmed, exactly as a hidden feature
        // does in the features list - the row is where the eye to unhide it
        // lives, so taking the row away was taking the way back with it. It is
        // off the map only. (This panel has no filter.)
        // The downloading row stands in for the region being downloaded. A new
        // region has no id until the backend files it, and from then on the
        // list holds its record too - so it goes by the download's id as well,
        // or the region showed twice after the panel was closed and reopened.
        const regionItems = offlineRegions.filter(
          (r) => !(downloadingRegion && (r.id === downloadingRegion.id || r.id === currentDownloadRegionId)),
        );
        let sortedRegions;
        // By name, Base map and Routing data are not regions to be sorted in
        // among the rest: they head the list, in name order for the direction,
        // and the regions follow. Rendered by pinnedOfflineRows below.
        const pinByName = offSortField === "name";
        if (offSortField === "dist") {
          // Distance is undefined for the global base map — pin it below regions, regardless of asc/desc.
          const sorted = [...regionItems].sort((a, b) => dir * (distToCenter(a) - distToCenter(b)));
          sortedRegions = baseSortItem ? [...sorted, baseSortItem] : sorted;
        } else if (pinByName) {
          sortedRegions = [...regionItems].sort((a, b) => dir * (a.name || "").localeCompare(b.name || ""));
        } else {
          const items = baseSortItem ? [...regionItems, baseSortItem] : regionItems;
          sortedRegions = items.sort((a, b) => {
            if (offSortField === "name") return dir * (a.name || "").localeCompare(b.name || "");
            return dir * ((a.updatedAt || a.createdAt || 0) - (b.updatedAt || b.createdAt || 0));
          });
        }
        const formatRegionDate = (r) => {
          const t = r?.updatedAt || r?.createdAt;
          return t ? new Date(t).toLocaleDateString() : null;
        };
        const distToBbox = (bbox) => {
          if (!bbox || !mapCenter) return 0;
          const lat = (bbox.north + bbox.south) / 2;
          const lng = (bbox.east + bbox.west) / 2;
          return haversinePoint(mapCenter.lat, mapCenter.lng, lat, lng);
        };
        const sortedRoutingRegions = [...routingRegions].sort((a, b) => {
          if (offSortField === "name") return dir * ((a.name || a.id || "").localeCompare(b.name || b.id || ""));
          if (offSortField === "dist") return dir * (distToBbox(a.bbox) - distToBbox(b.bbox));
          return dir * ((a.updatedAt || 0) - (b.updatedAt || 0));
        });
        // Suggestions have no updatedAt; for date-sort we fall back to name-sort to keep stable UX.
        // Routing data being downloaded or built shows without asking: its
        // row stays on show with the Routing data row folded, and with the
        // suggestions gone (they are not kept), so there is no need to
        // search or unfold to see it, or to stop it.
        const routingActiveId = routingProgress?.regionId ?? null;
        const routingActiveIsNew =
          routingActiveId != null && !routingRegions.some((r) => r.id === routingActiveId);
        const routingActiveSuggestion = routingActiveIsNew
          ? routingSuggestions.find((s) => s.id === routingActiveId) ||
            (routingActiveRegion?.id === routingActiveId ? routingActiveRegion : { id: routingActiveId, name: routingActiveId })
          : null;
        const routingSuggestionItems =
          routingActiveSuggestion && !routingSuggestions.some((s) => s.id === routingActiveId)
            ? [...routingSuggestions, routingActiveSuggestion]
            : routingSuggestions;
        const sortedRoutingSuggestions = [...routingSuggestionItems].sort((a, b) => {
          if (offSortField === "dist") return dir * (distToBbox(a.bbox) - distToBbox(b.bbox));
          return dir * ((a.name || a.id || "").localeCompare(b.name || b.id || ""));
        });
        const shownRoutingSuggestions = routingExpanded
          ? sortedRoutingSuggestions
          : sortedRoutingSuggestions.filter((s) => s.id === routingActiveId);
        const shownRoutingRegions = routingExpanded
          ? sortedRoutingRegions
          : sortedRoutingRegions.filter((r) => r.id === routingActiveId);
        // Region and base rows follow the features list: the mouse over a row
        // lights its rectangle grey, a click or tap selects it.
        // Hover reveals at once and zooms to the region once the pointer rests;
        // the base map, covering the world, has nothing to zoom to.
        const regionRowProps = (r) => ({
          ...hoverRevealProps(
            r.id,
            () => (r.id === "__base__" || !r.north ? [] : regionMapCoords(r)),
            setHoveredRegionId,
          ),
          onPointerDown: noteRowPointer,
          onContextMenu: (e) => e.preventDefault(),
          onClick: () => selectOfflineRegion(r),
        });
        // Selected OR under the pointer: shownRegionId still means "this is the
        // rectangle on the map", and hovering only brings the row's own actions
        // out, as it does in the other two panels.
        const regionActionsShown = (id) => shownRegionId === id || hoveredRegionId === id;
        const baseMapBlock = (offlineBaseMap || baseDownloading) && (
          <div
            key="base"
            className={`panel-list-item panel-list-item-base${baseDownloading ? " panel-list-item-downloading" : ""}${shownRegionId === "__base__" ? " panel-list-item-selected" : ""}`}
            {...regionRowProps({ id: "__base__" })}
          >
            <IonIcon icon={earthOutline} className="panel-list-icon" />
            <div className="panel-list-text">
              <span className="panel-list-name">Base map</span>
              <span className="panel-list-info">
                {baseDownloading ? (
                  `Downloading\u2026 ${Math.round(downloadProgress?.percent ?? 0)}%`
                ) : (
                  <>
                    {`${(offlineBaseMap.tileCount ?? 0).toLocaleString()} tiles \u00b7 ${formatBytes(offlineBaseMap.sizeBytes)}`}
                    {formatRegionDate(offlineBaseMap) && <> {"\u00b7 "}{formatRegionDate(offlineBaseMap)}</>}
                  </>
                )}
              </span>
            </div>
            {/* While it downloads the row carries the ring and its Stop, as the
                region rows do - there is nothing to update or delete until the
                download has had its say. */}
            {baseDownloading ? (
              <div className="progress-circle">
                <svg viewBox="0 0 36 36">
                  <circle cx="18" cy="18" r="14" className="progress-circle-track" />
                  <circle
                    cx="18"
                    cy="18"
                    r="14"
                    className="progress-circle-fill"
                    strokeDasharray="87.96"
                    strokeDashoffset={87.96 * (1 - (downloadProgress?.percent ?? 0) / 100)}
                  />
                </svg>
                <ActionIconButton
                  className="progress-circle-cancel"
                  ariaLabel="Cancel download"
                  label="Stop downloading"
                  onClick={(e) => { e.stopPropagation(); handleCancelDownload(); }}
                >
                  <IonIcon icon={closeOutline} />
                </ActionIconButton>
              </div>
            ) : !regionActionsShown("__base__") ? null : (
              (
                <>
                  <ActionIconButton
                    label="Update base map"
                    onClick={(e) => {
                      e.stopPropagation();
                      enqueueDownload({ name: "Base map", run: () => ensureBaseMap({ force: true }) });
                    }}
                  >
                    <IonIcon icon={refreshOutline} />
                  </ActionIconButton>
                  <ActionIconButton
                    label="Delete base map"
                    onClick={(e) => { e.stopPropagation(); setOfflineBaseDeleteAlert(true); }}
                  >
                    <IonIcon icon={trashOutline} />
                  </ActionIconButton>
                </>
              )
            )}
          </div>
        );
        // The Routing data row and its expanded rows (Android only). A const so
        // the name sort can pin it at the top beside Base map; other sorts keep
        // it last.
        const routingBlock = isNativeAndroid() && (
          <>
            <div
              className={`panel-list-item${routingExpanded ? " panel-list-item-active" : ""}`}
              onClick={() => {
                setShownRegionId(null);
                setRoutingSuggestions([]);
                setRoutingExpanded((cur) => !cur);
              }}
            >
              <IonIcon icon={navigateOutline} className="panel-list-icon" />
              <div className="panel-list-text">
                <span className="panel-list-name">Routing data</span>
                <span className="panel-list-info">
                  {routingRegions.length === 0 ? "None installed" : `${routingRegions.length} installed`}
                  {routingActiveId != null && ` · ${
                    routingProgress.pct >= 0
                      ? `${routingProgress.phase} ${routingProgress.pct}%`
                      : (routingProgress.message || routingProgress.phase)
                  }`}
                </span>
              </div>
              <ActionIconButton
                label={routingSuggestLoading ? "Loading…" : "Suggest for current view"}
                onClick={(e) => { e.stopPropagation(); setRoutingExpanded(true); handleSuggestRoutingRegions(); }}
              >
                {routingSuggestLoading ? (
                  <svg viewBox="0 0 36 36" className="action-spinner">
                    <circle cx="18" cy="18" r="14" className="progress-circle-track" />
                    <circle cx="18" cy="18" r="14" className="progress-circle-fill" strokeDasharray="87.96" strokeDashoffset="65.97" />
                  </svg>
                ) : (
                  <IonIcon icon={searchOutline} />
                )}
              </ActionIconButton>
            </div>
            {shownRoutingSuggestions
              .filter((s) => !routingRegions.some((r) => r.id === s.id))
              .map((s) => {
                const active = routingProgress?.regionId === s.id;
                const pct = active ? routingProgress.pct : null;
                const indeterminate = active && pct != null && pct < 0;
                const ringOffset = active && pct >= 0 ? 87.96 * (1 - pct / 100) : 87.96;
                const subKey = `suggest-${s.id}`;
                const expanded = selectedRoutingSubId === subKey;
                return (
                  <div
                    key={subKey}
                    className={`panel-list-item${expanded ? " panel-list-item-active" : ""}`}
                    style={{ paddingLeft: 34 }}
                    onClick={() => {
                      setShownRegionId(null);
                      setSelectedRoutingSubId((cur) => (cur === subKey ? null : subKey));
                    }}
                  >
                    <div className="panel-list-text">
                      <span className="panel-list-name">{s.name}</span>
                      <span className="panel-list-info">
                        {formatBytesGeofabrik(s.sizeBytes)} PBF
                        {active && ` \u00b7 ${pct >= 0 ? `${routingProgress.phase} ${pct}%` : (routingProgress.message || routingProgress.phase)}`}
                      </span>
                    </div>
                    {active ? (
                      <div className="progress-circle">
                        <svg viewBox="0 0 36 36" className={indeterminate ? "progress-circle-indeterminate" : undefined}>
                          <circle cx="18" cy="18" r="14" className="progress-circle-track" />
                          <circle
                            cx="18"
                            cy="18"
                            r="14"
                            className="progress-circle-fill"
                            strokeDasharray="87.96"
                            strokeDashoffset={indeterminate ? 65.97 : ringOffset}
                          />
                        </svg>
                        <ActionIconButton
                          className="progress-circle-cancel"
                          ariaLabel="Cancel routing download"
                          label="Stop downloading"
                          onClick={(e) => { e.stopPropagation(); handleCancelRoutingDownload(); }}
                        >
                          <IonIcon icon={closeOutline} />
                        </ActionIconButton>
                      </div>
                    ) : (
                      <ActionIconButton
                        label="Download routing data"
                        onClick={(e) => { e.stopPropagation(); handleDownloadRoutingRegion(s); }}
                      >
                        <IonIcon icon={downloadOutline} />
                      </ActionIconButton>
                    )}
                  </div>
                );
              })}
            {shownRoutingRegions.map((r) => {
              const active = routingProgress?.regionId === r.id;
              const pct = active ? routingProgress.pct : null;
              const indeterminate = active && pct != null && pct < 0;
              const ringOffset = active && pct >= 0 ? 87.96 * (1 - pct / 100) : 87.96;
              const dateLabel = r.updatedAt
                ? new Date(r.updatedAt).toLocaleDateString()
                : null;
              const subKey = `installed-${r.id}`;
              const expanded = selectedRoutingSubId === subKey;
              return (
                <div
                  key={subKey}
                  className={`panel-list-item${expanded ? " panel-list-item-active" : ""}`}
                  style={{ paddingLeft: 34 }}
                  {...offlineRowRevealProps(subKey)}
                  onClick={offlineRowClick(subKey, () => {
                    setShownRegionId(null);
                    setSelectedRoutingSubId((cur) => (cur === subKey ? null : subKey));
                  })}
                >
                  <div className="panel-list-text">
                    <span className="panel-list-name">{r.name || r.id}</span>
                    <span className="panel-list-info">
                      {formatBytesGeofabrik(r.sizeBytes)}{" \u00b7 car, bike, foot"}
                      {dateLabel && <> {"\u00b7 "}{dateLabel}</>}
                      {active && ` \u00b7 ${pct >= 0 ? `${routingProgress.phase} ${pct}%` : (routingProgress.message || routingProgress.phase)}`}
                    </span>
                  </div>
                  {active ? (
                    <div className="progress-circle">
                      <svg viewBox="0 0 36 36" className={indeterminate ? "progress-circle-indeterminate" : undefined}>
                        <circle cx="18" cy="18" r="14" className="progress-circle-track" />
                        <circle
                          cx="18"
                          cy="18"
                          r="14"
                          className="progress-circle-fill"
                          strokeDasharray="87.96"
                          strokeDashoffset={indeterminate ? 65.97 : ringOffset}
                        />
                      </svg>
                      <ActionIconButton
                        className="progress-circle-cancel"
                        ariaLabel="Cancel routing download"
                        label="Stop downloading"
                        onClick={(e) => { e.stopPropagation(); handleCancelRoutingDownload(); }}
                      >
                        <IonIcon icon={closeOutline} />
                      </ActionIconButton>
                    </div>
                  ) : hoveredOfflineRowId === subKey && (
                    <>
                      <ActionIconButton
                        label="Update routing data"
                        onClick={(e) => { e.stopPropagation(); handleUpdateRoutingRegion(r.id); }}
                      >
                        <IonIcon icon={refreshOutline} />
                      </ActionIconButton>
                      <ActionIconButton
                        label="Delete routing data"
                        onClick={(e) => { e.stopPropagation(); handleDeleteRoutingRegion(r.id); }}
                      >
                        <IonIcon icon={trashOutline} />
                      </ActionIconButton>
                    </>
                  )}
                </div>
              );
            })}
          </>
        );
        // Name sort: Base map and Routing data head the list in name order for
        // the direction (A-Z: Base map first), each only if it would show at all.
        const pinnedOfflineRows = pinByName && (
          <>
            {dir > 0 && baseSortItem && baseMapBlock}
            {routingBlock}
            {dir < 0 && baseSortItem && baseMapBlock}
          </>
        );
        return (
          <div
            ref={(el) => { featurePanelRef.current = el; }}
            className={`panel panel-list${darkClass}${sheetLevel > 0 ? ` sheet-level-${sheetLevel}` : ""}`}
          >
            <div
              className="panel-handle"
              onTouchStart={handleSheetDragStart}
              onTouchMove={handleSheetDragMove}
              onTouchEnd={handleSheetDragEnd}
              onMouseDown={handleSheetMouseDown}
            >
              <div className="panel-handle-bar" />
            </div>
            <div className="panel-actions">
              <ActionIconButton label="Add region" onClick={handleStartOfflineDownload}>
                <IonIcon icon={addOutline} />
              </ActionIconButton>
              <ActionIconButton label={`Sort by distance${offSortField === "dist" ? (offSortDir === "asc" ? " (nearest)" : " (farthest)") : ""}`} onClick={() => toggleOfflineSort("dist")}>
                <IonIcon icon={radioOutline} />
                {offSortField === "dist" && <IonIcon icon={offSortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
              </ActionIconButton>
              <ActionIconButton label={`Sort by name${offSortField === "name" ? (offSortDir === "asc" ? " (A-Z)" : " (Z-A)") : ""}`} onClick={() => toggleOfflineSort("name")}>
                <IonIcon icon={textOutline} />
                {offSortField === "name" && <IonIcon icon={offSortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
              </ActionIconButton>
              <ActionIconButton label={`Sort by date${offSortField === "date" ? (offSortDir === "asc" ? " (oldest)" : " (newest)") : ""}`} onClick={() => toggleOfflineSort("date")}>
                <IonIcon icon={calendarNumberOutline} />
                {offSortField === "date" && <IonIcon icon={offSortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />}
              </ActionIconButton>
              <ActionIconButton
                label={updatingAllRegions ? "Updating all…" : "Update all"}
                onClick={() => {
                  // Guarded here as well as in the handler: the button is faded
                  // rather than disabled, because a disabled button stops
                  // firing the pointer events its tooltip is built on - and
                  // that tooltip is what says why nothing happened.
                  if (updatingAllRegions) return;
                  if (offlineRegions.length || offlineBaseMap) handleUpdateAllRegions();
                }}
                className={`action-icon-btn${(offlineRegions.length || offlineBaseMap) && !updatingAllRegions ? "" : " panel-filter-off"}`}
              >
                <IonIcon icon={refreshOutline} />
              </ActionIconButton>
              {/* Delete all removes the offline regions and the base map,
                  after asking; routing data stays. Greyed with nothing to
                  delete. */}
              <ActionIconButton
                label="Delete all"
                onClick={askOfflineDeleteAll}
                className={`action-icon-btn${offlineRegions.length || offlineBaseMap ? "" : " panel-filter-off"}`}
              >
                <IonIcon icon={trashOutline} />
              </ActionIconButton>
              {/* No Filter here: while this panel is open the features are off
                  the map, and the regions are all there is to see. */}
              <ActionIconButton label="Close" onClick={() => { setShowOfflineMapsPanel(false); setOpenFeaturesList(true); }}>
                <IonIcon icon={closeOutline} />
              </ActionIconButton>
            </div>
            <div className="panel-list-items">
              {/* By date the base map is interleaved with the regions, by distance it
                  follows them, and routing comes last; by name both head the list
                  (pinnedOfflineRows). A base map download shows in the base map's
                  own row, not here. */}
              {downloadingRegion && !baseDownloading && (
                <div
                  className={`panel-list-item panel-list-item-downloading${shownRegionId === "__downloading__" ? " panel-list-item-selected" : ""}`}
                  {...regionRowProps({ ...downloadingRegion, id: "__downloading__" })}
                >
                  <IonIcon icon={mapOutline} className="panel-list-icon" />
                  <div className="panel-list-text">
                    <span className="panel-list-name">{downloadingRegion.name}</span>
                    <span className="panel-list-info">
                      {`Downloading\u2026 ${Math.round(downloadProgress?.percent ?? 0)}%`}
                    </span>
                  </div>
                  <div className="progress-circle">
                    <svg viewBox="0 0 36 36">
                      <circle cx="18" cy="18" r="14" className="progress-circle-track" />
                      <circle
                        cx="18"
                        cy="18"
                        r="14"
                        className="progress-circle-fill"
                        strokeDasharray="87.96"
                        strokeDashoffset={87.96 * (1 - (downloadProgress?.percent ?? 0) / 100)}
                      />
                    </svg>
                    <ActionIconButton
                      className="progress-circle-cancel"
                      ariaLabel="Cancel download"
                      label="Stop downloading"
                      onClick={(e) => { e.stopPropagation(); handleCancelDownload(); }}
                    >
                      <IonIcon icon={closeOutline} />
                    </ActionIconButton>
                  </div>
                </div>
              )}
              {/* What is waiting for the download in flight to finish. Without
                  these rows, pressing Download during a run looks like nothing
                  happened. No ring: nothing has started. Stop here just drops
                  it from the queue - no backend has been told anything yet. */}
              {queuedDownloads.map((job) => (
                <div key={job.id} className="panel-list-item panel-list-item-downloading">
                  <IonIcon icon={mapOutline} className="panel-list-icon" />
                  <div className="panel-list-text">
                    <span className="panel-list-name">{job.name}</span>
                    <span className="panel-list-info">Queued</span>
                  </div>
                  <ActionIconButton
                    label="Remove from queue"
                    onClick={(e) => { e.stopPropagation(); dropQueuedDownload(job.id); }}
                  >
                    <IonIcon icon={closeOutline} />
                  </ActionIconButton>
                </div>
              ))}
              {pinnedOfflineRows}
              {sortedRegions.length === 0 && !(pinByName && baseSortItem) && !downloadingRegion && queuedDownloads.length === 0 ? (
                <div className="panel-list-empty">No offline maps yet.</div>
              ) : (
                sortedRegions.map((r) =>
                  r.__isBase ? (
                    baseMapBlock
                  ) : (
                    <div
                      key={r.id}
                      // A STOPPED region holds nothing at all - its tiles were
                      // purged - so it is dimmed, the way an empty placeholder
                      // should look. A FAILED one keeps the tiles it managed, so
                      // it reads at full strength: there and broken.
                      className={`panel-list-item${shownRegionId === r.id ? " panel-list-item-selected" : ""}${hiddenRegionIds.has(r.id) || r.incomplete === "stopped" ? " panel-list-item-hidden" : ""}`}
                      {...regionRowProps(r)}
                    >
                      <IonIcon icon={mapOutline} className="panel-list-icon" />
                      <div className="panel-list-text">
                        <span className="panel-list-name">{r.name || "Offline map"}</span>
                        <span className="panel-list-info">
                          {r.incomplete ? (
                            r.incomplete === "stopped" ? "Download stopped" : "Download failed"
                          ) : (
                            <>
                              {`${(r.tileCount ?? 0).toLocaleString()} tiles \u00b7 ${formatBytes(r.sizeBytes)}`}
                              {formatRegionDate(r) && <> {"\u00b7 "}{formatRegionDate(r)}</>}
                            </>
                          )}
                        </span>
                      </div>
                      {/* No eye-off on an unfinished region: it is not hidden,
                          it is empty, and there is nothing to unhide. */}
                      {hiddenRegionIds.has(r.id) && !r.incomplete && !regionActionsShown(r.id) &&
                        hiddenMark(() => toggleRegionHidden(r.id))}
                      {regionActionsShown(r.id) && (
                        r.incomplete ? (
                          // Nothing to rename into use, nothing to update, and
                          // nothing drawn to hide: throw it away, or try again.
                          <>
                            <ActionIconButton
                              label="Delete region"
                              onClick={(e) => { e.stopPropagation(); handleDeleteOfflineRegion(r); }}
                            >
                              <IonIcon icon={trashOutline} />
                            </ActionIconButton>
                            <ActionIconButton
                              label="Download region"
                              onClick={(e) => { e.stopPropagation(); handleUpdateOfflineRegion(r, { isUpdate: false }); }}
                            >
                              <IonIcon icon={downloadOutline} />
                            </ActionIconButton>
                          </>
                        ) : (
                          <>
                            <ActionIconButton
                              label="Rename region"
                              onClick={(e) => { e.stopPropagation(); setRenameRegionTarget(r); }}
                            >
                              <IonIcon icon={pencilOutline} />
                            </ActionIconButton>
                            <ActionIconButton
                              label="Update region"
                              onClick={(e) => { e.stopPropagation(); handleUpdateOfflineRegion(r); }}
                            >
                              <IonIcon icon={refreshOutline} />
                            </ActionIconButton>
                            <ActionIconButton
                              label="Delete region"
                              onClick={(e) => { e.stopPropagation(); handleDeleteOfflineRegion(r); }}
                            >
                              <IonIcon icon={trashOutline} />
                            </ActionIconButton>
                            <ActionIconButton
                              label={hiddenRegionIds.has(r.id) ? "Unhide region" : "Hide region"}
                              onClick={(e) => { e.stopPropagation(); toggleRegionHidden(r.id); }}
                            >
                              <IonIcon icon={hiddenRegionIds.has(r.id) ? eyeOffOutline : eyeOutline} />
                            </ActionIconButton>
                          </>
                        )
                      )}
                    </div>
                  ),
                )
              )}
              {!pinByName && routingBlock}
            </div>
          </div>
        );
      })()}
      {isOfflineDownloadMode && (() => {
        const tileCount = offlineTileEstimate?.tileCount ?? 0;
        const belowMin = tileCount > 0 && tileCount < 500;
        const aboveMax = tileCount > 100000;
        const disabled = !offlineTileEstimate || belowMin || aboveMax;
        return (
          <div
            className={`offline-actions${idMapStyle === "rontomap_streets_dark" ? " offline-actions-dark" : ""}`}
          >
            <div className="actions-group">
              <button className="cancel-btn" onClick={handleCancelOfflineDownload}>
                Cancel
              </button>
              <button
                className={`save-btn${disabled ? " disabled" : ""}`}
                onClick={() => {
                  if (belowMin) {
                    showToast(`Area too small \u2014 need \u2265 500 tiles, got ${tileCount}.`, 3000);
                    return;
                  }
                  if (aboveMax) {
                    showToast(`Area too large \u2014 max 100 000 tiles, got ${tileCount.toLocaleString()}.`, 3000);
                    return;
                  }
                  handleConfirmOfflineDownload();
                }}
              >
                Download
              </button>
            </div>
            <div className="route-info">
              {offlineTileEstimate ? (
                <>
                  <span>{offlineTileEstimate.tileCount.toLocaleString()} tiles</span>
                  <span className="route-info-separator">{"\u00b7"}</span>
                  <span>~{formatBytes(offlineTileEstimate.estimatedBytes)}</span>
                </>
              ) : (
                <span>Calculating{"\u2026"}</span>
              )}
            </div>
          </div>
        );
      })()}
      <IonAlert
        isOpen={!!offlineDeleteAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setOfflineDeleteAlert(null)}
        header="Delete offline map?"
        message="This removes all cached tiles for this region. Offline routing data (Android) will also be removed."
        buttons={[
          {
            text: "Delete",
            role: "destructive",
            handler: () => confirmDeleteOfflineRegion(offlineDeleteAlert),
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      <IonAlert
        isOpen={offlineBaseDeleteAlert}
        cssClass={alertClass()}
        onDidDismiss={() => setOfflineBaseDeleteAlert(false)}
        header="Delete base map?"
        message={`Deleting the base map will also delete all ${offlineRegions.length} offline region${offlineRegions.length === 1 ? "" : "s"}. This removes every cached tile. Continue?`}
        buttons={[
          {
            text: "Delete all",
            role: "destructive",
            handler: async () => {
              setOfflineBaseDeleteAlert(false);
              await deleteOfflineBase();
            },
          },
          { text: "Close", role: "cancel" },
        ]}
      />
      <RenameModal
        isOpen={!!renameRegionTarget}
        isDark={idMapStyle === "rontomap_streets_dark"}
        title="Rename offline map"
        initialValue={renameRegionTarget?.name || ""}
        onCancel={() => setRenameRegionTarget(null)}
        onClear={async () => {
          const target = renameRegionTarget;
          setRenameRegionTarget(null);
          if (target && target.name) await saveRegionName(target, "");
        }}
        onSave={async (name) => {
          const target = renameRegionTarget;
          setRenameRegionTarget(null);
          if (!target || !name || name === target.name) return;
          await saveRegionName(target, name);
        }}
      />
      {selectedFeature && (() => {
        const selectedTarget = selectedFeature.type === "path" ? selectedFeature.path : selectedFeature.marker;
        const targetHidden = !!selectedTarget?._hidden || !!selectedTarget?._sightPath?._hidden;
        return (
        <>
          <div
            {...featurePanelSwipe}
            ref={(el) => {
              featurePanelRef.current = el;
              featurePanelSwipe.ref(el);
            }}
            className={`panel panel-details-view${idMapStyle === "rontomap_streets_dark" ? " panel-dark" : ""}${sheetLevel > 0 ? ` panel-expanded sheet-level-${sheetLevel}` : ""}${skipPanelAnim ? " panel-no-anim" : ""}${targetHidden ? " panel-details-hidden" : ""}`}
          >
            <div
              className="panel-handle"
              onTouchStart={handleSheetDragStart}
              onTouchMove={handleSheetDragMove}
              onTouchEnd={handleSheetDragEnd}
              onMouseDown={handleSheetMouseDown}
            >
              <div className="panel-handle-bar" />
            </div>
            {(() => {
              const isPath = selectedFeature.type === "path";
              const isSight = !isPath && !!selectedFeature.marker._sightPath;
              const featureNoun = isPath ? "path" : isSight ? "sight" : "marker";
              return (
                <>
                  <div className="panel-actions">
                    <ActionIconButton label={`Center to ${featureNoun}`} onClick={handleFeatureCenterTo}>
                      <IonIcon icon={locateOutline} />
                    </ActionIconButton>
                    <ActionIconButton label={`Fly to ${featureNoun}`} onClick={handleFeatureFlyTo}>
                      <IonIcon icon={rocketOutline} />
                    </ActionIconButton>
                    <ActionIconButton
                      label={isPath ? "Navigate to path start" : `Navigate to ${featureNoun}`}
                      onClick={handleFeatureNavigateTo}
                    >
                      <IonIcon icon={navigateOutline} />
                    </ActionIconButton>
                    {/* One Share action in place of the three it used to take:
                        the chooser offers link, embed code and file, so nothing
                        that used to be here has gone. */}
                    <ActionIconButton
                      label={`Share ${featureNoun}`}
                      onClick={() => {
                        const openChooser = () => setChooser({
                          title: "Share",
                          options: [
                            { text: `Copy link to ${featureNoun}`, run: handleFeatureShare },
                            { text: `Copy embed code for ${featureNoun}`, run: handleFeatureEmbed },
                            { text: `Export ${featureNoun} to file`, run: handleFeatureExport },
                          ],
                        });
                        // A sight leaves as a marker whichever of the three is
                        // chosen, so the question belongs here - once - rather
                        // than behind each of them.
                        if (isSight) {
                          setSightLoneAlert({ run: openChooser, kind: "share" });
                          return;
                        }
                        openChooser();
                      }}
                    >
                      <IonIcon icon={shareSocialOutline} />
                    </ActionIconButton>
                    {/* The ribbon means "record this". On a path that is still
                        tracing it; on a marker or a sight it notes that you were
                        here, which only works from where the feature actually
                        is - see recordVisit. */}
                    {/* Dimmed away from the feature. A dimmed marker or sight
                        still answers with recordVisit's own toast and records
                        nothing; a path is lit only at its start (or at the
                        last traced point of a paused trace), and a dimmed
                        path only says so - it does not enter trace mode. */}
                    <ActionIconButton
                      label={isPath ? "Trace path" : `Record visit to ${featureNoun}`}
                      className={`action-icon-btn${(isPath ? nearTraceAnchor(selectedFeature?.path) : nearPoint(selectedTarget)) ? "" : " panel-filter-off"}`}
                      onClick={isPath
                        ? () => {
                            const p = selectedFeature?.path;
                            if (!nearTraceAnchor(p)) {
                              showToast(
                                !userFix
                                  ? "Enable location to trace path."
                                  : traceAnchorPos(p).resuming
                                    ? "You need to be near the last traced point."
                                    : "You need to be near the path start point.",
                                3000,
                              );
                              return;
                            }
                            handleFeatureTrace();
                          }
                        : () => recordVisit(selectedTarget)}
                    >
                      <IonIcon icon={ribbonOutline} />
                    </ActionIconButton>
                    {/* The filter governs this panel too: a path's sight rows
                        follow it, so what is listed here is what is on the map.
                        It stands where the globe did - the offline panel is a
                        click away through the features list, which is where
                        going offline belongs. */}
                    <ActionIconButton
                      label={featuresFiltered ? "Filter (on)" : "Filter"}
                      onClick={() => setFilterAlert(true)}
                    >
                      <IonIcon icon={filterOutline} className={featuresFiltered ? "filter-icon-active" : undefined} />
                    </ActionIconButton>
                    {/* Last, in the slot the Close used to hold. Returning is
                        what this panel offers instead of closing: a sight goes
                        back to its path, anything else to the list at its own
                        folder. It is deliberately not one of the header row's
                        side actions - those act ON the feature, rather than
                        leaving it. */}
                    <ActionIconButton
                      label={isSight ? "Back to path" : "Back to collection"}
                      onClick={handleDetailsBack}
                    >
                      <IonIcon icon={arrowBackOutline} />
                    </ActionIconButton>
                  </div>
                </>
              );
            })()}
            <div className="panel-details-scroll">
            {(() => {
              const isPathFeature = selectedFeature.type === "path";
              const crumbMarker = isPathFeature ? null : selectedFeature.marker;
              const sightPath = crumbMarker?._sightPath || null;
              // A sight has no collection of its own — it lives wherever its
              // path lives, so the trail shown is the path's.
              const owner = isPathFeature ? selectedFeature.path : sightPath || crumbMarker;
              // Every folder step keeps its link here: the feature itself is
              // always the last segment, so none of them is where you are.
              const segments = folderCrumbSegments(owner?._collectionId ?? null, openListAt);
              if (sightPath) {
                // The path a sight belongs to is a feature in its own right, so
                // the step leads to its detail panel rather than to a list.
                segments.push({
                  icon: pathIconFor(pathDisplayMode(sightPath)),
                  label: sightPath.name || "Path",
                  onClick: () => setSelectedFeature({ type: "path", path: sightPath }),
                });
                segments.push({ icon: pinOutline, label: crumbMarker._markerName || "Sight" });
              } else if (isPathFeature) {
                segments.push({
                  icon: pathIconFor(pathDisplayMode(selectedFeature.path)),
                  label: selectedFeature.path.name || "Path",
                });
              } else {
                segments.push({
                  icon: locationOutline,
                  label: crumbMarker._markerName || "Marker",
                });
              }
              return <CollectionCrumb segments={collapseCrumb(segments)} />;
            })()}
            {(() => {
              const isPath = selectedFeature.type === "path";
              const isSight = !isPath && !!selectedFeature.marker._sightPath;
              const featureNoun = isPath ? "path" : isSight ? "sight" : "marker";
              const headerIcon = isPath ? pathIconFor(pathDisplayMode(selectedFeature.path)) : isSight ? pinOutline : locationOutline;
              const headerTypeClass = isPath ? "path" : isSight ? "sight" : "marker";
              const headerName = selectedFeature.type === "marker"
                ? selectedFeature.marker._markerName || (isSight ? "Sight" : "Marker")
                : selectedFeature.path.name || "Path";
              let headerInfo = "";
              if (isPath) {
                const p = selectedFeature.path;
                let dist = p.routeDistance;
                if (dist == null && p.vertices && p.vertices.length >= 2) {
                  dist = haversineDistance(p.vertices.map((v) => v.lngLat));
                }
                const mode = pathDisplayMode(p);
                const snapLabel =
                  mode === "foot" ? "Foot"
                  : mode === "bike" ? "Bike"
                  : mode === "car" ? "Car"
                  : "Free";
                headerInfo = [
                  snapLabel,
                  dist > 0 ? formatDistance(dist) : null,
                  p.routeDuration != null ? formatDuration(p.routeDuration) : null,
                  p._elevation ? `↑ ${formatElevation(p._elevation.ascent)}` : null,
                ].filter(Boolean).join(" \u00b7 ");
              } else {
                const ll = selectedFeature.marker.getLngLat();
                headerInfo = `${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)}`;
              }
              return (
                <div
                  className="panel-list-item panel-list-item-header"
                  onPointerDown={noteRowPointer}
                  // The row is the feature already open, so a click opens
                  // nothing: it works this row's own actions instead, the same
                  // from a mouse as from a tap. A mouse resting on the row
                  // shows them anyway - the click is then about whether they
                  // STAY once the pointer leaves.
                  onClick={() => setDetailsActionsOpen((open) => !open)}
                  {...detailRowHover("header")}
                  onContextMenu={(e) => e.preventDefault()}
                >
                  <IonIcon icon={headerIcon} className={`panel-list-icon panel-list-icon-${headerTypeClass}`} />
                  <div className="panel-list-text">
                    <span className="panel-list-name">{headerName}</span>
                    <span className="panel-list-info">{headerInfo}</span>
                  </div>
                  {!!selectedTarget?._hidden && !(detailsActionsOpen || hoveredDetailRow === "header") &&
                    hiddenMark(() => handleFeatureToggleVisibility())}
                  {(detailsActionsOpen || hoveredDetailRow === "header") && (
                    <div className="panel-name-actions">
                      {isPath && (
                        <ActionIconButton label="Edit path" onClick={(e) => { e.stopPropagation(); handleEditPath(selectedFeature.path); }}>
                          <IonIcon icon={createOutline} />
                        </ActionIconButton>
                      )}
                      {isSight && (
                        <ActionIconButton label="Detach sight" onClick={(e) => { e.stopPropagation(); handleFeatureDetachSight(); }}>
                          <IonIcon icon={gitMergeOutline} />
                        </ActionIconButton>
                      )}
                      <ActionIconButton
                        label={`Set name to ${featureNoun}`}
                        onClick={(e) => { e.stopPropagation(); handleFeatureRename(); }}
                      >
                        <IonIcon icon={pencilOutline} />
                      </ActionIconButton>
                      <ActionIconButton
                        label={`Duplicate ${featureNoun}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDuplicateFeature(
                            isPath
                              ? { type: "path", ref: selectedFeature.path }
                              : { type: isSight ? "sight" : "marker", ref: selectedFeature.marker },
                          );
                        }}
                      >
                        <IonIcon icon={duplicateOutline} />
                      </ActionIconButton>
                      <ActionIconButton label={`Delete ${featureNoun}`} onClick={(e) => { e.stopPropagation(); handleFeatureDelete(); }}>
                        <IonIcon icon={trashOutline} />
                      </ActionIconButton>
                      {(() => {
                        const target = isPath ? selectedFeature.path : selectedFeature.marker;
                        const isHidden = !!target._hidden;
                        return (
                          <ActionIconButton
                            label={isHidden ? `Show ${featureNoun}` : `Hide ${featureNoun}`}
                            onClick={(e) => { e.stopPropagation(); handleFeatureToggleVisibility(); }}
                          >
                            <IonIcon icon={isHidden ? eyeOffOutline : eyeOutline} />
                          </ActionIconButton>
                        );
                      })()}
                    </div>
                  )}
                </div>
              );
            })()}
            <div className="panel-details">
              {/* A path's sights and its tracing records each fold behind one row:
                  the panel opens showing what the path is, with its contents a
                  click away. The tracing group sits above the description. */}
              {selectedFeature.type === "path" && visibleSights(selectedFeature.path).length > 0 && (() => {
                const path = selectedFeature.path;
                const n = visibleSights(path).length;
                const hiddenAll = allSightsHidden(path);
                return (
                  <div
                    className="panel-list-item panel-detail-group"
                    onPointerDown={noteRowPointer}
                    onClick={() => setSightsOpen((open) => !open)}
                    {...detailRowHover("sights")}
                    onContextMenu={(e) => e.preventDefault()}
                  >
                    <IonIcon
                      icon={sightsOpen ? chevronUpOutline : chevronDownOutline}
                      className="panel-list-icon"
                    />
                    <div className="panel-list-text">
                      <span className="panel-list-name">Sights</span>
                      <span className="panel-list-info">{`${n} sight${n === 1 ? "" : "s"}`}</span>
                    </div>
                    {(sightsOpen || hoveredDetailRow === "sights") && (
                      <div className="panel-name-actions">
                        <ActionIconButton
                          label="Delete all sights"
                          onClick={(e) => { e.stopPropagation(); setDeleteSightsAlert(path); }}
                        >
                          <IonIcon icon={trashOutline} />
                        </ActionIconButton>
                        <ActionIconButton
                          label={hiddenAll ? "Show all sights" : "Hide all sights"}
                          onClick={(e) => { e.stopPropagation(); toggleAllSights(path); }}
                        >
                          <IonIcon icon={hiddenAll ? eyeOffOutline : eyeOutline} />
                        </ActionIconButton>
                      </div>
                    )}
                  </div>
                );
              })()}
              {selectedFeature.type === "path" && sightsOpen &&
                visibleSights(selectedFeature.path).map((sight, i) => {
                  const ll = sight.getLngLat();
                  // A sight is out of sight with its path, so it is dimmed
                  // whatever its own flag says; only its own flag earns the icon. The Hide/
                  // Show action still works the sight's own flag, as a list row's
                  // works its own and not its folder's.
                  const sightHidden = !!sight._hidden || !!selectedFeature.path._hidden;
                  const open = sightActionsOpen === sight;
                  // As in the features list: the pointer shows what can be
                  // done, selecting keeps it there.
                  const showActions = open || hoveredSight === sight;
                  return (
                    <div
                      key={`sight-${i}`}
                      className={`panel-list-item panel-detail-sight${open ? " panel-list-item-active" : ""}${sightHidden ? " panel-list-item-hidden" : ""}`}
                      // Indented under the path whose panel this is: a sight
                      // belongs to the path, and the step in says so.
                      style={{ paddingLeft: 28 }}
                      {...hoverRevealProps(sight, () => { const p = sight.getLngLat(); return [[p.lng, p.lat]]; }, setHoveredSight)}
                      onPointerDown={noteRowPointer}
                      onClick={() => handleSightRowClick(sight)}
                      onContextMenu={(e) => e.preventDefault()}
                    >
                      <IonIcon
                        icon={pinOutline}
                        className="panel-list-icon panel-list-icon-sight"
                      />
                      <div className="panel-list-text">
                        <span className="panel-list-name">{sight._markerName || "Sight"}</span>
                        <span className="panel-list-info">
                          {`${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)}`}
                        </span>
                      </div>
                      {!!sight._hidden && !showActions &&
                        hiddenMark(() => handleFeatureToggleVisibility({ ref: sight }))}
                      {touchUI && !showActions && (
                        <ActionIconButton
                          className="action-icon-btn row-dots-btn" label="Show actions"
                          onClick={(e) => { e.stopPropagation(); revealSightRow(sight); }}
                        >
                          <IonIcon icon={ellipsisVerticalOutline} />
                        </ActionIconButton>
                      )}
                      {showActions && (
                        <div className="panel-name-actions">
                          <ActionIconButton
                            label="Detach sight"
                            onClick={(e) => { e.stopPropagation(); handleFeatureDetachSight(sight); }}
                          >
                            <IonIcon icon={gitMergeOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label="Set name to sight"
                            onClick={(e) => { e.stopPropagation(); openRenameFromListItem({ type: "sight", ref: sight }); }}
                          >
                            <IonIcon icon={pencilOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label="Duplicate sight"
                            onClick={(e) => { e.stopPropagation(); handleDuplicateFeature({ type: "sight", ref: sight, keepPanel: true }); }}
                          >
                            <IonIcon icon={duplicateOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label="Delete sight"
                            onClick={(e) => { e.stopPropagation(); setSightActionsOpen(null); queueDelete(sight, "sight"); }}
                          >
                            <IonIcon icon={trashOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label={sight._hidden ? "Show sight" : "Hide sight"}
                            onClick={(e) => { e.stopPropagation(); handleFeatureToggleVisibility({ ref: sight }); }}
                          >
                            <IonIcon icon={sight._hidden ? eyeOffOutline : eyeOutline} />
                          </ActionIconButton>
                        </div>
                      )}
                    </div>
                  );
                })}
              {/* The path's elevation, folded like the sights: the gain is in
                  the header already, the profile a click away. While it is
                  open, a blue dot on the map and a blue line on the chart mark
                  the same place, and dragging either moves the other. */}
              {selectedFeature.type === "path" && (selectedFeature.path._elevation || elevPending.has(selectedFeature.path)) && (() => {
                const el = selectedFeature.path._elevation;
                return (
                  <>
                    <div
                      className="panel-list-item panel-detail-group"
                      onPointerDown={noteRowPointer}
                      onClick={() => { if (el) setElevationOpen((open) => !open); }}
                      onContextMenu={(e) => e.preventDefault()}
                    >
                      {/* Folded, a down arrow that opens it; open, the up
                          arrow that folds it again. */}
                      <IonIcon
                        icon={elevationOpen && el ? chevronUpOutline : chevronDownOutline}
                        className="panel-list-icon"
                      />
                      <div className="panel-list-text">
                        <span className="panel-list-name">Elevation</span>
                        <span className="panel-list-info">
                          {el
                            ? `↑ ${formatElevation(el.ascent)} · ↓ ${formatElevation(el.descent)} · ${formatElevation(el.min)} - ${formatElevation(el.max)}`
                            : "Calculating…"}
                        </span>
                      </div>
                    </div>
                    {elevationOpen && el && (
                      <div className="panel-detail-elevation">
                        <ElevationProfile
                          elevation={el}
                          isDark={idMapStyle === "rontomap_streets_dark"}
                          formatDistance={formatDistance}
                          formatElevation={formatElevation}
                          cursorD={elevCursorD}
                          onCursor={setElevCursorD}
                          range={elevRange}
                          onRange={onChartRange}
                          onSelecting={setElevBrush}
                          brushD={elevBrush}
                          forced={forcedRanges(selectedFeature.path)}
                          sights={sightMarks(selectedFeature.path)}
                        />
                      </div>
                    )}
                  </>
                );
              })()}
              {(selectedTarget?._traces || []).length > 0 && (() => {
                // Markers and sights keep records too now, so this follows
                // selectedTarget - "the path or the marker" - rather than
                // asking whether the open feature is a path.
                const path = selectedTarget;
                const n = path._traces.length;
                return (
                  <div
                    className="panel-list-item panel-detail-group"
                    onPointerDown={noteRowPointer}
                    onClick={() => setTracesOpen((open) => !open)}
                    onContextMenu={(e) => e.preventDefault()}
                  >
                    <IonIcon
                      icon={tracesOpen ? chevronUpOutline : chevronDownOutline}
                      className="panel-list-icon"
                    />
                    <div className="panel-list-text">
                      <span className="panel-list-name">Tracing data</span>
                      <span className="panel-list-info">{`${n} record${n === 1 ? "" : "s"}`}</span>
                    </div>
                    {/* Delete all shows only while the group is open: the
                        records it would delete are then in view. */}
                    {tracesOpen && (() => {
                      const [sortField, sortDir] = traceSort.split("-");
                      // A new field starts the way it reads best: newest
                      // first by date, A-Z by name, fastest by time.
                      const sortBy = (e, field) => {
                        e.stopPropagation();
                        setTraceSort((cur) => {
                          const [f, d] = cur.split("-");
                          if (f === field) return `${field}-${d === "asc" ? "desc" : "asc"}`;
                          return `${field}-${field === "date" ? "desc" : "asc"}`;
                        });
                      };
                      const dirIcon = (field) => sortField === field && (
                        <IonIcon icon={sortDir === "asc" ? chevronUpOutline : chevronDownOutline} className="sort-dir-icon" />
                      );
                      return (
                        <div className="panel-name-actions">
                          <ActionIconButton
                            label={`Sort by time${sortField === "time" ? (sortDir === "asc" ? " (fastest)" : " (slowest)") : ""}`}
                            onClick={(e) => sortBy(e, "time")}
                          >
                            <IonIcon icon={stopwatchOutline} />
                            {dirIcon("time")}
                          </ActionIconButton>
                          <ActionIconButton
                            label={`Sort by name${sortField === "name" ? (sortDir === "asc" ? " (A-Z)" : " (Z-A)") : ""}`}
                            onClick={(e) => sortBy(e, "name")}
                          >
                            <IonIcon icon={textOutline} />
                            {dirIcon("name")}
                          </ActionIconButton>
                          <ActionIconButton
                            label={`Sort by date${sortField === "date" ? (sortDir === "asc" ? " (oldest)" : " (newest)") : ""}`}
                            onClick={(e) => sortBy(e, "date")}
                          >
                            <IonIcon icon={calendarNumberOutline} />
                            {dirIcon("date")}
                          </ActionIconButton>
                          {/* Shared records are only looked at: neither
                              deleted nor shared on. */}
                          {!path._sharedTraces && (
                            <>
                              <ActionIconButton
                                label="Delete all tracing data"
                                onClick={(e) => { e.stopPropagation(); setDeleteTracesAlert(path); }}
                              >
                                <IonIcon icon={trashOutline} />
                              </ActionIconButton>
                              <ActionIconButton
                                label="Share all tracing data"
                                onClick={(e) => { e.stopPropagation(); shareTraceRecord(path); }}
                              >
                                <IonIcon icon={shareSocialOutline} />
                              </ActionIconButton>
                            </>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                );
              })()}
              {tracesOpen && (() => {
                // On a path that is snapped to a way of travelling, the
                // quickest finished trace in that same mode earns the gold
                // ribbon. A free path has no common measure, so none.
                const snap = selectedFeature.type === "path" ? selectedTarget?.roadSnap : null;
                let bestId = null;
                if (snap) {
                  // Only once there is something to beat: two or more.
                  const rivals = (selectedTarget._traces || []).filter((r) =>
                    r.finishedAt != null && r.durationMs != null && (r.mode ?? snap) === snap);
                  if (rivals.length >= 2) {
                    let best = Infinity;
                    for (const r of rivals) {
                      if (r.durationMs < best) { best = r.durationMs; bestId = r.id; }
                    }
                  }
                }
                // For the rows' pace: the path's length (a record without
                // samples has no distance of its own), and the unit.
                let tracedPathLen = null;
                if (selectedFeature.type === "path") {
                  try { tracedPathLen = haversineDistance(pathHelpersRef.current.getRenderedLine(selectedTarget)); } catch { tracedPathLen = null; }
                }
                // Listed in the chosen order; what is stored keeps its own.
                const [sortField, sortDir] = traceSort.split("-");
                const sign = sortDir === "asc" ? 1 : -1;
                const nameOf = (r) => r.name || formatDateYMD(new Date(r.startedAt));
                const listed = [...(selectedTarget?._traces || [])].sort((a, b) => {
                  if (sortField === "name") return sign * nameOf(a).localeCompare(nameOf(b));
                  if (sortField === "time") {
                    // A visit took no time: always after the traces, newest first.
                    const ta = a.durationMs;
                    const tb = b.durationMs;
                    if (ta == null || tb == null) {
                      if (ta == null && tb == null) return b.startedAt - a.startedAt;
                      return ta == null ? 1 : -1;
                    }
                    return sign * (ta - tb);
                  }
                  return sign * (a.startedAt - b.startedAt);
                });
                return listed.map((rec) => {
                  // Records made before names existed have none, so the date is
                  // derived rather than assumed.
                  const dateName = formatDateYMD(new Date(rec.startedAt));
                  const name = rec.name || dateName;
                  // A visit is a moment, not a stretch: it carries no
                  // finishedAt or durationMs, so it shows its time alone where
                  // a trace shows a range and how long it took.
                  const isSpan = rec.finishedAt != null;
                  // A trace's average pace (speed on a bike or in a car):
                  // over the distance its samples reached, or - for one that
                  // kept none - the path's length.
                  const recDist = rec.samples?.length >= 2 ? rec.samples[rec.samples.length - 1][0] : tracedPathLen;
                  const paceText = isSpan && rec.durationMs != null && recDist > 0
                    ? paceOrSpeed(rec.mode, rec.durationMs / 1000 / recDist, units === "imperial")
                    : null;
                  const info = [
                    // The date always leads, renamed or not.
                    dateName,
                    isSpan
                      ? `${formatClock(rec.startedAt)} \u2013 ${clockWithDay(rec.finishedAt, rec.startedAt, units === "imperial")}`
                      : formatClock(rec.startedAt),
                    isSpan && rec.durationMs != null ? formatDuration(rec.durationMs / 1000) : null,
                    paceText,
                  ].filter(Boolean).join(" \u00b7 ");
                  const hasChart = selectedFeature.type === "path" && rec.samples?.length >= 2;
                  const chartOpen = hasChart && openTraceCharts.has(rec.id);
                  // A record that came with a shared link is only looked at.
                  const readOnly = !!selectedTarget._sharedTraces;
                  return (
                    <Fragment key={rec.id}>
                    <div
                      className={`panel-list-item panel-trace-record${traceActionsOpenId === rec.id ? " panel-list-item-active" : ""}`}
                      // Indented under the tracing row that reveals it.
                      style={{ paddingLeft: 28 }}
                      onPointerDown={noteRowPointer}
                      onClick={() => setTraceActionsOpenId((cur) => (cur === rec.id ? null : rec.id))}
                      {...detailRowHover(rec.id)}
                      onContextMenu={(e) => e.preventDefault()}
                    >
                      {/* The arrow opens the record's pace chart; only a
                          trace that kept its samples has one. */}
                      {hasChart && (
                        <button
                          type="button"
                          className="trace-chart-arrow"
                          aria-label={chartOpen ? "Hide pace chart" : "Show pace chart"}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenTraceCharts((cur) => {
                              const next = new Set(cur);
                              if (next.has(rec.id)) next.delete(rec.id); else next.add(rec.id);
                              return next;
                            });
                          }}
                        >
                          <IonIcon icon={chartOpen ? chevronUpOutline : chevronDownOutline} />
                        </button>
                      )}
                      {/* The fastest trace's ribbon is gold. */}
                      <IonIcon
                        icon={rec.id === bestId ? ribbon : ribbonOutline}
                        className={`panel-list-icon${rec.id === bestId ? " panel-trace-best" : ""}`}
                      />
                      <div className="panel-list-text">
                        <span className="panel-list-name">{name}</span>
                        <span className="panel-list-info">{info}</span>
                      </div>
                      {!readOnly && (traceActionsOpenId === rec.id || hoveredDetailRow === rec.id) && (
                        <div className="panel-name-actions">
                          <ActionIconButton
                            label="Set name to tracing record"
                            onClick={(e) => {
                              e.stopPropagation();
                              namingTargetRef.current = { type: "trace", target: rec };
                              setNameAlert(true);
                            }}
                          >
                            <IonIcon icon={pencilOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label="Delete tracing record"
                            onClick={(e) => { e.stopPropagation(); setDeleteTraceAlert({ target: selectedTarget, rec }); }}
                          >
                            <IonIcon icon={trashOutline} />
                          </ActionIconButton>
                          <ActionIconButton
                            label="Share tracing record"
                            onClick={(e) => { e.stopPropagation(); shareTraceRecord(selectedTarget, rec); }}
                          >
                            <IonIcon icon={shareSocialOutline} />
                          </ActionIconButton>
                        </div>
                      )}
                    </div>
                    {chartOpen && (
                      <div className="panel-detail-elevation panel-trace-chart">
                        <TraceChart
                          rec={rec}
                          isDark={idMapStyle === "rontomap_streets_dark"}
                          formatDistance={formatDistance}
                          imperial={units === "imperial"}
                          cursorD={elevCursorD}
                          onCursor={setElevCursorD}
                          range={elevRange}
                          onRange={onChartRange}
                          onSelecting={setElevBrush}
                          brushD={elevBrush}
                          xAxis={traceXAxis[rec.id] || "distance"}
                          onXAxis={(a) => setTraceXAxis((cur) => ({ ...cur, [rec.id]: a }))}
                        />
                      </div>
                    )}
                    </Fragment>
                  );
                });
              })()}
              {(() => {
                const target = selectedFeature.type === "path" ? selectedFeature.path : selectedFeature.marker;
                const desc = target?._description || "";
                return (
                  <div
                    className="panel-description"
                    onPointerDown={noteRowPointer}
                    onClick={() => setDescActionsOpen((open) => !open)}
                    onContextMenu={(e) => e.preventDefault()}
                  >
                    <span className={`panel-description-text${desc ? "" : " empty"}`}>
                      {desc || "No description yet."}
                    </span>
                    {/* Revealed by clicking the description, not by hover. */}
                    {descActionsOpen && (
                      <div className="panel-name-actions">
                        <ActionIconButton
                          label="Set description"
                          onClick={(e) => {
                            e.stopPropagation();
                            descTargetRef.current = selectedFeature;
                            setDescAlert(true);
                          }}
                        >
                          <IonIcon icon={pencilOutline} />
                        </ActionIconButton>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
            </div>
          </div>
        </>
        );
      })()}
      {toastMsg && (() => {
        const isObj = typeof toastMsg === "object";
        const text = isObj ? toastMsg.text : toastMsg;
        const actions = isObj
          ? (Array.isArray(toastMsg.actions) ? toastMsg.actions : toastMsg.action ? [toastMsg.action] : [])
          : [];
        // A standing status has no way out: it reports a situation, and the
        // only thing that ends it is the situation ending. Offering an X would
        // promise otherwise, and the swipe is refused for the same reason.
        const isStatus = isObj && !!toastMsg.__status;
        return (
          <div
            {...toastSwipe}
            ref={(el) => { toastRef.current = el; toastSwipe.ref(el); }}
            className={`toast-msg${idMapStyle === "rontomap_streets_dark" ? " toast-msg-dark" : ""}${actions.length > 0 ? " toast-msg-interactive" : ""}`}
            style={toastBottom != null ? { bottom: toastBottom, zIndex: 1004 } : undefined}
          >
            <span className="toast-msg-text">{text}</span>
            {actions.map((a, i) => (
              <button key={i} type="button" className="toast-msg-action" onClick={a.onClick}>
                {a.label}
              </button>
            ))}
            {!isStatus && (
            <button
              type="button"
              className="toast-msg-close"
              aria-label="Dismiss message"
              onClick={dismissToast}
            >
              <IonIcon icon={closeOutline} />
            </button>
            )}
          </div>
        );
      })()}
      <div
        ref={mapContainerRef}
        {...bind}
        className={`map-container${idMapStyle === "rontomap_streets_dark" ? " map-style-dark" : ""}${idMapStyle === "rontomap_satellite" ? " map-style-satellite" : ""}${isPathMode ? " path-editing" : ""}${featuresLocked ? " features-locked" : ""}${isEmbeddedRef.current ? " embedded" : ""}${selectedFeature ? " panel-open" : ""}${showMarkerLabels ? " show-marker-labels" : ""}${isOfflineDownloadMode ? " offline-drawing" : ""}`}
      >
        <div className="bottom-safe-area" aria-hidden="true" />
      </div>
      {/* Rendered after the map so the pill paints over the canvas while still
          sitting under the map controls and their tooltips (see .recording-dock). */}
      {isRecordingStarted && (
        <div className={`recording-dock${idMapStyle === "rontomap_streets_dark" ? " path-actions-dark" : ""}`}>
          <div className="route-info">
            <span>{formatRecordingDuration(recordingElapsed)}</span>
            <span className="route-info-separator">&middot;</span>
            <span>{formatDistance(recordingDistance)}</span>
            <ActionIconButton
              className="rec-eye-btn"
              label={isRecordingPathHidden ? "Show Recording Path" : "Hide Recording Path"}
              ariaLabel={isRecordingPathHidden ? "Show recording path" : "Hide recording path"}
              onClick={handleToggleRecordingPathVisible}
            >
              <IonIcon icon={isRecordingPathHidden ? eyeOffOutline : eyeOutline} />
            </ActionIconButton>
            {isRecordingPaused ? (
              <>
                <ActionIconButton
                  className="rec-resume-btn"
                  label="Resume Recording"
                  ariaLabel="Resume recording"
                  onClick={handleResumeRecording}
                >
                  <IonIcon icon={playOutline} />
                </ActionIconButton>
                <ActionIconButton
                  className="rec-stop-btn"
                  label="Stop Recording"
                  ariaLabel="Stop recording"
                  onClick={handleStopPathRecording}
                >
                  <IonIcon icon={stopOutline} />
                </ActionIconButton>
              </>
            ) : (
              <ActionIconButton
                className="rec-pause-btn"
                label="Pause Recording"
                ariaLabel="Pause recording"
                onClick={handlePauseRecording}
              >
                <IonIcon icon={pauseOutline} />
              </ActionIconButton>
            )}
          </div>
        </div>
      )}
    </PageFixedLayout>
  );
}
