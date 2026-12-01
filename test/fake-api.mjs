// A fake Rodillo API (server/API.md) in memory, for the unit tests (fetchImpl), the smoke and visual tests and the
// two-browser settings test (route(ctx): every browser context given the same fake shares one server). It answers the
// way the real Worker does where the app can tell: 401 signed out, 404 null, versions and 409 with the current doc
// (0 = create), batch limits and 413 with `limits`, saves idempotent by ride id, the index sorted by id.
// server/test/worker.mjs runs js/api-sync.js against the real Worker too, so the two can't drift apart unnoticed.

export const LIMITS = Object.freeze({ rideBytes: 384 * 1024, batchBytes: 256 * 1024, batchRides: 10, deleteIds: 50, docBytes: 512 * 1024, notesBytes: 256 * 1024, photoBytes: 256 * 1024 });
export const USER = Object.freeze({ id: 'u-smoke', email: 'rider@example.com', name: 'Smoke Rider', image: null });

const DOC_NAMES = new Set(['plan', 'workouts', 'mine', 'notes']);

/**
 * @param {object} [o]
 * @param {Record<string, any>} [o.docs] name -> doc (version 1 each), e.g. { plan, mine }
 * @param {any[]} [o.rides] ride files (RideDoc) or bare summaries ({ id, ... }: stored as { summary })
 * @param {boolean} [o.signedIn]
 * @param {object} [o.limits]
 * @param {Record<string, Uint8Array>} [o.photos] model -> image bytes
 * @param {'rider' | 'admin'} [o.role]
 * @param {{ id: string, name: string, connectedAt: number, usedAt: number | null }[]} [o.connections] AI apps connected (launch session 8)
 */
