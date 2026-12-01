// @ts-check
// Shared shapes of the data API (server/API.md). Types only: JSDoc @typedef, nothing runs.
// Ride and plan shapes are the app's own (js/types.js): the API stores and returns them unchanged.

/** @typedef {import('../../js/types.js').RideDoc} RideDoc */
/** @typedef {import('../../js/types.js').RideSummary} RideSummary */

/** @typedef {'plan' | 'workouts' | 'mine' | 'notes'} DocName A versioned document (D1 `docs`). */

/**
 * @typedef {object} Limits What one request may carry (GET /api/me and every 413 answer).
 * @property {number} rideBytes   one ride file, JSON characters
 * @property {number} batchBytes  a save of more than one ride, whole body
 * @property {number} batchRides  rides in one save
 * @property {number} deleteIds   ids in one delete
 * @property {number} docBytes    plan, workouts, mine
 * @property {number} notesBytes  notes
 * @property {number} photoBytes  one bike photo, image bytes
 */

/**
 * @typedef {object} PreparedRide A ride checked and summarized, ready for R2 and D1 (prepareRides()).
 * @property {string} id
 * @property {number} startedAt  Unix ms
 * @property {number} durationS
 * @property {number | null} tss
 * @property {string} file       the ride file as stored in R2 (JSON, with the server's summary)
 * @property {string} summary    the index entry (JSON)
 * @property {string | null} print the import's fingerprint of the ride file (POST /api/import/rides), else null
 */

/**
 * @typedef {object} Route What a request asks for (routeOf()).
 * @property {'me' | 'index' | 'ride' | 'save' | 'delete' | 'getDoc' | 'putDoc' | 'photo' | 'putPhoto' | 'deleteAccount' | 'importPrints' | 'importRides' | 'connections' | 'disconnect'} op
 * @property {'read' | 'write'} kind
 * @property {string} [id]      ride id (op 'ride')
 * @property {DocName} [name]   doc (ops 'getDoc', 'putDoc')
 * @property {string} [model]   bike model id (ops 'photo', 'putPhoto')
 */

/** @typedef {{ user: { id: string, email: string, name?: string | null, image?: string | null } }} SessionLike */
/** @typedef {(headers: Headers) => Promise<SessionLike | null>} GetSession */

export {};
