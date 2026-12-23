// Renders the pane with friendly demo content and saves the guide's screenshots (docs/guide*.md) in English and Japanese.
// Usage: node tools/screenshots.mjs [output root, default docs/images in this repository]
// Needs dist/mermaid.js (npm run build). Makes no network requests (see tools/render.mjs). Images are saved at 2x scale.
import fs from 'node:fs';
import path from 'node:path';
import { comparePage, content, launch, min, now, sleep } from './render.mjs';

const root = process.argv[2] ? path.resolve(process.argv[2]) : path.join(import.meta.dirname, '../docs/images');

const session = (lang, over) => {
  const { task } = content[lang];
  return {
    id: 'a', connected: true, panes: [], questions: [], notes: [],
    tasks: [{ id: 'main', title: task.title, total: 5, done: 2, steps: task.steps, note: task.note, state: 'running', startedAt: now - 7 * min - 20_000, updatedAt: now }],
    ...over,
  };
};

const browser = await launch();

/** Opens the pane with a stubbed VS Code API, optionally posts activity, and saves a screenshot. */
async function shot(lang, name, sessions, { height, activity, saved, ms = 1500 }) {
  const init = { type: 'sessions', sessions, registered: true, unseen: [], hooks: true, states: {} };
  const page = await browser.open({ lang, name, init, saved, height });
  if (activity) await page.post({ type: 'activity', activity, links: { c1: 'a' } }); // Pairs the hook session c1 with the MCP session a
  await sleep(ms); // Let pages, Mermaid and charts render
  const file = path.join(root, lang, `${name}.png`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await page.capture());
  console.log('Saved', path.relative(process.cwd(), file));
  await page.close();
}

try {
  for (const lang of ['en', 'ja']) {
    const c = content[lang];
    // Progress: the message box, what Claude is doing right now, and one task
    const activity = [{
      session: 'c1', folder: c.folder, startedAt: now - 25 * min, state: 'tool', since: now - 42_000,
      tool: { name: 'Bash', text: c.tool, since: now - 42_000, count: 1 }, agents: 2,
      usage: { context: 68_400, input: 1_254_300, output: 9_870 }, updatedAt: now,
    }];
    await shot(lang, 'progress', [session(lang)], { height: 400, activity });

    // A page Claude wrote, with a diagram and a chart
    await shot(lang, 'page', [session(lang, { tasks: [], panes: [{ id: 'p', title: c.page.title, html: c.page.html }] })], { height: 560, ms: 4000, saved: { active: 'a/p' } });

    // A page comparing two options, with the question below it
    const ask = { id: 'q', paneId: 'c', text: c.compare.question, options: c.compare.options, multiple: false };
    await shot(lang, 'question', [session(lang, { tasks: [], panes: [{ id: 'c', title: c.compare.title, html: comparePage(c.compare) }], questions: [ask] })], { height: 400 });
  }
} finally {
  await browser.close();
}
process.exit(0);
