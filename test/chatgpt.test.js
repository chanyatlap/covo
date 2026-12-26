// ChatGPT provider against local mocks: an OpenAI sign-in issuer, both Responses backends and Anthropic.
import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer, waitFor, freePort } from './helpers.js';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'covo-unit-')); // the unit tests import server code
const { toInput, toParameters, sseData } = await import('../server/agent/providers/chatgpt.js');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => { const h = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`; return `${h}.${crypto.sign('RSA-SHA256', Buffer.from(h), privateKey).toString('base64url')}`; };
const AUTH = 'https://api.openai.com/auth';

let mock, base, s, nonce = '';
let tokens = 0;           // access tokens issued so far
const calls = [];         // requests to /…/responses
const claude = [];        // requests to the Anthropic mock
const script = [];        // replies for the next model calls: event arrays or functions (req, res, body)
let models = null;        // reply of the models endpoints, or null for a 500
let modelCalls = [];

const json = (res, status, o, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o)); };
const stream = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 7 };
const completed = (output = []) => ({ type: 'response.completed', response: { model: 'mock-model', output, usage } });
const message = (text, phase) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', ...(phase ? { phase } : {}), content: [{ type: 'output_text', text }] });
const reasoning = (secret) => ({ type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thinking' }], encrypted_content: secret });
const call = (name, args, id = 'call_1') => ({ type: 'function_call', id: 'fc_1', call_id: id, name, arguments: JSON.stringify(args), status: 'completed' });
// Events the way the backends send them; `output` of the last one stays empty, as on the codex backend.
const reply = (...items) => [...items.flatMap((item, output_index) => [
  { type: 'response.output_item.added', output_index, item: { ...item, content: [] } },
  ...(item.type === 'message' ? item.content[0].text.match(/[\s\S]{1,4}/g).map((delta) => ({ type: 'response.output_text.delta', output_index, delta })) : []),
  { type: 'response.output_item.done', output_index, item },
]), completed()];

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  mock = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const url = new URL(req.url, base);
      const p = url.pathname;
      if (p === '/.well-known/openid-configuration') return json(res, 200, { issuer: base, jwks_uri: `${base}/jwks`, revocation_endpoint: `${base}/revoke` });
      if (p === '/jwks') return json(res, 200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
      if (p === '/oauth/token' || p === '/api/accounts/oauth/token') {
        const exp = Math.floor(Date.now() / 1000) + 3600;
        const claims = { iss: base, aud: 'client_issued', exp, nonce, email: 'sara@example.com', [AUTH]: { chatgpt_account_id: 'acct_1', chatgpt_plan_type: 'plus' } };
        return json(res, 200, { access_token: jwt({ exp, n: ++tokens, [AUTH]: claims[AUTH] }), refresh_token: `rt_${tokens}`, id_token: jwt(claims), expires_in: 3600, scope: 'openid resource.invoke chatgpt.tokens.use.direct' });
      }
      if (p.endsWith('/models')) { modelCalls.push({ url: req.url, headers: req.headers }); return models ? json(res, 200, { models }) : json(res, 500, {}); }
      if (p.endsWith('/responses')) {
        const body = JSON.parse(b);
        calls.push({ path: p, headers: req.headers, body });
        const next = script.shift() || reply(message('Hello.'));
        return typeof next === 'function' ? next(req, res, body) : stream(res, next);
      }
      if (p === '/v1/messages') {
        const body = JSON.parse(b);
        claude.push(body);
        return stream(res, [
          { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude here.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ]);
      }
      json(res, 404, {});
    });
  }).listen(port);

  s = await startServer({ COVO_CHATGPT_ISSUER: base, COVO_CHATGPT_BASE_URL: `${base}/codex`, COVO_CHATGPT_API_URL: `${base}/v1`, COVO_CHATGPT_CALLBACK_PORT: String(await freePort()) });
  await s.req('POST', '/api/auth/setup', { password: 'secret123', name: 'Sara' });
  await s.req('PUT', '/api/settings', { provider: { type: 'chatgpt', chatgpt: { route: 'codex' }, anthropic: { apiKey: 'sk-test', baseURL: base } } });
  await signIn('codex');
  await signIn('official');
});
after(async () => { mock?.close(); mock?.closeAllConnections(); await s?.stop(); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });
beforeEach(() => { script.length = 0; });

async function signIn(route) {
  const { url } = (await s.req('POST', '/api/chatgpt/login', { route, method: 'browser' })).body.login;
  const q = new URL(url).searchParams;
  nonce = q.get('nonce') || '';
  const back = new URL(q.get('redirect_uri'));
  back.search = new URLSearchParams({ code: 'abc', state: q.get('state'), ...(route === 'official' ? { client_id: 'client_issued' } : {}) });
  const r = await s.req('POST', '/api/chatgpt/login/complete', { url: back.href });
  assert.equal(r.body.routes?.[route]?.signedIn, true, JSON.stringify(r.body));
}

const boot = async () => (await s.req('GET', '/api/bootstrap')).body;
const use = (chatgpt, type = 'chatgpt') => s.req('PUT', '/api/settings', { provider: { type, chatgpt } });
let turn = 0;
// Sends a message, waits until the agent is idle again; returns the feed items after it.
async function say(text) {
  const mark = `${text} #${++turn}`;
  await s.req('POST', '/api/messages', { text: mark });
  return waitFor(async () => {
    const b = await boot();
    const after = b.feed.slice(b.feed.findIndex((f) => f.text === mark) + 1);
    return after.some((f) => f.kind === 'error' || (f.kind === 'assistant' && !f.streaming && !f.progress)) && b.state !== 'thinking' && b.state !== 'writing' && after;
  });
}
const errorIn = (feed) => feed.find((f) => f.kind === 'error')?.text;
const textIn = (feed) => feed.filter((f) => f.kind === 'assistant' && !f.progress).map((f) => f.text).join('|');

