// For `npm run typecheck` only. src/summary.js imports the app's js/stats.js and js/zones.js so ride summaries match
// the app exactly; their JSDoc types reach js/types.js, which names a few browser types the Worker doesn't have.
// Names only, no members: no Worker code may use them (the Worker has no DOM).
interface HTMLElement {}
interface HTMLInputElement extends HTMLElement {}
interface PointerEvent extends Event {}
interface AudioContext {}
