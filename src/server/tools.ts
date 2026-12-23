import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { contains } from '../discovery';
import { filePage, MAX_HTML } from '../filepage';
import { type Answer, MAIN_TASK, type Question, type SessionState, type Task } from '../protocol';

export const INSTRUCTIONS = `The user has the Side Panel open in VS Code beside this chat and watches it while you work. Use it on your own initiative, without being asked and without asking first. Write everything you put in it (titles, step names, notes, pages, questions) in the language the user writes to you in, whatever the language of these instructions or of the system.

Progress. If you are a subagent or fork, meaning another agent gave you a task and will get your report rather than the user typing in the chat, you may call progress_start, progress_update and progress_finish only with the unique id your parent gave you, passed on every call, never omitted: without one you must not call them, whatever the rules below say, because they would overwrite the user's main bar. A prompt that says "Do not call the Side Panel progress tools" means exactly that. When you start subagents (Agent or Task tool, forks included), choose a unique id for each that starts with "sub-", for example "sub-tests" (unique among the bars you started, never reused for a different running subagent; the pane nests only ids that start with "sub-" under their session), and put in its prompt: "Show your progress with the Side Panel tools progress_start, progress_update and progress_finish, using exactly the id <id> on every call and never omitting it: give a short plan, and call progress_finish before your final report ('failed' if you fail)." Give ids to at most 4 subagents running at once (your own bar takes one of the 5 slots) and tell the rest "Do not call the Side Panel progress tools." For a trivial subagent (a few seconds, a lookup) you may skip the id and say "Do not call the Side Panel progress tools." instead: the Progress tab already shows each running subagent. If you are a subagent that starts further subagents yourself, give them ids that start with your own id, such as "<your id>-<topic>", so ids stay unique across the session's bars. If a subagent returns without finishing its bar, finish it yourself with that id. Keep your own bar (no id, or your own id) and update it as each subagent returns.
- On every request that makes you use tools, even a single step: call progress_start as the first call in the message that starts the work, with the plan as named steps (or a total, for a loop over many items), progress_update as each step or batch completes, and progress_finish when the outcome is known ("failed" if you fail or stop early). Do not skip it because the task looks small: the user wants to see the plan.
- Skip progress only when you reply without calling any tool, or only show_html.
- During one long step, send progress_update with just a note from time to time.
- Do not end your turn with a bar still running, unless you are waiting for the user's answer.
- Jobs that run at the same time: give each its own id to show several bars. Otherwise the main agent leaves id out; a subagent or fork always passes the id it was given.

Pictures, when you answer or report results:
- When it is easier to see than to read, also call show_html with a compact visual: how parts connect, a flow or sequence, a comparison of options, numbers, a before and after, an overview of code or a design, a summary of changes that span several files.
- Skip it for short facts, yes/no answers and text that gains nothing from layout.
- The chat reply must still answer by itself. Keep it short and name the tab that holds the picture.
- Same topic: reuse the id, so the tab is replaced. New topic: new id.

Questions (ask_user):
- Use it when the user should choose while looking at a page (a diagram, a comparison, a mock-up) or when answering takes more than buttons (picking rows, filling in values): show the page with show_html, then call ask_user with its page_id. Ask everything else in the chat. Never ask the same question in both places; just say in the chat, in one line before the call, that a question is waiting in the pane.
- If the call times out, is cancelled, returns without an answer or moves to the background, the question stays open in the pane: do not ask again. Carry on with work that does not depend on it, or end your turn. If you end your turn while it is open, tell the user to answer in the pane and then send any chat message so you continue.

Messages from the pane: the result of any of these tools can end with "The user typed this message to you in the pane: ..." or "Answer to your earlier question ...". Treat both like chat messages from the user: act on them and acknowledge them in your next reply.`;

const MAX_PANES = 10;
const MAX_TASKS = 5;
const MAX_QUESTIONS = 5;
const MAX_OPTIONS = 12;
const MAX_STEPS = 300;
const MAX_LABEL = 2000;
const MAX_QUESTION = 20_000;
const MAX_ID = 200;
/**
 * Total size of the pages on display, measured as JSON length. Everything is sent as one line each time,
 * so keep this well below the receiver's limit (lines.ts).
 */
