import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DATA_DIR, log, readJson } from '../../util.js';
import { bus, broadcast } from '../../bus.js';

// Sign in with a ChatGPT account. Tokens live in DATA_DIR/chatgpt-auth.json (0600) and never leave the
// server: not in settings, exports, status, logs or error messages.
// config.js imports this file, so it must not import config.js (or anything that does).

const env = (k, fallback) => (process.env[k] || fallback).replace(/\/+$/, '');
const ISSUER = env('COVO_CHATGPT_ISSUER', 'https://auth.openai.com');
const API_URL = env('COVO_CHATGPT_API_URL', 'https://api.openai.com/v1');
const CUSTOM_PORT = Number(process.env.COVO_CHATGPT_CALLBACK_PORT) || 0;
const PORT = CUSTOM_PORT || 1455;
const CALLBACK = '/auth/callback';
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const RESOURCE = 'https://api.openai.com/v1';
const PLACEHOLDER_CLIENT = 'dynamic_agent_client';

export const CHATGPT = {
  issuer: ISSUER,
  clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
  baseURL: env('COVO_CHATGPT_BASE_URL', 'https://chatgpt.com/backend-api/codex'),
  clientVersion: '0.180.0',
  originator: 'covo',
};

export const ROUTES = {
  // OpenAI's "Sign in with ChatGPT" for open-source apps: each install registers its own client on first sign-in.
  official: {
    baseURL: API_URL,
    authorizeURL: `${ISSUER}/api/accounts/authorize`,
    tokenURL: `${ISSUER}/api/accounts/oauth/token`,
    redirectHost: '127.0.0.1',
    fallbackPort: 0,          // any free port is allowed
    scope: `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`,
    tokenParams: { resource: RESOURCE },
    refreshJson: false,
    terminal: ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'],
    device: false,
  },
  // The Codex CLI's sign-in and backend.
  codex: {
    baseURL: CHATGPT.baseURL,
    authorizeURL: `${ISSUER}/oauth/authorize`,
    tokenURL: `${ISSUER}/oauth/token`,
    revokeURL: `${ISSUER}/oauth/revoke`,
    redirectHost: 'localhost',
    fallbackPort: 1457,       // the only other port registered for this client
    scope: 'openid profile email offline_access',
    tokenParams: {},
    refreshJson: true,
    terminal: ['invalid_grant', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'],
    terminalStatus: 401,
    device: true,
  },
};

const LOGIN_MS = 10 * 60_000;
const DEVICE_MS = 15 * 60_000;
const REFRESH_EARLY_MS = 5 * 60_000;

export class ChatgptError extends Error {
  constructor(message, { status = 400, code = 'error' } = {}) {
    super(message);
    this.name = 'ChatgptError';
    this.status = status;
    this.code = code;
  }
}
const fail = (message, status = 400, code = 'login_failed') => new ChatgptError(message, { status, code });

const supported = () => typeof window === 'undefined';
const isRoute = (r) => typeof r === 'string' && Object.hasOwn(ROUTES, r);
function need(route) {
  if (!supported()) throw fail('ChatGPT sign-in needs the Covo server. It is not available in the browser edition.', 400, 'unsupported');
  if (route !== undefined && !isRoute(route)) throw fail('Unknown ChatGPT sign-in route');
}

/* ───────────── storage ───────────── */
const FILE = path.join(DATA_DIR, 'chatgpt-auth.json');
let cache = null; // { hostId, clientId, sessions: { [route]: { accessToken, refreshToken, expiresAt, accountId, clientId, email, plan, expired } } }

function store() {
  if (cache) return cache;
  const raw = supported() ? readJson(FILE, null) : null;
  cache = { hostId: raw?.hostId || '', clientId: raw?.clientId || '', sessions: {} };
  for (const r of Object.keys(ROUTES)) {
    const s = raw?.sessions?.[r];
    if (s?.accessToken && s.refreshToken) cache.sessions[r] = s;
  }
  return cache;
}

function persist() {
  const s = store();
  if (!s.hostId && !s.clientId && !Object.keys(s.sessions).length) return fs.rmSync(FILE, { force: true });
  const tmp = `${FILE}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, FILE);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}
// The tokens in memory stay usable when the disk write fails.
function tryPersist() {
  try { persist(); } catch (e) { log.error('Could not save the ChatGPT sign-in:', e.code || 'write failed'); }
}

/* ───────────── status ───────────── */
let login = null; // the one sign-in in progress (or its error)

export function hasChatgptSession(route) {
  return supported() && isRoute(route) && !!store().sessions[route];
}

export function chatgptStatus() {
  const routes = {};
  for (const r of Object.keys(ROUTES)) {
    const s = supported() ? store().sessions[r] : null;
    routes[r] = { signedIn: !!s, expired: !!s?.expired, email: s?.email || '', plan: s?.plan || '' };
  }
  let l = null;
  if (login) {
    const { route, method, state, error, url, listening, userCode, verificationUrl, expiresAt } = login;
    l = JSON.parse(JSON.stringify({ route, method, state, error, url, listening, userCode, verificationUrl, expiresAt }));
  }
  return { supported: supported(), routes, login: l };
}
const announce = () => broadcast('chatgpt', chatgptStatus());

/* ───────────── HTTP helpers ───────────── */
// Backend text is never put in our messages: only a short, plain error code is kept.
function errorCode(body) {
  const c = body?.error?.code || (typeof body?.error === 'string' ? body.error : body?.error?.type) || body?.code;
  return typeof c === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/i.test(c) ? c : '';
}

async function call(url, { form, json, signal, timeout = 20_000 } = {}) {
  const signals = [AbortSignal.timeout(timeout), ...(signal ? [signal] : [])];
  try {
    const res = await fetch(url, {
      method: form || json ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined,
      redirect: form || json ? 'error' : 'follow', // never forward tokens to another address
      signal: AbortSignal.any(signals),
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, body };
  } catch {
    throw fail('Could not reach OpenAI. Check the connection and try again.', 502, 'network');
  }
}

function claims(jwt) {
  try { return JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8')) || {}; } catch { return {}; }
}

const discover = async (opts) => {
  const r = await call(`${ISSUER}/.well-known/openid-configuration`, opts);
  if (!r.ok || !r.body) throw fail('Could not load the OpenAI sign-in configuration. Try again in a moment.', 502, 'network');
  return r.body;
};

const expiryOf = (t) => {
  const exp = claims(t.access_token).exp;
  if (Number.isFinite(exp)) return exp * 1000;
  return Number(t.expires_in) > 0 ? Date.now() + Number(t.expires_in) * 1000 : null;
};

/* ───────────── ID token (official route) ───────────── */
async function verifyIdToken(idToken, { clientId, nonce }) {
  const bad = (why) => fail(`OpenAI's sign-in response could not be verified (${why}). Please try again.`, 502, 'invalid_id_token');
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw bad('missing ID token');
  let header;
  try { header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch { throw bad('malformed ID token'); }
  if (header?.alg !== 'RS256') throw bad('unexpected algorithm');
  const { jwks_uri: jwksUri } = await discover();
  if (!jwksUri) throw bad('no signing keys');
  const jwks = await call(jwksUri);
  if (!jwks.ok) throw fail('Could not load the OpenAI signing keys. Try again in a moment.', 502, 'network');
  const keys = (Array.isArray(jwks.body?.keys) ? jwks.body.keys : []).filter((k) => k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!header.kid || k.kid === header.kid));
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], 'base64url');
  const valid = keys.some((key) => {
    try { return crypto.verify('RSA-SHA256', signed, crypto.createPublicKey({ key, format: 'jwk' }), sig); } catch { return false; }
  });
  if (!valid) throw bad('bad signature');
  const c = claims(idToken);
  if (String(c.iss).replace(/\/+$/, '') !== ISSUER) throw bad('wrong issuer');
  if (![].concat(c.aud).includes(clientId) || (c.azp && c.azp !== clientId)) throw bad('wrong audience');
  if (!(c.exp * 1000 > Date.now() - 60_000)) throw bad('expired');
  if (!nonce || c.nonce !== nonce) throw bad('wrong nonce');
  return c;
}

