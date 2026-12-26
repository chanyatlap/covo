import { html, useState, useEffect, useRef } from '../../../vendor/preact-htm.js';
import { api } from '../../api.js';
import { useStore, set, toast } from '../../store.js';
import { t } from '../../lib/i18n.js';
import { Icon } from '../../lib/icons.js';
import { Confirm, CopyBox, cx, useNow } from '../ui.js';
import { saveSettings, Item, ToggleItem, SelectItem, TextItem, Group } from './common.js';

const ROUTES = [
  { id: 'official', icon: 'shield', name: 'Sign in with ChatGPT', tag: 'Default',
    desc: "OpenAI's own sign-in for open-source apps. Covo gets its own app identity in your account. Still a preview, and it needs an eligible ChatGPT plan." },
  { id: 'codex', icon: 'terminal', name: 'Codex sign-in', tag: 'Unofficial',
    desc: "Reuses the Codex CLI's public client ID and its private backend. OpenAI doesn't offer this to other apps, so it may stop working at any time. Can also sign in with a device code." },
];
// Offered when the model list doesn't say which levels a model accepts.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const ms = (v) => (typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v));
const redirectOf = (url) => { try { const r = new URL(new URL(url).searchParams.get('redirect_uri')); return r.origin + r.pathname; } catch { return ''; } };
// The desktop and Android apps hand links to the system browser, so there is no tab to prepare there.
const nativeLinks = () => !!(window.covoDesktop || window.CovoAndroid);

export function ChatgptSettings() {
  const status = useStore((s) => s.chatgpt);
  if (!status?.supported) return html`<${Group} title="ChatGPT">
    <div class="item"><${Icon} name="info" /><div class="txt"><b>${t('ChatGPT sign-in needs the server or desktop edition')}</b>
      <small>${t('This edition runs entirely inside this app, which cannot receive the sign-in or keep the session safe. Run Covo as a desktop app or on a server, sign in there, then connect to it from Settings → Devices.')}</small></div></div>
  <//>`;
  return html`<${Connected} status=${status} />`;
}

function Connected({ status }) {
  const c = useStore((s) => s.settings.provider.chatgpt);
  const saving = useRef(null); // the server reads the route from settings, so requests wait for the save
  const save = (patch) => (saving.current = saveSettings({ provider: { chatgpt: patch } }).catch(() => {}));
  const route = ROUTES.find((r) => r.id === c.route) || ROUTES[0];
  const session = status.routes?.[route.id] || {};
  return html`
    <${Group} title=${t('Sign-in method')}>
      <div class="stack" style="padding:12px 16px" role="radiogroup" aria-label=${t('Sign-in method')}>${ROUTES.map((r) => html`
        <button role="radio" aria-checked=${r === route} class=${cx('choice', r === route && 'on')} onClick=${() => r !== route && save({ route: r.id })}>
          <${Icon} name=${r.icon} />
          <div class="grow"><b>${t(r.name)} <span class=${`badge ${r.id === 'official' ? 'no' : 'warn'}`}>${t(r.tag)}</span>${status.routes?.[r.id]?.signedIn && r !== route ? html` <span class="badge ok">${t('Signed in')}</span>` : ''}</b><small>${t(r.desc)}</small></div>
        </button>`)}</div>
    <//>
    <${Account} key=${route.id} route=${route} session=${session} login=${status.login?.route === route.id ? status.login : null} other=${status.login?.state === 'pending' && status.login.route !== route.id ? ROUTES.find((r) => r.id === status.login.route) : null} saving=${saving} />
    <${ModelGroup} c=${c} route=${route.id} usable=${!!session.signedIn && !session.expired} save=${save} saving=${saving} />`;
}

