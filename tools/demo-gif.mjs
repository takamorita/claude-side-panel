// Plays a short scripted story and saves it as an animated GIF for the top of the README,
// in English and Japanese: docs/images/{en,ja}/demo.gif.
// Each frame puts a simplified chat column (what Claude does) on the left and the real pane (how it reacts) on the right.
// Usage: node tools/demo-gif.mjs [output root, default docs/images] [--frames <folder>]
//   --frames also saves every distinct frame as PNG, to check the story without a GIF viewer.
// Needs dist/mermaid.js (npm run build). Makes no network requests (see tools/render.mjs).
// The pane's clock is frozen (see tools/render.mjs) and moved forward by the script, which redraws the timers after
// each move, so every run produces the same frames.
import fs from 'node:fs';
import path from 'node:path';
import gifenc from 'gifenc';
import { PNG } from 'pngjs';
import { comparePage, content, esc, launch, now, sleep, theme } from './render.mjs';

const { GIFEncoder, quantize, applyPalette } = gifenc;
const args = process.argv.slice(2);
const framesAt = args.indexOf('--frames');
const framesArg = framesAt >= 0 ? args.splice(framesAt, 2)[1] : undefined;
if (framesAt >= 0 && !framesArg) throw new Error('--frames needs a folder');
const framesDir = framesArg && path.resolve(framesArg);
const root = args[0] ? path.resolve(args[0]) : path.join(import.meta.dirname, '../docs/images');
const CHAT = 420; // Chat column
const GAP = 2; // Divider
const PANE = 760; // The pane, as in the screenshots
const WIDTH = CHAT + GAP + PANE;
const HEIGHT = 540;
const DIVIDER = [0x2b, 0x2b, 0x2b]; // --vscode-panel-border

// Words the story needs beyond the shared demo content
const words = {
  en: {
    notes: ['Looking for code that uses the old API', 'Swapping in the new client', 'Fixing auth.test.ts', 'All 42 tests pass', 'Documenting the switch to cookie sessions', 'Done: auth uses the new API'],
    edit: 'docs/auth.md',
    // The page Claude shows: how the new sign-in works, and how far the migration has got
    page: {
      title: 'New auth flow',
      html: `<h2 style="margin:0 0 4px">New auth flow</h2>
<p style="margin:0 0 12px;color:var(--vscode-descriptionForeground)">Every module now signs in through one client.</p>
<pre class="mermaid">flowchart LR
  A[App] --> B[Auth client] -->|sign in| C[New auth API] -->|token| D[Session cookie]</pre>
<claude-chart type="bar" title="Call sites moved to the new API">{"labels":["auth","api","web","admin"],"series":[{"name":"Moved","values":[12,8,5,3]}]}</claude-chart>`,
    },
    chat: {
      placeholder: 'Type a message', send: 'Send',
      ask: 'Migrate auth to the new API',
      steps: 'I\'ll do it in 5 steps.',
      running: 'running…',
      passed: '42 passed',
      plan: 'Here\'s how the new auth flow works.',
      waiting: 'waiting for your answer…',
      answer: 'Answer: Option A',
      going: 'Going with Option A (cookie session).',
      done: 'Done. All tests pass.',
    },
  },
  ja: {
    notes: ['旧 API を使っている箇所を調査中', '新しいクライアントに置き換え中', 'auth.test.ts を修正中', 'テスト 42 件がすべて成功', 'Cookie セッションへの切り替えをドキュメントに記載中', '完了: 認証は新しい API に移行済み'],
    edit: 'docs/auth.md',
    page: {
      title: '新しい認証の流れ',
      html: `<h2 style="margin:0 0 4px">新しい認証の流れ</h2>
<p style="margin:0 0 12px;color:var(--vscode-descriptionForeground)">どのモジュールも 1 つのクライアントを通してログインします。</p>
<pre class="mermaid">flowchart LR
  A[アプリ] --> B[クライアント] -->|ログイン| C[新しい認証 API] -->|トークン| D[Cookie に保存]</pre>
<claude-chart type="bar" title="新しい API に移した呼び出し箇所">{"labels":["auth","api","web","admin"],"series":[{"name":"移行済み","values":[12,8,5,3]}]}</claude-chart>`,
    },
    chat: {
      placeholder: 'メッセージを入力', send: '送る',
      ask: '認証処理を新しい API に移行して',
      steps: '5 つの手順で進めます。',
      running: '実行中…',
      passed: '42 件成功',
      plan: '新しい認証の流れを図にしました。',
      waiting: '回答待ち…',
      answer: '回答: 案 A',
      going: '案 A（Cookie セッション）で進めます。',
      done: '完了しました。テストはすべて成功です。',
    },
  },
};