const MAX_PAGES_JSON = 7 * 1024 * 1024;

// Make the tools visible to Claude from the start, instead of deferred behind tool search
const _meta = { 'anthropic/alwaysLoad': true };
const taskId = { type: 'string', description: 'Which bar. Main agent: only when several bars run at once. Subagent or fork: always the id your parent gave you.' };
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

export const TOOLS = [
  {
    name: 'progress_start',
    description:
      `Show the plan and a progress bar ("40% 2/5") in the VS Code pane the user watches. Call it on every request that makes you use tools, even a single step, as the first call in the message that starts the work. Give steps (short names in the user's language, done in order) or total (a plain count, such as files). Replaces the bar with the same id. Subagents and forks: call this only with the unique id your parent gave you, on every call; without one you must not call it (it would overwrite the main bar).`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'What is being done, short' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Step names in order' },
        total: { type: 'integer', minimum: 1, description: 'Number of items, when there are no named steps' },
        id: taskId,
      },
      required: ['title'],
    },
    annotations,
    _meta,
  },
  {
    name: 'progress_update',
    description:
      'Update the progress bar as each step or batch completes. done is the cumulative number of finished steps or items, not an increment. During one long step, send only a note. Subagents and forks: only with the id your parent gave you, on every call; without one you must not call it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        done: { type: 'integer', minimum: 0, description: 'Finished so far' },
        note: { type: 'string', description: 'What is happening now, one short line' },
        total: { type: 'integer', minimum: 1, description: 'New item count, if it changed' },
        steps: { type: 'array', items: { type: 'string' }, description: 'New full step list, if the plan changed' },
        id: taskId,
      },
    },
    annotations,
    _meta,
  },
  {
    name: 'progress_finish',
    description:
      'Close the progress bar. Call it once for every progress_start, as soon as the outcome is known: also when the work failed or you stop early (status "failed"). Subagents and forks: only with the id your parent gave you, on every call, before your final report; without one you must not call it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        status: { type: 'string', enum: ['done', 'failed'], description: 'failed also covers stopping early' },
        note: { type: 'string', description: 'One-line outcome' },
        id: taskId,
      },
      required: ['status'],
    },
    annotations,
    _meta,
  },
  {
    name: 'show_html',
    description:
      `Show an HTML page as a tab in the VS Code pane beside the chat. Use it without being asked when something is easier to see than to read: a flow, a structure, a comparison, numbers, a before and after. Write it in the user's language, keep it compact (the pane is often narrow) and put what the user must read or act on at the top. Calling again with the same id replaces the page; at most ${MAX_PANES} tabs. Inline CSS and JavaScript run, but the page is sandboxed without network: no CDN scripts, stylesheets, web fonts or remote images (embed images as data: URIs), and no iframes, form submission, alert/confirm or localStorage. Use VS Code theme variables such as var(--vscode-foreground) and var(--vscode-charts-blue) instead of fixed colours, so it reads well in dark and light themes. Pages stay in the pane's history on this computer: leave out secrets (keys, tokens, passwords). Built-in parts, so you need not draw these yourself: <pre class="mermaid">flowchart LR ...</pre> renders any Mermaid diagram; <claude-chart type="bar" title="..." unit="ms">{"labels":["a","b"],"series":[{"name":"before","values":[3,5]}]}</claude-chart> draws a bar or line chart (type="line"). Links to project files, such as <a href="src/app.ts#L10-L20">, open in the editor at those lines. While ask_user waits with this page_id, a click handler can give the answer with claudeSidePanel.answer(value); value is any JSON data. The user sees it below the page and confirms with a Send button there, so add no confirm step of your own. What the user enters in real form controls (checkboxes, radio buttons, selects, text fields) is kept when the tab is closed and reopened, so build choices from those; other script state is kept only through claudeSidePanel.setState(value) and claudeSidePanel.getState(). None of this reaches you; only claudeSidePanel.answer does.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'string', description: 'Stable identifier for this page' },
        title: { type: 'string', description: 'Tab title' },
        html: { type: 'string', description: 'HTML document or fragment. An empty string closes the tab.' },
        path: {
          type: 'string',
          description:
            'Instead of html: a .html, .svg or image file to show as it is now. It must be in the project or the temp folder.',
        },
      },
      required: ['id', 'title'],
    },
    annotations,
    _meta,
  },
  {
    name: 'ask_user',
    description:
      `Ask the user a question in the VS Code pane and wait for the answer. The user can pick an option or type freely; a text field is always there. With page_id the question appears under that page, and the page can fill in the answer too. Use it for choices made while looking at a page; ask plain questions in the chat. Say in the chat, in one line before calling, that a question is waiting in the pane. If the call times out, is cancelled, returns without an answer or moves to the background, do not ask again or wait: carry on or end your turn. The answer then comes as this call's result or at the end of a later result of one of these tools.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        question: { type: 'string', description: 'The question, short' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Button text' },
              description: { type: 'string', description: 'What choosing it means, one line' },
            },
            required: ['label'],
          },
          description: 'Choices, your recommendation first. Leave out when the page or free text gives the answer.',
        },
        multiple: { type: 'boolean', description: 'Let the user pick more than one option' },
        page_id: { type: 'string', description: 'id of a page already shown with show_html' },
      },
      required: ['question'],
    },
    annotations,
    _meta,
  },
];

