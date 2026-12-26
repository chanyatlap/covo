import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { freePort, startServer, waitFor } from './helpers.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const jwt = (claims, key = privateKey) => {
  const head = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`;
  return `${head}.${crypto.sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
};
const inSec = (s) => Math.floor(Date.now() / 1000) + s;

/* Mock of auth.openai.com for both routes. `m` changes what it answers. */
let issuer, mock, m, seen, n = 0;
const DIRECT = 'chatgpt.tokens.use.direct';
const reset = () => {
  m = { codes: {}, life: 3600, scope: `openid email ${DIRECT}`, idKey: privateKey, idClaims: {}, refresh: null, exchangeDelay: 0, device: 403 };
  seen = { exchange: [], refresh: [], revoke: [], usercode: [], poll: [] };
};
reset();

function tokens(official, clientId, nonce) {
  n++;
  const auth = { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_plan_type: 'plus' } };
  return {
    access_token: jwt({ exp: inSec(m.life), jti: `SECRET-access-${n}`, ...(official ? {} : auth) }),
    refresh_token: `SECRET-refresh-${n}`,
    id_token: jwt({ iss: issuer, aud: clientId, exp: inSec(3600), email: 'sara@example.com', nonce, ...auth, ...m.idClaims }, m.idKey),
    expires_in: m.life, token_type: 'Bearer', ...(official ? { scope: m.scope } : {}),
  };
}