// A plain, neutral chat column. It is deliberately not a copy of any real chat UI: a text header,
// user messages in a muted bubble, Claude's messages as plain text, and tool calls as small monospace chips.
const chatPage = (lang, t) => `<!DOCTYPE html>
<html lang="${lang}"><head><meta charset="utf-8"><style>
  :root { ${theme}; }
  html, body { margin: 0; height: 100%; background: #181818; color: var(--vscode-foreground); font: 13px/1.5 var(--vscode-font-family); }
  body { display: flex; flex-direction: column; }
  header { flex: none; padding: 7px 16px; border-bottom: 1px solid var(--vscode-panel-border); font-weight: 600; }
  header span { margin-left: 8px; font-weight: normal; color: var(--vscode-descriptionForeground); }
  #log { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; gap: 8px; overflow: hidden; padding: 12px 16px; }
  .user { align-self: flex-end; max-width: 80%; padding: 6px 12px; border-radius: 10px; background: #313131; }
  .say { margin: 0; }
  .chip { align-self: flex-start; display: flex; align-items: center; gap: 6px; padding: 2px 8px; border: 1px solid #3c3c3c; border-radius: 4px; background: #202020; font: 12px/1.6 var(--vscode-editor-font-family); }
  .chip .tool { color: var(--vscode-descriptionForeground); }
  .chip .status { font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground); }
  .chip .status.ok { color: var(--vscode-testing-iconPassed); }
  .chip .to { display: none; font-family: var(--vscode-font-family); color: var(--vscode-textLink-foreground); }
  .chip.glow { border-color: var(--vscode-focusBorder); box-shadow: 0 0 0 2px rgba(0, 120, 212, .35); }
  .chip.glow .to { display: inline; }
  .result { align-self: flex-start; margin: -4px 0 0 14px; padding: 2px 8px; border-left: 2px solid var(--vscode-focusBorder); }
  .result .from { margin-right: 6px; color: var(--vscode-textLink-foreground); }
  footer { flex: none; display: flex; gap: 8px; padding: 10px 16px 14px; }
  #input { flex: 1; height: 20px; line-height: 20px; padding: 5px 8px; border: 1px solid var(--vscode-input-border); border-radius: 4px; background: var(--vscode-input-background); white-space: nowrap; overflow: hidden; }
  #input:empty::before { content: ${JSON.stringify(t.placeholder)}; color: var(--vscode-descriptionForeground); }
  #input.typing::after { content: ""; display: inline-block; width: 1px; height: 15px; margin-left: 1px; vertical-align: -3px; background: var(--vscode-foreground); }
  button { padding: 4px 14px; border: 0; border-radius: 4px; font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
</style></head><body>
<header>Claude Code<span>my-app</span></header>
<div id="log"></div>
<footer><div id="input"></div><button>${t.send}</button></footer>
<script>
  const log = document.getElementById('log');
  const input = document.getElementById('input');
  const el = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const add = (node) => {
    log.append(node);
    // Older lines leave the top whole, as when the chat scrolls
    while (log.scrollHeight > log.clientHeight && log.children.length > 1) log.firstElementChild.remove();
    return node;
  };
  window.chat = {
    type(text) { input.textContent = text; input.classList.add('typing'); },
    user(text) { input.textContent = ''; input.classList.remove('typing'); add(el('div', 'user', text)); },
    say(text) { add(el('p', 'say', text)); },
    /** A tool call. A chip for a Side Panel tool glows and points to the pane until settle() */
    chip(id, tool, name, status = '', peek = tool === 'side-panel') {
      const chip = el('div', 'chip' + (peek ? ' glow' : ''));
      chip.id = id;
      chip.append(el('span', 'tool', tool + ' ·'), el('span', 'name', name), el('span', 'status', status), el('span', 'to', '→ Side Panel'));
      add(chip);
    },
    update(id, { name, status, ok = false, glow = false }) {
      const chip = document.getElementById(id);
      if (name !== undefined) chip.querySelector('.name').textContent = name;
      if (status !== undefined) chip.querySelector('.status').textContent = status;
      chip.querySelector('.status').classList.toggle('ok', ok);
      chip.classList.toggle('glow', glow);
    },
    /** What a tool returned to Claude, from the pane */
    result(text) { const line = el('div', 'result'); line.append(el('span', 'from', '← Side Panel'), text); add(line); },
    settle() { for (const n of document.querySelectorAll('.glow')) n.classList.remove('glow'); },
  };
</script>
</body></html>`;

