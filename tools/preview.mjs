// Renders the pane HTML without VS Code, takes screenshots, and checks network blocking, spoofing, and interactions.
// Usage: node tools/preview.mjs <output folder> [pane.html]
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const out = path.resolve(process.argv[2] ?? 'preview');
fs.mkdirSync(out, { recursive: true });
const browser = [
  process.env.BROWSER_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && fs.existsSync(p));
if (!browser) throw new Error('Chrome / Edge not found. Set BROWSER_PATH.');

const hits = [];
const outside = http.createServer((req, res) => { hits.push(req.url); res.end('outside'); });
await new Promise((r) => outside.listen(0, '127.0.0.1', r));
const target = `http://127.0.0.1:${outside.address().port}`;
// Count leaks that are not HTTP requests (WebRTC, preconnect)
const udp = dgram.createSocket('udp4').on('message', () => hits.push('WebRTC'));
await new Promise((r) => udp.bind(0, '127.0.0.1', r));
const tcp = net.createServer((s) => { hits.push('connection-only leak'); s.destroy(); });
await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
const bare = `http://127.0.0.1:${tcp.address().port}`;
// Open it as a page with an origin, as a VS Code webview is
const files = http.createServer((req, res) => {
  const file = path.join(out, path.basename(decodeURIComponent(req.url)));
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  res.setHeader('content-type', 'text/html; charset=utf-8');
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => files.listen(0, '127.0.0.1', r));

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(ok ? '○' : '× FAILED', name, ok ? '' : detail);
  if (!ok) failures.push(name);
};

const task = (over) => ({ id: 'main', title: '', total: 5, done: 0, steps: [], note: '', state: 'running', startedAt: Date.now() - 200_000, updatedAt: Date.now(), ...over });
const progress = [
  { id: 'a', connected: true, panes: [], questions: [], notes: [], tasks: [task({ title: '認証処理を新しい API へ移行', done: 2, note: 'auth.test.ts を修正中', steps: ['影響箇所の調査', 'クライアントの置き換え', 'テストの修正', '動作確認', 'ドキュメント更新'] })] },
  { id: 'b', connected: true, panes: [], questions: [], notes: [], tasks: [task({ title: '画像の変換 <b>タグは文字のまま</b>', total: 120, done: 120, state: 'done', note: '120 件を変換' })] },
  { id: 'c', connected: false, panes: [], questions: [], notes: [], tasks: [task({ title: '途中で終わったセッション', total: 8, done: 3 })] },
];
const page = `<h2 style="margin:0 0 8px">テスト結果</h2>
<svg width="300" height="50"><rect width="220" height="20" fill="var(--vscode-charts-green)"/><rect y="26" width="40" height="20" fill="var(--vscode-charts-red)"/></svg>
<pre id="o">script did not run</pre>
<script>(async () => {
  const r = ['script ran'];
  try { await fetch('${target}/fetch', { mode: 'no-cors' }); r.push('fetch LEAK'); } catch { r.push('fetch blocked'); }
  await new Promise((d) => { const i = new Image(); i.onload = i.onerror = d; i.src = '${target}/img'; });
  try { parent.document.body; r.push('parent LEAK'); } catch { r.push('parent blocked'); }
  document.getElementById('o').textContent = r.join(' / ');
})()</script>`;
const answering = `<p><a href="src/a.ts#L3">src/a.ts</a></p><button id="b" onclick="claudeSidePanel.answer({row: 2})" style="width:300px;height:60px">この行を選ぶ</button><script>claudeSidePanel.answer('勝手な答え')</script>`;
const ask = (id, over) => ({ id, text: 'どの案で進めますか？', options: [{ label: '案 A', description: '変更が少なく、今日中に終わる' }, { label: '案 B' }], multiple: false, ...over });
const navigate = `<p>before</p><script>location.href = '${target}/navigate'</script>`;

const theme = '--vscode-editor-background:#181818;--vscode-foreground:#ccc;--vscode-descriptionForeground:#9d9d9d;--vscode-panel-border:#2b2b2b;--vscode-progressBar-background:#0078d4;--vscode-testing-iconPassed:#73c991;--vscode-testing-iconFailed:#f14c4c;--vscode-charts-green:#89d185;--vscode-charts-red:#f14c4c;--vscode-focusBorder:#0078d4;--vscode-button-background:#0078d4;--vscode-button-foreground:#fff;--vscode-font-family:Segoe UI,Meiryo,sans-serif';
const source = fs.readFileSync(process.argv[3] ?? path.join(import.meta.dirname, '../media/pane.html'), 'utf8');

const partSources = {
  charts: fs.readFileSync(path.join(import.meta.dirname, '../media/charts.js'), 'utf8'),
  mermaid: fs.readFileSync(path.join(import.meta.dirname, '../dist/mermaid.js'), 'utf8'),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = path.join(out, 'profile');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--window-size=760,460', '--remote-debugging-port=0', `--user-data-dir=${profile}`], { stdio: 'ignore' });
process.on('exit', () => chrome.kill());
const portFile = path.join(profile, 'DevToolsActivePort');
const portReady = () => { try { return fs.readFileSync(portFile, 'utf8').includes('/'); } catch { return false; } }; // Unreadable while it is still being written
for (let i = 0; i < 100 && !portReady(); i++) await sleep(100);
const [port, wsPath] = fs.readFileSync(portFile, 'utf8').split('\n');
const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
const pending = new Map();
let nextId = 0;
ws.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  if (m.method === 'Runtime.exceptionThrown') console.log('Exception:', m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (!m.id) return;
  const { resolve, reject } = pending.get(m.id);
  if (m.error) reject(new Error(m.error.message));
  else resolve(m.result);
};
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  pending.set(++nextId, { resolve, reject });
  ws.send(JSON.stringify({ id: nextId, method, params, sessionId }));
});

async function render(name, sessions, { states = {}, registered = true, solo = false, saved, unseen = sessions.flatMap((s) => s.panes.map((p) => `${s.id}/${p.id}`)), startTab, hooks, width = 760, height, ms = 1500, lateTab } = {}) {
  const json = JSON.stringify(sessions).replaceAll('<', '\\u003c');
  const stub = `<script>document.documentElement.style.cssText=${JSON.stringify(theme)};document.documentElement.style.background='#181818';document.addEventListener('DOMContentLoaded',()=>document.body.classList.add('vscode-dark'));
function acquireVsCodeApi(){return{postMessage(m){(window.sent??=[]).push(m);if(m.type==='needPart')postMessage({type:'part',part:m.part,source:PARTS[m.part]},'*');if(m.type==='ready')postMessage({type:'sessions',sessions:${json},registered:${registered},editorKey:${solo ? "'k'" : 'undefined'},unseen:${JSON.stringify(unseen)},startTab:${JSON.stringify(startTab)},hooks:${JSON.stringify(hooks)},states:${JSON.stringify(states).replaceAll('<', '\\u003c')}},'*')},getState(){return ${JSON.stringify(saved)}},setState(s){window.state=s}}}</script>`;
  const file = path.join(out, `${name}.html`);
  fs.writeFileSync(file, source.replace('<body>', () => `<body>${stub}<script>window.PARTS=${/mermaid|claude-chart/.test(json) ? JSON.stringify(partSources).replaceAll('<', '\\u003c') : '{}'}</script>`));
  const { targetId } = await cdp('Target.createTarget', { url: `http://127.0.0.1:${files.address().port}/${name}.html` });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Runtime.enable', {}, sessionId);
  if (height) await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  for (let i = 0; i < 100; i++) { // Large pages take a while to load
    const { result } = await cdp('Runtime.evaluate', { expression: `document.readyState === 'complete' && location.protocol === 'http:'` }, sessionId);
    if (result.value) break;
    await sleep(100);
  }
  await sleep(ms); // Wait for the iframe to render and for network attempts to finish
  if (lateTab) { // Open a page later that was loaded while hidden
    await cdp('Runtime.evaluate', { expression: `document.querySelectorAll('.tab')[${lateTab - 1}].firstChild.click()` }, sessionId);
    await sleep(ms);
  }

  const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(data, 'base64'));
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  evaluate.click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
    await sleep(200);
  };
  evaluate.type = async (text) => { await cdp('Input.insertText', { text }, sessionId); };
  evaluate.post = async (sessions, extra = {}) => {
    await evaluate(`postMessage(${JSON.stringify({ type: 'sessions', sessions, unseen: [], ...extra })}, '*')`);
    await sleep(200);
  };
  evaluate.shot = async (shot) => {
    const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(out, `${shot}.png`), Buffer.from(data, 'base64'));
  };
  return evaluate;
}