test('codex route: request shape, tool round trip, phase and reasoning replay', async () => {
  await use({ route: 'codex', model: 'gpt-6.3-astra', effort: 'ultra' });
  const n = calls.length;
  script.push(
    reply(reasoning('secret-1'), message('On it. ✓', 'commentary'), message('Naming the topic.', 'commentary'), call('set_topic', { title: 'Launch' })),
    reply(message('Topic is set.', 'final_answer')),
  );
  const before = (await boot()).usage;
  await say('start');
  const f = await waitFor(async () => { const b = await boot(); return b.feed.some((x) => x.text === 'Topic is set.' && !x.streaming) && b.feed; });
  assert.ok(f.some((x) => x.text === 'On it. ✓'));
  assert.ok(f.some((x) => x.text === 'Naming the topic.'));
  assert.ok(f.every((x) => !x.streaming)); // two messages in one reply: neither bubble is left open
  assert.ok((await boot()).topics.some((t) => t.title === 'Launch'));

  const [a, b] = calls.slice(n);
  assert.equal(a.path, '/codex/responses');
  assert.equal(a.headers['chatgpt-account-id'], 'acct_1');
  assert.equal(a.headers.originator, 'covo');
  assert.equal(a.headers['user-agent'], 'covo');
  assert.equal(a.headers.accept, 'text/event-stream');
  assert.match(a.headers.authorization, /^Bearer ey/);
  assert.equal(a.body.store, false);
  assert.equal(a.body.stream, true);
  assert.ok(a.body.instructions.length > 100);
  assert.deepEqual(a.body.include, ['reasoning.encrypted_content']);
  assert.equal(a.body.reasoning.effort, 'max'); // the API's name for the highest effort
  for (const k of ['max_output_tokens', 'temperature', 'top_p', 'metadata', 'user', 'truncation', 'previous_response_id']) assert.ok(!(k in a.body), k);
  assert.ok(a.body.tools.some((t) => t.type === 'web_search'));
  const fn = a.body.tools.find((t) => t.name === 'set_topic');
  assert.equal(fn.type, 'function');
  assert.equal(fn.strict, false);

  const tail = b.body.input.slice(-5);
  assert.deepEqual(tail.map((i) => i.type), ['reasoning', 'message', 'message', 'function_call', 'function_call_output']);
  assert.equal(tail[0].encrypted_content, 'secret-1');
  assert.equal(tail[1].phase, 'commentary');
  assert.equal(tail[3].call_id, tail[4].call_id);
  assert.match(tail[4].output, /"ok":true/);
  assert.ok(b.body.input.every((i) => !('id' in i) && i.role !== 'system'));
  assert.equal(a.body.prompt_cache_key, b.body.prompt_cache_key);

  const u = (await boot()).usage;
  assert.equal(u.inputTokens - before.inputTokens, 80);
  assert.equal(u.cacheReadTokens - before.cacheReadTokens, 120);
  assert.equal(u.outputTokens - before.outputTokens, 14);
});