// An arrow pointer and a click ring, drawn over the pane (the real UI has no pointer in headless Chrome)
const overlay = `(() => {
  const cursor = document.createElement('div');
  cursor.id = 'demo-cursor';
  cursor.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="26" height="31" viewBox="0 0 22 26"><path d="M2 2 L2 20 L6.8 15.6 L10 22.8 L13 21.5 L9.9 14.5 L16.4 14.5 Z" fill="#ffffff" stroke="#000000" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  const ring = document.createElement('div');
  ring.id = 'demo-ring';
  for (const [node, style] of [[cursor, { width: '26px', height: '31px' }], [ring, { width: '26px', height: '26px', borderRadius: '50%', border: '2px solid #4daafc', background: 'rgba(77,170,252,.3)', boxSizing: 'border-box' }]]) {
    Object.assign(node.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none', display: 'none', ...style });
    document.body.append(node);
  }
})()`;

// Grayscale text antialiasing: color fringes from LCD (subpixel) text look noisy once reduced to a GIF palette
const browser = await launch(['--disable-lcd-text'], 1);

async function record(lang) {
  const c = content[lang];
  const w = words[lang];
  const t = w.chat;
  let clock = now;
  let startedAt = now;
  const task = (done, over = {}) => ({ id: 'main', title: c.task.title, total: 5, done, steps: c.task.steps, note: w.notes[done], state: 'running', startedAt, updatedAt: clock, ...over });
  const session = (over) => ({ id: 'a', connected: true, panes: [], questions: [], notes: [], tasks: [], ...over });
  const activityOf = (state, over = {}) => {
    const seconds = Math.round((clock - now) / 1000); // Token counts grow as the story goes on
    return [{
      session: 'c1', folder: c.folder, startedAt: now, state, since: clock - 2_000, updatedAt: clock,
      usage: { context: 41_200 + seconds * 55, input: 612_400 + seconds * 2_900, output: 3_150 + seconds * 21 }, ...over,
    }];
  };
  const init = { type: 'sessions', sessions: [session()], registered: true, unseen: [], hooks: true, states: {} };
  const pane = await browser.open({ lang, name: 'demo', init, width: PANE, height: HEIGHT });
  const chatTab = await browser.open({ lang, name: 'chat', page: chatPage(lang, t), width: CHAT, height: HEIGHT });
  await pane.evaluate(overlay);
  await sleep(500);

  // Each frame is the chat and the pane side by side, with a divider between them
  const frames = [];
  const capture = async (tab, width) => {
    const png = PNG.sync.read(await tab.capture());
    if (png.width !== width || png.height !== HEIGHT) throw new Error(`Captured ${png.width}x${png.height}, expected ${width}x${HEIGHT}`);
    return png.data;
  };
  const frame = async (delay) => {
    const left = await capture(chatTab, CHAT);
    const right = await capture(pane, PANE);
    const data = Buffer.alloc(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) {
      left.copy(data, y * WIDTH * 4, y * CHAT * 4, (y + 1) * CHAT * 4);
      for (let x = CHAT; x < CHAT + GAP; x++) data.set([...DIVIDER, 255], (y * WIDTH + x) * 4);
      right.copy(data, (y * WIDTH + CHAT + GAP) * 4, y * PANE * 4, (y + 1) * PANE * 4);
    }
    const last = frames.at(-1);
    if (last && last.data.equals(data)) last.delay += delay; // Same picture: show the previous frame longer
    else frames.push({ data, delay });
  };
  const chat = (call) => chatTab.evaluate(`chat.${call}`);
  const arg = (...values) => values.map(esc).join(', ');
  const sessions = (list, unseen = []) => pane.post({ type: 'sessions', sessions: list, registered: true, unseen });
  let lastActivity = [];
  const activity = (list) => { lastActivity = list; return pane.post({ type: 'activity', activity: list }); };
  /**
   * Moves the pane's clock forward and redraws what depends on it right away, instead of waiting for the pane's
   * own 1 s intervals: the elapsed time of running tasks (as pane.html's interval does) and the activity timer
   */
  const tick = async (ms) => {
    clock += ms;
    await pane.evaluate(`window.demoNow = ${clock}; for (const node of document.querySelectorAll('.time')) if (node.task?.state === 'running') node.update();`);
    await activity(lastActivity);
  };
  const pointer = { x: 560, y: 300 };
  const showCursor = (x, y) => pane.evaluate(`(() => { const s = document.getElementById('demo-cursor').style; s.display = 'block'; s.left = '${x - 2}px'; s.top = '${y - 2}px'; })()`);
  /** Glides the pointer to (x, y) over a few frames, hovering what is under it */
  const moveTo = async (x, y, steps = 5) => {
    const from = { ...pointer };
    for (let i = 1; i <= steps; i++) {
      const k = i / steps;
      const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2; // Ease in and out
      pointer.x = Math.round(from.x + (x - from.x) * e);
      pointer.y = Math.round(from.y + (y - from.y) * e);
      await showCursor(pointer.x, pointer.y);
      await pane.mouse('mouseMoved', pointer.x, pointer.y);
      await sleep(30);
      await frame(60);
    }
  };
  /** Clicks for real where the pointer is, and shows a ring for one frame */
  const click = async () => {
    await pane.evaluate(`(() => { const s = document.getElementById('demo-ring').style; s.display = 'block'; s.left = '${pointer.x - 13}px'; s.top = '${pointer.y - 13}px'; })()`);
    await pane.mouse('mousePressed', pointer.x, pointer.y);
    await pane.mouse('mouseReleased', pointer.x, pointer.y);
    await sleep(250);
    await frame(260);
    await pane.evaluate(`document.getElementById('demo-ring').style.display = 'none'`);
  };
  const centerOf = (expression) => pane.evaluate(`(() => { const r = (${expression}).getBoundingClientRect(); return { x: Math.round(r.left + Math.min(r.width / 2, 60)), y: Math.round(r.top + r.height / 2) }; })()`);

  // 1. The user asks for the migration, typed out and sent
  await frame(500);
  const typed = [...t.ask];
  for (const share of [0.3, 0.65, 1]) {
    await chat(`type(${arg(typed.slice(0, Math.round(typed.length * share)).join(''))})`);
    await frame(share === 1 ? 450 : 220);
  }
  await chat(`user(${arg(t.ask)})`);
  await frame(450);

  // 2. Claude plans the work: progress_start, and the task appears at 0/5
  await tick(3_000);
  startedAt = clock;
  await chat(`say(${arg(t.steps)})`);
  await chat(`chip(${arg('start', 'side-panel', 'progress_start')})`);
  await frame(550);
  await sessions([session({ tasks: [task(0)] })]);
  await activity(activityOf('thinking'));
  await chat('settle()');
  await sleep(200);
  await frame(1000);

  // 3. Tests run while progress_update moves the task forward one step at a time
  await tick(35_000);
  const toolSince = clock;
  await chat(`chip(${arg('bash', 'Bash', 'npm test', t.running)})`);
  await tick(1_000);
  await activity(activityOf('tool', { since: toolSince, tool: { name: 'Bash', text: c.tool, since: toolSince, count: 1 } }));
  await sleep(150);
  await frame(600);
  for (let done = 1; done <= 3; done++) {
    await tick(1_000);
    if (done === 1) await chat(`chip(${arg('update', 'side-panel', 'progress_update')})`);
    else await chat(`update(${arg('update', { name: `progress_update ×${done}`, glow: true })})`);
    await activity(activityOf('tool', { since: toolSince, tool: { name: 'Bash', text: c.tool, since: toolSince, count: 1 } }));
    await sleep(100);
    await frame(400);
    await tick(1_000);
    await sessions([session({ tasks: [task(done)] })]);
    await chat('settle()');
    if (done === 3) await chat(`update(${arg('bash', { status: `✓ ${t.passed}`, ok: true })})`);
    else await activity(activityOf('tool', { since: toolSince, tool: { name: 'Bash', text: c.tool, since: toolSince, count: 1 } }));
    await sleep(150);
    await frame(done === 3 ? 900 : 550);
  }

  // 4. Claude shows a page with a diagram and a chart: show_html, and the pane switches to it
  await tick(50_000);
  await chat(`say(${arg(t.plan)})`);
  await chat(`chip(${arg('show', 'side-panel', 'show_html')})`);
  await activity(activityOf('thinking', { since: clock }));
  await frame(600);
  const built = { id: 'p', title: w.page.title, html: w.page.html };
  await sessions([session({ tasks: [task(3)], panes: [built] })], ['a/p']);
  await chat('settle()');
  // Wait until Mermaid and the chart have drawn inside the page (at most 10 s), then a moment for layout to settle
  const drawn = `!!document.querySelector('.mermaid svg') && !!document.querySelector('claude-chart .cc-title')`;
  for (let i = 0; i < 100 && !(await pane.inFrames(drawn)).includes(true); i++) await sleep(100);
  if (!(await pane.inFrames(drawn)).includes(true)) throw new Error('The diagram or the chart did not render');
  await sleep(300);
  await frame(1800);

  // 5. Claude asks: ask_user, the question appears below a page that compares the options, and the user picks option A
  await tick(30_000);
  await chat(`say(${arg(c.compare.question)})`);
  await chat(`chip(${arg('ask', 'side-panel', 'ask_user', t.waiting)})`);
  await frame(600);
  const compared = { id: 'c', title: c.compare.title, html: comparePage(c.compare) };
  const ask = { id: 'q', paneId: 'c', text: c.compare.question, options: c.compare.options, multiple: false };
  await sessions([session({ tasks: [task(3)], panes: [built, compared], questions: [ask] })], ['a/c']);
  await activity(activityOf('idle', { since: clock }));
  await chat('settle()');
  await sleep(1200);
  await showCursor(pointer.x, pointer.y);
  await frame(700);
  // Aim between the end of the label and the card's right edge, so neither the pointer nor the ring hides the text
  const option = await pane.evaluate(`(() => {
    const button = document.querySelector('#asks .option');
    const card = button.getBoundingClientRect();
    const text = button.lastElementChild.getBoundingClientRect();
    return { x: Math.round((text.right + card.right) / 2), y: Math.round(card.top + 14) };
  })()`);
  await moveTo(option.x, option.y);
  await frame(300);
  await click();
  const sent = await pane.evaluate(`JSON.stringify(window.sent.filter((m) => m.type === 'answer'))`);
  if (!sent.includes(c.compare.options[0].label)) throw new Error(`The answer was not sent: ${sent}`);
  await frame(500);

  // 6. The answer comes back to Claude, which carries on: an edit, and the task reaches 4/5.
  //    The pane stays on the page, so the user opens Progress (its tab has the "updated" dot)
  await tick(5_000);
  await chat(`update(${arg('ask', { status: '✓', ok: true })})`);
  await chat(`result(${arg(t.answer)})`);
  await sessions([session({ tasks: [task(3)], panes: [built, compared] })]);
  await sleep(150);
  await frame(1000);
  await tick(55_000);
  await chat(`say(${arg(t.going)})`);
  await chat(`chip(${arg('edit', 'Edit', w.edit)})`);
  await activity(activityOf('tool', { since: clock, tool: { name: 'Edit', text: w.edit, since: clock, count: 1 } }));
  await frame(500);
  await sessions([session({ tasks: [task(4)], panes: [built, compared] })], ['progress']);
  await sleep(150);
  await frame(400);
  const tab = await centerOf(`document.querySelector('.tab').firstChild`);
  await moveTo(tab.x, tab.y);
  await frame(200);
  await click();
  await frame(150);
  await moveTo(tab.x + 150, tab.y + 170, 4); // Step aside so the task is in full view
  await frame(900);

  // 7. Claude finishes: progress_finish, and the task is done at 5/5 while Claude waits for input
  await tick(75_000);
  await chat(`say(${arg(t.done)})`);
  await chat(`chip(${arg('finish', 'side-panel', 'progress_finish')})`);
  await frame(600);
  await sessions([session({ tasks: [task(5, { state: 'done' })], panes: [built, compared] })]);
  await activity(activityOf('idle', { since: clock }));
  await chat('settle()');
  await sleep(200);
  await frame(2200);
  await pane.close();
  await chatTab.close();
  return frames;
}