/* ───────────── sign-in ───────────── */
const rand = () => crypto.randomBytes(32).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
let lastDone = ''; // state of the last completed attempt, so a late paste of the same address is not an error

function release(l) {
  clearTimeout(l.timer);
  l.abort.abort();
  l.server?.close();
  l.server?.closeIdleConnections();
}
function failLogin(l, message) {
  release(l);
  if (login !== l) return;
  login = { route: l.route, method: l.method, state: 'error', error: message };
  announce();
}
function begin(route, method, ms) {
  if (login?.abort) release(login);
  const l = { route, method, state: 'pending', abort: new AbortController(), expiresAt: Date.now() + ms };
  l.timer = setTimeout(() => { if (!l.exchange) failLogin(l, 'Sign-in timed out. Start again.'); }, ms);
  l.timer.unref?.();
  login = l;
  return l;
}

const listen = (l, port) => new Promise((resolve) => {
  const server = http.createServer((req, res) => onCallback(l, req, res));
  server.once('error', () => resolve(null));
  server.listen(port, '127.0.0.1', () => { server.on('error', () => {}); server.unref(); resolve(server); });
});

// newAccount: ignore the client registered for the previous account (official route only).
export async function startLogin(route, method = 'browser', { newAccount = false } = {}) {
  need(route);
  if (!['browser', 'device'].includes(method)) throw fail('Unknown sign-in method');
  if (method === 'device') {
    if (!ROUTES[route].device) throw fail('Sign-in with a code is not available for this route. Use the browser instead.');
    return startDevice(route);
  }
  const R = ROUTES[route];
  const l = begin(route, method, LOGIN_MS);
  Object.assign(l, { verifier: rand(), stateParam: rand(), nonce: rand() });
  l.server = await listen(l, PORT);
  if (!l.server && !CUSTOM_PORT) l.server = await listen(l, R.fallbackPort);
  if (login !== l) { release(l); return chatgptStatus(); } // cancelled or replaced meanwhile
  l.listening = !!l.server;
  l.redirectUri = `http://${R.redirectHost}:${l.server ? l.server.address().port : PORT}${CALLBACK}`;
  const q = { response_type: 'code', redirect_uri: l.redirectUri, scope: R.scope, state: l.stateParam, code_challenge: sha(l.verifier).toString('base64url'), code_challenge_method: 'S256' };
  if (route === 'codex') {
    l.clientId = CHATGPT.clientId;
    Object.assign(q, { id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', originator: CHATGPT.originator });
  } else {
    const s = store();
    // The host id identifies this install, so it is saved before the first sign-in and kept after signing out.
    if (!s.hostId) { s.hostId = `urn:uuid:${crypto.randomUUID()}`; tryPersist(); }
    l.clientId = newAccount ? '' : s.clientId;
    Object.assign(q, { resource: RESOURCE, nonce: l.nonce, ext_agent_host_id: s.hostId });
    if (!l.clientId) q.agent_name_hint = 'Covo';
    // id_token_hint is left out on purpose: this address is shown in the browser and must not carry a token.
    else if (s.sessions.official?.email) q.login_hint = s.sessions.official.email;
  }
  q.client_id = l.clientId || PLACEHOLDER_CLIENT;
  l.url = `${R.authorizeURL}?${new URLSearchParams(q)}`;
  announce();
  return chatgptStatus();
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page(res, status, title, text) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", Connection: 'close',
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><body style="font:16px system-ui;max-width:26rem;margin:20vh auto;padding:0 1rem;text-align:center"><h1 style="font-size:1.4rem">${esc(title)}</h1><p>${esc(text)}</p></body></html>`);
}

async function onCallback(l, req, res) {
  let url = null;
  try { url = new URL(req.url, 'http://127.0.0.1'); } catch {}
  if (req.method !== 'GET' || url?.pathname !== CALLBACK) return page(res, 404, 'Not found', 'Nothing here.');
  try {
    await finish(l, url.searchParams);
    page(res, 200, 'You’re signed in', 'You can close this tab and go back to Covo.');
  } catch (e) {
    page(res, 400, 'Sign-in did not finish', e instanceof ChatgptError ? e.message : 'Something went wrong. Go back to Covo and try again.');
  }
}

export async function completeLogin(pastedUrl) {
  need();
  const text = String(pastedUrl || '').trim();
  let q = null;
  // Phone browsers often copy the address without http://
  try { q = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`).searchParams; } catch {}
  if (!q || !q.get('state') || !(q.get('code') || q.get('error'))) throw fail('Paste the full address of the page you landed on after signing in.', 400, 'bad_url');
  if (lastDone && sameSecret(q.get('state'), lastDone)) return chatgptStatus();
  if (login?.state !== 'pending' || !login.url) throw fail('No sign-in is waiting for this address. Start again.', 400, 'no_login');
  await finish(login, q);
  return chatgptStatus();
}

