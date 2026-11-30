// @ts-check
// The /join page: check the invite, then Continue with Google with the code riding along in the OAuth state.
// Words come from join-messages.js (pure, tested); this file only wires the DOM and the three requests.
import { joinView } from './join-messages.js';

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const params = new URLSearchParams(location.search);
let code = params.get('code') || '';

/** @param {import('./join-messages.js').JoinView} v */
function show(v) {
  $('card').dataset.tone = v.tone;
  $('title').textContent = v.title;
  $('body').textContent = v.body;
  $('google').hidden = !v.google;
  $('sign-in').hidden = !v.signIn;
  $('code-form').hidden = !v.field;
  $('open').hidden = !v.open;
  if (v.field) /** @type {HTMLInputElement} */ ($('code')).value = code;
}

/** @param {string} input */
async function check(input) {
  code = input.trim().toUpperCase();
  if (!code) return show(joinView({ status: 'missing' }));
  try {
    const r = await fetch(`/api/invite?code=${encodeURIComponent(code)}`);
    const j = await r.json();
    if (j.status === 'ok') history.replaceState(null, '', `/join?code=${encodeURIComponent(code)}`);
    show(joinView({ status: j.status, bound: j.bound, code }));
  } catch {
    show(joinView({ error: 'failed' }));
  }
}

/** @param {boolean} withCode */
async function google(withCode) {
  /** @type {Record<string, unknown>} */
  const body = {
    provider: 'google',
    callbackURL: '/?signin=done', // straight into the app: first-run setup for a new rider
    errorCallbackURL: withCode && code ? `/join?code=${encodeURIComponent(code)}` : '/join',
  };
  if (withCode && code) body.additionalData = { invite: code };
  const btn = /** @type {HTMLButtonElement} */ ($('google'));
  btn.disabled = true;
  try {
    const r = await fetch('/api/auth/sign-in/social', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.url) { location.href = j.url; return; }
    show(joinView({ error: j.code || 'failed' }));
  } catch {
    show(joinView({ error: 'failed' }));
  }
  btn.disabled = false;
}

async function start() {
  if (params.get('done')) {
    const r = await fetch('/api/auth/get-session').catch(() => null);
    const s = r && r.ok ? await r.json().catch(() => null) : null;
    return show(joinView({ done: true, email: s?.user?.email ?? null }));
  }
  const error = params.get('error');
  if (error) return show(joinView({ error, code }));
  return check(code);
}

$('code-form').addEventListener('submit', (e) => { e.preventDefault(); check(/** @type {HTMLInputElement} */ ($('code')).value); });
$('google').addEventListener('click', () => google(true));
$('sign-in').addEventListener('click', () => google(false));
$('open').addEventListener('click', () => { location.href = '/'; });
start();
