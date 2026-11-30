// @ts-check
// Pure rules for this device's copy of the rider's data: where the ride page reads a ride from, what a delete removes,
// which local recordings can go, and what a change of account on this browser means. The data itself goes through
// the Rodillo API (js/api-sync.js, since launch session 4; GitHub's rodillo-data before).

// A ride recorded on this device stays here only until the server has it (Nov 20, Agustín: "shouldn't the app
// always read from the repo?"). After that the server is the source: the ride page reads it, and the full local
// recording is removed once it's KEEP_SYNCED_DAYS old, so a stale copy can't hide a fix made there.
export const KEEP_SYNCED_DAYS = 3;

/** Where the ride page reads a ride from, in order: unsynced (or demo / interrupted) = this device first, else the server. */
export function rideSources(local) {
  const mine = local && (!local.synced || local.demo || local.status !== 'done');
  return mine ? ['local', 'cache', 'remote'] : ['remote', 'cache', 'local'];
}

/**
 * What deleting a ride removes, and what the confirm says (Nov 25, Agustín: "why is there no option to delete
 * sessions?"). This device's recording and cached copy always go; the account's copy too when signed in and the ride
 * is there or on its way (synced, in the server's index, or a push in flight). Demo rides never leave the device.
 * @param {{ demo?: boolean, synced?: boolean, inIndex?: boolean, pushing?: boolean, signedIn?: boolean }} r
 */
export function deleteScope({ demo, synced, inIndex, pushing, signedIn }) {
  const remote = !!signedIn && !demo && !!(synced || inIndex || pushing);
  return { remote, text: remote ? 'It will be deleted here and from your synced history in Rodillo.' : 'It will be deleted from this device.' };
}

/**
 * Local recordings of rides deleted on another device (Nov 25: deleted on the phone, still listed as "not synced" on the
 * laptop). They were pushed to account `who` (its user id) but its index, fetched just now, no longer has them. A
 * recording pushed to another account, or with no `syncedTo`, is never dropped. One pushed in the last `graceMin`
 * minutes stays: an index read can start just before the push lands.
 * @param {import('./types.js').LocalRide[]} list
 * @param {string[]} remoteIds
 * @param {string} who
 */
export function deletedElsewhere(list, remoteIds, who, now = Date.now(), graceMin = 10) {
  const inIndex = new Set(remoteIds);
  return list.filter((r) => r.status === 'done' && r.synced && !r.demo && r.summary?.id && !inIndex.has(r.summary.id)
    && !!who && r.syncedTo === who && now - (r.syncedAt || 0) > graceMin * 6e4).map((r) => r.id);
}

/**
 * What a signed-in /api/me means for this browser's copy (launch session 4): 'new' = nobody was signed in here, 'same'
 * = the account it has (maybe back from an ended session), 'other' = someone else's data is here and must go first.
 * @param {{ id?: string } | null} here the account this browser had (`rodillo.account`)
 * @param {{ id: string }} me
 * @returns {'new' | 'same' | 'other'}
 */
export function accountChange(here, me) {
  if (!here?.id) return 'new';
  return here.id === me.id ? 'same' : 'other';
}

/** Local ride ids (keys) safe to drop: done, synced, in the server's index and older than KEEP_SYNCED_DAYS. */
export function syncedToPrune(list, remoteIds, now = Date.now(), days = KEEP_SYNCED_DAYS) {
  const inRepo = new Set(remoteIds);
  return list.filter((r) => r.status === 'done' && r.synced && !r.demo && r.summary?.id && inRepo.has(r.summary.id)
    && now - (Date.parse(r.summary.start) || r.id) > days * 864e5).map((r) => r.id);
}

/**
 * What the account row says, from who is signed in here (`rodillo.account`). Pure.
 * @param {import('./types.js').Account | null} a
 * @returns {{ state: 'in' | 'ended' | 'out', who: string, button: string, note: string }}
 */
export function accountRow(a) {
  if (!a) return { state: 'out', who: '', button: 'Continue with Google', note: 'Rodillo is invite-only: new riders join with the link in their invite.' };
  const who = a.email || a.name || 'your account';
  return a.expired
    ? { state: 'ended', who, button: 'Sign in again', note: 'Your session ended. Everything on this browser is kept until you sign in.' }
    : { state: 'in', who, button: 'Sign out', note: '' };
}

/**
 * Where Sign out leaves the rider (launch session 5): the sign-in page (the page loads again and the Worker serves it
 * without a session), unless a ride is in progress: that one stays on screen until it ends. Pure.
 * @param {{ riding: boolean }} st @returns {'signin' | 'stay'}
 */
export const afterSignOut = ({ riding }) => (riding ? 'stay' : 'signin');

/** What a sign-in error code from the server (?error=...) means for the rider. Pure. @param {string} code */
export function signInError(code) {
  if (/^invite_/.test(code)) return "This Google account isn't in Rodillo yet. Rodillo is invite-only: open the link in your invite to join.";
  return `Google sign-in didn't finish (${code}). Try again.`;
}

/** At most one session check per this many ms of tapping (launch session 6: a paused or deleted account notices). */
export const RECHECK_MS = 30_000;

/**
 * Whether a tap should ask the server again who is signed in (launch session 6): the admin can pause or delete an
 * account while the app is open, and a rider should see that on their next tap, not on the next reload. Never mid-ride
 * (a ride runs without the network), never signed out, at most once per RECHECK_MS. Pure.
 * @param {{ last: number, now: number, riding: boolean, signedIn: boolean }} st
 */
export function shouldRecheck({ last, now, riding, signedIn }) {
  return signedIn && !riding && now - last >= RECHECK_MS;
}