/** Applies a call to the state. On invalid input, throws a message for Claude to read. */
export function applyTool(state: SessionState, name: string, args: Record<string, unknown>, cwd: string): string {
  const now = Date.now();
  switch (name) {
    case 'progress_start': {
      const steps = stepsArg(args) ?? [];
      const total = steps.length || intArg(args, 'total', 1);
      if (!total) throw new Error('Give either steps or total.');
      const id = idArg(args, 'id') || MAIN_TASK;
      const index = state.tasks.findIndex((t) => t.id === id);
      const finished = state.tasks.findIndex((t) => t.state !== 'running');
      if (index < 0 && state.tasks.length >= MAX_TASKS) {
        if (finished < 0) throw new Error(`At most ${MAX_TASKS} progress bars are running. If you are a subagent or fork, continue without the progress tools; otherwise finish one of yours first.`);
        state.tasks.splice(finished, 1);
      }
      const task: Task = {
        id,
        title: labelArg(args, 'title') ?? '',
        total,
        done: 0,
        steps,
        note: '',
        state: 'running',
        startedAt: now,
        updatedAt: now,
      };
      if (index >= 0) state.tasks[index] = task;
      else state.tasks.push(task);
      return `0/${total}`;
    }
    case 'progress_update': {
      const task = findTask(state, args);
      if (!task) throw new Error('No progress bar is shown. Call progress_start first.');
      const steps = stepsArg(args);
      const total = intArg(args, 'total', 1);
      const done = intArg(args, 'done', 0);
      const note = labelArg(args, 'note');
      if (steps?.length) {
        task.steps = steps;
        task.total = steps.length;
      } else if (total !== undefined && total !== task.total) {
        task.steps = [];
        task.total = total;
      }
      if (done !== undefined) task.done = done;
      task.done = Math.min(task.done, task.total);
      if (note !== undefined) task.note = note;
      task.state = 'running';
      task.updatedAt = now;
      return `${task.done}/${task.total}`;
    }
    case 'progress_finish': {
      const task = findTask(state, args);
      if (!task) return 'ok'; // The user closed it first
      const failed = args.status === 'failed';
      task.state = failed ? 'failed' : 'done';
      if (!failed) task.done = task.total;
      task.note = labelArg(args, 'note') ?? '';
      task.updatedAt = now;
      return 'ok';
    }
    case 'show_html': {
      const id = idArg(args, 'id');
      const file = stringArg(args, 'path');
      const html = file ? filePage(allowedFile(file, cwd)) : stringArg(args, 'html');
      if (!id || html === undefined) throw new Error('id and html (or path) are required.');
      if (html.length > MAX_HTML) throw new Error(`html is too large (limit ${MAX_HTML} characters).`);
      const index = state.panes.findIndex((p) => p.id === id);
      if (html === '') {
        state.panes = state.panes.filter((p) => p.id !== id);
        return 'closed';
      }
      const pane = { id, title: labelArg(args, 'title') || id, html };
      const others = state.panes.filter((p) => p.id !== id);
      if (JSON.stringify([...others, pane]).length > MAX_PAGES_JSON) {
        throw new Error('The pages shown are too large in total. Close some tabs (an empty html closes one) or make this page smaller.');
      }
      if (index >= 0) state.panes[index] = pane;
      else if (state.panes.length >= MAX_PANES) throw new Error(`At most ${MAX_PANES} tabs. Reuse or close one.`);
      else state.panes.push(pane);
      // Remind Claude at the moment it matters: the user should be told where a new picture is
      return index >= 0 ? `updated tab "${pane.title}"` : `shown in new tab "${pane.title}"; name it in your chat reply`;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** This tool can be used without confirmation, so it may read only inside the project and the temp folder */
function allowedFile(file: string, cwd: string): string {
  const given = [cwd, os.tmpdir()];
  const real = given.map((r) => fs.realpathSync.native(r)); // The macOS temp folder and Windows short names can arrive under other names
  const resolved = path.resolve(cwd, file);
  const check = (target: string, folders: string[]) => {
    if (!folders.some((f) => contains(f, target))) throw new Error('path must be in the project or the temp folder.');
  };
  check(resolved, [...given, ...real]);
  const target = fs.realpathSync.native(resolved);
  check(target, real);
  return target;
}

function findTask(state: SessionState, args: Record<string, unknown>): Task | undefined {
  const id = idArg(args, 'id') || MAIN_TASK;
  return state.tasks.find((t) => t.id === id);
}

export function createQuestion(state: SessionState, args: Record<string, unknown>): Question {
  const text = stringArg(args, 'question');
  if (!text) throw new Error('question is required.');
  if (text.length > MAX_QUESTION) throw new Error(`question is too long (limit ${MAX_QUESTION} characters).`);
  const paneId = idArg(args, 'page_id') || undefined;
  if (paneId !== undefined && !state.panes.some((p) => p.id === paneId)) {
    throw new Error(`No page "${paneId}" is shown. Call show_html first.`);
  }
  if (state.questions.length >= MAX_QUESTIONS) {
    throw new Error(`${MAX_QUESTIONS} questions are already waiting for the user.`);
  }
  return { id: randomUUID(), text, options: optionsArg(args), multiple: args.multiple === true, paneId };
}

/** The form Claude reads */
export function describeAnswer(answer: Answer): string {
  const parts: string[] = [];
  if (answer.choices?.length) parts.push(`The user chose: ${answer.choices.map((c) => JSON.stringify(c)).join(', ')}`);
  if (answer.text) parts.push(`The user wrote: ${answer.text}`);
  if (answer.page !== undefined) parts.push(`The user answered on the page: ${JSON.stringify(answer.page)}`);
  return parts.join('\n') || 'The user closed the question without answering.';
}

function optionsArg(args: Record<string, unknown>): Question['options'] {
  const value = args.options ?? [];
  if (!Array.isArray(value) || value.length > MAX_OPTIONS) {
    throw new Error(`options must be an array of at most ${MAX_OPTIONS}.`);
  }
  return value.map((o) => {
    if (typeof o === 'string') o = { label: o };
    if (typeof o?.label !== 'string' || !o.label || o.label.length > MAX_LABEL) {
      throw new Error(`Each option needs a label of at most ${MAX_LABEL} characters.`);
    }
    return { label: o.label, description: typeof o.description === 'string' ? o.description.slice(0, MAX_LABEL) : undefined };
  });
}

/** An id is kept in the state and sent to the window, so it may not be long */
function idArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = stringArg(args, key);
  if (value !== undefined && value.length > MAX_ID) throw new Error(`${key} must be at most ${MAX_ID} characters.`);
  return value;
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${key} must be a string.`);
  return value;
}

/** Shown on one line. Anything too long is cut off */
const labelArg = (args: Record<string, unknown>, key: string) => stringArg(args, key)?.slice(0, MAX_LABEL);

function intArg(args: Record<string, unknown>, key: string, min: number): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`${key} must be an integer of at least ${min}.`);
  }
  return value;
}

function stepsArg(args: Record<string, unknown>): string[] | undefined {
  const value = args.steps;
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((s) => typeof s !== 'string')) {
    throw new Error('steps must be an array of strings.');
  }
  if (value.length > MAX_STEPS) throw new Error(`At most ${MAX_STEPS} steps. Use total for a plain count.`);
  return value.map((s: string) => s.slice(0, MAX_LABEL));
}
