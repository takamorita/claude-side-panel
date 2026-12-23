// Shared by tools/screenshots.mjs and tools/demo-gif.mjs: demo content, the VS Code theme, and a headless browser
// that renders media/pane.html with a stubbed VS Code API.
// Makes no network requests: pages are served from 127.0.0.1 only, and Chrome's background networking and
// component updates are turned off. Needs dist/mermaid.js (npm run build).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** JSON that is safe to put inside an inline script */
export const esc = (v) => (JSON.stringify(v) ?? 'undefined').replaceAll('<', '\\u003c');

const source = fs.readFileSync(path.join(here, '../media/pane.html'), 'utf8');
const partSources = {
  charts: fs.readFileSync(path.join(here, '../media/charts.js'), 'utf8'),
  mermaid: fs.readFileSync(path.join(here, '../dist/mermaid.js'), 'utf8'),
};
// VS Code "Dark Modern" colors
export const theme = [
  '--vscode-editor-background:#181818', '--vscode-foreground:#cccccc', '--vscode-descriptionForeground:#9d9d9d',
  '--vscode-panel-border:#2b2b2b', '--vscode-panelTitle-activeBorder:#0078d4', '--vscode-progressBar-background:#0078d4',
  '--vscode-testing-iconPassed:#73c991', '--vscode-testing-iconFailed:#f14c4c', '--vscode-editorWarning-foreground:#cca700',
  '--vscode-charts-blue:#3794ff', '--vscode-charts-green:#89d185', '--vscode-charts-red:#f14c4c', '--vscode-charts-orange:#d18616',
  '--vscode-charts-yellow:#cca700', '--vscode-charts-purple:#b180d7', '--vscode-focusBorder:#0078d4',
  '--vscode-button-background:#0078d4', '--vscode-button-foreground:#ffffff', '--vscode-button-hoverBackground:#026ec1',
  '--vscode-input-background:#313131', '--vscode-input-foreground:#cccccc', '--vscode-input-border:#3c3c3c',
  '--vscode-editorWidget-background:#202020', '--vscode-textLink-foreground:#4daafc', '--vscode-toolbar-hoverBackground:#5a5d5e50',
  '--vscode-list-hoverBackground:#2a2d2e', '--vscode-icon-foreground:#cccccc',
  '--vscode-editorHoverWidget-background:#202020', '--vscode-editorHoverWidget-border:#454545', '--vscode-editorHoverWidget-foreground:#cccccc',
  '--vscode-font-family:Segoe UI,Meiryo,sans-serif', '--vscode-font-size:13px', '--vscode-editor-font-family:Consolas,monospace',
].join(';');

// ---- Demo content, per language ----
// A fixed moment (14:36 on a working day in UTC+9), so every run renders exactly the same images.
// Pages see it as Date.now(); the demo moves it forward through window.demoNow.
export const now = Date.UTC(2026, 0, 14, 5, 36);
export const min = 60_000;
const zone = 'Etc/GMT-9';
export const content = {
  en: {
    task: { title: 'Migrate auth to the new API', note: 'Fixing auth.test.ts', steps: ['Find affected code', 'Replace the client', 'Fix the tests', 'Try it in the app', 'Update the docs'] },
    tool: 'Run the test suite (npm test)',
    folder: 'my-app',
    page: {
      title: 'Build speed-up',
      html: `<h2 style="margin:0 0 4px">Build speed-up</h2>
<p style="margin:0 0 12px;color:var(--vscode-descriptionForeground)">Cached the type check and moved bundling to esbuild.</p>
<pre class="mermaid">flowchart LR
  A[Source] --> B{Changed?} -->|yes| C[Type check]
  B -->|no| D[Reuse cache]
  C --> E[esbuild bundle]
  D --> E</pre>
<claude-chart type="bar" title="Build time" unit=" s">{"labels":["Type check","Bundle","Tests"],"series":[{"name":"Before","values":[14.2,9.8,21.5]},{"name":"After","values":[3.1,1.2,12.4]}]}</claude-chart>`,
    },
    compare: {
      title: 'Session storage',
      intro: 'Two ways to keep users signed in:',
      a: ['Option A: Cookie session', ['Small change, done today', 'Works with the current server', 'Needs CSRF protection']],
      b: ['Option B: JWT tokens', ['Stateless, scales easily', 'Mobile app can reuse it', 'About two days of work']],
      question: 'Which option should I go with?',
      options: [{ label: 'Option A', description: 'Cookie session, smallest change' }, { label: 'Option B', description: 'JWT tokens, ready for the mobile app' }],
    },
  },
  ja: {
    task: { title: '認証処理を新しい API へ移行', note: 'auth.test.ts を修正中', steps: ['影響箇所の調査', 'クライアントの置き換え', 'テストの修正', '動作確認', 'ドキュメント更新'] },
    tool: 'テストを実行 (npm test)',
    folder: 'my-app',
    page: {
      title: 'ビルドの高速化',
      html: `<h2 style="margin:0 0 4px">ビルドの高速化</h2>
<p style="margin:0 0 12px;color:var(--vscode-descriptionForeground)">型チェックをキャッシュし、バンドルを esbuild に切り替えました。</p>
<pre class="mermaid">flowchart LR
  A[ソース] --> B{変更あり?} -->|はい| C[型チェック]
  B -->|いいえ| D[キャッシュ利用]
  C --> E[esbuild]
  D --> E</pre>
<claude-chart type="bar" title="ビルド時間" unit=" 秒">{"labels":["型チェック","バンドル","テスト"],"series":[{"name":"変更前","values":[14.2,9.8,21.5]},{"name":"変更後","values":[3.1,1.2,12.4]}]}</claude-chart>`,
    },
    compare: {
      title: 'ログイン状態の保存',
      intro: 'ログイン状態を保つ方法は 2 つあります。',
      a: ['案 A: Cookie セッション', ['変更が少なく、今日中に終わる', '今のサーバーのまま使える', 'CSRF 対策が必要']],
      b: ['案 B: JWT トークン', ['サーバーに状態を持たず拡張しやすい', 'モバイルアプリでも使える', '2 日ほどかかる']],
      question: 'どちらの案で進めますか？',
      options: [{ label: '案 A', description: 'Cookie セッション。変更が最も少ない' }, { label: '案 B', description: 'JWT トークン。モバイルアプリにも対応' }],
    },
  },
};