/* ───────────── sign-in ───────────── */
function Account({ route, session, login, other, saving }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [confirm, setConfirm] = useState(false);
  const pending = login?.state === 'pending';
  const codex = route.id === 'codex';

  const call = async (name, path, body) => {
    setBusy(name); setErr('');
    try { await saving.current; const s = await api.post(path, body); set({ chatgpt: s }); return s; }
    catch (e) { setErr(e.message); return null; }
    finally { setBusy(''); }
  };
  const browser = async (newAccount) => {
    // Browsers only allow a new tab during the click itself: open it now, point it at the address later.
    const native = nativeLinks();
    const tab = native ? null : window.open('', '_blank');
    if (tab) { try { tab.opener = null; tab.document.title = 'ChatGPT'; tab.document.body.textContent = t('Opening the sign-in page…'); } catch {} }
    const s = await call('browser', '/api/chatgpt/login', { route: route.id, method: 'browser', newAccount });
    const url = s?.login?.state === 'pending' && s.login.url;
    if (!url) tab?.close();
    else if (tab) tab.location.replace(url);
    else if (native) window.open(url, '_blank');
  };
  const signOut = async () => {
    const s = await call('logout', '/api/chatgpt/logout', { route: route.id });
    if (s?.revoked === false) setErr(t("Signed out here, but OpenAI didn't confirm it revoked the session. To be sure, disconnect Covo in your ChatGPT settings."));
  };
  const device = () => call('device', '/api/chatgpt/login', { route: route.id, method: 'device' });
  const cancel = () => call('cancel', '/api/chatgpt/login/cancel');
  const error = err || (login?.state === 'error' && login.error) || '';

  const head = session.expired ? { icon: 'clock', badge: 'bad', label: t('Session expired'), text: t('OpenAI no longer accepts this sign-in. Sign in again to keep using your plan.') }
    : session.signedIn ? { icon: 'checkCircle', badge: 'ok', label: t('Signed in'), text: t("You're using your ChatGPT plan: Covo's replies and tasks count against its limits.") }
    : { icon: 'user', badge: 'no', label: t('Signed out'), text: t('Sign in to use your ChatGPT plan. Until then, Covo runs the scripted demo.') };

  const signOutBtn = html`<button class="btn ghost sm" disabled=${!!busy} onClick=${() => setConfirm(true)}>${t('Sign out')}</button>`;
  return html`<${Group} title=${t('Account')}>
    <div class="item"><${Icon} name=${head.icon} />
      <div class="txt"><b style="overflow-wrap:anywhere"><bdi>${(session.signedIn && session.email) || t(route.name)}</bdi></b><small>${head.text}</small>
        <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:6px"><span class=${`badge ${head.badge}`}>${head.label}</span>${session.signedIn && session.plan && html`<span class="badge info">${t('Plan: {plan}', { plan: planName(session.plan) })}</span>`}</div></div>
    </div>
    ${pending && (login.method === 'device' ? html`<${DevicePending} login=${login} />` : html`<${BrowserPending} login=${login} busy=${busy === 'complete'} onPaste=${(url) => call('complete', '/api/chatgpt/login/complete', { url })} />`)}
    ${error && html`<div class="item" role="alert"><div class="error-note" style="max-width:100%;overflow-wrap:anywhere" dir="auto">${error}</div></div>`}
    ${other && html`<div class="item"><span class="hint">${t('A sign-in for “{name}” is still waiting. Starting one here cancels it.', { name: t(other.name) })}</span></div>`}
    ${session.signedIn && !session.expired && !pending && html`<div class="item" style="flex-wrap:wrap">
      <a class="btn outline sm" href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer"><${Icon} name="external" size="sm" />${t('Manage usage')}</a>
      ${signOutBtn}
    </div>`}
    ${pending ? html`<div class="item"><button class="btn outline sm" disabled=${busy === 'cancel'} onClick=${cancel}>${t('Cancel sign-in')}</button></div>`
      : (!session.signedIn || session.expired) && html`<div class="item" style="flex-wrap:wrap">
        <button class="btn primary sm" disabled=${!!busy} onClick=${() => browser(false)}><${Icon} name="external" size="sm" />${busy === 'browser' ? '…' : session.expired ? t('Sign in again') : codex ? t('Sign in with browser') : t('Continue with ChatGPT')}</button>
        ${codex && html`<button class="btn outline sm" disabled=${!!busy} onClick=${device}><${Icon} name="phone" size="sm" />${busy === 'device' ? '…' : t('Use a device code')}</button>`}
        ${!codex && html`<button class="btn ghost sm" disabled=${!!busy} onClick=${() => browser(true)}>${t('Use a different account')}</button>`}
        ${session.signedIn && signOutBtn}
      </div>`}
    ${confirm && html`<${Confirm} title=${t('Sign out of ChatGPT?')} confirm="Sign out"
      body=${t('The saved sign-in is deleted from this Covo and OpenAI is asked to revoke it. Your chats and settings stay. ChatGPT replies stop until you sign in again.')}
      onYes=${signOut} onClose=${() => setConfirm(false)} />`}
  <//>`;
}