// Shared by the listener and the pasted address. Problems with the address itself leave the attempt usable.
async function finish(l, q) {
  if (!q.get('state') || !sameSecret(q.get('state'), l.stateParam)) throw fail('This address belongs to a different sign-in attempt. Use the latest one.', 400, 'bad_state');
  if (l.exchange) return l.exchange;
  if (login !== l) throw fail('This sign-in is no longer active. Start again.', 400, 'no_login');
  if (q.get('error')) {
    // A saved client that no longer works must not block the next attempt.
    if (l.route === 'official' && l.clientId && q.get('error') !== 'access_denied' && store().clientId === l.clientId) { store().clientId = ''; tryPersist(); }
    const message = q.get('error') === 'access_denied' ? 'Sign-in was declined.' : `OpenAI could not complete the sign-in${errorCode({ error: q.get('error') }) ? ` (${errorCode({ error: q.get('error') })})` : ''}.`;
    failLogin(l, message);
    throw fail(message);
  }
  if (!q.get('code')) throw fail('Paste the full address of the page you landed on after signing in.', 400, 'bad_url');
  if (l.route === 'official') {
    const issued = q.get('client_id') || '';
    if (l.clientId ? issued && issued !== l.clientId : !/^[\x21-\x7e]{1,256}$/.test(issued) || issued === PLACEHOLDER_CLIENT) {
      throw fail('The sign-in response has no valid client ID. Paste the complete address, or start again.', 400, 'bad_client');
    }
    if (!l.clientId) { l.clientId = issued; store().clientId = issued; tryPersist(); }
  }
  l.exchange = exchange(l, q.get('code'), l.verifier, l.redirectUri);
  return l.exchange;
}

