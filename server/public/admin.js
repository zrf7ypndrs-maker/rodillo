// @ts-check
// The /admin page in the browser: create an invite, list them, copy, share (Web Share API, else copy) and revoke;
// the riders, with Pause / Resume and Delete (launch session 6: two taps to pause, the rider's email typed to delete).
// Also the sign-in button on the "not allowed" page a signed-out visitor gets. Words: admin-view.js.
// Every endpoint checks the session and the admin role on the server; this file only draws what they answer.
import {
  STATE_LABEL, RIDER_LABEL, actionsFor, countLine, detailLine, emailConfirms, errorText, localDates, riderActions, riderCount, riderError,
  riderLine, shareData, shareText,
} from './admin-view.js';

/** @typedef {import('./admin-view.js').AdminInvite} AdminInvite */
/** @typedef {import('./admin-view.js').AdminRider} AdminRider */

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const dates = localDates();
/** @type {AdminInvite[]} */
let invites = [];

/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

let toastTimer = 0;
/** @param {string} text */
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove('on'), 2200);
}

/**
 * POST to an admin endpoint (same origin, JSON). Throws an Error whose message is what to show.
 * @param {string} path @param {object} [body]
 */
async function api(path, body = {}) {
  let r;
  try {
    r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
  } catch {
    throw new Error(errorText(undefined));
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((path.includes('/riders') ? riderError : errorText)(j.error, r.status)), { code: j.error });
  return j;
}

/** @param {string} text */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

/** @param {AdminInvite} inv */
async function copyLink(inv) {
  toast((await copy(inv.link)) ? 'Link copied' : "Couldn't copy. Press and hold the link instead.");
}

/** @param {AdminInvite} inv */
async function share(inv) {
  const data = shareData(inv, dates);
  if (navigator.share) {
    try {
      await navigator.share(data);
      return;
    } catch (e) {
      if (/** @type {Error} */ (e).name === 'AbortError') return; // closed the share sheet
    }
  }
  toast((await copy(shareText(data))) ? 'Copied. Paste it in WhatsApp.' : "Couldn't copy. Press and hold the link instead.");
}

/** Two taps to revoke: the first arms the button for 3 s. @param {AdminInvite} inv @param {HTMLButtonElement} btn */
async function revoke(inv, btn) {
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Tap again to revoke';
    setTimeout(() => { if (btn.isConnected && btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = 'Revoke'; } }, 3000);
    return;
  }
  btn.disabled = true;
  try {
    const { invite } = await api('/api/admin/invites/revoke', { code: inv.code });
    replace(invite);
    toast(`${inv.code} revoked`);
  } catch (e) {
    toast(/** @type {Error} */ (e).message);
    if (/** @type {any} */ (e).code === 'not_revocable') load();
    btn.disabled = false;
  }
}

/** @param {AdminInvite} inv */
function actions(inv) {
  const row = el('div', 'actions');
  for (const a of actionsFor(inv)) {
    const b = /** @type {HTMLButtonElement} */ (el('button', a === 'revoke' ? 'danger' : a === 'share' ? 'dark' : '', { copy: 'Copy link', share: 'Share', revoke: 'Revoke' }[a]));
    b.type = 'button';
    b.dataset.action = a;
    b.addEventListener('click', () => (a === 'copy' ? copyLink(inv) : a === 'share' ? share(inv) : revoke(inv, b)));
    row.append(b);
  }
  return row;
}

/** @param {AdminInvite} inv */
function item(inv) {
  const li = el('li', `invite ${inv.state}`);
  li.dataset.code = inv.code;
  const top = el('div', 'top');
  top.append(el('span', 'code', inv.code), el('span', `pill ${inv.state}`, STATE_LABEL[inv.state]));
  li.append(top, el('p', 'detail', detailLine(inv, Date.now(), dates)));
  if (actionsFor(inv).length) li.append(actions(inv));
  return li;
}

function render() {
  const list = $('list');
  list.replaceChildren(...invites.map(item));
  $('count').textContent = countLine(invites);
  $('list-note').hidden = invites.length > 0;
  $('list-note').textContent = 'No invites yet.';
}

/** @param {AdminInvite} inv */
function replace(inv) {
  invites = invites.map((i) => (i.code === inv.code ? inv : i));
  render();
  const fresh = $('fresh');
  if (fresh.dataset.code === inv.code && inv.state !== 'unused') fresh.hidden = true;
}

async function load() {
  try {
    invites = (await api('/api/admin/invites')).invites;
    render();
  } catch (e) {
    $('list-note').hidden = false;
    $('list-note').textContent = /** @type {Error} */ (e).message;
  }
}

