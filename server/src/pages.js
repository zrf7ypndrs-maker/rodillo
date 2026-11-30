// @ts-check
// The /admin page shells, rendered by the Worker after it has checked the session and the role, and the sign-in page
// the root serves without a session (signInPage).
// They are not static assets on purpose: /admin has no file, so the request always reaches the Worker, and only an
// admin gets the admin page. The words and the browser code are in public/admin.js and public/admin-view.js
// (static, harmless without an admin session: every endpoint checks the role again).

const HEAD = (/** @type {string} */ title) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex">
  <meta name="theme-color" content="#eceeeb" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#050606" media="(prefers-color-scheme: dark)">
  <title>${title}</title>
  <link rel="icon" href="/icons/favicon.svg" type="image/svg+xml">
  <link rel="preload" href="/fonts/archivo.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/admin.css">
</head>`;

const BRAND = '<div class="brand"><span class="logo"></span>rodillo<span class="tag">Admin</span></div>';

/** The admin page: create an invite, the list. Filled in by /admin.js. */
export function adminPage() {
  return `${HEAD('Rodillo admin')}
<body data-page="admin">
  <main>
    ${BRAND}
    <section class="card" aria-labelledby="new-title">
      <h1 id="new-title">New invite</h1>
      <form id="create" novalidate>
        <label class="field">
          <span>Email <em>optional</em></span>
          <input id="email" name="email" type="email" inputmode="email" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Any Google account">
        </label>
        <fieldset class="field">
          <legend>Expires in</legend>
          <div class="seg" role="radiogroup">
            <label><input type="radio" name="days" value="3"><span>3 days</span></label>
            <label><input type="radio" name="days" value="7"><span>7 days</span></label>
            <label><input type="radio" name="days" value="14" checked><span>14 days</span></label>
            <label><input type="radio" name="days" value="30"><span>30 days</span></label>
          </div>
        </fieldset>
        <p class="error" id="create-error" role="alert" hidden></p>
        <button class="primary" id="create-btn" type="submit">Create invite</button>
      </form>
    </section>
    <section class="card fresh" id="fresh" aria-live="polite" hidden></section>
    <div class="list-head">
      <h2>Riders</h2>
      <span class="count" id="rider-count"></span>
    </div>
    <p class="note" id="rider-note" role="status">Loading</p>
    <ul class="list" id="riders"></ul>
    <div class="list-head">
      <h2>Invites</h2>
      <span class="count" id="count"></span>
    </div>
    <p class="note" id="list-note" role="status">Loading</p>
    <ul class="list" id="list"></ul>
  </main>
  <div class="toast" id="toast" role="status" aria-live="polite"></div>
  <script type="module" src="/admin.js"></script>
</body>
</html>`;
}

/**
 * The plain page everyone else gets. Signed out: a Sign in with Google button that comes back to /admin.
 * @param {{ signedIn: boolean, email?: string | null }} o
 */
export function notAllowedPage({ signedIn, email = null }) {
  const body = signedIn
    ? `<h1>Not allowed</h1>
      <p>This page is only for the Rodillo admin${email ? `. You're signed in as ${escapeHtml(email)}` : ''}.</p>
      <a class="button" href="/">Open Rodillo</a>`
    : `<h1>Not allowed</h1>
      <p>This page is only for the Rodillo admin. Sign in to continue.</p>
      <p class="error" id="signin-error" role="alert" hidden></p>
      <button class="primary" id="signin" type="button">Continue with Google</button>`;
  return `${HEAD('Not allowed')}
<body data-page="${signedIn ? 'denied' : 'signin'}">
  <main class="narrow">
    ${BRAND}
    <section class="card">
      ${body}
    </section>
  </main>
  ${signedIn ? '' : '<script type="module" src="/admin.js"></script>'}
