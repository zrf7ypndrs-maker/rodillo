// @ts-check
// The sign-in page at the root (src/pages.js signInPage): words from signin-view.js, then Continue with Google,
// back to the root, which serves the app once the session cookie is there.
import { signInView } from './signin-view.js';

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const params = new URLSearchParams(location.search);

/** @param {string} text */
function showError(text) {
  $('signin-error').textContent = text;
  $('signin-error').hidden = !text;
}

const v = signInView({ signin: params.get('signin'), error: params.get('error') });
$('title').textContent = v.title;
$('body').textContent = v.body;
showError(v.error);
if (params.has('signin') || params.has('error')) history.replaceState(null, '', '/');

const btn = /** @type {HTMLButtonElement} */ ($('signin'));
btn.addEventListener('click', async () => {
  btn.disabled = true;
  try {
    const r = await fetch('/api/auth/sign-in/social', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: '/?signin=done', errorCallbackURL: '/?signin=failed' }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.url) { location.href = j.url; return; }
  } catch { /* shown below */ }
  showError("Google sign-in didn't start. Try again.");
  btn.disabled = false;
});
