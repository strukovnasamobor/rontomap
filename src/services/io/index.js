/**
 * @typedef {import('./types').RontoFeatureCollection} RontoFeatureCollection
 * @typedef {import('./types').FormatId} FormatId
 * @typedef {import('./types').ExportScope} ExportScope
 */

import { detectFormat } from "./detect";
import { pickFile, saveFile } from "./filePicker";
import { toRonto as rontoToRonto, fromRonto as rontoFromRonto, scopeData } from "./converters/rontoJson";
import { toRonto as geoJsonToRonto, fromRonto as geoJsonFromRonto } from "./converters/geoJson";
import { toRonto as gpxToRonto, fromRonto as gpxFromRonto } from "./converters/gpx";
import { toRonto as kmlToRonto, fromRonto as kmlFromRonto } from "./converters/kml";

// Re-export for Map.jsx integration
export { collectFeatures, collectMarker, collectPath, materializeFeatures } from "./converters/rontoJson";

const importers = {
  rontoJson: rontoToRonto,
  geoJson: geoJsonToRonto,
  gpx: gpxToRonto,
  kml: kmlToRonto,
  fit: null, // lazy-loaded
};

const exporters = {
  rontoJson: rontoFromRonto,
  geoJson: geoJsonFromRonto,
  gpx: gpxFromRonto,
  kml: kmlFromRonto,
};

const MIME_TYPES = {
  // application/json, not octet-stream: this is what the phone records in
  // MediaStore when the file is saved, and what a file manager hands on when
  // the file is opened or shared. A type nothing recognises is how a file ends
  // up unopenable (see EXTENSIONS below).
  rontoJson: "application/json",
  geoJson: "application/geo+json",
  gpx: "application/gpx+xml",
  kml: "application/vnd.google-earth.kml+xml",
  fit: "application/vnd.ant.fit",
};

const EXTENSIONS = {
  // ".ronto.json", not ".rontojson": Android resolves a file's type from its
  // extension through a fixed table, and ".rontojson" is not in it and never
  // will be. Samsung My Files then sends its open intent with an EMPTY type
  // ("unsupported file type extension : rontojson, mimeType :"), which matches
  // no intent filter that can be written, and the phone answers "no app can
  // open this file type" - with RontoMap installed and able to read it.
  // Ending in ".json" is typed as application/json by every file manager, and
  // the "ronto" still says whose file it is. Files already saved as
  // ".rontojson" keep importing (see detect.js).
  rontoJson: ".ronto.json",
  // ".geo.json" for the same reason, confirmed on a phone: Samsung My Files
  // answers ".geojson" with "unsupported file type extension : geojson,
  // mimeType :" and then cannot open it, while ".json" is typed
  // application/json and opens. RFC 7946 names ".json" as GeoJSON's extension
  // and ".geojson" only as a convention, so this stays within the spec, and
  // the file still says what it is. The MIME we write is unchanged and still
  // application/geo+json. ".gpx" and ".kml" are left alone: the system knows
  // them (it corrects .gpx to application/gpx+xml by itself).
  geoJson: ".geo.json",
  gpx: ".gpx",
  kml: ".kml",
  fit: ".fit",
};

/**
 * Open file picker, detect format, and convert to RontoJSON.
 * @returns {Promise<{data: RontoFeatureCollection, format: FormatId}>}
 */
export async function importFeatures() {
  const { name, content } = await pickFile();

  const format = detectFormat(name, content);
  if (!format) throw new Error("Unrecognized file format. Supported: JSON, GeoJSON, GPX, KML, FIT.");

  let data;
  if (format === "fit") {
    const { toRonto: fitToRonto } = await import("./converters/fit");
    data = await fitToRonto(content);
  } else {
    const importer = importers[format];
    if (!importer) throw new Error(`Import not supported for format: ${format}`);
    data = importer(content, name);
  }

  if ((!data.markers || data.markers.length === 0) && (!data.paths || data.paths.length === 0)) {
    throw new Error("No features found in the file.");
  }

  return { data, format };
}

/**
 * Import from raw content (used when the app is opened with a file).
 * @param {string} name - file name
 * @param {string|ArrayBuffer} content - file content
 * @returns {Promise<{data: RontoFeatureCollection, format: FormatId}>}
 */
export async function importFromContent(name, content) {
  const format = detectFormat(name, content);
  if (!format) throw new Error("Unrecognized file format. Supported: JSON, GeoJSON, GPX, KML, FIT.");

  let data;
  if (format === "fit") {
    const { toRonto: fitToRonto } = await import("./converters/fit");
    data = await fitToRonto(content);
  } else {
    const importer = importers[format];
    if (!importer) throw new Error(`Import not supported for format: ${format}`);
    data = importer(content, name);
  }

  if ((!data.markers || data.markers.length === 0) && (!data.paths || data.paths.length === 0)) {
    throw new Error("No features found in the file.");
  }

  return { data, format };
}

/**
 * Convert features to the chosen format and trigger a file download.
 * @param {RontoFeatureCollection} data
 * @param {FormatId} format
 * @param {ExportScope} scope
 * @param {string} [baseName="rontomap"] - base filename without extension
 */
export async function exportFeatures(data, format, scope, baseName = "rontomap") {
  const scoped = scopeData(data, scope);

  if ((!scoped.markers || scoped.markers.length === 0) && (!scoped.paths || scoped.paths.length === 0)) {
    throw new Error("No features to export.");
  }

  if (format === "fit") {
    const { fromRonto: fitFromRonto } = await import("./converters/fit");
    const blob = fitFromRonto(scoped, scope);
    const fileName = `${baseName}${EXTENSIONS[format]}`;
    return await saveFile(fileName, blob, MIME_TYPES[format]);
  }

  const exporter = exporters[format];
  if (!exporter) throw new Error(`Export not supported for format: ${format}`);

  const content = exporter(scoped, scope);
  const fileName = `${baseName}${EXTENSIONS[format]}`;
  const mimeType = MIME_TYPES[format];

  return await saveFile(fileName, content, mimeType);
}
