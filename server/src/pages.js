// @ts-check
// The /admin page shells, rendered by the Worker after it has checked the session and the role.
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