async function exchange(l, code, verifier, redirectUri) {
  const R = ROUTES[l.route];
  try {
    const r = await call(R.tokenURL, { form: { grant_type: 'authorization_code', client_id: l.clientId, code, code_verifier: verifier, redirect_uri: redirectUri, ...R.tokenParams } });
    if (!r.ok) throw fail(`OpenAI did not accept the sign-in (${errorCode(r.body) || `HTTP ${r.status}`}). Start again.`, r.status >= 500 ? 502 : 400);
    const t = r.body;
    if (!t?.access_token || !t.refresh_token) throw fail('OpenAI returned an incomplete sign-in. Start again.', 502);
    try {
      let id = claims(t.id_token);
      const access = claims(t.access_token);
      if (l.route === 'official') {
        id = await verifyIdToken(t.id_token, { clientId: l.clientId, nonce: l.nonce });
        const scopes = [].concat(t.scope ?? access.scope ?? []).join(' ').split(/\s+/);
        if (!scopes.includes(DIRECT_SCOPE)) throw fail('This sign-in does not include permission to use your ChatGPT plan. Sign in again and allow plan usage; if it is not offered, your plan or workspace may not support it.', 400, 'missing_scope');
      }
      if (login !== l) throw fail('This sign-in was cancelled.', 400, 'cancelled');
      const auth = { ...access['https://api.openai.com/auth'], ...id['https://api.openai.com/auth'] };
      l.changed = saveSession(l.route, {
        accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: expiryOf(t), clientId: l.clientId,
        accountId: l.route === 'codex' ? auth.chatgpt_account_id || null : null,
        email: String(id.email || access['https://api.openai.com/profile']?.email || ''), plan: String(auth.chatgpt_plan_type || ''),
      });
    } catch (e) {
      revoke(l.route, { refreshToken: t.refresh_token, clientId: l.clientId }); // do not leave an unused grant behind
      throw e;
    }
  } catch (e) {
    const known = e instanceof ChatgptError ? e : fail('Could not save the sign-in on this server.', 500, 'storage');
    failLogin(l, known.message);
    throw known;
  }
  release(l);
  login = null;
  lastDone = l.stateParam || '';
  announce();
  bus.emit('chatgpt.auth', { route: l.route, signedIn: true, changed: l.changed });
}