test('reasoning is not replayed to another model or route; the phase is', async () => {
  await use({ model: 'gpt-5.5' });
  await say('other model');
  const r = calls.at(-1).body;
  assert.equal(r.model, 'gpt-5.5');
  assert.equal(r.reasoning.effort, 'xhigh'); // ultra is above what gpt-5.5 supports
  assert.ok(!r.input.some((i) => i.type === 'reasoning'));
  assert.ok(r.input.some((i) => i.phase === 'final_answer'));
  await use({ model: 'gpt-6.3-astra', route: 'official' });
  await say('other route');
  assert.ok(!calls.at(-1).body.input.some((i) => i.type === 'reasoning'));
  await use({ route: 'codex' });
  await say('back');
  assert.ok(calls.at(-1).body.input.some((i) => i.encrypted_content === 'secret-1'));
});

test('official route: URL, bearer only, tools in a namespace', async () => {
  await use({ route: 'official' });
  const n = calls.length;
  script.push(reply({ ...call('set_topic', { title: 'Official' }, 'call_o'), namespace: 'covo' }), reply(message('Done here.')));
  await say('official');
  const [a, b] = calls.slice(n);
  assert.equal(a.path, '/v1/responses');
  assert.match(a.headers.authorization, /^Bearer ey/);
  assert.ok(!a.headers['chatgpt-account-id'] && !a.headers.originator);
  assert.ok(a.body.tools.every((t) => t.type !== 'function'));
  const ns = a.body.tools.find((t) => t.type === 'namespace');
  assert.ok(ns.tools.some((t) => t.name === 'set_topic' && t.strict === false));
  assert.equal(b.body.input.at(-2).namespace, ns.name);
  assert.ok((await boot()).topics.some((t) => t.title === 'Official'));
  await use({ route: 'codex' });
});

test('switching to Claude sends no openai_* blocks', async () => {
  await use({}, 'anthropic');
  assert.match(textIn(await say('hi claude')), /Claude here/);
  const sent = JSON.stringify(claude.at(-1).messages);
  assert.ok(!sent.includes('openai_') && !sent.includes('secret-1'));
  assert.ok(sent.includes('Topic is set.'));
  await use({}, 'chatgpt');
});

test('401 refreshes the token once and retries', async () => {
  const n = calls.length, t = tokens;
  script.push((req, res) => json(res, 401, { detail: 'Unauthorized' }));
  assert.match(textIn(await say('expired token')), /Hello/);
  assert.equal(tokens, t + 1);
  assert.notEqual(calls[n].headers.authorization, calls[n + 1].headers.authorization);
  script.push((req, res) => json(res, 401, {}), (req, res) => json(res, 401, {}));
  assert.match(errorIn(await say('still 401')), /didn't accept your sign-in/);
  assert.equal(calls.length, n + 4);
});

test('400 retries once without web search and saved reasoning, for that call only', async () => {
  const n = calls.length;
  const bad = (req, res) => json(res, 400, { error: { message: 'Unsupported tool', type: 'invalid_request_error' } });
  script.push(bad);
  assert.match(textIn(await say('degrade')), /Hello/);
  const [a, b] = calls.slice(n).map((c) => c.body);
  assert.ok(a.tools.some((t) => t.type === 'web_search') && a.input.some((i) => i.type === 'reasoning'));
  assert.ok(!b.tools.some((t) => t.type === 'web_search') && !b.input.some((i) => i.type === 'reasoning'));
  await say('next');
  assert.ok(calls.at(-1).body.tools.some((t) => t.type === 'web_search'));
  const m = calls.length;
  script.push(bad, bad);
  assert.match(errorIn(await say('twice')), /Unsupported tool/);
  assert.equal(calls.length, m + 2);
});

test('usage limit, plan and model errors are explained and not retried', async () => {
  const at = Math.floor(Date.UTC(2031, 4, 6, 12, 30) / 1000);
  const fails = [
    [429, { error: { type: 'usage_limit_reached', message: 'x', resets_at: at } }, /usage limit.*2031/],
    [429, { error: { code: 'subscription_sharing_usage_limit_exceeded' } }, /usage limit.*Usage/],
    [429, { error: { message: 'x' } }, /usage limit.*2031/, { 'x-codex-primary-used-percent': '12', 'x-codex-primary-reset-at': '99', 'x-codex-secondary-used-percent': '100', 'x-codex-secondary-reset-at': String(at) }],
    [403, { error: { code: 'subscription_sharing_user_not_eligible' } }, /plan or workspace/],
    [400, { detail: "The 'x' model is not supported when using Codex with a ChatGPT account." }, /Pick another model/],
    [403, '<html>blocked</html>', /ChatGPT error \(403\)/],
  ];
  for (const [status, body, expected, headers] of fails) {
    const n = calls.length;
    script.push((req, res) => (typeof body === 'string' ? (res.writeHead(status), res.end(body)) : json(res, status, body, headers)));
    const f = await say('limit');
    assert.match(errorIn(f) || JSON.stringify(f), expected);
    assert.equal(calls.length, n + 1);
  }
  const n = calls.length;
  script.push([{ type: 'response.failed', response: { error: { code: 'usage_limit_reached', message: 'x' } } }]);
  assert.match(errorIn(await say('limit mid-stream')), /usage limit/);
  assert.equal(calls.length, n + 1);
});

test('server errors are retried before any output, a stream cut after output is an error', async () => {
  let n = calls.length;
  script.push((req, res) => json(res, 503, { error: { code: 'subscription_sharing_usage_unavailable' } }));
  assert.match(textIn(await say('flaky')), /Hello/);
  assert.equal(calls.length, n + 2);
  n = calls.length;
  script.push([{ type: 'response.output_text.delta', output_index: 0, delta: 'Half a rep' }]);
  const f = await say('cut');
  if (!errorIn(f)) await waitFor(async () => /connection was lost/.test((await boot()).feed.at(-1).text));
  assert.equal(calls.length, n + 1);
});

test('incomplete and refused replies', async () => {
  script.push([{ type: 'response.output_text.delta', output_index: 0, delta: 'Long ans' }, { type: 'response.incomplete', response: { output: [], incomplete_details: { reason: 'max_output_tokens' } } }]);
  assert.equal(textIn(await say('cut off')), 'Long ans');
  script.push([{ type: 'response.incomplete', response: { output: [], incomplete_details: { reason: 'content_filter' } } }]);
  assert.match(errorIn(await say('filtered')), /declined/);
  await say('after');
  assert.ok(JSON.stringify(calls.at(-1).body.input).includes('Long ans'));
});

test('stop aborts the request without an error', async () => {
  let closed = false;
  script.push((req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': hi\n\n'); res.on('close', () => { closed = true; }); });
  const n = calls.length;
  await s.req('POST', '/api/messages', { text: 'never ends' });
  await waitFor(() => calls.length > n);
  await s.req('POST', '/api/stop', {});
  await waitFor(() => closed);
  await new Promise((r) => setTimeout(r, 700)); // longer than the first retry delay
  assert.equal(calls.length, n + 1);
  assert.equal((await boot()).feed.at(-1).text, 'never ends');
});