/** A page with two cards side by side, styled with the theme variables the pane passes into pages */
export const comparePage = ({ title, intro, a, b }) => {
  const card = ([name, points]) => `<div class="card"><h3>${name}</h3><ul>${points.map((p) => `<li>${p}</li>`).join('')}</ul></div>`;
  return `<style>
  .cards { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px 14px; background: var(--vscode-editorWidget-background); }
  .card h3 { margin: 0 0 6px; font-size: 14px; }
  .card ul { margin: 0; padding-left: 18px; line-height: 1.6; }
  .card li:last-child { color: var(--vscode-descriptionForeground); }
</style>
<h2 style="margin:0 0 4px">${title}</h2><p style="margin:0 0 12px">${intro}</p>
<div class="cards">${card(a)}${card(b)}</div>`;
};

// ---- Browser ----

/**
 * Starts headless Chrome / Edge with a throwaway profile. The temporary folder is removed on close and on exit.
 * extraArgs are added to the command line. Returns open() to render the pane and close() to shut the browser down.
 */
/** scale: the device pixels per CSS pixel. Set at launch, so sandboxed frames (drawn by another process) get it too */
export async function launch(extraArgs = [], scale = 2) {
  const browser = [
    process.env.BROWSER_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].find((p) => p && fs.existsSync(p));
  if (!browser) throw new Error('Chrome / Edge not found. Set BROWSER_PATH.');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-side-panel-shots-'));
  const files = http.createServer((req, res) => {
    const file = path.join(work, path.basename(decodeURIComponent(req.url)));
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    res.setHeader('content-type', 'text/html; charset=utf-8');
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => files.listen(0, '127.0.0.1', r));
  const profile = path.join(work, 'profile');
  const chrome = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--window-size=760,460', `--force-device-scale-factor=${scale}`, '--remote-debugging-port=0', `--user-data-dir=${profile}`, ...extraArgs], { stdio: 'ignore' });
  let ws; // The DevTools connection, once Chrome is up
  const pending = new Map();
  let nextId = 0;
  function cdp(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (ws?.readyState !== WebSocket.OPEN) return reject(new Error('Not connected to the browser'));
      pending.set(++nextId, { resolve, reject });
      ws.send(JSON.stringify({ id: nextId, method, params, sessionId }));
    });
  }
  let closing;
  /** Shuts the browser down and removes the temporary folder. Safe to call more than once */
  function close() {
    return (closing ??= (async () => {
      const closed = chrome.exitCode === null ? new Promise((r) => chrome.once('exit', r)) : Promise.resolve();
      await cdp('Browser.close').catch(() => {});
      await Promise.race([closed, sleep(5000)]);
      chrome.kill();
      ws?.close();
      files.close();
      // Chrome's helper processes may still hold profile files on Windows for a moment
      try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch {}
    })());
  }
  // Last resort when the process ends without close() (an error, or a signal): nothing may be left behind
  process.on('exit', () => {
    // Only synchronous work is possible here. On Windows, end the whole process tree at once, so the helper
    // processes let go of the profile before it is removed
    if (process.platform === 'win32' && chrome.exitCode === null) spawnSync('taskkill', ['/pid', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
    chrome.kill();
    files.close();
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      // Chrome is still letting go of the profile: finish in a small detached process that outlives this one
      const retry = `const fs=require('fs');let n=0;const go=()=>{try{fs.rmSync(${JSON.stringify(work)},{recursive:true,force:true})}catch{if(++n<40)setTimeout(go,500)}};go();`;
      spawn(process.execPath, ['-e', retry], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { close().finally(() => process.exit(130)); });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const portReady = () => { try { return fs.readFileSync(portFile, 'utf8').includes('/'); } catch { return false; } };
  for (let i = 0; i < 100 && !portReady(); i++) await sleep(100);
  if (!portReady()) {
    await close();
    throw new Error(`${browser} did not start: it never wrote ${portFile}`);
  }
  const [port, wsPath] = fs.readFileSync(portFile, 'utf8').split('\n');
  ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === 'Runtime.exceptionThrown') console.log('Exception:', m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (!m.id) return;
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(m.error.message));
    else resolve(m.result);
  };

  /**
   * Opens the pane in a new tab. init is the first 'sessions' message, sent when the pane says it is ready;
   * saved is what getState() returns; head is extra script that runs before the pane's own script.
   * The pane's Date.now() is frozen at `now`; set window.demoNow to move it.
   * With page, that HTML document is opened instead of the pane (init, saved and head are then unused).
   */
  async function open({ lang, name, init, saved, width = 760, height, head = '', page }) {
    const stub = `<script>document.documentElement.style.cssText=${JSON.stringify(theme)};document.documentElement.style.background='#181818';
window.PARTS=${esc(partSources)};window.demoNow=${now};Date.now=()=>window.demoNow;${head}
function acquireVsCodeApi(){return{postMessage(m){(window.sent??=[]).push(m);if(m.type==='needPart')postMessage({type:'part',part:m.part,source:PARTS[m.part]},'*');if(m.type==='ready')postMessage(${esc(init)},'*')},getState(){return ${esc(saved)}},setState(){}}}</script>`;
    const html = page ?? source.replace('<html lang="ja">', `<html lang="${lang}">`).replace('<body>', () => `<body>${stub}`);
    fs.writeFileSync(path.join(work, `${lang}-${name}.html`), html);
    // Each tab in its own window, so several can stay visible (hidden tabs stop painting)
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', newWindow: true });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    await cdp('Runtime.enable', {}, sessionId);
    await cdp('Emulation.setLocaleOverride', { locale: lang === 'ja' ? 'ja-JP' : 'en-US' }, sessionId);
    await cdp('Emulation.setTimezoneOverride', { timezoneId: zone }, sessionId);
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false }, sessionId);
    await cdp('Page.navigate', { url: `http://127.0.0.1:${files.address().port}/${lang}-${name}.html` }, sessionId);
    for (let i = 0; i < 100; i++) {
      const { result } = await cdp('Runtime.evaluate', { expression: `document.readyState === 'complete' && location.protocol === 'http:'` }, sessionId);
      if (result.value) break;
      await sleep(100);
    }
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    return {
      evaluate,
      /**
       * Evaluates in the pages' iframes; one result per frame. The sandboxed iframes run in their own process,
       * so this goes through their own targets. Every such iframe in the browser counts: open one pane at a time.
       */
      inFrames: async (expression) => {
        const { targetInfos } = await cdp('Target.getTargets');
        const results = [];
        for (const { targetId: frameTarget } of targetInfos.filter((x) => x.type === 'iframe' && x.url === 'about:srcdoc')) {
          const { sessionId: frameSession } = await cdp('Target.attachToTarget', { targetId: frameTarget, flatten: true });
          const { result } = await cdp('Runtime.evaluate', { expression, returnByValue: true }, frameSession);
          await cdp('Target.detachFromTarget', { sessionId: frameSession });
          results.push(result.value);
        }
        return results;
      },
      /** Sends a message to the pane, as the extension does */
      post: (message) => evaluate(`postMessage(${esc(message)}, '*')`),
      mouse: (type, x, y) => cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }, sessionId),
      /** A PNG of the viewport */
      capture: async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64'),
      close: () => cdp('Target.closeTarget', { targetId }),
    };
  }

  return { open, close };
}
