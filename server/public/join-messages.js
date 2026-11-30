// @ts-check
// What the /join page says, as a pure function of what it knows (tested in test/join.mjs).
// `status` comes from GET /api/invite, from a refused sign-in start, or from ?error= after Google sends the rider
// back (Better Auth puts the create-user hook's code there: invite_used, invite_wrong_email, ...).

/**
 * @typedef {object} JoinView
 * @property {'ready' | 'problem' | 'info' | 'done' | 'idle'} tone   problem gets a red dot; info (no code yet) doesn't
 * @property {string} title
 * @property {string} body
 * @property {boolean} google   show Continue with Google (with the code)
 * @property {boolean} signIn   show "Already have an account? Sign in"
 * @property {boolean} field    show the code field
 * @property {boolean} [open]   show Open Rodillo (the app at the root)
 */

const ASK = 'Ask for a new invite.';

/** @type {Record<string, Omit<JoinView, 'tone'>>} */
const PROBLEMS = {
  missing: {
    title: 'You need an invite',
    body: 'Rodillo is invite-only. Type the code from your invite, or open the link it came with.',
    google: false, signIn: true, field: true,
  },
  unknown: {
    title: "That code doesn't work",
    body: 'Check it against your invite: 8 letters and numbers, like K7M2-QX9P.',
    google: false, signIn: true, field: true,
  },
  used: {
    title: 'This invite was already used',
    body: `If you used it, you already have an account: sign in. Otherwise: ${ASK.toLowerCase()}`,
    google: false, signIn: true, field: true,
  },
  expired: {
    title: 'This invite has expired',
    body: `Invites last 14 days. ${ASK}`,
    google: false, signIn: true, field: true,
  },
  revoked: {
    title: 'This invite was cancelled',
    body: ASK,
    google: false, signIn: true, field: true,
  },
  wrong_email: {
    title: 'Wrong Google account',
    body: 'This invite is for a different Google address. Continue with Google again and pick the account the invite was sent to.',
    google: true, signIn: false, field: false,
  },
  too_many: {
    title: 'Too many tries',
    body: 'Too many wrong codes came from this network. Wait an hour, then try again.',
    google: false, signIn: true, field: false,
  },
  account_paused: {
    title: 'Your account is paused',
    body: 'Contact Agustín at agustin.lagoscharme@gmail.com. Your rides and plan are kept.',
    google: false, signIn: false, field: false,
  },
  failed: {
    title: "Google sign-in didn't finish",
    body: 'Nothing was created. Try again.',
    google: true, signIn: true, field: false,
  },
};

/**
 * @param {{ status?: string | null, error?: string | null, bound?: boolean, code?: string | null, done?: boolean, email?: string | null }} s
 * @returns {JoinView}
 */
export function joinView({ status = null, error = null, bound = false, code = null, done = false, email = null }) {
  if (done) {
    return {
      tone: 'done', title: "You're in",
      body: `${email ? `Signed in as ${email}. ` : ''}Rodillo is ready.`,
      google: false, signIn: false, field: false, open: true,
    };
  }
  const why = error ? (error.startsWith('invite_') ? error.slice(7) : PROBLEMS[error] ? error : 'failed') : status;
  if (why && why !== 'ok') return { tone: why === 'missing' ? 'info' : 'problem', ...(PROBLEMS[why] ?? PROBLEMS.failed) };
  if (why === 'ok' && code) {
    return {
      tone: 'ready', title: "You're invited",
      body: `Invite ${code} is ready. Continue with Google to create your Rodillo account.${bound ? ' Use the Google account the invite was sent to.' : ''}`,
      google: true, signIn: false, field: false,
    };
  }
  return { tone: 'idle', title: 'Checking your invite', body: '', google: false, signIn: false, field: false };
}