</body>
</html>`;
}

/**
 * The app's HTML: only these paths reach the Worker before the static files (wrangler.toml run_worker_first; the
 * Worker test checks the two lists match). JS, CSS, fonts, sounds and the workouts stay plain static files.
 */
export const APP_PAGES = ['/', '/index.html', '/index'];

/**
 * Public pages that reach the Worker first only so another address (workers.dev) is sent to rodillo.app (launch
 * session 7): on rodillo.app itself the Worker hands them straight to the static files, with no session check.
 */
export const PUBLIC_PAGES = ['/join', '/join.html', '/privacy', '/privacy.html'];

/** wrangler.toml's run_worker_first: the app's pages, then the public ones (a Worker test checks they match). */
export const WORKER_FIRST = [...APP_PAGES, ...PUBLIC_PAGES];

/**
 * Where a request on another address belongs (launch session 7): rodillo.app is the one address, so sign-in cookies
 * live on one host. The same path and query on the canonical origin, or null when the request is already there. Pure.
 * @param {string} url the request's URL @param {string | undefined} base BETTER_AUTH_URL, e.g. https://rodillo.app
 */
export function canonicalUrl(url, base) {
  if (!base) return null;
  const u = new URL(url), b = new URL(base);
  if (u.host === b.host) return null;
  return `${b.origin}${u.pathname}${u.search}`;
}

const GOOGLE = '<svg class="g" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.6 12.23c0-.68-.06-1.36-.18-2.02H12v3.83h5.39a4.6 4.6 0 0 1-2 3.02v2.5h3.23c1.9-1.74 2.98-4.3 2.98-7.33Z"/><path fill="currentColor" opacity=".8" d="M12 22c2.7 0 4.96-.9 6.62-2.43l-3.23-2.5c-.9.6-2.04.95-3.39.95-2.6 0-4.8-1.76-5.6-4.12H3.08v2.58A10 10 0 0 0 12 22Z"/><path fill="currentColor" opacity=".6" d="M6.4 13.9a6 6 0 0 1 0-3.8V7.52H3.08a10 10 0 0 0 0 8.96L6.4 13.9Z"/><path fill="currentColor" opacity=".7" d="M12 5.98c1.47 0 2.79.5 3.83 1.5l2.86-2.86A9.6 9.6 0 0 0 12 2a10 10 0 0 0-8.92 5.52L6.4 10.1C7.2 7.74 9.4 5.98 12 5.98Z"/></svg>';

/**
 * The page at the root for anyone without a session (launch session 5: the whole app is behind sign-in). No app
 * screens, no demo: the logo, invite-only, Continue with Google, and a line for people with an invite link. The
 * words are filled in by /signin.js from /signin-view.js (they depend on ?signin= and ?error=); the defaults here
 * are the same words, so the page reads right before the script runs.
 */
export function signInPage() {
  return `${HEAD('Rodillo')}
<body data-page="app-signin">
  <main class="narrow">
    <div class="brand"><span class="logo"></span>rodillo</div>
    <section class="card">
      <h1 id="title">Rodillo is invite-only</h1>
      <p id="body">Sign in with the Google account you joined with.</p>
      <p class="error" id="signin-error" role="alert" hidden></p>
      <button class="primary" id="signin" type="button">${GOOGLE}<span>Continue with Google</span></button>
    </section>
    <p class="foot">Got an invite link? Open it to join. <a href="/privacy">Privacy</a></p>
  </main>
  <script type="module" src="/signin.js"></script>
</body>
</html>`;
}

/**
 * What a paused rider sees after Continue with Google (launch session 6): a plain page, not an error. There is no
 * session to sign out of (pausing ended them all), so the way out is another Google account: the button starts
 * Continue with Google again (Google asks which account), and /signin.js takes ?error= off the address so a reload
 * shows the sign-in page. The admin's Resume lets them sign in again from the root.
 */
export function pausedPage() {
  return `${HEAD('Rodillo')}
<body data-page="paused">
  <main class="narrow">
    <div class="brand"><span class="logo"></span>rodillo</div>
    <section class="card">
      <h1>Your account is paused</h1>
      <p>Contact Agustín at <a href="mailto:agustin.lagoscharme@gmail.com">agustin.lagoscharme@gmail.com</a>. Your rides and plan are kept.</p>
      <p class="error" id="signin-error" role="alert" hidden></p>
      <button class="ghost-wide" id="signin" type="button">${GOOGLE}<span>Use another Google account</span></button>
    </section>
    <p class="foot"><a href="/privacy">Privacy</a></p>
  </main>
  <script type="module" src="/signin.js"></script>
</body>
</html>`;
}

/** @param {string} s */
export function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** Headers for both pages: never cached, never framed, scripts and styles from this origin only. */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
