import crypto from 'node:crypto';
import { getSettings } from '../../config.js';
import { bus } from '../../bus.js';
import { log } from '../../util.js';
import { CHATGPT, ChatgptError, getChatgptAccess } from './chatgpt-auth.js';

// ChatGPT plan usage through the Responses API (streaming, stateless: store:false).
// Two routes share this file: `official` (api.openai.com) and `codex` (the Codex CLI's backend).
// Converts to/from the app's canonical Anthropic-style blocks. What only OpenAI understands is kept
// in the transcript as `openai_*` blocks, which loop.js removes before calling any other provider:
//   openai_reasoning { model, route, item }  encrypted reasoning, replayed to the same model + route
//   openai_item      { model, route, item }  a hosted web search call (reasoning may refer to it)
//   openai_phase     { phase }               label of the text block that follows it

const NAMESPACE = 'covo';
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
// ultra and persistent are max plus a mode of the Codex app (delegation, long-running goals), which Covo
// doesn't have, and the API documents nothing above max: they are not offered, and are sent as max.
const APP_MODES = ['ultra', 'persistent'];
const upTo = (e) => LEVELS.slice(2, LEVELS.indexOf(e) + 1);
const model = (id, name, description, top, defaultEffort = 'medium') => ({ id, name, description, efforts: upTo(top), defaultEffort });

// Used until the account's own list has been fetched, and for efforts that list leaves out.
const BUILTIN = [
  model('gpt-6.3-astra', 'GPT-6.3 Astra', 'Most capable', 'max', 'low'),
  model('gpt-6.2-sol', 'GPT-6.2 Sol', 'Fast, for everyday work', 'max', 'low'),
  model('gpt-6.2-astra', 'GPT-6.2 Astra', 'Previous generation, for complex work', 'max', 'low'),
  model('gpt-6.1-terra', 'GPT-6.1 Terra', 'Efficient, strong at images', 'max', 'low'),
  model('gpt-6.1-sol', 'GPT-6.1 Sol', 'Previous generation, for everyday work', 'max', 'low'),
  model('gpt-6-astra', 'GPT-6 Astra', 'Previous generation, for complex work', 'max', 'low'),
  model('gpt-6-sol', 'GPT-6 Sol', 'Legacy, for everyday work', 'max'),
  model('gpt-6-luna', 'GPT-6 Luna', 'Fast and light', 'max'),
  model('gpt-5.6-sol', 'GPT-5.6 Sol', 'Legacy, for everyday work', 'max', 'low'),
  model('gpt-5.6-terra', 'GPT-5.6 Terra', 'Legacy, balanced', 'max'),
  model('gpt-5.6-luna', 'GPT-5.6 Luna', 'Legacy, fast', 'max'),
  model('gpt-5.5', 'GPT-5.5', 'Legacy', 'xhigh'),
];