export function fakeApi({ docs = {}, rides = [], signedIn = true, limits = LIMITS, photos = {}, role = 'rider', connections = [] } = {}) {
  const state = {
    signedIn, user: { ...USER }, limits: { ...limits }, role, deleted: false,
    /** @type {Map<string, { version: number, doc: any }>} */ docs: new Map(Object.entries(docs).map(([k, v]) => [k, { version: 1, doc: v }])),
    /** @type {Map<string, any>} */ rides: new Map(),
    /** ride id -> the import's fingerprint (POST /api/import/rides), null when the app saved it */
    /** @type {Map<string, string | null>} */ prints: new Map(),
    photos: new Map(Object.entries(photos)),
    connections: connections.map((c) => ({ ...c })),
    /** what the server was asked, newest last: "GET /api/plan", "POST /api/rides/save 3" (rides in the save) */
    calls: /** @type {string[]} */ ([]),
    /** scripted answers, used once each in order: [method, path regex, status, body?] */
    fail: /** @type {[string, RegExp, number, any?][]} */ ([]),
    /** runs before a doc write is checked (a "coach" writing in between): (name) => void */
    beforeWrite: /** @type {((name: string) => void) | null} */ (null),
  };
  for (const r of rides) putRide(r.summary ? r : { summary: r });
  function putRide(file, print = null) { state.rides.set(file.summary.id, JSON.parse(JSON.stringify(file))); state.prints.set(file.summary.id, print); }
  const index = () => ({ version: 1, rides: [...state.rides.values()].map((f) => f.summary).sort((a, b) => (a.id < b.id ? -1 : 1)) });
  const json = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  /** @param {string} method @param {string} path @param {string} text */
  function answer(method, path, text) {
    const f = state.fail.findIndex(([m, re]) => m === method && re.test(path));
    if (f >= 0) { const [, , status, body] = state.fail.splice(f, 1)[0]; return json(status, body ?? { error: 'scripted' }); }
    if (path === '/api/auth/sign-out' && method === 'POST') { state.signedIn = false; return json(200, { success: true }); }
    if (path === '/api/auth/sign-in/social' && method === 'POST') return json(200, { url: JSON.parse(text || '{}').callbackURL, redirect: true });
    if (!state.signedIn) return json(401, { error: 'signed_out' });
    if (path === '/api/me') return json(200, { user: state.user, role: state.role, limits: state.limits });
    if (path === '/api/account/delete' && method === 'POST') {
      // as the Worker: the admin is refused, anything but { confirm: 'DELETE' } is a 400, then everything goes
      if (state.role === 'admin') return json(403, { error: 'admin_account' });
      if (JSON.parse(text || '{}').confirm !== 'DELETE') return json(400, { error: 'confirm' });
      state.docs.clear(); state.rides.clear(); state.photos.clear(); state.connections = [];
      Object.assign(state, { signedIn: false, deleted: true });
      return json(200, { ok: true });
    }
    // as the Worker (launch session 8): the AI apps connected through /mcp, and Disconnect (an unknown id is 404)
    if (path === '/api/connections' && method === 'GET') return json(200, { connections: state.connections });
    if (path === '/api/connections/disconnect' && method === 'POST') {
      const id = JSON.parse(text || '{}').id, before = state.connections.length;
      state.connections = state.connections.filter((c) => c.id !== id);
      return state.connections.length < before ? json(200, { ok: true }) : json(404, { error: 'not_found' });
    }
    if (path === '/api/rides' && method === 'GET') return json(200, index());
    if (path === '/api/rides/save') return save(text);
    if (path === '/api/rides/delete') {
      for (const id of JSON.parse(text).ids) { state.rides.delete(id); state.prints.delete(id); }
      return json(200, index());
    }
    if (path === '/api/import/rides') {
      // as the Worker (launch session 7): the admin's tool only; GET the fingerprints, POST a save that keeps them
      if (state.role !== 'admin') return json(403, { error: 'admin_only' });
      if (method !== 'POST') return json(200, { prints: Object.fromEntries([...state.rides.keys()].sort().map((id) => [id, state.prints.get(id) ?? null])) });
      const prints = JSON.parse(text).prints;
      if (!Array.isArray(prints) || prints.length !== JSON.parse(text).rides.length) return json(400, { error: 'bad_request', why: 'prints: one SHA-256 hex per ride' });
      return save(text, prints);
    }
    const ride = path.match(/^\/api\/rides\/(.+)$/);
    if (ride) { const f = state.rides.get(decodeURIComponent(ride[1])); return f ? json(200, f) : json(404, { error: 'not_found' }); }
    const photo = path.match(/^\/api\/garage\/(.+)$/);
    if (photo) {
      const model = decodeURIComponent(photo[1]);
      if (method === 'POST') { state.photos.set(model, Buffer.from(JSON.parse(text).image, 'base64')); return json(200, { ok: true }); }
      const b = state.photos.get(model);
      return b ? new Response(b, { status: 200, headers: { 'content-type': 'image/webp' } }) : json(404, { error: 'not_found' });
    }
    const name = path.slice('/api/'.length);
    if (DOC_NAMES.has(name)) return method === 'POST' ? putDoc(name, text) : json(200, state.docs.get(name) || { version: 0, doc: null });
    return json(404, { error: 'not_found' });
  }
  function save(text, prints = null) {
    const list = JSON.parse(text).rides, L = state.limits;
    if (list.length > L.batchRides || (list.length > 1 && text.length > L.batchBytes) || list.some((r) => JSON.stringify(r).length > L.rideBytes)) {
      return json(413, { error: 'too_large', why: 'fake limits', limits: L });
    }
    // as the Worker: a ride it can't take refuses the whole save (400 bad_ride, at = its place in the save)
    const bad = list.findIndex((r) => !/^\d{4}-\d{2}-\d{2}T\d{4}[0-9A-Za-z_-]{0,24}$/.test(r?.summary?.id || '') || !Number.isFinite(Date.parse(r?.summary?.start)));
    if (bad >= 0) return json(400, { error: 'bad_ride', at: bad, why: 'summary.id must look like 2026-11-10T1832' });
    list.forEach((r, i) => putRide(r, prints ? prints[i] : null));
    return json(200, index());
  }
  function putDoc(name, text) {
    const { version, doc } = JSON.parse(text);
    if (!Number.isInteger(version) || version < 0) return json(400, { error: 'bad_request', why: 'version: the version read (0 to create)' }); // as the Worker
    state.beforeWrite?.(name);
    const cur = state.docs.get(name);
    if ((version === 0 && cur) || (version !== 0 && cur?.version !== version)) return json(409, { error: 'stale', version: cur?.version || 0, doc: cur?.doc ?? null });
    const next = { version: (cur?.version || 0) + 1, doc: JSON.parse(JSON.stringify(doc)) };
    state.docs.set(name, next);
    return json(200, { version: next.version });
  }

  /** fetch(input, init) for ApiSync's fetchImpl; any origin, only the path counts. */
  async function fetchImpl(input, init = {}) {
    const method = init.method || 'GET', path = new URL(input, 'http://fake').pathname, text = init.body ? String(init.body) : '';
    state.calls.push(`${method} ${path}${(path === '/api/rides/save' || (path === '/api/import/rides' && method === 'POST')) ? ` ${JSON.parse(text).rides.length}` : ''}`);
    return answer(method, path, text);
  }

  /** Serves /api/* of a Playwright context from this fake (register after any catch-all route: the newest wins). */
  async function route(ctx) {
    await ctx.route((url) => url.pathname.startsWith('/api/'), async (r) => {
      const req = r.request();
      const res = await fetchImpl(req.url(), { method: req.method(), body: req.postData() ?? undefined });
      const body = Buffer.from(await res.arrayBuffer());
      return r.fulfill({ status: res.status, contentType: res.headers.get('content-type') || 'application/json', body });
    });
  }

  return {
    state, fetchImpl, route, index,
    doc: (name) => state.docs.get(name)?.doc ?? null,
    version: (name) => state.docs.get(name)?.version || 0,
    /** a write from elsewhere (the coach, another device): the version goes up */
    write(name, doc) { const cur = state.docs.get(name); state.docs.set(name, { version: (cur?.version || 0) + 1, doc }); },
    ride: (id) => state.rides.get(id) || null,
  };
}
