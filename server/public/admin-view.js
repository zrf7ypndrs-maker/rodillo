// @ts-check
// What the /admin page says, as pure functions (tested in test/unit.mjs). admin.js only wires the DOM.

/**
 * One invite as /api/admin/invites sends it (same shape as AdminInvite in src/admin.js).
 * @typedef {object} AdminInvite
 * @property {string} code
 * @property {string} link
 * @property {string | null} email
 * @property {'unused' | 'used' | 'expired' | 'revoked'} state
 * @property {number} created_at
 * @property {number} expires_at
 * @property {number | null} used_at
 * @property {string | null} used_by_email
 * @property {string | null} used_by_name
 * @property {number | null} revoked_at
 */
/** @typedef {{ day: (ms: number) => string, dayTime: (ms: number) => string }} Dates  e.g. "Dec 13", "Nov 29, 14:05" */

const DAY = 86_400_000;

export const STATE_LABEL = /** @type {const} */ ({ unused: 'Unused', used: 'Used', expired: 'Expired', revoked: 'Revoked' });

/** Locale dates for the page (the phone's own time zone). @returns {Dates} */
export function localDates(timeZone = undefined) {
  const d = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone });
  const t = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  return { day: (ms) => d.format(ms), dayTime: (ms) => t.format(ms) };
}

/** "in 13 days", "in 1 day", "in under a day". @param {number} expires @param {number} now */
export function expiresIn(expires, now) {
  const left = expires - now;
  if (left < DAY) return 'in under a day';
  const days = Math.max(1, Math.round(left / DAY)); // a fresh 14-day invite says 14, not 13
  return `in ${days} ${days === 1 ? 'day' : 'days'}`;
}

/**
 * The line under an invite's code.
 * @param {AdminInvite} inv @param {number} now @param {Dates} dates
 */
export function detailLine(inv, now, dates) {
  const who = inv.email ? `For ${inv.email}` : 'Any Google account';
  if (inv.state === 'used') {
    const by = inv.used_by_name && inv.used_by_email ? `${inv.used_by_name} (${inv.used_by_email})` : inv.used_by_email || 'a deleted account';
    return `Used by ${by}, ${dates.dayTime(/** @type {number} */ (inv.used_at))}`;
  }
  if (inv.state === 'revoked') return `${who}. Revoked ${dates.day(/** @type {number} */ (inv.revoked_at))}`;
  if (inv.state === 'expired') return `${who}. Expired ${dates.day(inv.expires_at)}`;
  return `${who}. Expires ${expiresIn(inv.expires_at, now)} (${dates.day(inv.expires_at)})`;
}

/** Buttons an invite gets: only an unused one can still be sent or revoked. @param {AdminInvite} inv */
export function actionsFor(inv) {
  return inv.state === 'unused' ? /** @type {const} */ (['copy', 'share', 'revoke']) : /** @type {const} */ ([]);
}

/**
 * What the Share button hands to WhatsApp (or any app): a short line and the link.
 * @param {AdminInvite} inv @param {Dates} dates
 */
export function shareData(inv, dates) {
  return {
    title: 'Rodillo invite',
    text: `You're invited to Rodillo. This link works once, until ${dates.day(inv.expires_at)}:`,
    url: inv.link,
  };
}

/** The share text as one string, for the copy fallback. @param {{ text: string, url: string }} s */
export const shareText = (s) => `${s.text} ${s.url}`;

/** "3 unused of 5". @param {AdminInvite[]} list */
export function countLine(list) {
  if (!list.length) return '';
  const unused = list.filter((i) => i.state === 'unused').length;
  return `${unused} unused of ${list.length}`;
}

/** What to say when a request fails. @param {string | undefined} code @param {number} [status] */
export function errorText(code, status) {
  switch (code) {
    case 'bad_email': return "That email doesn't look right. Leave it empty for any Google account.";
    case 'bad_days': return 'Pick how long the invite lasts.';
    case 'signed_out': return 'You were signed out. Reload the page to sign in again.';
    case 'not_admin': return 'This account is not the admin.';
    case 'not_revocable': return 'This invite was already used or revoked.';
    default: return status ? `Something went wrong (${status}). Try again.` : 'No connection. Try again.';
  }
}