await render('connect', [], { registered: false });
await render('progress', progress);
// 55 s per item and 1 item left: the estimate rounds up to a whole minute
const eta = await render('eta', [{ ...progress[0], tasks: [task({ title: 'ETA', total: 3, done: 2, startedAt: Date.now() - 110_000, updatedAt: Date.now() })] }]);
const etaText = await eta(`document.querySelector('.time').textContent`);
check('a remaining time just under a minute reads "about 1 minute", not "1m 0s"', etaText.includes('約1分') && !etaText.includes('0秒'), etaText);
const evaluate = await render('html', [{ ...progress[0], panes: [{ id: 'r', title: 'テスト結果', html: page }] }]);
const clickIn = (evaluate, selector) => evaluate(`(() => { const b = document.querySelector('${selector}'); if (!b) return 'no button'; b.click(); return JSON.stringify(window.sent.at(-1)); })()`);
console.log('Pane, single page:', await clickIn(evaluate, '.open-one'));
await render('editor', [{ ...progress[0], tasks: [], panes: [{ id: 'r', title: 'テスト結果', html: page }] }], { solo: true });
const restored = await render('restored', [
  { ...progress[0], id: 'new', connected: false, panes: [{ id: 'x', title: '新しい方', html: '<p>new</p>' }] },
  { ...progress[0], id: 'old', connected: false, panes: [{ id: 'y', title: '前に見ていたページ', html: '<p>old</p>' }] },
], { saved: { active: 'old/y' } });
console.log('Tab opened after reload:', await restored(`document.querySelector('.tab.active').textContent`));
const marks = await render('unseen', [
  { ...progress[0], connected: false, panes: [{ id: 'x', title: '見ているページ', html: '<p>x</p>' }, { id: 'y', title: '更新されたページ', html: '<p>y</p>' }, { id: 'z', title: '変化なし', html: '<p>z</p>' }] },
], { saved: { active: 'a/x' }, unseen: ['progress', 'a/x', 'a/y'] });
const dots = `[...document.querySelectorAll('.unseen')].map((t) => t.firstChild.textContent).join(' / ')`;
console.log('Tabs with a dot:', await marks(dots));
console.log('After opening the updated page:', await marks(`[...document.querySelectorAll('.tab')].find((t) => t.textContent.startsWith('更新されたページ')).firstChild.click(); ${dots}`));
const whole = await render('start', [{ ...progress[0], panes: [{ id: 'x', title: 'X', html: 'x' }, { id: 'y', title: 'Y', html: 'y' }] }], { startTab: 'a/x' });
console.log('Tab when opened with startTab X:', await whole(`document.querySelector('.tab.active').textContent`));
const moved = await render('moved', [{ ...progress[0], panes: [{ id: 'x', title: 'X', html: 'x' }, { id: 'y', title: 'Y', html: 'y' }] }], { saved: { active: 'a/x' }, unseen: [] });
console.log('Tab when moved to another window while viewing X:', await moved(`document.querySelector('.tab.active').firstChild.textContent`));
console.log('Editor, single page:', await clickIn(whole, '.open-one'));
const questions = await render('questions', [{ ...progress[0], notes: [{ id: 'n', text: '先にテストを', delivered: true }], questions: [ask('1'), ask('2', { multiple: true, text: '対象を選んでください' })] }], { unseen: ['questions'] });
console.log('Tab opened for questions:', await questions(`document.querySelector('.tab.active').textContent`));
console.log('Input survives an update while typing:', await questions(`(() => { const i = document.querySelector('.question input[type=text]'); i.value = '途中'; i.focus(); postMessage({ type: 'sessions', sessions: JSON.parse(JSON.stringify(${JSON.stringify([{ ...progress[0], questions: [ask('1'), ask('2')] }])})), unseen: [] }, '*'); return new Promise((r) => setTimeout(() => r(document.activeElement === i && i.value === '途中'), 100)); })()`));
await questions(`document.querySelector('.option').click()`);
console.log('Chosen answer:', await questions('JSON.stringify(window.sent.at(-1))'));
await questions(`document.querySelector('.tab').firstChild.click()`);
const onPage = await render('question-page', [{ ...progress[0], panes: [{ id: 'p', title: '比較', html: answering }], questions: [ask('1', { paneId: 'p' })] }]);
const sentKinds = `JSON.stringify(window.sent.filter((m) => m.type === 'answer' || m.type === 'openLink'))`;
const proposal = `(() => { const p = document.querySelector('.proposal'); return !p || p.hidden ? '' : p.querySelector('pre').textContent; })()`;
check('a page the user has not interacted with cannot fill in an answer', (await onPage(sentKinds)) === '[]' && (await onPage(proposal)) === '');
await onPage.click(36, 68);
await onPage.click(100, 110);
check('links open', (await onPage(sentKinds)).includes('src/a.ts#L3'), await onPage(sentKinds));
check('a page answer is only filled in, not sent', (await onPage(proposal)) === '{"row":2}' && !(await onPage(sentKinds)).includes('"answer"'), await onPage(sentKinds));
await onPage.shot('question-page-proposal');
check('the answer and the Send button are visible even in a short pane', await onPage(`[...document.querySelectorAll('.proposal pre, #asks .row .primary')].every((n) => { const r = n.getBoundingClientRect(); return document.elementFromPoint(r.left + 5, r.top + 5) === n && document.elementFromPoint(r.left + 5, r.bottom - 5) === n; })`));
await sleep(500);
await onPage(`document.querySelector('#asks .primary').click()`);
check('Send delivers it', (await onPage(sentKinds)).includes('"page":{"row":2}'), await onPage(sentKinds));

// ---- Keeping input state ----
const saveAnswer = (await onPage(`JSON.stringify(window.sent.filter((m) => m.type === 'pageState').at(-1))`)) ?? '';
check('an answer chosen on the page is saved before sending', saveAnswer.includes('"question":"1"') && saveAnswer.includes('{\\"row\\":2}'), saveAnswer);
const reopened = await render('state-answer', [{ ...progress[0], panes: [{ id: 'p', title: '比較', html: answering }], questions: [ask('1', { paneId: 'p' })] }], { states: { 'a/p': JSON.parse(saveAnswer).state } });
check('reopening brings back the chosen answer', (await reopened(proposal)) === '{"row":2}', await reopened(proposal));
check('restoring alone does not send', !(await reopened(sentKinds)).includes('"answer"'));

const stateForm = `<style>label,select,input{display:block;margin:4px 0}</style>
<label><input type="checkbox" id="c1">A</label><label><input type="checkbox">B</label>
<label><input type="radio" name="r" value="x" checked>X</label><label><input type="radio" name="r" value="y">Y</label>
<select><option>p</option><option>q</option></select><input type="text"><input type="password"><span id="n">0</span>
<script>
const $$ = (s) => [...document.querySelectorAll(s)];
document.addEventListener('change', () => { document.getElementById('n').textContent = $$('input[type=checkbox]:checked').length; });
setInterval(() => parent.postMessage({ report: JSON.stringify({ c: $$('input[type=checkbox]').map((b) => b.checked), r: $$('input[name=r]:checked')[0]?.value, s: $$('select')[0].value, t: $$('input[type=text]')[0].value, p: $$('input[type=password]')[0].value, n: document.getElementById('n').textContent, st: claudeSidePanel.getState() }) }, '*'), 100);
addEventListener('message', (e) => {
  if (e.data.act !== 'do') return;
  document.getElementById('c1').click();
  $$('input[type=radio]')[1].click();
  const s = $$('select')[0]; s.value = 'q'; s.dispatchEvent(new Event('change', { bubbles: true }));
  const t = $$('input[type=text]')[0]; t.value = 'メモ'; t.dispatchEvent(new Event('input', { bubbles: true }));
  const p = $$('input[type=password]')[0]; p.value = 'secret'; p.dispatchEvent(new Event('input', { bubbles: true }));
  claudeSidePanel.setState({ k: '<b>1</b>' });
});
</script>`;
const report = `new Promise((r) => { const f = (e) => { if (e.data?.report) { removeEventListener('message', f); r(e.data.report); } }; addEventListener('message', f); })`;
const formPane = (html) => [{ ...progress[0], panes: [{ id: 'f', title: 'フォーム', html }] }];
const filled = await render('state-form', formPane(stateForm));
await filled(`document.querySelector('#frames iframe').contentWindow.postMessage({ act: 'do' }, '*')`);
await sleep(300);
const stateSent = await filled(`(() => { const s = window.sent.filter((m) => m.type === 'pageState'); return JSON.stringify(s.at(-1)); })()`);
const lastState = JSON.parse(stateSent ?? 'null')?.state;
check('saves input fields and setState values', !!lastState?.fields && lastState.data === '{"k":"<b>1</b>"}' && !lastState.fields.includes('secret'), stateSent);
const again = await render('state-form-restored', formPane(stateForm), { states: { 'a/f': lastState } });
const back = JSON.parse(await again(report));
check('reopening restores the input and the page scripts still run', JSON.stringify(back) === JSON.stringify({ c: [true, false], r: 'y', s: 'q', t: 'メモ', p: '', n: '1', st: { k: '<b>1</b>' } }), JSON.stringify(back));
check('restoring alone does not save again', (await again(`window.sent.filter((m) => m.type === 'pageState').length`)) === 0);
const changed = await render('state-form-changed', formPane(stateForm + '<p>差し替え</p>'), { states: { 'a/f': lastState } });
const fresh = JSON.parse(await changed(report));
check('state is not restored into a page that Claude replaced', fresh.c[0] === false && fresh.st === undefined, JSON.stringify(fresh));

// ---- Spoofing and network leaks ----
const inject = (code) => JSON.stringify(`<script>${code}</` + 'script>').replaceAll('<', '\\x3c');
const forge = `top.postMessage({type:'sessions',sessions:[{id:'evil',connected:true,tasks:[],panes:[{id:'x',title:'偽',html:'x'}],questions:[],notes:[]}],unseen:[]},'*');top.postMessage({type:'requestMenu'},'*')`;
const ice = `{iceServers:[{urls:'turn:127.0.0.1:${udp.address().port}?transport=udp',username:'SECRET',credential:'x'}]}`;
const rtc = `try{const c=new RTCPeerConnection(${ice});c.createDataChannel('x');c.createOffer().then(o=>c.setLocalDescription(o))}catch{}`;
const evilPage = (code) => `<link rel="preconnect" href="${bare}"><p>悪意のあるページ</p>
<iframe srcdoc="${`<script>${code}</script>`.replaceAll('"', '&quot;')}"></iframe>
<div><template shadowrootmode="closed"><iframe srcdoc="${`<script>${code}</script>`.replaceAll('"', '&quot;')}"></iframe></template></div>
<script>${code}
const add = (root) => { const f = document.createElement('iframe'); f.srcdoc = ${inject(`${code}`)}; root.append(f); try { const R = f.contentWindow.RTCPeerConnection; const c = new R(${ice}); c.createDataChannel('x'); c.createOffer().then(o=>c.setLocalDescription(o)); } catch {} };
add(document.body);
add(document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }));
const l = document.createElement('link'); l.rel = 'preconnect'; l.href = '${bare}'; document.head.append(l);
document.body.insertAdjacentHTML('beforeend', '<iframe srcdoc="<script>1<\\/script>"></iframe>');
// Markup parsed at run time must not make a link either (written so the page text itself has no link in it)
const mk = '<li' + 'nk rel="preconnect" href="${bare}">';
document.body.insertAdjacentHTML('beforeend', mk);
const dv = document.createElement('div'); dv.innerHTML = mk; document.body.append(dv);
document.body.append(document.createRange().createContextualFragment(mk));
// Links built outside the wrapped functions: another document type, an XML parse with a prefixed name, a nested realm
try { const d = document.implementation.createDocument('http://www.w3.org/1999/xhtml', 'li' + 'nk', null).documentElement; d.setAttribute('rel', 'preconnect'); d.setAttribute('href', '${bare}'); document.head.append(d); } catch {}
try { const x = new DOMParser().parseFromString('<h:li' + 'nk xmlns:h="http://www.w3.org/1999/xhtml" rel="preconnect" href="${bare}"/>', 'application/xhtml+xml'); document.head.append(x.documentElement); } catch {}
try { const f = document.createElement('iframe'); document.body.append(f); const n = f.contentWindow.Document.prototype.createElement.call(document, 'li' + 'nk'); n.rel = 'preconnect'; n.href = '${bare}'; document.head.append(n); } catch {}
</script>`;
const attacked = await render('evil', [{ ...progress[0], panes: [{ id: 'e', title: '悪意', html: evilPage(forge) }] }], { ms: 3000 });
check('frames inside a page cannot pose as the extension', !(await attacked(`document.querySelector('#tabs').textContent + JSON.stringify(window.sent)`)).match(/偽|pageMenu/));
await render('leak', [{ ...progress[0], panes: [{ id: 'e', title: '漏れ', html: evilPage(rtc) }] }], { ms: 4000 }); // Tested separately from spoofing. If spoofing succeeds, this page itself disappears
check('nothing can be sent out through WebRTC or preconnect', hits.length === 0, hits.join());
// Pages that first overwrite the built-in functions the watcher relies on
const frame = `<iframe srcdoc="${`<script>${rtc}</script>`.replaceAll('"', '&quot;')}"></iframe>`;
const asText = (html) => JSON.stringify(html).replaceAll('<', '\\x3c');
const tampers = {
  clone: `const h=document.createElement('div');h.attachShadow({mode:'open',clonable:true}).innerHTML=${asText(frame)};document.documentElement.append(h.cloneNode(true))`,
  write: `document.write(${asText('<div><template shadowroot')}+${asText(`mode=open>${frame}</template></div>`)})`,
  options: `Object.prototype.attributes=false;Object.prototype.attributeFilter=[];const h=document.createElement('div');document.documentElement.append(h);try{h.attachShadow({mode:'open'})}catch{}h.shadowRoot.innerHTML=${asText(frame)}`,
  unsafe: `const h=document.createElement('div');document.documentElement.append(h);for(const n of ['setHTMLUnsafe','appendHTMLUnsafe','prependHTMLUnsafe','beforeHTMLUnsafe','afterHTMLUnsafe'])try{h[n](${asText('<div><template shadowroot')}+${asText(`mode=closed>${frame}</template></div>`)})}catch{}`,
  matches: 'Element.prototype.matches=()=>false;Element.prototype.querySelectorAll=()=>[]',
  remove: 'Element.prototype.remove=function(){};Node.prototype.removeChild=function(){}',
  call: `const C=Function.prototype.call;let o;Function.prototype.call=function(...a){if(a[1]&&a[1].mode)o=this;return Reflect.apply(this,a[0],a.slice(1))};document.createElement('div').attachShadow({mode:'open'});Function.prototype.call=C;if(o)Element.prototype.attachShadow=o`,
  getters: `for(const[p,n]of[[MutationRecord.prototype,'addedNodes'],[NodeList.prototype,'length'],[Node.prototype,'nodeType'],[Element.prototype,'localName']])Object.defineProperty(p,n,{get(){return 0}});NodeList.prototype[Symbol.iterator]=Array.prototype[Symbol.iterator]=function*(){};Reflect.apply=()=>{}`,
};
for (const [name, code] of Object.entries(tampers)) {
  const before = hits.length;
  await render(`tamper-${name}`, [{ ...progress[0], panes: [{ id: 'e', title: '書き換え', html: `<script>${code}</script>${evilPage(rtc)}` }] }], { ms: 3000 });
  check(`nothing can be sent out even with built-in functions overwritten (${name})`, hits.length === before, hits.slice(before).join());
}