const config = () => {
  const c = getSettings().provider.chatgpt;
  return { ...c, model: c.model || BUILTIN[0].id, route: c.route === 'codex' ? 'codex' : 'official' };
};
const fail = (message, code, extra = {}) => Object.assign(new ChatgptError(message, { status: 502, code }), extra);
const aborted = () => new DOMException('The request was aborted', 'AbortError');
const checkAbort = (signal) => { if (signal?.aborted) throw aborted(); };
const pause = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(aborted());
  const stop = () => { clearTimeout(t); reject(aborted()); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

/* ---------------- transcript -> Responses input ---------------- */
function mediaPart(b) {
  const src = b.source || {};
  if (src.type === 'text' && src.data) return { type: 'input_text', text: src.data };
  const url = src.type === 'base64' ? `data:${src.media_type};base64,${src.data}` : src.type === 'url' ? src.url : null;
  if (!url) return { type: 'input_text', text: `[${b.type} not available]` };
  if (b.type === 'image') return { type: 'input_image', image_url: url, detail: 'auto' };
  return src.type === 'url' ? { type: 'input_file', file_url: url } : { type: 'input_file', filename: b.title || 'document.pdf', file_data: url };
}

const inputPart = (b) => (b?.type === 'text' ? (b.text ? { type: 'input_text', text: b.text } : null) : b?.type === 'image' || b?.type === 'document' ? mediaPart(b) : null);

function toolOutput(b) {
  const parts = (typeof b.content === 'string' ? [{ type: 'text', text: b.content }] : b.content || []).map(inputPart).filter(Boolean);
  if (b.is_error) parts.unshift({ type: 'input_text', text: '[The tool call failed]' });
  if (!parts.length) return '(no output)';
  return parts.every((p) => p.type === 'input_text') ? parts.map((p) => p.text).join('\n') : parts;
}

// The transcript is windowed and turns can be aborted, but the API insists that every call has an
// output and every output a call: missing outputs are filled in, outputs without a call are dropped.
export function toInput(messages, { model, route, replay = true }) {
  const input = [];
  const open = new Set();
  const settle = () => {
    for (const call_id of open) input.push({ type: 'function_call_output', call_id, output: '[Interrupted: this tool call has no recorded result]' });
    open.clear();
  };
  for (const m of messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content || [];
    if (m.role === 'assistant') {
      settle();
      const items = [];
      let phase;
      for (const b of blocks) {
        if (b.type === 'text') {
          if (b.text) items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: b.text }], ...(phase ? { phase } : {}) });
          phase = undefined;
        } else if (b.type === 'openai_phase') phase = b.phase;
        else if (b.type === 'tool_use') {
          open.add(b.id);
          items.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}), ...(route === 'official' ? { namespace: NAMESPACE } : {}) });
        } else if ((b.type === 'openai_reasoning' || b.type === 'openai_item') && replay && b.model === model && b.route === route) items.push(b.item);
      }
      // Reasoning is only valid in front of the item it led to.
      while (items.at(-1)?.type === 'reasoning') items.pop();
      input.push(...items);
    } else {
      for (const b of blocks) if (b.type === 'tool_result' && open.delete(b.tool_use_id)) input.push({ type: 'function_call_output', call_id: b.tool_use_id, output: toolOutput(b) });
      settle();
      const content = blocks.map(inputPart).filter(Boolean);
      if (content.length) input.push({ type: 'message', role: 'user', content });
    }
  }
  settle();
  return input;
}

// strict:false takes ordinary JSON Schema, except for a few shapes MCP servers do produce: an object
// without `properties`, an array without `items`, a combinator at the top level. Works on a copy.
export function toParameters(schema) {
  const fix = (s) => {
    if (Array.isArray(s)) return s.map(fix);
    if (!s || typeof s !== 'object') return s;
    const out = { ...s };
    for (const k of ['properties', '$defs', 'definitions']) if (out[k] && typeof out[k] === 'object') out[k] = Object.fromEntries(Object.entries(out[k]).map(([n, v]) => [n, fix(v)]));
    for (const k of ['items', 'anyOf', 'oneOf', 'allOf', 'additionalProperties']) if (out[k]) out[k] = fix(out[k]);
    if (out.type === 'object' && !out.properties) out.properties = {};
    if (out.type === 'array' && !out.items) out.items = {};
    return out;
  };
  const { anyOf, oneOf, allOf, not, enum: _enum, ...top } = fix(schema || {});
  return { ...top, type: 'object', properties: top.properties || {} };
}

function toTools(tools, { route, webSearch }) {
  const fns = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: toParameters(t.input_schema), strict: false }));
  // The official route documents function tools inside a namespace, not directly in `tools`.
  const out = route === 'official' && fns.length ? [{ type: 'namespace', name: NAMESPACE, description: 'Actions this assistant can take for the user.', tools: fns }] : fns;
  if (webSearch && !fns.some((f) => f.name === 'web_search')) out.push({ type: 'web_search' });
  return out;
}

function fitEffort(effort, efforts) {
  if (!effort) return null;
  if (efforts?.length && !efforts.includes(effort)) {
    const known = LEVELS.filter((e) => efforts.includes(e));
    const wanted = LEVELS.indexOf(effort);
    if (known.length && wanted >= 0) effort = known.filter((e) => LEVELS.indexOf(e) <= wanted).at(-1) || known[0];
  }
  return APP_MODES.includes(effort) ? 'max' : effort;
}