const planName = (p) => String(p).charAt(0).toUpperCase() + String(p).slice(1);

function BrowserPending({ login, busy, onPaste }) {
  const [url, setUrl] = useState('');
  const back = redirectOf(login.url);
  const submit = () => url.trim() && !busy && onPaste(url.trim());
  return html`
    <div class="item"><div class="txt"><b>${t('Waiting for you to finish in the browser')}</b>
      <small>${t('Sign in on the page that just opened. This screen updates by itself. No new page? Use the button.')}</small></div>
      <a class="btn outline sm" href=${login.url} target="_blank" rel="noopener noreferrer"><${Icon} name="external" size="sm" />${t('Open sign-in page')}</a></div>
    <div class="item col">
      <div class="txt"><b>${login.listening === false ? t('Then paste the final address here') : t('On a phone, or is Covo on another machine?')}</b>
        <small>${login.listening === false ? t('Covo could not open the local address the sign-in returns to, so the final page will fail to load. That is expected.') : t('Then the final page will fail to load. That is expected.')} ${t("Copy that page's full address from the address bar and paste it here.")}</small>
        ${back && html`<small>${t('It starts with')} <code dir="ltr">${back}</code></small>`}</div>
      <div class="row"><input class="input grow" dir="ltr" value=${url} placeholder=${back ? back + '?code=…' : 'http://…/auth/callback?code=…'} aria-label=${t('Address of the final page')} onInput=${(e) => setUrl(e.target.value)} onKeyDown=${(e) => e.key === 'Enter' && submit()} inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" />
        <button class="btn primary sm" disabled=${!url.trim() || busy} onClick=${submit}>${busy ? '…' : t('Finish')}</button></div>
    </div>`;
}

function DevicePending({ login }) {
  useNow(5000);
  const left = login.expiresAt ? Math.ceil((ms(login.expiresAt) - Date.now()) / 60000) : NaN;
  return html`<div class="item col">
    <div class="txt"><b>${t('Enter this code on the OpenAI page')}</b><small>${t('Open the page on any device, sign in, and type the code. This screen updates by itself. Only enter a code you started yourself.')}</small></div>
    <div dir="ltr"><${CopyBox} text=${login.userCode} /></div>
    <div class="row" style="flex-wrap:wrap;justify-content:space-between">
      <a class="btn primary sm" href=${login.verificationUrl} target="_blank" rel="noopener noreferrer"><${Icon} name="external" size="sm" />${t('Open the code page')}</a>
      ${!Number.isNaN(left) && html`<span class="hint">${left > 0 ? t('Expires in {n} min', { n: left }) : t('This code has expired. Cancel and get a new one.')}</span>`}
    </div>
    <small class="hint" dir="ltr" style="overflow-wrap:anywhere">${login.verificationUrl}</small>
  </div>`;
}