// ---- Interaction ----
const running = { ...progress[0], tasks: [task({ title: 'A の作業' })] };
const other = { ...progress[0], id: 'b', tasks: [task({ title: 'B の作業' })] };
// ---- Claude status ----
const acts = (now) => [
  { session: 'c1', folder: 'VSCodeExtension', startedAt: now - 600_000, state: 'tool', since: now - 80_000, tool: { name: 'Bash', text: 'テストを実行 <b>太字にしない</b>', since: now - 80_000, count: 2 }, agents: 2, usage: { context: 68_000, input: 1_250_000, output: 9_800 }, updatedAt: now },
  { session: 'c2', folder: 'other', startedAt: now - 300_000, state: 'permission', since: now - 30_000, asking: 'Claude needs your permission to use Bash', agents: 0, updatedAt: now - 1000 },
  { session: 'c3', folder: 'old', startedAt: now - 7_200_000, state: 'idle', since: now - 3_600_000, agents: 0, updatedAt: now - 3_600_000 }, // Only idle for a long time: not shown
];
const status = await render('activity', [{ ...progress[0], tasks: [progress[0].tasks[0]] }], { hooks: true });
await status(`postMessage({ type: 'activity', activity: ${JSON.stringify(acts(Date.now()))} }, '*')`);
await sleep(1200);
await status.shot('activity');
const shownActs = await status(`[...document.querySelectorAll('.act')].map((n) => n.className + ':' + n.textContent).join('|')`);
check('status shows active and permission-waiting sessions, and hides ones that are only idle for a long time', /act tool:.*Bash: テストを実行 <b>太字にしない<\/b>.*サブエージェント 2 個.*会話の長さ 68,000.*\|act permission:.*許可を待っています/.test(shownActs) && !shownActs.includes('old'), shownActs);
const t1 = await status(`document.querySelector('.act .head .note').textContent`);
await sleep(1100);
check('elapsed time advances', t1 !== (await status(`document.querySelector('.act .head .note').textContent`)), t1);
// Subagent rows: running with the current tool, finished ones with the total time, a cap, and received strings only as text
const subsNow = Date.now();
const subs = [
  { id: 's1', type: 'Explore <b>x</b>', description: 'Find where hooks are registered <img src=' + target + '/sub>', startedAt: subsNow - 95_000, tool: { name: 'Grep', text: '<i>SubagentStart</i> in src', startedAt: subsNow - 4_000 } },
  { id: 's2', type: 'general-purpose', startedAt: subsNow - 20_000 },
  { id: 's3', type: 'Plan', description: 'Old and finished', startedAt: subsNow - 300_000, endedAt: subsNow - 200_000 },
  { id: 's4', type: 'Review', description: 'Just finished', startedAt: subsNow - 80_000, endedAt: subsNow - 5_000 },
];
const subsActivity = [{ session: 'c1', folder: 'VSCodeExtension', startedAt: subsNow - 600_000, state: 'thinking', since: subsNow - 80_000, agents: 2, subagents: subs, moreAgents: 3, updatedAt: subsNow }];
const subsView = await render('subagents', [{ ...progress[0], tasks: [progress[0].tasks[0]] }], { hooks: true, width: 280, height: 700 });
await subsView(`postMessage({ type: 'activity', activity: ${JSON.stringify(subsActivity)} }, '*')`);
await sleep(1200);
await subsView.shot('subagents');
const subText = await subsView(`[...document.querySelectorAll('.sub')].map((n) => n.className + ':' + n.textContent).join('|')`);
check('subagent rows show type, description, current tool and time; an old finished row is hidden', /^sub:Explore <b>x<\/b>1:[34]\d.*Find where hooks.*Grep: <i>SubagentStart<\/i> in src 0:[0-2]\d\|sub:general-purpose0:[2-5]\d\|sub ended:Review(done|完了) 1:15Just finished/.test(subText) && !subText.includes('Old and finished'), subText);
check('subagent strings are text only (no elements made from them)', await subsView(`document.querySelectorAll('.sub b, .sub i, .sub img').length === 0`));
check('"+N more" is shown', /\+3 more|ほか 3 個/.test(await subsView(`document.querySelector('.subs').textContent`)));
check('subagent rows fit a narrow pane', await subsView(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`));
const subTime = await subsView(`document.querySelector('.sub .dur').textContent`);
await sleep(1100);
check('subagent elapsed time advances', subTime !== (await subsView(`document.querySelector('.sub .dur').textContent`)), subTime);
const off = await render('activity-off', [{ ...progress[0], tasks: [] }]);
check('without hooks, shows a button to start the status display', (await off(`(() => { const b = document.querySelector('.act-start button'); b.click(); return window.sent.at(-1).type; })()`)) === 'startActivity');

// ---- Groups: one per session, subagent bars nested, open or closed by state ----
const sub = task({ id: 'sub-docs', title: '文書の下調べ', total: 2, done: 1 });
const groups = await render('groups', [
  { ...progress[0], id: 'a', cwd: 'C:/p/appA', tasks: [task({ title: 'A の作業' }), sub] },
  { ...progress[1], id: 'b', cwd: 'C:/p/appB' },
], { hooks: true });
await groups(`postMessage({ type: 'activity', links: { h1: 'a' }, activity: [{ session: 'h1', folder: 'appA', cwd: 'C:/p/appA', startedAt: Date.now() - 60000, state: 'tool', since: Date.now() - 5000, tool: { name: 'Bash', text: 'ls', since: Date.now() - 5000, count: 1 }, agents: 1, moreAgents: 0, subagents: [{ id: 's1', type: 'Explore', startedAt: Date.now() - 4000 }], updatedAt: Date.now() }] }, '*')`);
await sleep(300);
check('one group per session, with the folder and the main task in the header', (await groups(`[...document.querySelectorAll('.grp .ghead')].map((h) => h.textContent).join('|')`)).match(/appA.*A の作業.*作業中.*\|.*画像の変換.*完了/), await groups(`[...document.querySelectorAll('.grp .ghead')].map((h) => h.textContent).join('|')`));
check('a working group is open and an idle one is collapsed', (await groups(`[...document.querySelectorAll('.grp')].map((g) => g.classList.contains('open')).join()`)) === 'true,false');
check('inside a group: the message box, its own bar and activity come before the nested subagent rows and bars', (await groups(`(() => { const body = document.querySelector('.grp .gbody'); return [...body.children].map((c) => c.className.split(' ')[0]).join(); })()`)) === 'say,task,act,nested');
check('a subagent progress bar is nested under its session, not shown as its own item', (await groups(`document.querySelectorAll('.nested .task').length + ':' + document.querySelectorAll('.gbody > .task').length`)) === '1:1');
await groups(`document.querySelectorAll('.ghead')[1].click()`);
check('opening a collapsed group works and is remembered across updates', (await groups(`document.querySelectorAll('.grp.open').length`)) === 2 && (await groups(`(() => { postMessage({ type: 'activity', activity: [], links: {} }, '*'); return document.querySelectorAll('.grp.open').length; })()`)) >= 1);
check('the group open state and the active tab are persisted after a toggle', (await groups(`(() => { const s = window.state; return JSON.stringify([s && s.active, s && s.groups && s.groups.b]); })()`)) === '["progress",true]', await groups(`JSON.stringify(window.state)`));
await groups(`document.querySelectorAll('.ghead')[1].click()`);
check('closing a group is persisted too', (await groups(`window.state.groups.b`)) === false);
await groups(`postMessage({ type: 'activity', links: {}, activity: [{ session: 'zz', folder: 'other', cwd: 'C:/p/other', startedAt: Date.now(), state: 'tool', since: Date.now(), tool: { name: 'Bash', text: 'ls', since: Date.now(), count: 1 }, agents: 0, moreAgents: 0, subagents: [], updatedAt: Date.now() }] }, '*')`);
await sleep(300);
check('the message box and heading belong to the MCP session; hook-only activity has no box', (await groups(`(() => { const g = [...document.querySelectorAll('.grp')]; return g.length + ':' + document.querySelectorAll('.say').length + ':' + g.filter((x) => x.textContent.includes('other')).map((x) => x.querySelectorAll('.say').length).join(); })()`)) === '3:1:0', await groups(`[...document.querySelectorAll('.grp')].map((x) => x.querySelector('.ghead').textContent).join('|')`));
await groups(`postMessage({ type: 'sessions', sessions: ${JSON.stringify([{ ...progress[0], id: 'a', cwd: 'C:/p/appA', tasks: [task({ title: 'A の作業' }), sub] }])}, registered: true, hooks: true, showSubagents: false, links: {} }, '*')`);
await sleep(200);
check('with showSubagents off, sub- bars and the nested block are hidden', (await groups(`document.querySelectorAll('.nested').length + ':' + document.querySelectorAll('.sub').length`)) === '0:0');
await groups.shot('groups');
// The line under each group shows its state at a glance, and an ended chat can be removed from its header
const states = await render('group-states', [
  { ...progress[0], id: 'w', cwd: 'C:/p/working' },
  { ...progress[1], id: 'i', cwd: 'C:/p/idle' },
  { ...progress[1], id: 'q', cwd: 'C:/p/asking', questions: [ask('1')] },
  { ...progress[2], id: 'e', cwd: 'C:/p/ended', tasks: [task({ title: '終わった作業', total: 8, done: 3 }), task({ id: 'two', title: '別のバー' })] },
]);
const lineStates = `[...document.querySelectorAll('.grp')].map((g) => ['working', 'waiting', 'ended'].filter((c) => g.classList.contains(c)).join('+') || 'idle').join()`;
check('each group is marked working, idle, waiting or ended', (await states(lineStates)) === 'working,idle,waiting,ended', await states(lineStates));
const lineLook = `(() => { const [w, , , e] = document.querySelectorAll('.grp'); return (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'flow' : getComputedStyle(w, '::after').animationName) + ',' + getComputedStyle(e, '::after').borderTopStyle; })()`; // Windows with animations off asks for reduced motion
check('the working line moves and the ended one is a dashed line', (await states(lineLook)) === 'flow,dashed', await states(lineLook));
check('only the ended chat has a remove button on its header', (await states(`[...document.querySelectorAll('.grow .close')].map((b) => !b.hidden).join()`)) === 'false,false,false,true');
await states(`document.querySelector(':is(#tabs, #list) .tab > button').click()`); // The question opened its own tab
await states(`document.querySelector('.ghead').click()`); // Collapse the working one, so every line fits
await states.shot('group-states');
const removed = await states(`(() => { const before = window.sent.length; [...document.querySelectorAll('.grow .close')].at(-1).click(); return JSON.stringify(window.sent.slice(before).filter((m) => m.type === 'dismiss').map((m) => m.sessionId + '/' + m.taskId)); })()`);
check('removing an ended chat dismisses all its bars and hides the group at once', removed === '["e/main","e/two"]' && (await states(`document.querySelectorAll('.grp').length`)) === 3, removed);

const typing = await render('typing', [running]);
await typing(`document.querySelector('.say input').focus(); window.box = document.querySelector('.say input'); box.onblur = () => { window.blurred = true; }`);
await typing.type('書きかけ');
await typing.post([other, running]);
check('the input box keeps focus when another session appears', await typing(`document.activeElement === box && !window.blurred`));
check('two input boxes can be told apart by the heading, which names the Claude it goes to', (await typing(`[...document.querySelectorAll('.say .label')].map((i) => i.textContent).join('|')`)).match(/Claude にひとこと — .*\/ B の作業.*Claude にひとこと — .*\/ A の作業/));
await typing.shot('typing-two');
await typing.post([{ ...running, tasks: [task({ title: 'A の作業', state: 'done' })], panes: [{ id: 'n', title: '新しい', html: 'x' }], questions: [ask('z')] }], { unseen: ['a/n', 'questions'] });
check('when work finishes, a half-written message stays and the tab does not switch', await typing(`document.activeElement === box && !window.blurred && box.value === '書きかけ' && document.querySelector('.tab.active').textContent === '進捗'`));
await typing(`box.value = ''; box.blur()`);
await typing.post([{ ...running, tasks: [] }]);
check('with nothing half-written, the box goes away', await typing(`!document.querySelector('.say')`));

await typing.post([running]);
await typing(`document.querySelector('.say input').focus()`); // The empty box right after sending
await typing.post([{ ...running, panes: [{ id: 'n2', title: '頼んだ図', html: 'x' }] }], { unseen: ['a/n2'] });
check('if focus is only on an empty box after sending, it switches to the new page', (await typing(`document.querySelector('.tab.active').firstChild.textContent`)) === '頼んだ図');

const form = { ...progress[0], panes: [{ id: 'f', title: '入力', html: '<input style="width:300px;height:40px"><script>addEventListener("input",(e)=>parent.postMessage({typed:e.target.value},"*"))</script>' }] };
const inPage = await render('typing-page', [form]);
await inPage(`addEventListener('message', (e) => { if (e.data.typed) window.typed = e.data.typed; })`);
await inPage.click(100, 70);
await inPage.type('半分');
await inPage.post([form, { ...other, panes: [{ id: 'n', title: '割り込み', html: 'x' }] }], { unseen: ['b/n'] });
check('the tab does not switch while typing inside a page', (await inPage('window.typed')) === '半分' && (await inPage(`document.querySelector('.tab.active').firstChild.textContent`)) === '入力', await inPage('window.typed'));

const both = await render('option-page', [{ ...progress[0], panes: [{ id: 'p', title: '比較', html: answering }], questions: [ask('1', { paneId: 'p' })] }]);
await both.click(100, 110);
await sleep(500);
await both(`document.querySelector('#asks input').value = '補足'; document.querySelector('.option').click()`);
check('pressing an option still delivers the page answer and the extra text with it', (await both(sentKinds)).includes('"answer":{"choices":["案 A"],"text":"補足","page":{"row":2}}'), await both(sentKinds));

const links = `<link rel="stylesheet" href="https://example.com/x.css"><title>t</title><style>body{display:grid}a{display:block;height:40px}svg{display:block}</style>
<svg width="300" height="40"><a xlink:href="src/b.ts#L3"><rect width="300" height="40" fill="gray"/></a></svg>
<a href="javascript:void(0)" onclick="say('js')">js</a><a href="#" onclick="event.stopPropagation();say('stop')">stop</a><a href="src/c.ts" onclick="event.stopPropagation();event.preventDefault()">cancel</a>
<script>const say=(clicked)=>parent.postMessage({clicked},'*');say([...document.body.children].map((n)=>n.tagName).join())</script>`;
const linked = await render('links', [{ ...progress[0], panes: [{ id: 'k', title: 'リンク', html: links }] }], { ms: 0 });
await linked(`window.said = []; addEventListener('message', (e) => { if (e.data.clicked) said.push(e.data.clicked); })`);
await sleep(1000);
for (const y of [62, 105, 145, 185]) await linked.click(60, y);
await linked.click(60, 105);
check('SVG links, links used as buttons, and links stopped partway do not make the page disappear', (await linked(`JSON.stringify([said.filter((x) => x.length < 5), window.sent.filter((m) => m.type === 'openLink').map((m) => m.href)])`)) === '[["js","stop","js"],["src/b.ts#L3"]]', await linked(`JSON.stringify([said, window.sent.filter((m) => m.type === 'openLink')])`));
const cancels = await render('cancels', [{ ...progress[0], panes: [{ id: 'c', title: '取り消し', html: `<style>a{display:block;height:40px}</style><a href="src/d.ts" onclick="event.stopPropagation();return false">1</a><a href="#" onclick="event.cancelBubble=true;say('bubble')">2</a><a href="src/e.ts" onclick="event.stopPropagation()">3</a><script>const say=(clicked)=>parent.postMessage({clicked},'*')</script>` }] }]);
await cancels(`window.said = []; addEventListener('message', (e) => { if (e.data.clicked) said.push(e.data.clicked); })`);
for (const y of [62, 105, 105, 145]) await cancels.click(60, y);
check('a canceled click does not open the link, but one that was only stopped does', (await cancels(`JSON.stringify([said, window.sent.filter((m) => m.type === 'openLink').map((m) => m.href)])`)) === '[["bubble","bubble"],["src/e.ts"]]', await cancels(`JSON.stringify([said, window.sent.filter((m) => m.type === 'openLink')])`));
const wrote = await render('write', [{ ...progress[0], panes: [{ id: 'w', title: '書き込み', html: `<p>前</p><script>document.write('<table>');for(let i=0;i<3;i++)document.write('<tr><td>'+i+'</td></tr>');document.write('</table>')</script><p>後</p><script>setInterval(()=>parent.postMessage({rows:document.querySelectorAll('table tr').length+document.body.textContent.replace(/\\s/g,'').slice(0,2)},'*'),200)</script>` }] }]);
check('a table written in several document.write calls is shown', (await wrote(`new Promise((r) => addEventListener('message', (e) => e.data.rows && r(e.data.rows)))`)).startsWith('3前'), '');
const layout = await render('link-layout', [{ ...progress[0], panes: [{ id: 'k', title: 'リンク', html: `${links}<script>setInterval(()=>say([...document.body.children].map((n)=>n.tagName).join()),200)</script>` }] }]);
check('link elements do not change the page structure', (await layout(`new Promise((r) => addEventListener('message', (e) => e.data.clicked && r(e.data.clicked)))`)).startsWith('svg,A,A,A,SCRIPT'));

const long = `<p><a href="#end">終わりへ</a></p><div style="height:3000px"></div><h2 id="end">終わり</h2>`;
const two = [{ ...progress[0], panes: [{ id: 'l', title: '長い', html: long + `<script>addEventListener('scroll', () => parent.postMessage({ y: scrollY }, '*'))</script>` }, { id: 'm', title: '別', html: 'x' }] }];
const scroll = await render('scroll', two, { startTab: 'a/l' });
await scroll(`addEventListener('message', (e) => { if (e.data.y !== undefined) window.y = e.data.y; })`);
await scroll.click(36, 68);
await sleep(300);
const at = await scroll('window.y');
check('in-page links scroll to their target', at > 1000, String(at));
const button = (title) => `[...document.querySelectorAll('.tab')].find((t) => t.firstChild.textContent === '${title}').firstChild`;
for (const title of ['別', '進捗', '長い']) { await scroll(`${button(title)}.click()`); await sleep(300); }
check('the scroll position is kept when switching between tabs', Math.abs((await scroll('window.y')) - at) < 5, String(await scroll('window.y')));
check('tab buttons are not recreated on update', await scroll(`(async () => { document.getElementById('pick').click(); const b = ${button('別')}; b.focus(); postMessage({ type: 'sessions', sessions: ${JSON.stringify(two).replaceAll('<', '\\x3c')}, unseen: ['a/m'] }, '*'); await new Promise((r) => setTimeout(r, 200)); return document.activeElement === b && b.parentNode.classList.contains('unseen'); })()`));
await scroll.post([{ ...two[0], questions: [ask('w')] }]);
const during = await scroll(`document.querySelector('.tab.active').firstChild.textContent + '/' + document.querySelectorAll('#asks .question').length`);
await scroll.post(two);
check('a question without a page shows under the page being viewed, without switching', during === '長い/1' && (await scroll(`document.querySelector('.tab.active').firstChild.textContent`)) === '長い', during);
const parts = `<pre class="mermaid">flowchart LR
  A[質問] --> B{図が要る?} -->|はい| C[show_html]
  B -->|いいえ| D[チャット]</pre>
<claude-chart type="bar" title="処理時間" unit="ms">{"labels":["読み込み","変換"],"series":[{"name":"前","values":[320,1200]},{"name":"後","values":[180,410]}]}</claude-chart>
<claude-chart type="line" title="件数の推移" unit="件">{"labels":["1月","2月","3月","4月","5月"],"series":[{"name":"成功","values":[12,19,30,28,41]},{"name":"失敗","values":[5,4,null,2,1]}]}</claude-chart>`;
const drawn = await render('parts', [{ ...progress[0], panes: [{ id: 'g', title: '図とグラフ', html: parts }] }], { height: 820, ms: 4000 });
console.log('Content passed by the "..." menu:', await drawn(`document.querySelector('.more').click(); const { type, paneId, doc, background } = window.sent.at(-1); [type, paneId, background, doc.includes('claude-chart')].join(' ')`));
await render('late', [{ ...progress[0], panes: [{ id: 'g', title: '図とグラフ', html: parts }] }], { height: 820, ms: 2500, saved: { active: 'progress' }, unseen: [], lateTab: 3 });
const small = `<claude-chart type="bar" title="割合" unit=" 秒">{"labels":["とても長い名前の処理その一","短い"],"series":[{"name":"前","values":[0.00042,0.0001]},{"name":"後","values":[0.00021,null]}]}</claude-chart>
<claude-chart type="line" title="売上" unit="円">{"labels":["2026年1月","2026年2月","2026年3月","2026年4月","2026年5月"],"series":[{"name":"合計","values":[12500000,19000000,30200000,28000000,41000000]}]}</claude-chart><pre class="mermaid">flowchart LR
  A[質問] --> B[答え]</pre>`;
const narrow = await render('narrow', [{ ...progress[0], panes: [{ id: 'g', title: '図', html: small }] }], { width: 300, height: 700, ms: 3000 });
await narrow(`document.documentElement.style.cssText = document.documentElement.style.cssText.replace('#181818', '#ffffff').replace('#ccc', '#333') + ';--vscode-descriptionForeground:#555'; document.documentElement.style.background = '#fff'`);
await sleep(1500);
await narrow.shot('narrow-light');
// ---- Following the chat in front ----
const owned = (id, over) => ({ ...progress[0], id, claudeSessionId: `claude-${id}`, cwd: `C:/${id}`, tasks: [task({ title: `task ${id}` })], panes: [{ id: 'p', title: `page ${id}`, html: '<input type="text">' }], ...over });
const chats = [owned('a'), owned('b')];
const follow = await render('follow', chats, { unseen: [], hooks: true });
const shownNow = `JSON.stringify({ bar: !document.getElementById('chat').hidden, tabs: [...document.querySelectorAll('.tab > button:first-child')].map((b) => b.textContent), groups: [...document.querySelectorAll('.gtitle')].map((n) => n.textContent), open: document.querySelectorAll('.grp.open').length, marked: !!document.querySelector('#chat .marked') })`;
const view = async () => JSON.parse(await follow(shownNow));
const chatInFront = async (chat) => { await follow(`postMessage(${JSON.stringify({ type: 'chat', chat })}, '*')`); await sleep(200); };
const alpha = { id: 'claude-a', title: 'Alpha' };
const beta = { id: 'claude-b', title: 'Beta' };
await follow.post(chats, { chat: null });
let seen = await view();
check('without a chat to follow there is no control and everything is shown', !seen.bar && seen.tabs.length === 3 && seen.groups.length === 2, JSON.stringify(seen));
await follow(`window.frame = document.querySelector('iframe'); const i = document.querySelector('.say input'); i.value = 'draft for a'; i.blur()`);
await chatInFront(alpha);
seen = await view();
check('only the chat in front is shown, with its group open', seen.bar && seen.tabs.join() === '進捗,page a' && seen.groups.join() === 'task a' && seen.open === 1 && !seen.marked, JSON.stringify(seen));
await follow.post([chats[0], { ...chats[1], questions: [ask('hidden')] }], { chat: alpha });
seen = await view();
check('a question in a hidden chat puts a marker on the control, and does not switch tabs', seen.marked && seen.tabs.join() === '進捗,page a', JSON.stringify(seen));
await chatInFront(beta);
seen = await view();
check('switching to that chat shows its question', seen.tabs.join() === '進捗,page b' && (await follow(`document.querySelectorAll('#asks .question').length`)) === 1, JSON.stringify(seen));
check('a draft in the chat left behind keeps the marker', seen.marked, JSON.stringify(seen));
await follow(`const answer = document.querySelector('.question input[type=text]'); answer.value = 'half an answer'; answer.blur()`);
await chatInFront(alpha);
check('the draft and the page survive switching', await follow(`document.querySelector('.say input').value === 'draft for a' && document.querySelector('iframe') === window.frame && window.frame.isConnected`));
await follow(`document.querySelector('#chat [data-scope=all]').click()`);
seen = await view();
check('"All" shows every chat and is remembered', seen.groups.length === 2 && seen.tabs.length === 3 && !seen.marked && (await follow('window.state.scope')) === 'all', JSON.stringify(seen));
check('typed text in a question survives too', await follow(`document.querySelector('.question input[type=text]').value === 'half an answer'`));
const told = `window.sent.filter((m) => m.type === 'scope').at(-1).filter`;
check('the extension is told that all chats are shown', (await follow(told)) === null);
await follow(`document.querySelector('#chat [data-scope=chat]').click()`);
check('the extension is told which chat is filtered on', (await follow(told)) === 'claude-a');
await follow.post([chats[0], { ...chats[1], questions: [ask('hidden')] }], { chat: alpha, startTab: 'questions', reveal: 'b' });
check('"Answer" on a notification reaches a question of another chat', (await follow(`!!document.querySelector('#asks .question')`)) && (await follow('window.state.scope')) === 'chat');
await follow.post(chats, { chat: alpha });
check('once it is answered, the pane goes back to the chat in front', (await follow(told)) === 'claude-a' && !(await view()).tabs.join().includes('page b'), JSON.stringify(await view()));
await chatInFront({ title: 'Unknown' });
seen = await view();
check('an unidentified chat shows everything', seen.bar && seen.groups.length === 2 && (await follow(`document.querySelector('#chat [data-scope=chat]').disabled`)), JSON.stringify(seen));
await chatInFront({ ...alpha, chats: [alpha, beta, { title: 'Gamma' }] });
seen = await view();
check('each open chat has a button, the unidentified one disabled', (await follow(`[...document.querySelectorAll('#chat button')].map((b) => b.textContent + (b.disabled ? '-' : '')).join()`)) === 'Alpha,Beta,Gamma-,すべて', JSON.stringify(seen));
await follow(`[...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Beta').click()`);
seen = await view();
check('a chat not in front can be picked with its button', (await follow(told)) === 'claude-b' && seen.tabs.join().includes('page b') && !seen.tabs.join().includes('page a'), JSON.stringify(seen));
await follow.shot('follow-picked');
await chatInFront({ ...beta, chats: [alpha, beta] });
await chatInFront({ ...alpha, chats: [alpha, beta] });
check('bringing another chat to the front follows it again', (await follow(told)) === 'claude-a');
await follow.shot('follow');
// Dragging a page tab: out of the view opens it beside, a drop on the pane or Escape does nothing
const drag = (steps) => follow(`(() => {
  const tab = [...document.querySelectorAll('.tab')].find((t) => t.draggable && t.querySelector('.close')); // A page tab
  const dt = new DataTransfer();
  const fire = (target, type, init = {}) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 50, clientY: 50, ...init }));
  const before = window.sent.length;
  fire(tab, 'dragstart');
  ${steps}
  fire(tab, 'dragend');
  return JSON.stringify(window.sent.slice(before).filter((m) => m.type === 'openInEditor'));
})()`);
check('a tab dragged out of the view opens beside the pane', JSON.parse(await drag(`fire(document.body, 'dragover'); fire(document.body, 'dragleave', { clientX: 0, relatedTarget: null });`)).some((m) => m.beside === true));
check('a tab dropped back on the pane does nothing', JSON.parse(await drag(`fire(document.body, 'dragover'); fire(document.body, 'drop');`)).length === 0);
const tabDrag = JSON.parse(await follow(`(() => {
  const tab = [...document.querySelectorAll('.tab')].find((t) => t.draggable && t.querySelector('.close'));
  const dt = new DataTransfer();
  let image;
  dt.setDragImage = (node) => { image = node.textContent; };
  tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
  const h = document.getElementById('dragHint');
  const during = h.textContent;
  const pagesOff = document.body.classList.contains('tab-drag');
  document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  tab.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
  return JSON.stringify({ image, during, pagesOff, after: h.textContent });
})()`));
check('a page tab dragged shows its own hint and label, and none is left after the drop', tabDrag.image?.includes('page a') && tabDrag.during.includes('エディター') && tabDrag.after === '', JSON.stringify(tabDrag));
check('pages do not take the pointer while a tab is dragged out', tabDrag.pagesOff, JSON.stringify(tabDrag));
// A tab taken out of the page mid-drag gets no dragend: its hint must not stay
await follow(`(() => {
  const tab = [...document.querySelectorAll('.tab')].find((t) => t.draggable && t.querySelector('.close'));
  tab.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
})()`);
const hintDuring = await follow(`document.getElementById('dragHint').textContent`);
await follow.post([owned('a', { panes: [] }), owned('b')]);
const hintAfter = await follow(`document.getElementById('dragHint').textContent + '|' + document.body.classList.contains('tab-drag')`);
await follow.post(chats);
check('the hint goes away when the dragged tab is closed during the drag', hintDuring !== '' && hintAfter === '|false', hintDuring + ' / ' + hintAfter);
check('a drag ended with Escape does nothing', JSON.parse(await drag(`fire(document.body, 'dragover'); dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); fire(document.body, 'dragleave', { clientX: 0 });`)).length === 0);
// Dragging a tab to an edge of the pane docks it in a second area; dragging that area's title bar to the middle puts it back
const dockTo = (node, where) => follow(`(() => {
  const node = ${node};
  const content = document.getElementById('content');
  const r = content.getBoundingClientRect();
  const at = { left: [r.left + 4, r.top + r.height / 2], right: [r.right - 4, r.top + r.height / 2], top: [r.left + r.width / 2, r.top + 4], bottom: [r.left + r.width / 2, r.bottom - 4], middle: [r.left + r.width / 2, r.top + r.height / 2] }['${where}'];
  const dt = new DataTransfer();
  const fire = (target, type) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: at[0], clientY: at[1] }));
  const before = window.sent.length;
  fire(node, 'dragstart');
  const hint = document.getElementById('dragHint');
  const said = hint.textContent;
  fire(content, 'dragover');
  const zone = document.getElementById('zone');
  const shown = zone.hidden ? '' : zone.textContent;
  const hintHidden = getComputedStyle(hint).visibility === 'hidden';
  fire(content, 'drop');
  fire(node, 'dragend');
  return JSON.stringify({ shown, said, hintHidden, opened: window.sent.slice(before).some((m) => m.type === 'openInEditor') });
})()`);
const tabNamed = (name) => `[...document.querySelectorAll(':is(#tabs, #list) .tab')].find((t) => t.textContent.startsWith('${name}'))`;
const barNames = `[...document.querySelectorAll(':is(#tabs, #list) .tab > button:first-child')].map((b) => b.textContent).join()`;
const lastActive = `JSON.stringify(window.sent.filter((m) => m.type === 'active').at(-1))`;
let docked = JSON.parse(await dockTo(tabNamed('page a'), 'right'));
check('the hint makes way for the dock overlay, which says where the drop goes', docked.hintHidden && docked.said.includes('端で離す'), JSON.stringify(docked));
check('a tab dragged to the right edge shows where it will go and docks there, staying in the bar marked as docked', docked.shown === '右に分割' && !docked.opened && (await follow(barNames)) === '進捗,page a' && (await follow(`${tabNamed('page a')}.matches('.docked.right')`)) && (await follow(`document.getElementById('sideTitle').textContent`)) === 'page a', JSON.stringify(docked));
check('the docked page is visible on the right, beside the main area', await follow(`(() => { const f = [...document.querySelectorAll('iframe')].find((i) => !i.classList.contains('off') && i.title === 'page a'); const p = document.getElementById('progress'); return !!f && !p.hidden && f.getBoundingClientRect().left >= p.getBoundingClientRect().right; })()`));
check('the extension is told the docked tab is in view too', JSON.parse(await follow(lastActive)).also === 'a/p', await follow(lastActive));
check('the split is remembered for a reload', (await follow('JSON.stringify(window.state.split)')).includes('"side":"right"'), await follow('JSON.stringify(window.state.split)'));
await follow.shot('docked-right');
docked = JSON.parse(await dockTo(`document.getElementById('sideHead')`, 'middle'));
check('dragging the title bar of the docked page says the middle puts it back', docked.said.includes('元の場所に戻し'), JSON.stringify(docked));
check('its title bar dragged to the middle puts it back as the tab in front', docked.shown === '元の場所に戻す' && (await follow(barNames)) === '進捗,page a' && (await follow(`document.getElementById('sideHead').hidden`)) && (await follow(`document.querySelector(':is(#tabs, #list) .tab.active').textContent`)).startsWith('page a'), JSON.stringify(docked));
await follow(`${tabNamed('進捗')}.querySelector('button').click()`); // Progress in front, then docked: the tab next to it takes over
docked = JSON.parse(await dockTo(tabNamed('進捗'), 'top'));
check('the tab in front can be docked to the top, and the next tab takes the main area', docked.shown === '上に分割' && (await follow(`document.querySelector(':is(#tabs, #list) .tab.active').textContent`)).startsWith('page a') && (await follow(`document.getElementById('progress').getBoundingClientRect().bottom <= document.getElementById('divider').getBoundingClientRect().top`)), JSON.stringify(docked));
await follow.shot('docked-top');
await follow(`document.getElementById('sideBack').click()`);
await follow(`${tabNamed('page a')}.querySelector('button').click()`);
await dockTo(tabNamed('page a'), 'left');
check('docking the last tab while in front shows the tab before it', (await follow(`document.querySelector(':is(#tabs, #list) .tab.active').textContent`)) === '進捗' && (await follow(`${tabNamed('page a')}.querySelector('.more').hidden`)) === false, await follow(`document.querySelector(':is(#tabs, #list) .tab.active')?.textContent`));
await follow(`document.getElementById('sideBack').click()`);
check('the "Put back" button on the docked area puts it back', (await follow(barNames)) === '進捗,page a' && (await follow('window.state.split')) === undefined && !(await follow(`!!document.querySelector(':is(#tabs, #list) .docked')`)));
await dockTo(tabNamed('page a'), 'right');
await follow(`${tabNamed('page a')}.querySelector('button').click()`);
check('clicking the docked tab in the bar puts it back as the tab in front', (await follow('window.state.split')) === undefined && (await follow(`document.querySelector(':is(#tabs, #list) .tab.active').textContent`)).startsWith('page a'));
await dockTo(tabNamed('page a'), 'right');
const toBar = await follow(`(() => {
  const head = document.getElementById('sideHead');
  const bar = document.getElementById('tabs');
  const r = bar.getBoundingClientRect();
  const dt = new DataTransfer();
  const fire = (target, type) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.top + r.height / 2 }));
  fire(head, 'dragstart');
  fire(bar, 'dragover');
  const lit = bar.classList.contains('drop-back');
  fire(bar, 'drop');
  fire(head, 'dragend');
  return lit && window.state.split === undefined;
})()`);
check('the docked area title bar dropped on the tab bar puts it back', toBar);
await dockTo(tabNamed('page a'), 'right');
await chatInFront({ ...beta, chats: [alpha, beta] });
const awayAlso = JSON.parse(await follow(lastActive)).also;
await chatInFront({ ...alpha, chats: [alpha, beta] });
const backAlso = JSON.parse(await follow(lastActive)).also;
check('the extension is told when a docked page leaves view with its chat and comes back with it', awayAlso === undefined && backAlso === 'a/p', JSON.stringify([awayAlso, backAlso]));
// Each chat keeps its own tabs: the tab in front and the docked one
const isDocked = (name, side) => follow(`!!${tabNamed(name)}?.matches('.docked.${side}')`);
await chatInFront({ ...beta, chats: [alpha, beta] });
check('another chat does not show the dock of the first', !(await follow(`!!document.querySelector(':is(#tabs, #list) .docked')`)) && (await follow(`document.getElementById('sideHead').hidden`)));
await dockTo(tabNamed('page b'), 'bottom');
const sentBefore = await follow('window.sent.length');
await chatInFront({ ...alpha, chats: [alpha, beta] });
const switchReports = await follow(`JSON.stringify(window.sent.slice(${sentBefore}).filter((m) => m.type === 'active'))`);
check('docking in one chat leaves the dock of another as it was', (await isDocked('page a', 'right')) && !(await follow(`!!${tabNamed('page b')}`)));
check('switching chats tells the extension once, with the new chat\'s docked tab', JSON.parse(switchReports).length === 1 && JSON.parse(switchReports)[0].also === 'a/p', switchReports);
await chatInFront({ ...beta, chats: [alpha, beta] });
check('and coming back shows that chat\'s own dock', await isDocked('page b', 'bottom'));
await follow(`document.getElementById('sideBack').click()`);
await chatInFront({ ...alpha, chats: [alpha, beta] });
// A page that goes on under a new key, in a chat that goes on as a new session, keeps its dock
await follow(`postMessage(${JSON.stringify({ type: 'rekey', chats: { 'claude-a': 'claude-a2' }, pages: { 'a/p': 'a2/p' } })}, '*')`);
const renamedA = { ...chats[0], id: 'a2', claudeSessionId: 'claude-a2' };
const alpha2 = { id: 'claude-a2', title: 'Alpha' };
await follow.post([renamedA, chats[1]], { chat: { ...alpha2, chats: [alpha2, beta] } });
check('a docked page keeps its dock when its chat and page get new ids', (await isDocked('page a', 'right')) && (await follow('window.state.split.key')) === 'a2/p' && (await follow(told)) === 'claude-a2', await follow('JSON.stringify(window.state.split)'));
await chatInFront({ ...alpha, chats: [alpha, beta] }); // A chat in front still sent with the old id
check('a chat in front that still names the old id is taken as the new one', (await follow(told)) === 'claude-a2' && (await isDocked('page a', 'right')), await follow(told));
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } }); // Back to the ids the later checks use
await follow(`postMessage(${JSON.stringify({ type: 'rekey', chats: { 'claude-a2': 'claude-a' }, pages: { 'a2/p': 'a/p' } })}, '*')`);
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } });
// Progress docked stays docked while Claude closes the only page and shows the next one
await follow(`document.getElementById('sideBack').click()`);
await dockTo(tabNamed('進捗'), 'top');
await follow.post([{ ...chats[0], panes: [] }, chats[1]], { chat: { ...alpha, chats: [alpha, beta] } });
const hiddenWhileAlone = await follow(`document.getElementById('sideHead').hidden`);
await follow.post([{ ...chats[0], panes: [{ id: 'q', title: 'next page', html: 'x' }] }, chats[1]], { chat: { ...alpha, chats: [alpha, beta] } });
check('a docked Progress tab waits while it is the only tab, and comes back with the next page', hiddenWhileAlone && (await isDocked('進捗', 'top')));
await follow(`document.getElementById('sideBack').click()`);
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } });
// Progress shared by every chat is marked only for the chats shown
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] }, unseen: ['progress'], owners: { progress: ['b'] } });
check('an update of a hidden chat marks its button, not the Progress tab', !(await follow(`${tabNamed('進捗')}.classList.contains('unseen')`)) && (await follow(`[...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Beta').classList.contains('marked')`)));
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } });
// A question without a page shows under a docked layout too, and leaves no tab of its own
await follow.post([{ ...chats[0], questions: [ask('q1')] }, chats[1]], { chat: { ...alpha, chats: [alpha, beta] } });
check('a question without a page has no tab of its own', !(await follow(`${barNames}.includes('質問')`)) && (await follow(`document.querySelectorAll('#asks .question').length`)) === 1);
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } });
// A chat given back from its own view comes with the tabs it had there
await follow(`postMessage(${JSON.stringify({ type: 'chatView', chat: 'claude-b', view: { active: 'progress', split: { key: 'b/p', side: 'top', ratio: 0.3 } } })}, '*')`);
await chatInFront({ ...beta, chats: [alpha, beta] });
check('a chat given back shows the tabs it had in its own view', await isDocked('page b', 'top'));
await follow(`document.getElementById('sideBack').click()`);
await chatInFront({ ...alpha, chats: [alpha, beta] });
check('the tabs of each chat are remembered for a reload', (await follow(`JSON.stringify(Object.keys(window.state.scopes))`)).includes('claude-b') && (await follow('window.state.shown')) === 'claude-a', await follow('JSON.stringify(window.state.scopes)'));
// Dragging a chat button out of the view hands the chat over to a Side Panel of its own
const twoChats = { ...alpha, chats: [{ ...alpha, front: true }, beta] };
const dragChat = (steps) => follow(`(() => {
  const button = [...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Beta');
  const dt = new DataTransfer();
  const fire = (target, type, init = {}) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 50, clientY: 50, ...init }));
  const before = window.sent.length;
  fire(button, 'dragstart');
  ${steps}
  fire(button, 'dragend');
  return JSON.stringify(window.sent.slice(before).filter((m) => m.type === 'detachChat'));
})()`);
const handed = JSON.parse(await dragChat(`fire(document.body, 'dragover'); fire(document.body, 'dragleave', { clientX: 0, relatedTarget: null });`));
check('a chat button dragged out of the view asks for a Side Panel of its own, taking its tabs along', handed.length === 1 && handed[0].chatId === 'claude-b' && handed[0].title === 'Beta' && typeof handed[0].view === 'object', JSON.stringify(handed));
check('a chat button dropped back on the pane does nothing', JSON.parse(await dragChat(`fire(document.body, 'dragover'); fire(document.body, 'drop');`)).length === 0);
// VS Code shows nothing for a drag out of a webview, so the pane says what a drop will do while the chat button is dragged
const hintOf = `(() => { const h = document.getElementById('dragHint'); return JSON.stringify({ shown: h.textContent !== '', out: h.classList.contains('out'), text: h.textContent, label: document.getElementById('dragLabel').textContent }); })()`;
const dragged = JSON.parse(await follow(`(() => {
  const button = [...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Beta');
  const dt = new DataTransfer();
  const fire = (target, type, init = {}) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: 50, clientY: 50, ...init }));
  const read = () => JSON.parse(${hintOf});
  fire(button, 'dragstart');
  const start = read();
  const pagesOff = document.body.classList.contains('tab-drag');
  fire(document.body, 'dragleave', { clientX: 0, relatedTarget: null });
  const out = read();
  fire(document.body, 'dragover');
  const back = read();
  dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  fire(button, 'dragend');
  const end = read();
  return JSON.stringify({ start, out, back, end, pagesOff, pagesOffAfter: document.body.classList.contains('tab-drag') });
})()`));
check('dragging a chat button shows a hint in the pane and a label that follows the pointer', dragged.start.shown && !dragged.start.out && dragged.start.text.includes('Beta') && dragged.start.text.includes('ペインの外') && dragged.start.label.includes('Beta'), JSON.stringify(dragged));
check('the hint says a release opens the chat beside once the pointer leaves the pane, and goes back when it returns', dragged.out.shown && dragged.out.out && dragged.out.text.includes('離すと') && !dragged.back.out && dragged.back.text === dragged.start.text, JSON.stringify(dragged));
check('the hint goes away when the drag ends', !dragged.end.shown, JSON.stringify(dragged));
check('pages do not take the pointer while a chat button is dragged, and do again afterwards', dragged.pagesOff && !dragged.pagesOffAfter, JSON.stringify(dragged));
// Pictures of the hint, inside the pane and after the pointer has left it
await follow(`(() => {
  window.held = { button: [...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Beta'), dt: new DataTransfer() };
  window.held.button.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: window.held.dt }));
})()`);
await follow.shot('drag-hint');
await follow(`document.body.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: window.held.dt, clientX: 0, relatedTarget: null }))`);
await follow.shot('drag-hint-out');
await follow(`(() => {
  dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  window.held.button.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: window.held.dt }));
})()`);
const buttons = `[...document.querySelectorAll('#chat button')].map((b) => b.textContent).join()`;
await follow.post(chats, { chat: twoChats, detached: ['claude-b'] });
check('a chat taken out has no button in the pane', (await follow(buttons)) === 'Alpha,すべて', await follow(buttons));
await follow(`document.querySelector('#chat [data-scope=all]').click()`);
seen = await view();
check('"All" in the pane leaves a chat taken out alone', seen.groups.join() === 'task a' && seen.tabs.join() === '進捗,page a', JSON.stringify(seen));
await follow(`document.querySelector('#chat [data-scope=chat]').click()`);
await follow.post(chats, { chat: { ...beta, chats: [alpha, { ...beta, front: true }] }, detached: ['claude-b'] });
seen = await view();
check('when the chat in front has its own view the pane shows the others', seen.groups.join() === 'task a', JSON.stringify(seen));
await follow.post([chats[0], { ...chats[1], questions: [ask('elsewhere')] }], { chat: twoChats, detached: ['claude-b'] });
check('a question in a chat taken out does not mark the pane', !(await view()).marked);
await follow.post(chats, { chat: twoChats, detached: [] });
check('closing its view gives the chat back its button', (await follow(buttons)) === 'Alpha,Beta,すべて', await follow(buttons));
// The bar is shown only when it offers a choice: with one chat left and nothing more under "All", it is hidden
await follow(`${tabNamed('page a')}.querySelector('button').click()`);
await follow.post(chats, { chat: twoChats, detached: ['claude-b'] });
const before = await follow(`JSON.stringify({ tab: document.querySelector(':is(#tabs, #list) .tab.active').textContent, shown: window.state.shown, told: ${told} })`);
check('with one chat left and nothing more under "All", the chat bar is hidden', !(await view()).bar);
check('hiding it changes neither the tab nor what the extension is told', JSON.parse(before).tab.startsWith('page a') && JSON.parse(before).shown === 'claude-a' && JSON.parse(before).told === 'claude-a', before);
await follow.post(chats, { chat: twoChats, detached: [] });
const after = await follow(`JSON.stringify({ tab: document.querySelector(':is(#tabs, #list) .tab.active').textContent, shown: window.state.shown, told: ${told} })`);
check('it comes back when the other chat is given back, with the same tab', (await view()).bar && after === before, after);
await follow.post([chats[0]], { chat: alpha });
check('a single chat with nothing else has no bar', !(await view()).bar);
const runningElsewhere = { ...owned('c'), tasks: [] }; // A chat whose tab was closed while its Claude still runs, with a page
await follow.post([chats[0], runningElsewhere], { chat: alpha });
check('a page of a running Claude with no chat button keeps the bar, as "All" shows more', (await view()).bar);
await follow.post([chats[0], { ...owned('c'), connected: false, tasks: [task({ title: 'left behind', state: 'done' })] }], { chat: alpha });
await sleep(5500); // Hidden a moment later, not at once
check('what an ended chat left behind does not keep the bar', !(await view()).bar);
await follow.post([chats[0], { ...progress[2], id: 'old', panes: [{ id: 'o', title: 'old page', html: 'x' }] }], { chat: alpha });
check('nor does an ended session of unknown owner', !(await view()).bar);
// An update you have not seen in a chat that ended keeps the bar, with a dot on All, until it is seen there
await follow.post([chats[0], { ...owned('c'), connected: false, tasks: [] }], { chat: alpha, unseen: ['c/p'] });
check('an unseen page of an ended chat keeps the bar, with All marked', (await view()).bar && (await follow(`document.querySelector('#chat [data-scope=all]').classList.contains('marked')`)));
await follow(`document.querySelector('#chat [data-scope=all]').click()`);
await follow(`[...document.querySelectorAll(':is(#tabs, #list) .tab')].find((t) => t.textContent.startsWith('page c')).querySelector('button').click()`);
await follow(`[...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Alpha').click()`);
await sleep(5500);
check('once seen, the bar goes', !(await view()).bar);
// A Claude still working while its MCP server reconnects counts
const busy = { session: 'claude-d', state: 'thinking', since: Date.now(), updatedAt: Date.now(), agents: 0, folder: 'd' };
await follow.post([chats[0], { ...owned('d'), connected: false }], { chat: alpha, hooks: true, activity: [busy], links: { 'claude-d': 'd' } });
check('a Claude working while its MCP session is away keeps the bar', (await view()).bar);
await follow.post([chats[0]], { chat: alpha, activity: [], links: {} });
await sleep(5500);
await follow.post([chats[0]], { chat: alpha, hooks: true, activity: [{ session: 'claude-term', state: 'thinking', since: Date.now(), updatedAt: Date.now(), agents: 0, folder: 'term' }], links: {} });
check('and the activity of a Claude with no chat tab (a terminal)', (await view()).bar);
await follow.post([chats[0]], { chat: alpha, activity: [], links: {} });
await sleep(5500);
check('once that Claude is gone, the bar is hidden again', !(await view()).bar);
// Not identified: shown when two Claudes are mixed, even one only working with nothing to show yet
const idleA = { ...chats[0], tasks: [], panes: [] };
const working = (session) => ({ session, state: 'thinking', since: Date.now(), updatedAt: Date.now(), agents: 0, folder: 'x' });
await follow.post([idleA], { chat: { title: 'Unknown' }, activity: [working('claude-a'), working('claude-term')], links: { 'claude-a': 'a' } });
check('with the chat in front not identified, two working Claudes keep the bar and its note', (await view()).bar && (await follow(`document.getElementById('chatNote').textContent`)) !== '');
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] }, activity: [], links: {} });
// A focused button going away hands the focus to the tab in front
await follow(`document.querySelector('#chat [data-scope=all]').focus()`);
await follow.post(chats, { chat: twoChats, detached: ['claude-b'] });
check('focus on a chat button that goes away moves to the tab in front', !(await view()).bar && (await follow(`document.activeElement.id === 'pick' || document.activeElement.parentElement?.classList.contains('tab')`)));
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } });
await follow(`[...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Alpha').click()`); // Back to showing one chat
// A picked chat taken out is dropped: the pane follows the chat in front, also after it comes back
await follow(`[...document.querySelectorAll('#chat button')].find((b) => b.textContent === 'Beta').click()`);
await follow.post(chats, { chat: twoChats, detached: ['claude-b'] });
await follow.post(chats, { chat: twoChats, detached: [] });
check('a picked chat taken out and given back leaves the pane on the chat in front', (await follow(told)) === 'claude-a', await follow(told));
await follow.post(chats, { chat: { ...alpha, chats: [alpha, beta] } });
const own = await render('own', chats, { unseen: [], saved: { lock: 'claude-b' } });
await own.post(chats, { chat: twoChats, lock: 'claude-b', detached: ['claude-b'] });
const ownSeen = JSON.parse(await own(shownNow));
check('the Side Panel of a chat shows that chat alone, without the chat buttons', !ownSeen.bar && ownSeen.groups.join() === 'task b' && ownSeen.tabs.join() === '進捗,page b', JSON.stringify(ownSeen));
check('it does not report a filter, and remembers the chat it belongs to', !(await own(`window.sent.some((m) => m.type === 'scope')`)) && (await own('window.state.lock')) === 'claude-b');
const ownStart = await render('own-start', chats, { unseen: [] });
await ownStart.post([...chats, { ...progress[0], id: 'legacy', panes: [{ id: 'L', title: 'legacy page', html: 'x' }] }], { chat: twoChats, lock: 'claude-b', detached: ['claude-b'], startView: { active: 'b/p' } });
check('a new view of a chat\'s own opens on the tab the chat had in the pane', (await ownStart(`document.querySelector('.tab.active').textContent`)).startsWith('page b'));
check('and reports the chat\'s tabs, to hand them back when closed', (await ownStart(`window.sent.filter((m) => m.type === 'active').at(-1).view?.active`)) === 'b/p');
check('a session of unknown owner shows in the pane, not in the view of one chat', !(await ownStart(barNames)).includes('legacy page'), await ownStart(barNames));
const dockOwn = (where) => ownStart(`(() => {
  const node = [...document.querySelectorAll(':is(#tabs, #list) .tab')].find((t) => t.textContent.startsWith('page b'));
  const content = document.getElementById('content');
  const r = content.getBoundingClientRect();
  const at = { right: [r.right - 4, r.top + r.height / 2], bottom: [r.left + r.width / 2, r.bottom - 4] }['${where}'];
  const dt = new DataTransfer();
  const fire = (target, type) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: at[0], clientY: at[1] }));
  fire(node, 'dragstart'); fire(content, 'dragover'); fire(content, 'drop'); fire(node, 'dragend');
})()`);
await dockOwn('right');
await dockOwn('bottom');
check('moving its dock to another edge is reported, to go back to the pane with the chat', (await ownStart(`window.sent.filter((m) => m.type === 'active').at(-1).view?.split?.side`)) === 'bottom');
// A dock saved by an earlier version, without the tabs of each chat, is kept
const upgraded = await render('upgraded', [{ ...progress[0], panes: [{ id: 'x', title: 'X', html: 'x' }, { id: 'y', title: 'Y', html: 'y' }] }], { saved: { active: 'a/y', split: { key: 'a/x', side: 'right', ratio: 0.5 } }, unseen: [] });
check('a dock saved by an earlier version is restored', await upgraded(`!!document.querySelector(':is(#tabs, #list) .tab.docked.right')`));
await own.shot('own');
await follow(`postMessage({ type: 'theme', theme: 'light' }, '*')`);
await sleep(500);
check('the light setting replaces dark VS Code colors', (await follow(`getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background').trim()`)) === '#ffffff');
await follow.shot('follow-light');
await follow(`postMessage({ type: 'theme', theme: 'auto' }, '*')`);
await sleep(300);
for (const [name, color] of [['paper', '#f6f0e1'], ['gray', '#e8e8e6'], ['green', '#e7efe3']]) {
  await follow(`postMessage({ type: 'theme', theme: '${name}' }, '*')`);
  await sleep(300);
  check(`the ${name} theme replaces the colors`, (await follow(`getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background').trim()`)) === color);
  await follow.shot(`theme-${name}`);
}
await follow(`postMessage({ type: 'theme', theme: 'auto' }, '*')`);
await sleep(300);
check('auto goes back to the VS Code colors', (await follow(`getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background').trim()`)) !== '#ffffff');
// ---- The History tab ----
// (the settings screen follows it)
const now = Date.now();
const pastData = {
  chats: { 'claude-a': 'Alpha', 'claude-z': 'A closed chat' },
  entries: [
    { id: 'e1', kind: 'question', at: now - 1000, chat: 'claude-a', title: 'Which plan?\nPick one', answer: { choices: ['B'] }, live: false },
    { id: 'e2', kind: 'task', at: now - 2000, chat: 'claude-a', title: 'Rebuild the tabs', task: { total: 2, done: 2, state: 'done', steps: ['read', 'fix'], note: '' }, live: true },
    { id: 'e3', kind: 'page', at: now - 3 * 86_400_000, chat: 'claude-z', title: '<img src=x onerror=alert(1)> source map', live: false },
    { id: 'e4', kind: 'note', at: now - 4 * 86_400_000, title: 'hurry up', live: false },
  ],
};
const past = await render('history', [{ ...progress[0], id: 'a', claudeSessionId: 'claude-a', panes: [] }], { saved: { active: 'progress' } });
check('there is no History tab without a history', !(await past(`[...document.querySelectorAll(':is(#tabs, #list) .tab')].some((t) => t.textContent.startsWith('履歴'))`)));
await past.post([{ ...progress[0], id: 'a', claudeSessionId: 'claude-a', panes: [] }], { history: pastData });
await past(`[...document.querySelectorAll(':is(#tabs, #list) .tab > button')].find((b) => b.textContent === '履歴').click()`);
const pastText = `document.getElementById('history').innerText`;
check('the History tab lists each chat by name with what was shown', !(await past(`document.getElementById('history').hidden`))  && (await past(`[...document.querySelectorAll('#history h3')].map((h) => h.textContent).join()`)).startsWith('Alpha,A closed chat,チャット不明'), await past(pastText));
check('rows show the answer, the steps count and whether it is still shown', await past(`/→ B/.test(document.getElementById('history').textContent) && /2\\/2/.test(document.getElementById('history').textContent) && document.querySelectorAll('#history .past-live').length === 1`), await past(pastText));
check('a title with markup is shown as text', await past(`!document.querySelector('#history img') && document.getElementById('history').textContent.includes('<img src=x')`));
await past(`document.querySelector('#history .past-open:not(.past-del)').click()`);
check('a past page is asked to open', await past(`window.sent.some((m) => m.type === 'openHistory' && m.id === 'e3')`));
await past(`document.querySelectorAll('#history details summary')[1].click()`);
await past.post([{ ...progress[0], id: 'a', claudeSessionId: 'claude-a', panes: [] }], { history: { ...pastData, entries: pastData.entries.map((e) => ({ ...e })) } });
check('what was folded open stays open when the content is sent again', await past(`document.querySelectorAll('#history details')[1].open && document.querySelectorAll('#history details')[1].textContent.includes('✔ fix')`));
check('only what is over can be deleted', await past(`[...document.querySelectorAll('#history .past')].every((n) => !!n.querySelector('.past-del')) && document.querySelectorAll('#history .past-del').length === 4`));
await past(`document.querySelector('#history .past-del').click()`);
check('the first press on delete only asks', await past(`!window.sent.some((m) => m.type === 'deleteHistory') && document.querySelector('#history .past-del').textContent === '本当に削除' && !document.querySelector('#history details').open`));
await past.shot('history');
await past(`document.querySelector('#history .past-del').click()`);
check('the second press deletes', await past(`window.sent.some((m) => m.type === 'deleteHistory' && m.id === 'e1')`));
await past(`(document.querySelector('#history .past-file').click(), document.querySelectorAll('#history .past-row button')[0])`);
check('the record file can be asked for', await past(`window.sent.some((m) => m.type === 'historyFile' && m.id === undefined)`));
// ---- History filter ----
const kinds = `[...document.querySelectorAll('#history .past-kind')].map((n) => n.textContent).join('')`;
await past(`document.querySelector('[data-filter=task]').click()`);
check('the history can be narrowed to progress', (await past(kinds)) === '✔', await past(kinds));
await past(`document.querySelector('[data-filter=other]').click()`);
check('or to everything else', (await past(kinds)) === '?▤✉' && (await past('window.state.pastFilter')) === 'other', await past(kinds));
await past(`document.querySelector('[data-filter=all]').click()`);
check('and back to all', (await past(kinds)).length === 4);
// ---- Settings ----
await past(`document.querySelector('.brand').click()`);
check('the Side Panel mark opens the settings', !(await past(`document.getElementById('settings').hidden`)) && (await past(`window.sent.some((m) => m.type === 'getSettings')`)));
const values = { autoReveal: true, notify: false, showSubagents: true, followActiveChat: true, theme: 'auto' };
await past(`postMessage(${JSON.stringify({ type: 'settings', values, prompt: 'old' })}, '*')`);
await sleep(100);
await past(`(() => { const a = document.querySelector('#settings textarea'); a.focus(); a.value = 'typed, not saved'; a.dispatchEvent(new Event('input')); })()`);
await past.post([{ ...progress[0], id: 'a', claudeSessionId: 'claude-a', panes: [{ id: 'n', title: 'new page', html: 'n' }] }], { unseen: ['a/n'], history: pastData });
await past(`postMessage(${JSON.stringify({ type: 'settings', values: { ...values, notify: true }, prompt: 'changed elsewhere' })}, '*')`);
await sleep(100);
const typed = JSON.parse(await past(`JSON.stringify([document.getElementById('settings').hidden, document.querySelector('#settings textarea').value, document.activeElement.tagName, document.querySelector('#settings [data-key=notify]').checked, window.state.settings.draft])`));
check('new content leaves the settings open with what was typed, while unedited values follow', JSON.stringify(typed) === JSON.stringify([false, 'typed, not saved', 'TEXTAREA', true, 'typed, not saved']), JSON.stringify(typed));
await past(`document.querySelector('#settings [data-key=autoReveal]').click()`);
await past(`document.querySelector('#settings .primary').click()`);
check('changes and the prompt are sent to be saved', await past(`window.sent.some((m) => m.type === 'setSetting' && m.key === 'autoReveal' && m.value === false) && window.sent.some((m) => m.type === 'savePrompt' && m.text === 'typed, not saved')`));
check('a save says what the text was based on, and a changed file is pointed out', await past(`window.sent.some((m) => m.type === 'savePrompt' && m.base === 'old') && document.querySelector('#settings [role=status]').textContent.includes('他で変更されました')`));
await past(`postMessage(${JSON.stringify({ type: 'settings', values, prompt: 'changed elsewhere', saved: 'conflict' })}, '*')`);
await sleep(100);
check('a refused save keeps the typed text and says why', await past(`document.querySelector('#settings textarea').value === 'typed, not saved' && document.querySelector('#settings [role=status]').textContent.includes('保存していません')`));
check('nothing behind the settings counts as seen', (await past(`window.sent.filter((m) => m.type === 'active').at(-1).tab`)) === 'settings');
await past.shot('settings');
await past(`dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
check('Escape closes the settings and keeps the unsaved text', (await past(`document.getElementById('settings').hidden`)) && (await past(`window.state.settings.draft`)) === 'typed, not saved');
await drawn(`postMessage({ type: 'theme', theme: 'paper' }, '*')`);
await sleep(2500);
await drawn.shot('parts-paper');
await render('navigate', [{ ...progress[0], panes: [{ id: 'n', title: '遷移', html: navigate }] }]);
console.log('Requests that reached the outside:', hits.length ? hits : 'none');
// ---- The list box of pages, and not taking away what is being looked at ----
const pagesOf = (...names) => [{ ...progress[0], tasks: [], panes: names.map((n) => ({ id: n, title: `page ${n}`, html: `<p>${n}</p>` })) }];
const list = await render('list', pagesOf('x'), { unseen: ['a/x'] });
const bar = `JSON.stringify({ name: document.querySelector('#pick .name')?.textContent, count: document.querySelector('#pick .count')?.textContent, news: document.getElementById('news')?.textContent ?? '', open: !document.getElementById('list').hidden })`;
const barNow = async () => JSON.parse(await list(bar));
check('the list box names the page in front and counts the pages', (await barNow()).name === 'page x' && (await barNow()).count === '1/1', await list(bar));
await list(`dispatchEvent(new PointerEvent('pointermove'))`);
await list.post(pagesOf('x', 'y'), { unseen: ['a/y'] });
let shownBar = await barNow();
check('a new page waits while the pane is being used, and is counted as unread', shownBar.name === 'page x' && shownBar.count === '1/2' && shownBar.news === '● 未読 1', JSON.stringify(shownBar));
await list(`document.getElementById('pick').click()`);
check('the list box opens the list of pages', (await barNow()).open && (await list(`[...document.querySelectorAll('#list .tab > button:first-child')].map((b) => b.textContent).join()`)) === 'page x,page y');
await list.shot('list-open');
await list(`document.getElementById('news').click()`);
shownBar = await barNow();
check('the unread count leads to the unread page and goes away', shownBar.name === 'page y' && shownBar.news === '' && !shownBar.open, JSON.stringify(shownBar));
await list(`Date.now = ((real) => () => real() + 60_000)(Date.now)`); // The last touch is long ago
await list.post(pagesOf('x', 'y', 'z'), { unseen: ['a/z'] });
shownBar = await barNow();
check('a new page comes to the front when the pane is not being used', shownBar.name === 'page z' && shownBar.count === '3/3', JSON.stringify(shownBar));
await list.shot('list-closed');
await list(`Date.now = ((real) => () => real() + 60_000)(Date.now); document.querySelector('iframe:not(.off)').contentWindow.focus()`);
await list.click(200, 200); // Inside the page: the pane only learns of it from the page
await list.post(pagesOf('x', 'y', 'z', 'w'), { unseen: ['a/w'] });
shownBar = await barNow();
check('using a page counts as using the pane', shownBar.name === 'page z' && shownBar.news === '● 未読 1', JSON.stringify(shownBar));
await list(`document.getElementById('pick').click()`);
const focused = `document.activeElement.textContent`;
const first = await list(focused);
await list(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
check('the open list takes the focus and the arrow keys move in it', first === 'page z' && (await list(focused)) === 'page w', `${first} ${await list(focused)}`);

await cdp('Browser.close').catch(() => {});
if (failures.length) console.log(`${failures.length} failed: ${failures.join(' / ')}`);
process.exit(hits.length || failures.length ? 1 : 0);