function buildBody({ system, messages, tools, effort, route, model, webSearch, plain }) {
  const list = toTools(tools, { route, webSearch: webSearch && !plain });
  return {
    model,
    instructions: system,
    input: toInput(messages, { model, route, replay: !plain }),
    ...(list.length ? { tools: list, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: 'covo-' + crypto.createHash('sha256').update(`${model}\n${system}`).digest('hex').slice(0, 32),
    store: false,
    stream: true,
  };
}

/* ---------------- HTTP and errors ---------------- */
const LIMIT = /usage_limit|insufficient_quota|quota_exceeded|spend_limit/;
const NOT_ELIGIBLE = /usage_not_included|user_not_eligible/;
const TRANSIENT = /^(server_error|internal_server_error|server_is_overloaded|server_overloaded|slow_down)$|(usage|user)_unavailable$/;
const NO_MODEL = /model\b.*\b(not (supported|found|available|exist)|does not exist|no access|requires a newer)/i;

function resetTime(err, headers) {
  if (Number(err?.resets_at) > 0) return Number(err.resets_at) * 1000;
  if (Number(err?.resets_in_seconds) > 0) return Date.now() + Number(err.resets_in_seconds) * 1000;
  // Codex reports each usage window in headers; only the exhausted one says when to come back.
  const ends = ['primary', 'secondary']
    .filter((w) => Number(headers?.get(`x-codex-${w}-used-percent`)) >= 100)
    .map((w) => Number(headers.get(`x-codex-${w}-reset-at`)) * 1000).filter((t) => t > 0);
  return ends.length ? Math.max(...ends) : null;
}

// `err` is an error object from a JSON body, an `error` event or response.failed.
function backendError(err, status, headers) {
  const detail = typeof err?.detail === 'string' ? err.detail : err?.detail?.message;
  const text = String(err?.message || detail || '').slice(0, 300);
  let code = err?.code || err?.detail?.code || err?.type || '';
  if (NOT_ELIGIBLE.test(code)) code = 'not_eligible';
  else if (LIMIT.test(code) || (status === 429 && code !== 'rate_limit_exceeded')) code = 'usage_limit';
  else if (code === 'model_not_found' || ([400, 403, 404].includes(status) && NO_MODEL.test(text))) code = 'model_unavailable';
  else if (!code) code = status === 401 ? 'unauthorized' : `http_${status || 'error'}`;
  const e = fail(text || `ChatGPT error (${status || code})`, code, { status: status || 502, backend: true });
  e.transient = status >= 500 || TRANSIENT.test(code);
  if (code === 'usage_limit') {
    e.resetAt = resetTime(err, headers);
    e.message = 'ChatGPT usage limit reached' + (e.resetAt ? ` (resets ${new Date(e.resetAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)` : '');
  }
  return e;
}

async function httpError(res) {
  const raw = await res.text().catch(() => '');
  let j; try { j = JSON.parse(raw); } catch {}
  const err = j?.error && typeof j.error === 'object' ? j.error : typeof j?.error === 'string' ? { message: j.error } : j;
  return backendError(err || { message: raw.trim().startsWith('<') ? '' : raw.trim() }, res.status, res.headers);
}

const isTransient = (e) => e.transient || e.code === 'network';
const isBadRequest = (e) => e.backend && e.code !== 'model_unavailable' && e.code !== 'context_length_exceeded'
  && (e.status === 400 || /^(invalid_request_error|invalid_encrypted_content|subscription_sharing_unsupported_capability)$/.test(e.code));

async function send(access, route, path, init = {}) {
  const headers = { Authorization: `Bearer ${access.accessToken}`, ...init.headers };
  if (route === 'codex') {
    headers.originator = CHATGPT.originator;
    headers['User-Agent'] = 'covo';
    if (access.accountId) headers['chatgpt-account-id'] = access.accountId;
  }
  try {
    return await fetch(access.baseURL.replace(/\/$/, '') + path, { ...init, headers });
  } catch (e) {
    checkAbort(init.signal);
    throw fail(`Can't reach ChatGPT: ${e.cause?.code || e.message}`, 'network');
  }
}

// Sends with a fresh token; a 401 forces one token refresh and one more try.
async function authed(route, path, init) {
  let access = await getChatgptAccess({ route });
  checkAbort(init.signal);
  let res = await send(access, route, path, init);
  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    access = await getChatgptAccess({ route, rejected: access.accessToken });
    checkAbort(init.signal);
    res = await send(access, route, path, init);
  }
  if (!res.ok) throw await httpError(res);
  return res;
}

/* ---------------- streaming ---------------- */
// Yields the data of each server-sent event, whatever the chunking and line endings.
export async function* sseData(body) {
  const decoder = new TextDecoder();
  let buf = '', data = [];
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let m;
    // A trailing \r may be half of a \r\n, so it waits for the next chunk.
    while ((m = /\r\n|\n|\r(?!$)/.exec(buf))) {
      const line = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      if (!line) { if (data.length) yield data.join('\n'); data = []; }
      else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
    }
  }
  const rest = (buf + decoder.decode()).replace(/\r$/, '');
  if (rest.startsWith('data:')) data.push(rest.slice(5).trimStart());
  if (data.length) yield data.join('\n');
}