test('models: built-in fallback, then the account list; connection test', async () => {
  models = null;
  let r = (await s.req('GET', '/api/chatgpt/models')).body;
  assert.equal(r.source, 'builtin');
  assert.equal(r.models[0].id, 'gpt-6.3-astra');
  assert.ok(!r.models.find((m) => m.id === 'gpt-5.5').efforts.includes('max'));
  models = [
    { slug: 'b', display_name: 'B', visibility: 'list', priority: 9, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], default_reasoning_level: 'low' },
    { slug: 'secret', display_name: 'S', visibility: 'hide', priority: 0 },
    { slug: 'gpt-5.5', display_name: 'A', visibility: 'list', priority: 1 },
  ];
  modelCalls = [];
  r = (await s.req('GET', '/api/chatgpt/models')).body;
  assert.equal(r.source, 'account');
  assert.deepEqual(r.models.map((m) => m.id), ['gpt-5.5', 'b']);
  assert.deepEqual(r.models[1], { id: 'b', name: 'B', description: '', efforts: ['low', 'high'], defaultEffort: 'low' });
  await s.req('GET', '/api/chatgpt/models');
  assert.equal(modelCalls.length, 1); // cached
  assert.equal(modelCalls[0].url, '/codex/models?client_version=0.180.0');
  await use({ model: 'b', effort: 'medium' });
  await say('clamped');
  assert.equal(calls.at(-1).body.reasoning.effort, 'low');
  await use({ model: 'my-custom', effort: 'medium' });
  await say('custom');
  assert.equal(calls.at(-1).body.reasoning.effort, 'medium');
  await use({ route: 'official' });
  r = (await s.req('GET', '/api/chatgpt/models')).body;
  assert.deepEqual(r.models.map((m) => m.id), ['b', 'gpt-5.5']); // server order
  assert.equal(modelCalls.at(-1).url, '/v1/models');
  assert.ok(!modelCalls.at(-1).headers['chatgpt-account-id']);
  script.push(reply(message('ready')));
  assert.deepEqual((await s.req('POST', '/api/settings/test', {})).body, { ok: true, model: 'mock-model', reply: 'ready' });
  assert.ok(!calls.at(-1).body.tools);
});

