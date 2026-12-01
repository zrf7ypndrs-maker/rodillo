// @ts-check
// The pages of /oauth/authorize (src/oauth.js, launch session 8): connecting an AI app to Rodillo.
// Signed out: Continue with Google, back to the same authorize address. Signed in: Approve or Cancel, sent to
// /oauth/decision with the page's signed ticket; the answer says where the browser goes next (back to the AI app).
const $ = (/** @type {string} */ id) => /** @type {HTMLElement | null} */ (document.getElementById(id));

/** @param {string} text */
function showError(text) {
  const e = $('consent-error');
  if (!e) return;
  e.textContent = text;
  e.hidden = !text;
}

const signin = /** @type {HTMLButtonElement | null} */ ($('signin'));
if (signin) {
  signin.addEventListener('click', async () => {
    signin.disabled = true;
    try {
      const back = signin.dataset.back || '/';
      const r = await fetch('/api/auth/sign-in/social', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'google', callbackURL: back, errorCallbackURL: '/?signin=failed' }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.url) { location.href = j.url; return; }
    } catch { /* shown below */ }
    showError("Google sign-in didn't start. Try again.");
    signin.disabled = false;
  });
}

/** @param {boolean} approve */
async function decide(approve) {
  const ticket = /** @type {HTMLInputElement | null} */ ($('ticket'))?.value;
  for (const id of ['approve', 'deny']) { const b = /** @type {HTMLButtonElement | null} */ ($(id)); if (b) b.disabled = true; }
  try {
    const r = await fetch('/oauth/decision', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, approve }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.redirect) { location.href = j.redirect; return; }
    showError(j.why || (r.status === 401 ? 'You were signed out. Start connecting again from your AI app.' : "That didn't work. Try again."));
  } catch { showError("Couldn't reach Rodillo. Check the connection and try again."); }
  for (const id of ['approve', 'deny']) { const b = /** @type {HTMLButtonElement | null} */ ($(id)); if (b) b.disabled = false; }
}
$('approve')?.addEventListener('click', () => decide(true));
$('deny')?.addEventListener('click', () => decide(false));