/** The card right under the form after a create: the code large, the link, Share and Copy. @param {AdminInvite} inv */
function showFresh(inv) {
  const box = $('fresh');
  box.dataset.code = inv.code;
  const link = el('p', 'link', inv.link);
  box.replaceChildren(el('p', 'kicker', 'Invite ready'), el('div', 'big', inv.code), link, el('p', 'detail', detailLine(inv, Date.now(), dates)), actions(inv));
  box.hidden = false;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ------------------------------------------------------------------ riders (launch session 6)
/** @type {AdminRider[]} */
let riders = [];

/** Two taps to pause (the first arms the button for 3 s), one to resume. @param {AdminRider} r @param {HTMLButtonElement} btn @param {'pause' | 'resume'} what */
async function pauseOrResume(r, btn, what) {
  if (what === 'pause' && btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Tap again to pause';
    setTimeout(() => { if (btn.isConnected && btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = 'Pause'; } }, 3000);
    return;
  }
  btn.disabled = true;
  try {
    const { rider } = await api(`/api/admin/riders/${what}`, { id: r.id });
    riders = riders.map((x) => (x.id === rider.id ? rider : x));
    renderRiders();
    toast(what === 'pause' ? `${r.name || r.email} paused: signed out everywhere` : `${r.name || r.email} can sign in again`);
  } catch (e) {
    toast(/** @type {Error} */ (e).message);
    btn.disabled = false;
  }
}

/** Delete opens a row under the rider: type their email, then Delete for good. @param {AdminRider} r @param {HTMLLIElement} li */
function askDelete(r, li) {
  if (li.querySelector('.confirm')) return;
  const box = el('div', 'confirm');
  const label = el('label', 'field');
  label.append(el('span', '', `Type ${r.email} to delete everything of theirs: rides, plan, notes and photos.`));
  const input = /** @type {HTMLInputElement} */ (el('input'));
  Object.assign(input, { type: 'email', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, placeholder: r.email });
  label.append(input);
  const row = el('div', 'actions two');
  const cancel = /** @type {HTMLButtonElement} */ (el('button', '', 'Cancel'));
  const go = /** @type {HTMLButtonElement} */ (el('button', 'danger armed', 'Delete for good'));
  cancel.type = go.type = 'button';
  go.dataset.action = 'confirm-delete';
  go.disabled = true;
  input.addEventListener('input', () => { go.disabled = !emailConfirms(input.value, r); });
  cancel.addEventListener('click', () => box.remove());
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      await api('/api/admin/riders/delete', { id: r.id, email: input.value });
      riders = riders.filter((x) => x.id !== r.id);
      renderRiders();
      toast(`${r.email} deleted`);
      load(); // their invite now shows "a deleted account"
    } catch (e) {
      toast(/** @type {Error} */ (e).message);
      go.disabled = !emailConfirms(input.value, r);
    }
  });
  row.append(cancel, go);
  box.append(label, row);
  li.append(box);
  input.focus();
}

/** @param {AdminRider} r */
function riderItem(r) {
  const li = /** @type {HTMLLIElement} */ (el('li', `invite rider ${r.status}`));
  li.dataset.rider = r.id;
  const top = el('div', 'top');
  const who = el('div', 'who');
  who.append(el('span', 'name', r.name || r.email), el('span', 'email', r.email));
  top.append(who, el('span', `pill ${r.role === 'admin' ? 'admin' : r.status}`, r.role === 'admin' ? 'Admin' : RIDER_LABEL[r.status]));
  li.append(top, el('p', 'detail', riderLine(r, Date.now(), dates)));
  const acts = riderActions(r);
  if (acts.length) {
    const row = el('div', 'actions two');
    for (const a of acts) {
      const b = /** @type {HTMLButtonElement} */ (el('button', a === 'delete' ? 'danger' : a === 'resume' ? 'dark' : '', { pause: 'Pause', resume: 'Resume', delete: 'Delete' }[a]));
      b.type = 'button';
      b.dataset.action = a;
      b.addEventListener('click', () => (a === 'delete' ? askDelete(r, li) : pauseOrResume(r, b, a)));
      row.append(b);
    }
    li.append(row);
  }
  return li;
}

function renderRiders() {
  $('riders').replaceChildren(...riders.map(riderItem));
  $('rider-count').textContent = riderCount(riders);
  $('rider-note').hidden = riders.length > 0;
  $('rider-note').textContent = 'No riders yet.';
}

async function loadRiders() {
  try {
    riders = (await api('/api/admin/riders')).riders;
    renderRiders();
  } catch (e) {
    $('rider-note').hidden = false;
    $('rider-note').textContent = /** @type {Error} */ (e).message;
  }
}

function initAdmin() {
  const form = /** @type {HTMLFormElement} */ ($('create'));
  const btn = /** @type {HTMLButtonElement} */ ($('create-btn'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = /** @type {HTMLInputElement} */ ($('email')).value.trim();
    const days = Number(new FormData(form).get('days') || 14);
    $('create-error').hidden = true;
    btn.disabled = true;
    btn.textContent = 'Creating';
    try {
      const { invite } = await api('/api/admin/invites/create', { email: email || null, days });
      invites = [invite, ...invites];
      render();
      showFresh(invite);
      /** @type {HTMLInputElement} */ ($('email')).value = '';
    } catch (err) {
      $('create-error').textContent = /** @type {Error} */ (err).message;
      $('create-error').hidden = false;
    }
    btn.disabled = false;
    btn.textContent = 'Create invite';
  });
  loadRiders();
  load();
}

function initSignIn() {
  const btn = /** @type {HTMLButtonElement} */ ($('signin'));
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const r = await fetch('/api/auth/sign-in/social', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'google', callbackURL: '/admin', errorCallbackURL: '/admin' }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.url) { location.href = j.url; return; }
    } catch { /* shown below */ }
    $('signin-error').textContent = "Google sign-in didn't start. Try again.";
    $('signin-error').hidden = false;
    btn.disabled = false;
  });
}

if (document.body.dataset.page === 'admin') initAdmin();
else if (document.body.dataset.page === 'signin') initSignIn();