async function handle(req, res) {
  let raw = '';
  for await (const c of req) raw += c;
  const type = req.headers['content-type'] || '';
  const b = type.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
  const json = (status, o) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const official = req.url.startsWith('/api/accounts/oauth');
  switch (req.url) {
    case '/.well-known/openid-configuration': return json(200, { issuer, jwks_uri: `${issuer}/jwks`, revocation_endpoint: `${issuer}/api/accounts/oauth/revoke` });
    case '/jwks': return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    case '/oauth/revoke': case '/api/accounts/oauth/revoke': seen.revoke.push(b); res.writeHead(200); return res.end();
    case '/api/accounts/deviceauth/usercode': seen.usercode.push(b); return json(200, { device_auth_id: 'dev-1', user_code: 'ABCD-1234', interval: '1' });
    case '/api/accounts/deviceauth/token': {
      seen.poll.push(b);
      if (m.device !== 200) return json(m.device, { error: 'pending' });
      const verifier = 'device-verifier';
      m.codes['device-code'] = { challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
      return json(200, { authorization_code: 'device-code', code_verifier: verifier, code_challenge: m.codes['device-code'].challenge });
    }
    case '/oauth/token': case '/api/accounts/oauth/token': {
      if (b.grant_type === 'refresh_token') {
        seen.refresh.push({ ...b, type });
        if (m.refreshGate) await m.refreshGate;
        if (m.refresh) return json(m.refresh.status, m.refresh.body);
        return json(200, tokens(official, b.client_id));
      }
      seen.exchange.push({ ...b, type });
      if (m.exchangeDelay) await new Promise((r) => setTimeout(r, m.exchangeDelay));
      const c = m.codes[b.code];
      delete m.codes[b.code];
      if (!c || crypto.createHash('sha256').update(b.code_verifier).digest('base64url') !== c.challenge) return json(400, { error: 'invalid_grant' });
      return json(200, tokens(official, b.client_id, c.nonce));
    }
    default: return json(404, {});
  }
}

// What the browser would do: "approve" the sign-in page and return the redirect address.
function approve(loginUrl, extra = {}) {
  const q = new URL(loginUrl).searchParams;
  const code = `code-${++n}`;
  m.codes[code] = { challenge: q.get('code_challenge'), nonce: q.get('nonce') };
  const u = new URL(q.get('redirect_uri'));
  u.search = new URLSearchParams({ code, state: q.get('state'), ...(q.get('client_id') === 'dynamic_agent_client' ? { client_id: 'issued-client' } : {}), ...extra });
  return u.href;
}
const local = (u) => u.replace('//localhost:', '//127.0.0.1:');

let A, bus, dir, file, port;
const events = [];
before(async () => {
  mock = http.createServer((req, res) => { handle(req, res).catch(() => res.destroy()); });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${mock.address().port}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'covo-chatgpt-'));
  file = path.join(dir, 'chatgpt-auth.json');
  port = await freePort();
  Object.assign(process.env, { DATA_DIR: dir, COVO_CHATGPT_ISSUER: issuer, COVO_CHATGPT_CALLBACK_PORT: String(port) });
  A = await import('../server/agent/providers/chatgpt-auth.js');
  ({ bus } = await import('../server/bus.js'));
  bus.on('chatgpt.auth', (e) => events.push(e));
});
beforeEach(async () => {
  A.cancelLogin();
  await A.logout('codex');
  await A.logout('official');
  reset();
  events.length = 0;
});
after(() => { A.cancelLogin(); mock.closeAllConnections(); mock.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function signIn(route, opts) {
  const st = await A.startLogin(route, 'browser', opts);
  return A.completeLogin(approve(st.login.url));
}
const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const noSecrets = (x) => assert.doesNotMatch(typeof x === 'string' ? x : JSON.stringify(x), /SECRET|eyJ/);

test('codex: browser sign-in through the listener, PKCE, file mode', async () => {
  const st = await A.startLogin('codex', 'browser');
  assert.equal(st.login.listening, true);
  const q = new URL(st.login.url).searchParams;
  assert.equal(q.get('redirect_uri'), `http://localhost:${port}/auth/callback`);
  assert.equal(q.get('client_id'), 'app_EMoamEEZ73f0CkXaXp7hrann');
  assert.equal(q.get('code_challenge_method'), 'S256');
  const r = await fetch(local(approve(st.login.url)));
  assert.equal(r.status, 200);
  assert.match(await r.text(), /signed in/);
  assert.match(seen.exchange[0].type, /urlencoded/);
  const now = A.chatgptStatus();
  assert.deepEqual(now.routes.codex, { signedIn: true, expired: false, email: 'sara@example.com', plan: 'plus' });
  assert.equal(now.login, null);
  assert.equal(now.routes.official.signedIn, false);
  noSecrets(now);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(events, [{ route: 'codex', signedIn: true, changed: true }]);
  const acc = await A.getChatgptAccess({ route: 'codex' });
  assert.equal(acc.accountId, 'acct-1');
  assert.equal(acc.accessToken, saved().sessions.codex.accessToken);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/auth/callback`), 'listener closed');
});

test('a wrong state or malformed address is refused and leaves the sign-in usable', async () => {
  const st = await A.startLogin('codex', 'browser');
  const good = approve(st.login.url);
  const bad = new URL(good); bad.searchParams.set('state', '<script>');
  const page = await fetch(local(bad.href));
  assert.equal(page.status, 400);
  assert.doesNotMatch(await page.text(), /<script>/);
  await assert.rejects(A.completeLogin(bad.href), { status: 400, code: 'bad_state' });
  for (const x of ['', 'hello', 'http://localhost/auth/callback', 'http://[', null]) await assert.rejects(A.completeLogin(x), { status: 400, code: 'bad_url' });
  assert.equal(seen.exchange.length, 0);
  assert.equal(A.chatgptStatus().login.state, 'pending');
  assert.equal((await A.completeLogin(good.replace('http://', ''))).routes.codex.signedIn, true);
});

test('callback and paste at the same time exchange once', async () => {
  m.exchangeDelay = 100;
  const url = approve((await A.startLogin('codex', 'browser')).login.url);
  const [page, st] = await Promise.all([fetch(local(url)), A.completeLogin(url)]);
  assert.equal(page.status, 200);
  assert.equal(st.routes.codex.signedIn, true);
  assert.equal(seen.exchange.length, 1);
  assert.equal((await A.completeLogin(url)).routes.codex.signedIn, true, 'late paste is fine');
  assert.equal(seen.exchange.length, 1);
});

test('declined and cancelled sign-ins store nothing', async () => {
  let st = await A.startLogin('codex', 'browser');
  const q = new URL(st.login.url).searchParams;
  await assert.rejects(A.completeLogin(`http://localhost/auth/callback?error=access_denied&state=${q.get('state')}`), /declined/);
  assert.equal(A.chatgptStatus().login.state, 'error');
  m.exchangeDelay = 100;
  st = await A.startLogin('codex', 'browser');
  const p = A.completeLogin(approve(st.login.url));
  p.catch(() => {});
  await waitFor(() => seen.exchange.length, 2000, 5);
  A.cancelLogin();
  await assert.rejects(p, { code: 'cancelled' });
  assert.equal(A.hasChatgptSession('codex'), false);
  await waitFor(() => seen.revoke.length, 2000, 10);
});

test('port in use: pasting still works', async () => {
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(port, '127.0.0.1', r));
  try {
    const st = await A.startLogin('official', 'browser');
    assert.equal(st.login.listening, false);
    assert.equal((await A.completeLogin(approve(st.login.url))).routes.official.signedIn, true);
  } finally { await new Promise((r) => blocker.close(r)); }
});

test('device code: pending, then approved', async () => {
  const st = await A.startLogin('codex', 'device');
  assert.equal(st.login.userCode, 'ABCD-1234');
  assert.equal(st.login.verificationUrl, `${issuer}/codex/device`);
  await waitFor(() => seen.poll.length >= 1, 5000, 50);
  assert.equal(A.hasChatgptSession('codex'), false);
  m.device = 200;
  await waitFor(() => A.hasChatgptSession('codex'), 5000, 50);
  assert.deepEqual(seen.poll[0], { device_auth_id: 'dev-1', user_code: 'ABCD-1234' });
  assert.equal(seen.exchange[0].redirect_uri, `${issuer}/deviceauth/callback`);
  await assert.rejects(A.startLogin('official', 'device'), { status: 400 });
});

test('device code: a cancelled sign-in stops polling', async () => {
  await A.startLogin('codex', 'device');
  A.cancelLogin();
  m.device = 200;
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(seen.poll.length, 0);
  assert.equal(A.hasChatgptSession('codex'), false);
});

test('official: registers a client, reuses it, keeps the host id after sign-out', async () => {
  const st = await A.startLogin('official', 'browser', { newAccount: true });
  const q = new URL(st.login.url).searchParams;
  assert.equal(q.get('client_id'), 'dynamic_agent_client');
  assert.equal(q.get('agent_name_hint'), 'Covo');
  assert.match(q.get('ext_agent_host_id'), /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(q.get('redirect_uri'), `http://127.0.0.1:${port}/auth/callback`);
  assert.equal(q.get('resource'), 'https://api.openai.com/v1');
  assert.ok(q.get('nonce') && q.get('scope').includes(DIRECT));
  const noClient = new URL(approve(st.login.url)); noClient.searchParams.delete('client_id');
  await assert.rejects(A.completeLogin(noClient.href), { code: 'bad_client' });
  await A.completeLogin(approve(st.login.url));
  assert.equal(seen.exchange[0].client_id, 'issued-client');
  assert.equal(seen.exchange[0].resource, 'https://api.openai.com/v1');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /dynamic_agent_client/);
  assert.equal((await A.getChatgptAccess({ route: 'official' })).accountId, null);

  const again = new URL((await A.startLogin('official', 'browser')).login.url).searchParams;
  assert.equal(again.get('client_id'), 'issued-client');
  assert.equal(again.get('login_hint'), 'sara@example.com');
  assert.equal(again.has('agent_name_hint'), false);
  await assert.rejects(A.completeLogin(approve(A.chatgptStatus().login.url, { client_id: 'someone-else' })), { code: 'bad_client' });

  const out = await A.logout('official');
  assert.equal(out.revoked, true);
  assert.equal(seen.revoke[0].client_id, 'issued-client');
  assert.equal(saved().hostId, q.get('ext_agent_host_id'));
  assert.deepEqual(saved().sessions, {});
});

test('official: unverifiable ID tokens and missing plan permission are refused', async () => {
  const cases = [
    [{ idClaims: { nonce: 'nope' } }, /nonce/], [{ idClaims: { aud: 'x' } }, /audience/], [{ idClaims: { iss: 'https://evil.example' } }, /issuer/],
    [{ idClaims: { exp: 1000 } }, /expired/], [{ idKey: other }, /signature/], [{ scope: 'openid email' }, /permission/],
  ];
  for (const [change, why] of cases) {
    reset(); Object.assign(m, change);
    await assert.rejects(signIn('official'), why);
    assert.equal(A.hasChatgptSession('official'), false);
    assert.match(A.chatgptStatus().login.error, why);
  }
});

test('concurrent calls refresh once; rotation is saved; routes are independent', async () => {
  for (const route of ['codex', 'official']) {
    m.life = 60;
    await signIn(route);
    const old = saved().sessions[route];
    m.life = 3600;
    seen.refresh.length = 0;
    const all = await Promise.all(Array.from({ length: 6 }, () => A.getChatgptAccess({ route })));
    assert.equal(seen.refresh.length, 1);
    assert.equal(seen.refresh[0].refresh_token, old.refreshToken);
    assert.equal('scope' in seen.refresh[0], false);
    assert.match(seen.refresh[0].type, route === 'codex' ? /json/ : /urlencoded/);
    assert.equal(new Set(all.map((a) => a.accessToken)).size, 1);
    assert.notEqual(saved().sessions[route].refreshToken, old.refreshToken);
    assert.equal(saved().sessions[route].accessToken, all[0].accessToken);
    // A 401 on the old token does not refresh again; one on the current token does.
    assert.equal((await A.getChatgptAccess({ route, rejected: old.accessToken })).accessToken, all[0].accessToken);
    assert.equal(seen.refresh.length, 1);
    assert.notEqual((await A.getChatgptAccess({ route, rejected: all[0].accessToken })).accessToken, all[0].accessToken);
    assert.equal(seen.refresh.length, 2);
  }
  assert.equal(A.hasChatgptSession('codex') && A.hasChatgptSession('official'), true);
});

test('temporary refresh failures keep the session; final ones mark it expired', async () => {
  m.life = 60;
  await signIn('official');
  m.refresh = { status: 503, body: {} };
  const { accessToken } = await A.getChatgptAccess({ route: 'official' });
  assert.ok(accessToken, 'still valid, so it is used');
  await assert.rejects(A.getChatgptAccess({ route: 'official', rejected: accessToken }), { code: 'network' });
  assert.equal(A.chatgptStatus().routes.official.expired, false);
  m.refresh = { status: 400, body: { error: { code: 'refresh_token_reused', message: 'SECRET' } } };
  await assert.rejects(A.getChatgptAccess({ route: 'official' }), (e) => e.code === 'session_expired' && !/SECRET/.test(e.message));
  assert.equal(A.chatgptStatus().routes.official.expired, true);
  assert.equal(A.hasChatgptSession('official'), true);
  const count = seen.refresh.length;
  await assert.rejects(A.getChatgptAccess({ route: 'official' }), { code: 'session_expired' });
  assert.equal(seen.refresh.length, count);
  m.refresh = null; m.life = 3600;
  await signIn('official');
  assert.equal(A.chatgptStatus().routes.official.expired, false);
});

test('signing out during a refresh does not bring tokens back', async () => {
  m.life = 60;
  await signIn('codex');
  let open;
  m.refreshGate = new Promise((r) => { open = r; });
  const p = A.getChatgptAccess({ route: 'codex' });
  p.catch(() => {});
  await waitFor(() => seen.refresh.length, 2000, 5);
  await A.logout('codex');
  open();
  await assert.rejects(p, { code: 'signed_out' });
  assert.equal(A.hasChatgptSession('codex'), false);
  assert.doesNotMatch(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', /SECRET|eyJ/);
  await waitFor(() => seen.revoke.length === 2, 2000, 10);
});

test('server: sign-in over HTTP leaves the demo, never exposes tokens, reset signs out', async () => {
  const s = await startServer({ COVO_CHATGPT_ISSUER: issuer, COVO_CHATGPT_CALLBACK_PORT: String(await freePort()) });
  try {
    assert.equal((await s.req('GET', '/api/chatgpt/status')).status, 401);
    await s.req('POST', '/api/auth/setup', { password: 'secret123', name: 'Sara' });
    await s.req('PUT', '/api/settings', { provider: { type: 'chatgpt' } });
    let b = (await s.req('GET', '/api/bootstrap')).body;
    assert.equal(b.provider, 'demo');
    assert.ok(b.tasks.length);
    await s.req('POST', '/api/demo/start');

    // Signing in on the route that is not selected keeps the demo.
    let st = (await s.req('POST', '/api/chatgpt/login', { route: 'codex', method: 'browser' })).body;
    await s.req('POST', '/api/chatgpt/login/complete', { url: approve(st.login.url) });
    b = (await s.req('GET', '/api/bootstrap')).body;
    assert.equal(b.provider, 'demo');
    assert.ok(b.tasks.length);

    st = (await s.req('POST', '/api/chatgpt/login', {})).body;
    assert.equal(st.login.route, 'official');
    assert.equal((await s.req('POST', '/api/chatgpt/login/complete', { url: 'nope' })).status, 400);
    const done = await s.req('POST', '/api/chatgpt/login/complete', { url: approve(st.login.url) });
    assert.equal(done.body.routes.official.signedIn, true);
    b = (await s.req('GET', '/api/bootstrap')).body;
    assert.equal(b.provider, 'chatgpt');
    assert.equal(b.tasks.length, 0, 'demo data cleared');
    assert.equal(b.chatgpt.routes.codex.signedIn, true);

    noSecrets(done.body);
    noSecrets(s.log());
    for (const p of ['/api/chatgpt/status', '/api/bootstrap', '/api/settings', '/api/export', '/api/logs']) {
      const r = await s.req('GET', p);
      assert.equal(r.status, 200, p);
      noSecrets(r.body);
    }
    await s.req('POST', '/api/reset', { scope: 'all' });
    st = (await s.req('GET', '/api/chatgpt/status')).body;
    assert.equal(st.routes.official.signedIn || st.routes.codex.signedIn, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'chatgpt-auth.json'), 'utf8')).sessions, {});
  } finally { await s.stop(); }
});