/* ---------------- units ---------------- */
const opts = { model: 'm', route: 'codex' };

test('orphaned tool calls and results are repaired', () => {
  const input = toInput([
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'x' }, { type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 't', input: {} }, { type: 'tool_use', id: 'b', name: 't', input: { q: 1 } }] },
    { role: 'user', content: [{ type: 'text', text: 'and' }, { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'B' }], is_error: true }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c', name: 't', input: {} }] },
  ], opts);
  assert.deepEqual(input.map((i) => i.call_id || i.role), ['user', 'a', 'b', 'b', 'a', 'user', 'c', 'c']);
  assert.match(input[3].output, /failed[\s\S]*B/);
  assert.match(input[4].output, /Interrupted/);
  assert.match(input[7].output, /Interrupted/);
});

test('images, PDFs and foreign blocks', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } };
  const item = { type: 'reasoning', summary: [], encrypted_content: 'e' };
  const input = toInput([
    { role: 'user', content: [image, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'BBB' } }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'server_tool_use', id: 's', name: 'web_search', input: {} }, { type: 'web_search_tool_result', tool_use_id: 's', content: [] }, { type: 'tool_use', id: 'a', name: 'screenshot', input: {} }, { type: 'openai_reasoning', ...opts, item }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [image, { type: 'text', text: 'ok' }] }] },
  ], opts);
  assert.deepEqual(input[0].content[0], { type: 'input_image', image_url: 'data:image/png;base64,AAA', detail: 'auto' });
  assert.deepEqual(input[0].content[1], { type: 'input_file', filename: 'document.pdf', file_data: 'data:application/pdf;base64,BBB' });
  assert.deepEqual(input.slice(1).map((i) => i.type), ['function_call', 'function_call_output']); // reasoning with nothing after it is dropped
  assert.deepEqual(input[2].output.map((p) => p.type), ['input_image', 'input_text']);
});

test('tool schemas are adapted on a copy', () => {
  const schema = { type: 'object', anyOf: [{ required: ['a'] }], properties: { a: { type: 'array' }, type: { type: 'object' } } };
  const saved = structuredClone(schema);
  assert.deepEqual(toParameters(schema), { type: 'object', properties: { a: { type: 'array', items: {} }, type: { type: 'object', properties: {} } } });
  assert.deepEqual(schema, saved);
  assert.deepEqual(toParameters({ type: 'object' }), { type: 'object', properties: {} });
});

test('SSE parsing survives any chunking, line ending and multi-byte split', async () => {
  const raw = 'event: x\ndata: {"a":\ndata: "é漢🙂"}\n\n: ping\n\ndata:two\n\ndata: tail';
  for (const eol of ['\n', '\r\n', '\r']) {
    const bytes = Buffer.from(raw.replaceAll('\n', eol));
    for (const size of [1, 2, 3, 7, 1000]) {
      const chunks = async function* () { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); };
      const got = [];
      for await (const d of sseData(chunks())) got.push(d);
      assert.deepEqual(got, ['{"a":\n"é漢🙂"}', 'two', 'tail'], `${JSON.stringify(eol)} ${size}`);
    }
  }
});

test('signing out, chatting with the demo and signing back in keeps real data', async () => {
  await use({ route: 'official' });
  await say('real work');
  const mark = `real work #${turn}`;
  const routine = (await s.req('POST', '/api/routines', { title: 'Mine', prompt: 'x', time: '08:00' })).body.id;
  const kept = async (why) => {
    const b = await boot();
    assert.ok(b.feed.some((f) => f.text === mark), why);
    assert.ok(b.routines.some((r) => r.id === routine), why);
  };
  await s.req('POST', '/api/chatgpt/logout', { route: 'official' });
  assert.equal((await boot()).provider, 'demo');
  await s.req('POST', '/api/demo/start'); // what the web app does when it opens on the demo
  await say('hello');
  await signIn('official');
  assert.equal((await boot()).provider, 'chatgpt');
  await kept('signed in again');

  await s.req('POST', '/api/chatgpt/logout', { route: 'official' });
  await use({}, 'anthropic');
  await kept('switched to another provider');

  // An emptied conversation still leaves routines worth keeping.
  await s.req('POST', '/api/reset', { scope: 'conversation' });
  await use({}, 'demo');
  await s.req('POST', '/api/demo/start');
  await use({}, 'anthropic');
  assert.ok((await boot()).routines.some((r) => r.id === routine), 'cleared conversation');
  await use({ route: 'official' });
  await signIn('official');
});
