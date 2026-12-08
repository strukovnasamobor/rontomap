/**
 * @typedef {Object} RontoFeatureCollection
 * @property {RontoMarker[]} markers
 * @property {RontoPath[]} paths
 * @property {RontoCollection[]} [collections] - the folder tree the payload
 *   carries, when it carries one. Ids are minted per payload (c1, c2...) and a
 *   feature's collectionId can only point inside the same payload.
 * @property {RontoCamera} [camera]
 */

/**
 * @typedef {Object} RontoCamera
 * @property {[number, number]} center - [lng, lat]
 * @property {number} zoom
 * @property {number} [bearing]
 * @property {number} [pitch]
 */

/**
 * @typedef {Object} RontoMarker
 * @property {string} id
 * @property {string} name
 * @property {[number, number]} pos - [lat, lng]
 * @property {string} [description]
 * @property {string} [collectionId] - the folder this marker is filed in, as a
 *   minted id from the same payload's collections. Absent means the payload's
 *   top level.
 */

/**
 * @typedef {Object} RontoPath
 * @property {string} id
 * @property {RontoCoord[]} coords
 * @property {string} [name]
 * @property {boolean} [isCircuit]
 * @property {boolean} [closingForced]
 * @property {boolean} [isRoute]
 * @property {boolean} [isTrack]
 * @property {"car"|"bike"|"foot"} [roadSnap]
 * @property {RontoSnappedSegment[]} [snappedSegments]
 * @property {RontoSight[]} [sights]
 * @property {string} [description]
 * @property {RontoTrace[]} [traces] - persistence only; never emitted by collectFeatures
 * @property {"car"|"bike"|"foot"} [pathRecordingMode] - the mode a track was recorded in. A
 *   label for the icon and info line only, never routed geometry — unlike roadSnap.
 *   Persistence only; never emitted by collectFeatures
 * @property {string} [collectionId] - the folder this path is filed in, as a minted
 *   id from the same payload's collections. Absent means the payload's top level.
 * @property {RontoElevation & {key: string}} [elevation] - computed from the path's
 *   line; key names that geometry, so an edit recomputes it. Persistence only;
 *   never emitted by collectFeatures
 */

/**
 * One completed trace of a path. durationMs is stored rather than derived: it
 * excludes the time the trace spent paused, so it is not finishedAt - startedAt.
 *
 * @typedef {Object} RontoTrace
 * @property {string} id
 * @property {string} [name] - defaults to the date it was walked (yyyy-mm-dd); the user can rename it
 * @property {number} startedAt - epoch ms
 * @property {number} finishedAt - epoch ms
 * @property {number} durationMs
 * @property {"foot"|"bike"|"car"} [mode] - how the path was snapped when traced
 * @property {Array<[number, number]>} [samples] - [metres along the path, moving
 *   seconds] about every 10 m, for the record's pace chart. A shared trace link
 *   carries them flat, as samplesFlat (Firestore holds no nested arrays)
 */

/**
 * Elevation along a path (see services/elevation.js), from the terrain model.
 * Metres, rounded.
 *
 * @typedef {Object} RontoElevation
 * @property {"terrain"} source
 * @property {number} ascent - total climb, counted with 3 m hysteresis
 * @property {number} descent
 * @property {number} min
 * @property {number} max
 * @property {Array<[number, number]>} profile - [distance along the path, elevation], at most 200 points
 */

/**
 * @typedef {Object} RontoCoord
 * @property {number} long - longitude
 * @property {number} lat - latitude
 * @property {boolean} [force]
 */

/**
 * @typedef {Object} RontoSnappedSegment
 * @property {"snapped"|"offset"|"direct"|"fallback"} type
 * @property {{lng: number, lat: number}[]} coords
 */

/**
 * @typedef {Object} RontoSight
 * @property {number} segmentIndex
 * @property {number} t
 * @property {string} [name]
 * @property {string} [description]
 */

/**
 * A feature collection (folder) as shown in the features list. Folders nest to
 * any depth, and the tree is one pointer per child (parentId) for the same
 * reason membership is one pointer per feature (collectionId): neither a
 * deleted parent nor a deleted feature can leave a dangling list behind, and
 * an unresolvable pointer degrades to the root rather than to something no
 * list can reach.
 *
 * @typedef {Object} RontoCollection
 * @property {string} id
 * @property {string} [parentId] - the containing collection; absent means the
 *   payload's (or the blob's) top level.
 * @property {string} [name]
 * @property {boolean} [hidden]
 * @property {string} [description]
 * @property {number} [createdAt]
 * @property {{kind: "link"|"file", label: string, returnTo?: string}} [openedSource] -
 *   blob only: marks the one root folder holding a link or file the app was
 *   opened with, shown in place of the root until it is imported, discarded or
 *   the next one replaces it. returnTo is the folder id that was open before,
 *   which "Discard and return" goes back to
 */

/**
 * The saved-features localStorage blob (key: rontomap_saved_features).
 *
 * Close to RontoFeatureCollection, now that folders ARE interchanged, but not
 * the same: the blob keeps what only this app can use - traces, hidden flags,
 * recording modes, real feature ids - while a payload re-mints its ids and
 * leaves those out.
 *
 * Folders travel in RontoJSON alone. GPX 1.1 and FIT have no folder concept at
 * all, GeoJSON cannot nest (it records each feature's folder path as a
 * property instead), and KML could use <Folder> but its writer emits a flat
 * document - so a collection may only be exported as RontoJSON or GeoJSON.
 *
 * @typedef {Object} RontoSavedBlob
 * @property {RontoMarker[]} markers
 * @property {RontoPath[]} paths
 * @property {RontoCollection[]} [collections]
 */

/**
 * @typedef {"rontoJson"|"geoJson"|"gpx"|"kml"|"fit"} FormatId
 */

/**
 * @typedef {Object} ExportScope
 * @property {"all"|"marker"|"path"|"collection"} type - "collection" arrives
 *   already narrowed by the collector; scopeData passes it through, and throws
 *   on a type it does not know rather than quietly exporting everything
 * @property {RontoMarker} [marker] - when type is "marker"
 * @property {RontoPath} [path] - when type is "path"
 */
