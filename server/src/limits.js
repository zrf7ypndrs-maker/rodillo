// @ts-check
// Request limits of the data API (server/API.md, "Batches"). Set from the free plan's 10 ms CPU per request:
// parsing, checking, summarizing and re-serializing rides costs about 12 ms per MB of ride JSON (test/worker.mjs
// measures it), and the session check 1 to 2 ms more. The client reads these from GET /api/me and packs saves to fit.

/** @type {import('./types.js').Limits} */
export const LIMITS = Object.freeze({
  rideBytes: 384 * 1024, // one ride alone: about 4 h recorded in the app, 7 h imported (fewer streams)
  batchBytes: 256 * 1024, // a save of two or more rides: about 3 one-hour rides
  batchRides: 10, // one D1 statement each, in one batch
  deleteIds: 50, // one DELETE ... IN (...): D1 allows 100 bound values per statement
  docBytes: 512 * 1024,
  notesBytes: 256 * 1024,
  photoBytes: 256 * 1024, // one bike photo (WebP): today's are 70 to 86 KB; decoding 256 KB of base64 is about 2 ms (test/worker.mjs)
});

/** Longest power stream accepted: 24 h at 1 Hz. */
export const MAX_SAMPLES = 86_400;