/** Encodes the frames with one shared palette, writing only the pixels that changed from the previous frame */
function encode(frames) {
  const all = new Uint8Array(frames.reduce((n, f) => n + f.data.length, 0));
  let offset = 0;
  for (const f of frames) { all.set(f.data, offset); offset += f.data.length; }
  const colors = quantize(all, 255); // One slot stays free for "unchanged"
  const clear = colors.length;
  const palette = [...colors, [255, 0, 255]];
  const gif = GIFEncoder();
  let previous;
  for (const f of frames) {
    const index = applyPalette(f.data, colors);
    if (previous) {
      const out = index.slice();
      for (let p = 0; p < out.length; p++) if (out[p] === previous[p]) out[p] = clear;
      gif.writeFrame(out, WIDTH, HEIGHT, { delay: f.delay, transparent: true, transparentIndex: clear, dispose: 1 });
    } else {
      gif.writeFrame(index, WIDTH, HEIGHT, { palette, delay: f.delay, repeat: 0 });
    }
    previous = index;
  }
  gif.finish();
  return gif.bytes();
}

try {
  for (const lang of ['en', 'ja']) {
    const frames = await record(lang);
    if (framesDir) {
      // Replace the frames of an earlier run; other files in the folder are left alone
      fs.mkdirSync(framesDir, { recursive: true });
      for (const name of fs.readdirSync(framesDir)) if (new RegExp(`^${lang}-\\d+\\.png$`).test(name)) fs.rmSync(path.join(framesDir, name));
      for (const [i, f] of frames.entries()) {
        const png = new PNG({ width: WIDTH, height: HEIGHT });
        f.data.copy(png.data);
        fs.writeFileSync(path.join(framesDir, `${lang}-${String(i).padStart(2, '0')}.png`), PNG.sync.write(png));
      }
    }
    const bytes = encode(frames);
    const file = path.join(root, lang, 'demo.gif');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    const seconds = frames.reduce((n, f) => n + f.delay, 0) / 1000;
    console.log(`Saved ${path.relative(process.cwd(), file)}: ${frames.length} frames, ${seconds.toFixed(1)} s, ${(bytes.length / 1024).toFixed(0)} KB`);
  }
} finally {
  await browser.close();
}
process.exit(0);