/* ───────────── model ───────────── */
function ModelGroup({ c, route, usable, save, saving }) {
  const [list, setList] = useState(null); // { models, source }
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const load = async (notify) => {
    const n = ++seq.current;
    setBusy(true);
    await saving.current;
    const r = await api.get('/api/chatgpt/models' + (notify ? '?fresh=1' : '')).catch(() => null);
    if (n !== seq.current) return; // the route changed or a newer request is running
    setList(r); setBusy(false);
    if (notify) toast({ title: r?.source === 'account' ? t('{n} models loaded', { n: r.models.length }) : t("Couldn't load your account's models"), ms: 1800 });
  };
  useEffect(() => { setList(null); load(); return () => { seq.current++; }; }, [route, usable]);

  const models = list?.models || [];
  const cur = models.find((m) => m.id === c.model);
  const missing = !!list && !!models.length && !cur;
  const options = models.map((m) => ({ id: m.id, name: m.name || m.id }));
  if (!cur && c.model) options.push({ id: c.model, name: missing ? t('{model} (not in this list)', { model: c.model }) : c.model });
  const known = cur?.efforts?.length ? cur.efforts : null;
  const effortOptions = (v) => {
    const o = (known || EFFORTS).map((e) => ({ id: e, name: e }));
    if (v && !o.some((e) => e.id === v)) o.push({ id: v, name: known ? t('{effort} (not supported)', { effort: v }) : v });
    return o;
  };
  const unsupported = known && [c.effort, c.taskEffort].some((e) => e && !known.includes(e));
  const effortWidth = unsupported ? 190 : 140;

  return html`<${Group} title=${t('ChatGPT models')}>
    <${Item} title=${t('Model')} desc=${cur?.description || t('Used for chat, background tasks and routines.')}>
      <div class="row"><select class="select" style="width:220px;max-width:46vw" aria-label=${t('Model')} value=${c.model} onChange=${(e) => save({ model: e.target.value })}>
        ${options.map((m) => html`<option value=${m.id}>${m.name}</option>`)}</select>
      <button class="icon-btn" title=${t('Load models from your account')} aria-label=${t('Load models from your account')} disabled=${busy || !usable} onClick=${() => load(true)}><${Icon} name="refresh" size="sm" /></button></div>
    <//>
    ${list?.source === 'builtin' && html`<div class="item"><span class="hint">${usable ? t("This is Covo's built-in list, because your account's list could not be loaded. Some models may not be available to you.") : t("This is Covo's built-in list. Sign in to see the models your account offers.")}</span></div>`}
    ${missing && list.source === 'account' && html`<div class="item" role="status"><span class="badge warn" style="white-space:normal">${t("Your account's list doesn't include {model}. Replies may fail until you pick another model.", { model: c.model })}</span></div>`}
    <${TextItem} title=${t('Custom model id')} desc=${t('Overrides the list above (e.g. a newer model).')} value=${c.model} onSave=${(v) => v.trim() && save({ model: v.trim() })} />
    <${SelectItem} title=${t('Effort — chat')} desc=${t('How hard the model thinks on normal replies. Higher is slower and uses more of your plan.')} value=${c.effort} onChange=${(v) => save({ effort: v })} options=${effortOptions(c.effort)} width=${effortWidth} />
    <${SelectItem} title=${t('Effort — background tasks & routines')} value=${c.taskEffort} onChange=${(v) => save({ taskEffort: v })} options=${effortOptions(c.taskEffort)} width=${effortWidth} />
    ${unsupported && html`<div class="item"><span class="hint">${t("This model doesn't support every effort level you saved. Covo uses the closest lower one until you pick another.")}</span></div>`}
    <${ToggleItem} title=${t('Web search')} desc=${t('Let the model search the web through OpenAI.')} value=${c.webSearch} onChange=${(v) => save({ webSearch: v })} />
  <//>`;
}