const partText = (item) => (item.content || []).map((p) => p.text ?? p.refusal ?? '').join('');

function toContent(output, { model, route }) {
  const content = [];
  for (const item of output) {
    if (item.type === 'message') {
      const text = partText(item);
      if (!text) continue;
      if (item.phase) content.push({ type: 'openai_phase', phase: item.phase });
      content.push({ type: 'text', text });
    } else if (item.type === 'function_call') {
      let input;
      try { input = item.arguments ? JSON.parse(item.arguments) : {}; } catch { input = { _raw: item.arguments }; }
      content.push({ type: 'tool_use', id: item.call_id, name: item.name, input });
    } else if (item.type === 'reasoning' && item.encrypted_content) {
      content.push({ type: 'openai_reasoning', model, route, item: { type: 'reasoning', summary: item.summary || [], encrypted_content: item.encrypted_content } });
    } else if (item.type === 'web_search_call') {
      const { id, ...rest } = item;
      content.push({ type: 'openai_item', model, route, item: rest });
    }
  }
  return content;
}

async function readStream(res, { model, route, signal, onText, onBlockStart, onTextEnd }) {
  const items = [];        // finished output items by output_index
  const texts = new Map(); // output_index -> text streamed so far
  let end = null;
  // A reply can hold several messages (commentary, then the answer): each becomes its own bubble.
  const start = (i) => { if (!texts.has(i)) { if (texts.size) onTextEnd?.(); texts.set(i, ''); onBlockStart?.({ type: 'text' }); } };
  const say = (i, delta) => { if (!delta) return; start(i); texts.set(i, texts.get(i) + delta); onText?.(delta); };
  const whole = (i, item) => { if (item?.type === 'message' && !texts.get(i)) say(i, partText(item)); }; // arrived without deltas
  try {
    for await (const data of sseData(res.body)) {
      checkAbort(signal);
      let ev; try { ev = JSON.parse(data); } catch { continue; }
      const i = ev.output_index ?? 0;
      switch (ev.type) {
        case 'response.output_item.added': if (ev.item?.type === 'message') start(i); break;
        case 'response.output_text.delta':
        case 'response.refusal.delta': say(i, ev.delta); break;
        case 'response.output_item.done': if (ev.item) { items[i] = ev.item; whole(i, ev.item); } break;
        case 'response.failed': throw backendError(ev.response?.error || {}, ev.response?.error?.status);
        case 'error': throw backendError(ev.error || ev, ev.status || ev.error?.status, null);
        case 'response.completed':
        case 'response.incomplete': end = ev; break;
      }
      if (end) break;
    }
  } catch (e) {
    checkAbort(signal);
    throw e instanceof ChatgptError ? e : fail(`The connection to ChatGPT was lost: ${e.cause?.code || e.message}`, 'network');
  }
  checkAbort(signal);
  if (!end) throw fail('The reply from ChatGPT ended before it was complete', 'network');

  const r = end.response || {};
  // The codex backend can finish with an empty `output`; the items streamed before it are the reply.
  const seen = items.filter(Boolean).length;
  const output = (r.output?.length || 0) >= seen && r.output?.length ? r.output : [...items];
  if (end.type === 'response.incomplete') for (const [i, text] of texts) if (text && !output[i]) output[i] = { type: 'message', content: [{ text }] }; // cut off mid-message
  output.forEach((item, i) => whole(i, item));
  const done = output.filter(Boolean);
  const content = toContent(done, { model, route });

  let stop_reason = content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  if (done.some((it) => it.type === 'message' && it.content?.some((p) => p.type === 'refusal'))) stop_reason = 'refusal';
  if (end.type === 'response.incomplete') {
    const reason = r.incomplete_details?.reason;
    if (reason === 'content_filter') stop_reason = 'refusal';
    else if (reason === 'max_output_tokens') stop_reason = 'max_tokens';
    else throw fail(`ChatGPT stopped early${reason ? `: ${reason}` : ''}`, 'incomplete');
  }
  const u = r.usage;
  const cached = u?.input_tokens_details?.cached_tokens || 0;
  const usage = u && { input_tokens: Math.max(0, (u.input_tokens || 0) - cached), cache_read_input_tokens: cached, output_tokens: u.output_tokens || 0 };
  return { content, stop_reason, usage, model: r.model || model };
}