// Returns whether this route was signed out before.
function saveSession(route, session) {
  const s = store();
  const old = s.sessions[route];
  s.sessions[route] = session;
  try { persist(); } catch (e) {
    if (old) s.sessions[route] = old; else delete s.sessions[route];
    throw e;
  }
  return !old;
}

/* ───────────── device code (codex route) ───────────── */
async function startDevice(route) {
  const l = begin(route, 'device', DEVICE_MS);
  l.clientId = CHATGPT.clientId;
  try {
    const r = await call(`${ISSUER}/api/accounts/deviceauth/usercode`, { json: { client_id: l.clientId }, signal: l.abort.signal });
    const userCode = r.body?.user_code || r.body?.usercode;
    if (r.status === 404) throw fail('Sign-in with a code is not enabled. Use the browser instead.');
    if (!r.ok || !r.body?.device_auth_id || !userCode) throw fail('OpenAI did not return a sign-in code. Try again in a moment.', 502);
    if (login !== l) return chatgptStatus();
    l.deviceId = r.body.device_auth_id;
    l.userCode = String(userCode);
    l.verificationUrl = `${ISSUER}/codex/device`;
    l.intervalMs = Math.max(1, Number(r.body.interval) || 5) * 1000;
  } catch (e) {
    release(l);
    if (login !== l) return chatgptStatus();
    login = null;
    announce();
    throw e;
  }
  announce();
  pollDevice(l);
  return chatgptStatus();
}

async function pollDevice(l) {
  while (login === l) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, l.intervalMs);
      l.abort.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
    if (login !== l) return;
    let r;
    try {
      r = await call(`${ISSUER}/api/accounts/deviceauth/token`, { json: { device_auth_id: l.deviceId, user_code: l.userCode }, signal: l.abort.signal });
    } catch { continue; } // offline for a moment: keep trying until the code expires
    if (login !== l) return;
    if (r.ok && r.body?.authorization_code && r.body.code_verifier) {
      l.exchange = exchange(l, r.body.authorization_code, r.body.code_verifier, `${ISSUER}/deviceauth/callback`);
      await l.exchange.catch(() => {}); // already reported through the status
      return;
    }
    if (r.status === 429 || errorCode(r.body) === 'slow_down') l.intervalMs += 5000;
    else if (![403, 404].includes(r.status) && r.status < 500) return failLogin(l, `OpenAI did not accept the code (${errorCode(r.body) || `HTTP ${r.status}`}). Start again.`);
  }
}

export function cancelLogin() {
  if (login) {
    if (login.abort) release(login);
    login = null;
    announce();
  }
  return chatgptStatus();
}

