// @ts-check
// What the sign-in page at the root says (launch session 5: the whole app is behind sign-in), as a pure function of
// the address it was opened at (tested in test/unit.mjs). The Worker serves that page instead of the app to anyone
// without a session; Google sends riders back to /?signin=done or /?signin=failed&error=<code>.

/**
 * @typedef {object} SignInView
 * @property {string} title
 * @property {string} body
 * @property {string} error  shown under the button in the problem color ('' = none)
 */

const TITLE = 'Rodillo is invite-only';
const BODY = 'Sign in with the Google account you joined with.';

/**
 * @param {{ signin?: string | null, error?: string | null }} q  the page's ?signin= and ?error=
 * @returns {SignInView}
 */
export function signInView({ signin = null, error = null } = {}) {
  if (signin === 'failed' || error) {
    if (error === 'account_paused') return { title: 'Your account is paused', body: 'Contact Agustín at agustin.lagoscharme@gmail.com. Your rides and plan are kept.', error: '' };
    if (error && error.startsWith('invite_')) {
      return { title: TITLE, body: BODY, error: "This Google account isn't in Rodillo yet. Open the link in your invite to join, or pick the account you joined with." };
    }
    return { title: TITLE, body: BODY, error: "Google sign-in didn't finish. Try again." };
  }
  // Back from Google with a session would have been served the app: this browser didn't keep the cookie.
  if (signin === 'done') return { title: TITLE, body: BODY, error: "Signed in, but this browser didn't keep it. Allow cookies for this site and try again." };
  return { title: TITLE, body: BODY, error: '' };
}