// One model call. Streams text, returns the final assistant message. Between-tool notes arrive as
// ordinary messages; reasoning summaries are not requested, as they would fill the chat with thoughts.
export async function chatgptTurn(args) {
  const c = config();
  return turn(args, c, c.webSearch);
}

async function turn({ system, messages, tools, effort, signal, onText, onBlockStart, onTextEnd }, { route, model }, webSearch) {
  let shown = false; // once the user has seen output, a retry would repeat it
  const hooks = { onText: (v) => { shown = true; onText?.(v); }, onBlockStart, onTextEnd };
  let plain = false;
  for (let retries = 0; ;) {
    checkAbort(signal);
    let body;
    try {
      const known = [...(cachedModels(route, await getChatgptAccess({ route })) || []), ...BUILTIN].find((m) => m.id === model);
      body = buildBody({ system, messages, tools, effort: fitEffort(effort, known?.efforts), route, model, webSearch, plain });
      const res = await authed(route, '/responses', { method: 'POST', signal, headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body) });
      return await readStream(res, { model, route, signal, ...hooks });
    } catch (e) {
      checkAbort(signal);
      if (shown || !(e instanceof ChatgptError)) throw e;
      const extras = body?.input.some((it) => it.type === 'reasoning' || it.type === 'web_search_call') || body?.tools?.some((t) => t.type === 'web_search');
      if (!plain && extras && isBadRequest(e)) {
        log.warn('ChatGPT rejected the request, retrying without web search and saved reasoning:', e.message);
        plain = true;
      } else if (retries < 2 && isTransient(e)) {
        await pause(500 * 3 ** retries++, signal);
      } else throw e;
    }
  }
}

export async function chatgptTest() {
  const c = config();
  const signal = AbortSignal.timeout(90_000);
  const r = await turn({ system: 'You are a connection test.', messages: [{ role: 'user', content: 'Reply with exactly: ready' }], tools: [], effort: 'low', signal }, c, false)
    .catch((e) => { throw signal.aborted ? fail('ChatGPT did not answer in time', 'network') : e; });
  return { ok: true, model: r.model, reply: r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() };
}

/* ---------------- models ---------------- */
const CACHE_MS = 10 * 60_000;
const cache = new Map(); // route + account -> { at, models }
bus.on('chatgpt.auth', () => cache.clear()); // the next sign-in may be another account
const cacheKey = (route, access) => `${route}|${access.accountId || ''}`;
function cachedModels(route, access) {
  const hit = cache.get(cacheKey(route, access));
  return hit && Date.now() - hit.at < CACHE_MS ? hit.models : null;
}

export async function chatgptModels({ fresh = false } = {}) {
  const { route } = config();
  try {
    const access = await getChatgptAccess({ route });
    let models = fresh ? null : cachedModels(route, access);
    if (!models) {
      const path = '/models' + (route === 'codex' ? `?client_version=${CHATGPT.clientVersion}` : '');
      const list = (await (await authed(route, path, { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } })).json()).models.filter((m) => m.slug && m.visibility === 'list');
      if (route === 'codex') list.sort((a, b) => (a.priority ?? 1e9) - (b.priority ?? 1e9));
      models = list.map((m) => {
        const base = BUILTIN.find((b) => b.id === m.slug);
        const efforts = (m.supported_reasoning_levels || []).map((l) => l.effort || l).filter((l) => typeof l === 'string' && !APP_MODES.includes(l));
        return { id: m.slug, name: m.display_name || base?.name || m.slug, description: m.description || base?.description || '', efforts: efforts.length ? efforts : base?.efforts || [], defaultEffort: m.default_reasoning_level || base?.defaultEffort || null };
      });
      if (!models.length) throw new Error('the account lists no models');
      cache.set(cacheKey(route, access), { at: Date.now(), models });
    }
    return { models, source: 'account' };
  } catch (e) {
    if (e.code !== 'signed_out') log.warn('ChatGPT model list unavailable, using the built-in one:', e.message);
    return { models: BUILTIN, source: 'builtin' };
  }
}