/* ───────────── sign-out ───────────── */
// Best effort; true once OpenAI confirmed it.
async function revoke(route, { refreshToken, clientId }) {
  const signal = AbortSignal.timeout(8000);
  const data = { token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId };
  for (let i = 0; i < 2 && !signal.aborted; i++) {
    try {
      const url = ROUTES[route].revokeURL || (await discover({ signal })).revocation_endpoint;
      if (!url) return false;
      let r = await call(url, ROUTES[route].refreshJson ? { json: data, signal } : { form: data, signal });
      if (ROUTES[route].refreshJson && [400, 415, 422].includes(r.status)) r = await call(url, { form: data, signal });
      if (r.ok) return true;
      if (r.status < 500) return false;
    } catch {}
    if (!i) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

// Forgets the tokens at once, then tells OpenAI. `revoked` in the result says whether OpenAI confirmed.
export async function logout(route) {
  need(route);
  const s = store();
  const old = s.sessions[route];
  if (login?.route === route) { if (login.abort) release(login); login = null; }
  if (old) {
    delete s.sessions[route];
    try { persist(); } catch (e) {
      // Tokens must not come back after a restart, even when the file cannot be rewritten.
      try { fs.rmSync(FILE, { force: true }); } catch { log.error('Could not remove the saved ChatGPT sign-in:', e.code || 'write failed'); }
    }
  }
  announce();
  if (!old) return chatgptStatus();
  bus.emit('chatgpt.auth', { route, signedIn: false, changed: true });
  const revoked = await revoke(route, old);
  return { ...chatgptStatus(), revoked };
}

/* ───────────── access tokens ───────────── */
const inflight = {}; // route → { session, promise }

const signedOut = () => fail('Not signed in to ChatGPT. Sign in under Settings → Model.', 401, 'signed_out');
const sessionExpired = () => fail('Your ChatGPT sign-in has expired. Sign in again under Settings → Model.', 401, 'session_expired');

function refresh(route, session) {
  if (inflight[route]?.session === session) return inflight[route].promise;
  const entry = { session };
  entry.promise = doRefresh(route, session).finally(() => { if (inflight[route] === entry) delete inflight[route]; });
  inflight[route] = entry;
  return entry.promise;
}

async function doRefresh(route, session) {
  const R = ROUTES[route];
  const data = { client_id: session.clientId, grant_type: 'refresh_token', refresh_token: session.refreshToken, ...R.tokenParams };
  const r = await call(R.tokenURL, R.refreshJson ? { json: data } : { form: data });
  const s = store();
  const t = r.ok ? r.body : null;
  if (s.sessions[route] !== session) { // signed out or signed in again meanwhile
    if (t?.refresh_token) revoke(route, { refreshToken: t.refresh_token, clientId: session.clientId });
    if (s.sessions[route]) return s.sessions[route];
    throw signedOut();
  }
  if (t?.access_token) {
    const next = { ...session, accessToken: t.access_token, refreshToken: t.refresh_token || session.refreshToken, expiresAt: expiryOf(t) };
    s.sessions[route] = next;
    tryPersist();
    return next;
  }
  const code = errorCode(r.body);
  if (R.terminal.includes(code) || (R.terminalStatus && r.status === R.terminalStatus)) {
    s.sessions[route] = { ...session, expired: true };
    tryPersist();
    announce();
    throw sessionExpired();
  }
  if (r.ok || r.status >= 500 || r.status === 429 || r.status === 408) throw fail('OpenAI could not renew the ChatGPT sign-in right now. Try again in a moment.', 502, 'network');
  throw fail(`OpenAI could not renew the ChatGPT sign-in (${code || `HTTP ${r.status}`}).`, r.status, code || 'refresh_failed');
}

// `rejected`: an access token the backend answered with 401; it is replaced unless that already happened.
export async function getChatgptAccess({ route, rejected } = {}) {
  need(route);
  if (!isRoute(route)) throw fail('Unknown ChatGPT sign-in route');
  let s = store().sessions[route];
  if (!s) throw signedOut();
  if (s.expired) throw sessionExpired();
  const force = !!rejected && rejected === s.accessToken;
  if (force || (s.expiresAt && s.expiresAt - Date.now() < REFRESH_EARLY_MS)) {
    try { s = await refresh(route, s); } catch (e) {
      // A refresh that failed for now does not matter while the current token still works.
      const usable = !force && store().sessions[route] === s && s.expiresAt > Date.now() + 5000;
      if (!usable) throw e;
    }
  }
  return { accessToken: s.accessToken, accountId: s.accountId || null, baseURL: ROUTES[route].baseURL };
}
